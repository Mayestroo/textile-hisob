'use strict';

const crypto = require('crypto');
const {
  accessoryError,
  requireUuid,
  requireText,
  optionalText,
  requireEntityId,
  requireTelegramId,
  parseMilliQty,
  milliToQty,
  qtyToMilli,
  milliToNumeric,
  parseIsoDate,
  tashkentTodayIso,
  shiftIsoDate
} = require('./accessoriesRules.cjs');

const MAX_MOVEMENT_ROWS = 500;
const MOVEMENT_KINDS = new Set(['IN', 'OUT', 'ADJUST']);

async function inTransaction(pool, work) {
  for (let attempt = 0; ; attempt += 1) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      if (attempt === 0 && error?.code === '23505' && error?.constraint === 'uq_accessory_movements_op') {
        continue;
      }
      throw error;
    } finally {
      client.release();
    }
  }
}

function normalizeActor(actor) {
  if (actor?.telegramId) {
    return { type: 'TELEGRAM_ADMIN', id: String(actor.telegramId).trim() };
  }
  if (actor?.deviceId) {
    return { type: 'DEVICE', id: String(actor.deviceId).trim() };
  }
  throw accessoryError('ACCESSORIES_ACTOR_REQUIRED', 401);
}

function itemView(row) {
  const currentQty = milliToQty(qtyToMilli(row.current_qty));
  const minQty = milliToQty(qtyToMilli(row.min_qty));
  return {
    itemId: row.item_id,
    name: row.name,
    category: row.category || null,
    unit: row.unit,
    color: row.color || null,
    currentQty,
    minQty,
    isLowStock: Boolean(row.is_active) && minQty > 0 && currentQty <= minQty,
    isActive: Boolean(row.is_active),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function movementView(row) {
  const qtyDelta = milliToQty(qtyToMilli(row.qty_delta));
  return {
    movementId: row.movement_id,
    opId: row.op_id,
    itemId: row.item_id,
    itemName: row.item_name || null,
    itemCategory: row.item_category || null,
    itemColor: row.item_color || null,
    unit: row.item_unit || null,
    kind: row.kind,
    qtyDelta,
    qty: Math.abs(qtyDelta),
    qtyAfter: milliToQty(qtyToMilli(row.qty_after)),
    movementDate: row.movement_date instanceof Date
      ? row.movement_date.toISOString().slice(0, 10)
      : String(row.movement_date || '').slice(0, 10),
    modelId: row.model_id || null,
    modelName: row.model_name || null,
    note: row.note || null,
    voidedMovementId: row.voided_movement_id || null,
    isVoided: Boolean(row.is_voided),
    actorType: row.actor_type,
    actorId: row.actor_id,
    createdAt: row.created_at
  };
}

async function resolveOptionalModel(client, companyId, modelIdValue) {
  if (modelIdValue === undefined || modelIdValue === null || String(modelIdValue).trim() === '') {
    return null;
  }
  const modelId = requireEntityId(modelIdValue, 'INVALID_MODEL_ID');
  const result = await client.query(`
    SELECT m.id, m.name
    FROM models m
    WHERE m.company_id = $1
      AND m.id = COALESCE(
        (SELECT canonical_model_id FROM model_id_aliases WHERE company_id = $1 AND legacy_model_id = $2),
        $2
      )
  `, [companyId, modelId]);
  const row = result.rows[0];
  if (!row) throw accessoryError('MODEL_NOT_FOUND', 404);
  return { modelId: row.id, name: row.name };
}

async function loadItem(client, companyId, itemId, lock = false) {
  const result = await client.query(
    `SELECT * FROM accessory_items WHERE company_id = $1 AND item_id = $2${lock ? ' FOR UPDATE' : ''}`,
    [companyId, itemId]
  );
  return result.rows[0] || null;
}

async function priorOp(client, companyId, opId, itemId, kind) {
  const result = await client.query(
    `SELECT movement_id, item_id, kind FROM accessory_movements WHERE company_id = $1 AND op_id = $2`,
    [companyId, opId]
  );
  const row = result.rows[0];
  if (!row) return null;
  if ((itemId && row.item_id !== itemId) || row.kind !== kind) {
    throw accessoryError('OP_ID_CONFLICT', 409);
  }
  return row;
}

async function fetchMovementById(client, companyId, movementId) {
  const result = await client.query(`
    SELECT m.*, i.name AS item_name, i.category AS item_category, i.color AS item_color, i.unit AS item_unit,
           mdl.name AS model_name,
           EXISTS (
             SELECT 1 FROM accessory_movements v
             WHERE v.company_id = m.company_id AND v.voided_movement_id = m.movement_id
           ) AS is_voided
    FROM accessory_movements m
    JOIN accessory_items i ON i.company_id = m.company_id AND i.item_id = m.item_id
    LEFT JOIN models mdl ON mdl.company_id = m.company_id AND mdl.id = m.model_id
    WHERE m.company_id = $1 AND m.movement_id = $2
  `, [companyId, movementId]);
  return result.rows[0] ? movementView(result.rows[0]) : null;
}

function createAccessoriesService(pool) {
  async function listModels(companyId) {
    const result = await pool.query(`
      SELECT m.id, m.name
      FROM models m
      WHERE m.company_id = $1
        AND NOT EXISTS (
          SELECT 1 FROM model_id_aliases a WHERE a.company_id = m.company_id AND a.legacy_model_id = m.id
        )
      ORDER BY lower(m.name), m.id
    `, [companyId]);
    return result.rows.map((row) => ({ modelId: row.id, name: row.name }));
  }

  async function listItems(companyId, filters = {}) {
    const includeInactive = filters.includeInactive === true || filters.includeInactive === 'true';
    const result = await pool.query(`
      SELECT *
      FROM accessory_items
      WHERE company_id = $1
        AND ($2::BOOLEAN OR is_active = TRUE)
      ORDER BY is_active DESC, lower(name), COALESCE(lower(color), ''), item_id
    `, [companyId, includeInactive]);
    const items = result.rows.map(itemView);
    const categories = [...new Set(items.map((item) => item.category).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    const activeItems = items.filter((item) => item.isActive);
    return {
      items,
      categories,
      summary: {
        totalItems: items.length,
        activeItems: activeItems.length,
        lowStockCount: activeItems.filter((item) => item.isLowStock).length
      }
    };
  }

  async function getCatalog(companyId, filters = {}) {
    const [{ items, categories, summary }, models] = await Promise.all([
      listItems(companyId, filters),
      listModels(companyId)
    ]);
    return { items, categories, summary, models };
  }

  async function createItem(companyId, actorInfo, body = {}) {
    const actor = normalizeActor(actorInfo);
    const name = requireText(body.name, 'INVALID_ACCESSORY_NAME', 120);
    const category = optionalText(body.category, 'INVALID_ACCESSORY_CATEGORY', 64);
    const unit = optionalText(body.unit, 'INVALID_ACCESSORY_UNIT', 24) || 'dona';
    const color = optionalText(body.color, 'INVALID_ACCESSORY_COLOR', 64);
    const minMilli = body.minQty === undefined || body.minQty === null || body.minQty === ''
      ? 0
      : parseMilliQty(body.minQty, { code: 'INVALID_MIN_QTY', allowZero: true });
    const initialMilli = body.initialQty === undefined || body.initialQty === null || body.initialQty === ''
      ? 0
      : parseMilliQty(body.initialQty, { code: 'INVALID_QTY', allowZero: true });
    const opId = initialMilli > 0
      ? (body.opId ? requireUuid(body.opId, 'INVALID_OP_ID') : crypto.randomUUID())
      : null;
    const itemId = crypto.randomUUID();
    const today = tashkentTodayIso();

    try {
      return await inTransaction(pool, async (client) => {
        if (opId) {
          const existing = await client.query(
            `SELECT item_id FROM accessory_movements WHERE company_id = $1 AND op_id = $2`,
            [companyId, opId]
          );
          if (existing.rows[0]) {
            const row = await loadItem(client, companyId, existing.rows[0].item_id, false);
            return { replay: true, item: itemView(row) };
          }
        }
        const inserted = await client.query(`
          INSERT INTO accessory_items (
            company_id, item_id, name, category, unit, color, current_qty, min_qty,
            is_active, created_by_type, created_by_id
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE, $9, $10)
          RETURNING *
        `, [
          companyId, itemId, name, category, unit, color,
          milliToNumeric(initialMilli), milliToNumeric(minMilli),
          actor.type, actor.id
        ]);
        if (initialMilli > 0) {
          await client.query(`
            INSERT INTO accessory_movements (
              company_id, movement_id, op_id, item_id, kind, qty_delta, qty_after,
              movement_date, model_id, note, voided_movement_id, actor_type, actor_id
            ) VALUES ($1, $2, $3, $4, 'IN', $5, $6, $7, NULL, $8, NULL, $9, $10)
          `, [
            companyId, crypto.randomUUID(), opId, itemId,
            milliToNumeric(initialMilli), milliToNumeric(initialMilli),
            today, optionalText(body.note, 'INVALID_NOTE', 500) || 'Boshlang‘ich qoldiq',
            actor.type, actor.id
          ]);
        }
        return { replay: false, item: itemView(inserted.rows[0]) };
      });
    } catch (error) {
      if (error?.code === '23505' && error?.constraint === 'uq_accessory_items_active_name') {
        throw accessoryError('ACCESSORY_NAME_TAKEN', 409);
      }
      throw error;
    }
  }

  async function updateItem(companyId, itemIdValue, body = {}) {
    const itemId = requireUuid(itemIdValue, 'INVALID_ITEM_ID');
    try {
      return await inTransaction(pool, async (client) => {
        const existing = await loadItem(client, companyId, itemId, true);
        if (!existing) throw accessoryError('ACCESSORY_NOT_FOUND', 404);

        const name = body.name !== undefined ? requireText(body.name, 'INVALID_ACCESSORY_NAME', 120) : existing.name;
        const category = body.category !== undefined ? optionalText(body.category, 'INVALID_ACCESSORY_CATEGORY', 64) : existing.category;
        const unit = body.unit !== undefined ? (optionalText(body.unit, 'INVALID_ACCESSORY_UNIT', 24) || 'dona') : existing.unit;
        const color = body.color !== undefined ? optionalText(body.color, 'INVALID_ACCESSORY_COLOR', 64) : existing.color;
        const minMilli = body.minQty !== undefined
          ? (body.minQty === null || body.minQty === '' ? 0 : parseMilliQty(body.minQty, { code: 'INVALID_MIN_QTY', allowZero: true }))
          : qtyToMilli(existing.min_qty);
        const isActive = body.isActive !== undefined ? Boolean(body.isActive) : Boolean(existing.is_active);

        const updated = await client.query(`
          UPDATE accessory_items
          SET name = $3, category = $4, unit = $5, color = $6, min_qty = $7, is_active = $8, updated_at = NOW()
          WHERE company_id = $1 AND item_id = $2
          RETURNING *
        `, [companyId, itemId, name, category, unit, color, milliToNumeric(minMilli), isActive]);
        return { item: itemView(updated.rows[0]) };
      });
    } catch (error) {
      if (error?.code === '23505' && error?.constraint === 'uq_accessory_items_active_name') {
        throw accessoryError('ACCESSORY_NAME_TAKEN', 409);
      }
      throw error;
    }
  }

  async function recordMovement(companyId, actorInfo, body = {}) {
    const actor = normalizeActor(actorInfo);
    const opId = requireUuid(body.opId, 'INVALID_OP_ID');
    const itemId = requireUuid(body.itemId, 'INVALID_ITEM_ID');
    const kind = String(body.kind || '').trim().toUpperCase();
    if (!MOVEMENT_KINDS.has(kind)) throw accessoryError('INVALID_MOVEMENT_KIND', 400);

    const movementDate = body.movementDate
      ? parseIsoDate(body.movementDate, 'INVALID_MOVEMENT_DATE')
      : tashkentTodayIso();
    const note = optionalText(body.note, 'INVALID_NOTE', 500);
    if (kind === 'ADJUST' && !note) throw accessoryError('NOTE_REQUIRED', 400);

    return inTransaction(pool, async (client) => {
      const prior = await priorOp(client, companyId, opId, itemId, kind);
      if (prior) {
        const [itemRow, movement] = await Promise.all([
          loadItem(client, companyId, itemId, false),
          fetchMovementById(client, companyId, prior.movement_id)
        ]);
        return { replay: true, item: itemView(itemRow), movement };
      }

      const itemRow = await loadItem(client, companyId, itemId, true);
      if (!itemRow) throw accessoryError('ACCESSORY_NOT_FOUND', 404);
      if (!itemRow.is_active) throw accessoryError('ACCESSORY_INACTIVE', 409);

      const resolvedModel = await resolveOptionalModel(client, companyId, body.modelId);
      const currentMilli = qtyToMilli(itemRow.current_qty);
      let deltaMilli = 0;

      if (kind === 'IN') {
        deltaMilli = parseMilliQty(body.qty, { code: 'INVALID_QTY', allowZero: false });
      } else if (kind === 'OUT') {
        const outMilli = parseMilliQty(body.qty, { code: 'INVALID_QTY', allowZero: false });
        if (outMilli > currentMilli) {
          throw accessoryError('INSUFFICIENT_STOCK', 409, {
            availableQty: milliToQty(currentMilli),
            requestedQty: milliToQty(outMilli)
          });
        }
        deltaMilli = -outMilli;
      } else {
        const targetMilli = parseMilliQty(body.targetQty, { code: 'INVALID_QTY', allowZero: true });
        deltaMilli = targetMilli - currentMilli;
        if (deltaMilli === 0) throw accessoryError('NOTHING_TO_CHANGE', 400);
      }

      const afterMilli = currentMilli + deltaMilli;
      const movementId = crypto.randomUUID();
      const updated = await client.query(`
        UPDATE accessory_items
        SET current_qty = $3, updated_at = NOW()
        WHERE company_id = $1 AND item_id = $2
        RETURNING *
      `, [companyId, itemId, milliToNumeric(afterMilli)]);

      await client.query(`
        INSERT INTO accessory_movements (
          company_id, movement_id, op_id, item_id, kind, qty_delta, qty_after,
          movement_date, model_id, note, voided_movement_id, actor_type, actor_id
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL, $11, $12)
      `, [
        companyId, movementId, opId, itemId, kind,
        milliToNumeric(deltaMilli), milliToNumeric(afterMilli),
        movementDate, resolvedModel?.modelId || null, note, actor.type, actor.id
      ]);

      const movement = await fetchMovementById(client, companyId, movementId);
      return { replay: false, item: itemView(updated.rows[0]), movement };
    });
  }

  async function voidMovement(companyId, actorInfo, movementIdValue, body = {}) {
    const actor = normalizeActor(actorInfo);
    const movementId = requireUuid(movementIdValue, 'INVALID_MOVEMENT_ID');
    const opId = requireUuid(body.opId, 'INVALID_OP_ID');
    const note = requireText(body.note, 'NOTE_REQUIRED', 500);

    return inTransaction(pool, async (client) => {
      const prior = await priorOp(client, companyId, opId, null, 'VOID');
      if (prior) {
        const [itemRow, movement] = await Promise.all([
          loadItem(client, companyId, prior.item_id, false),
          fetchMovementById(client, companyId, prior.movement_id)
        ]);
        return { replay: true, item: itemView(itemRow), movement };
      }

      const targetRes = await client.query(
        `SELECT * FROM accessory_movements WHERE company_id = $1 AND movement_id = $2 FOR UPDATE`,
        [companyId, movementId]
      );
      const target = targetRes.rows[0];
      if (!target) throw accessoryError('MOVEMENT_NOT_FOUND', 404);
      if (target.kind === 'VOID') throw accessoryError('CANNOT_VOID_VOID', 400);

      const alreadyVoided = await client.query(
        `SELECT 1 FROM accessory_movements WHERE company_id = $1 AND voided_movement_id = $2`,
        [companyId, movementId]
      );
      if (alreadyVoided.rows[0]) throw accessoryError('MOVEMENT_ALREADY_VOIDED', 409);

      const itemRow = await loadItem(client, companyId, target.item_id, true);
      const currentMilli = qtyToMilli(itemRow.current_qty);
      const reverseDeltaMilli = -qtyToMilli(target.qty_delta);
      const afterMilli = currentMilli + reverseDeltaMilli;
      if (afterMilli < 0) {
        throw accessoryError('INSUFFICIENT_STOCK', 409, {
          availableQty: milliToQty(currentMilli),
          requestedQty: milliToQty(-reverseDeltaMilli)
        });
      }

      const voidId = crypto.randomUUID();
      const updated = await client.query(`
        UPDATE accessory_items
        SET current_qty = $3, updated_at = NOW()
        WHERE company_id = $1 AND item_id = $2
        RETURNING *
      `, [companyId, target.item_id, milliToNumeric(afterMilli)]);

      await client.query(`
        INSERT INTO accessory_movements (
          company_id, movement_id, op_id, item_id, kind, qty_delta, qty_after,
          movement_date, model_id, note, voided_movement_id, actor_type, actor_id
        ) VALUES ($1, $2, $3, $4, 'VOID', $5, $6, $7, $8, $9, $10, $11, $12)
      `, [
        companyId, voidId, opId, target.item_id,
        milliToNumeric(reverseDeltaMilli), milliToNumeric(afterMilli),
        tashkentTodayIso(), target.model_id || null, note, movementId, actor.type, actor.id
      ]);

      const movement = await fetchMovementById(client, companyId, voidId);
      return { replay: false, item: itemView(updated.rows[0]), movement };
    });
  }

  async function listMovements(companyId, filters = {}) {
    const conditions = ['m.company_id = $1'];
    const params = [companyId];
    const push = (val) => {
      params.push(val);
      return `$${params.length}`;
    };

    if (filters.itemId) conditions.push(`m.item_id = ${push(requireUuid(filters.itemId, 'INVALID_ITEM_ID'))}`);
    if (filters.kind) {
      const kind = String(filters.kind).trim().toUpperCase();
      if (!['IN', 'OUT', 'ADJUST', 'VOID'].includes(kind)) throw accessoryError('INVALID_MOVEMENT_KIND', 400);
      conditions.push(`m.kind = ${push(kind)}`);
    }
    if (filters.modelId) conditions.push(`m.model_id = ${push(requireEntityId(filters.modelId, 'INVALID_MODEL_ID'))}`);
    if (filters.fromDate) conditions.push(`m.movement_date >= ${push(parseIsoDate(filters.fromDate, 'INVALID_DATE_RANGE'))}`);
    if (filters.toDate) conditions.push(`m.movement_date <= ${push(parseIsoDate(filters.toDate, 'INVALID_DATE_RANGE'))}`);
    if (filters.search && String(filters.search).trim()) {
      const needle = `%${String(filters.search).trim()}%`;
      const ref = push(needle);
      conditions.push(`(i.name ILIKE ${ref} OR COALESCE(i.category, '') ILIKE ${ref} OR COALESCE(m.note, '') ILIKE ${ref} OR COALESCE(mdl.name, '') ILIKE ${ref})`);
    }

    const limit = Math.min(MAX_MOVEMENT_ROWS, Math.max(1, Number.parseInt(filters.limit, 10) || 100));
    params.push(limit);

    const result = await pool.query(`
      SELECT m.*, i.name AS item_name, i.category AS item_category, i.color AS item_color, i.unit AS item_unit,
             mdl.name AS model_name,
             EXISTS (
               SELECT 1 FROM accessory_movements v
               WHERE v.company_id = m.company_id AND v.voided_movement_id = m.movement_id
             ) AS is_voided
      FROM accessory_movements m
      JOIN accessory_items i ON i.company_id = m.company_id AND i.item_id = m.item_id
      LEFT JOIN models mdl ON mdl.company_id = m.company_id AND mdl.id = m.model_id
      WHERE ${conditions.join(' AND ')}
      ORDER BY m.movement_date DESC, m.created_at DESC
      LIMIT $${params.length}
    `, params);

    return { movements: result.rows.map(movementView) };
  }

  async function getStatistics(companyId, filters = {}) {
    const today = tashkentTodayIso();
    const toDate = filters.toDate ? parseIsoDate(filters.toDate, 'INVALID_DATE_RANGE') : today;
    const fromDate = filters.fromDate
      ? parseIsoDate(filters.fromDate, 'INVALID_DATE_RANGE')
      : shiftIsoDate(toDate, -29);
    if (fromDate > toDate) throw accessoryError('INVALID_DATE_RANGE', 400);

    const modelFilter = filters.modelId ? requireEntityId(filters.modelId, 'INVALID_MODEL_ID') : null;
    const categoryFilter = filters.category && String(filters.category).trim()
      ? String(filters.category).trim()
      : null;

    const [{ items, summary }, itemStatsRes, modelStatsRes, dailyStatsRes] = await Promise.all([
      listItems(companyId, { includeInactive: false }),
      pool.query(`
        SELECT i.item_id, i.name, i.category, i.color, i.unit, i.current_qty, i.min_qty,
               COALESCE(SUM(CASE WHEN m.kind = 'IN' THEN m.qty_delta ELSE 0 END), 0) AS in_qty,
               COALESCE(SUM(CASE WHEN m.kind = 'OUT' THEN -m.qty_delta ELSE 0 END), 0) AS out_qty,
               COALESCE(SUM(CASE WHEN m.kind = 'ADJUST' THEN m.qty_delta ELSE 0 END), 0) AS adjust_qty,
               COUNT(m.movement_id) AS movement_count
        FROM accessory_items i
        LEFT JOIN accessory_movements m
          ON m.company_id = i.company_id
         AND m.item_id = i.item_id
         AND m.movement_date BETWEEN $2 AND $3
         AND m.kind IN ('IN', 'OUT', 'ADJUST')
         AND ($4::VARCHAR IS NULL OR m.model_id = $4)
         AND NOT EXISTS (
           SELECT 1 FROM accessory_movements v
           WHERE v.company_id = m.company_id AND v.voided_movement_id = m.movement_id
         )
        WHERE i.company_id = $1
          AND i.is_active = TRUE
          AND ($5::TEXT IS NULL OR lower(btrim(i.category)) = lower(btrim($5)))
        GROUP BY i.item_id, i.name, i.category, i.color, i.unit, i.current_qty, i.min_qty
        ORDER BY out_qty DESC, in_qty DESC, lower(i.name)
      `, [companyId, fromDate, toDate, modelFilter, categoryFilter]),
      pool.query(`
        SELECT m.model_id, COALESCE(mdl.name, m.model_id) AS model_name,
               i.item_id, i.name AS item_name, i.unit,
               COALESCE(SUM(-m.qty_delta), 0) AS out_qty,
               COUNT(m.movement_id) AS movement_count
        FROM accessory_movements m
        JOIN accessory_items i ON i.company_id = m.company_id AND i.item_id = m.item_id
        LEFT JOIN models mdl ON mdl.company_id = m.company_id AND mdl.id = m.model_id
        WHERE m.company_id = $1
          AND m.movement_date BETWEEN $2 AND $3
          AND m.kind = 'OUT'
          AND m.model_id IS NOT NULL
          AND ($4::VARCHAR IS NULL OR m.model_id = $4)
          AND ($5::TEXT IS NULL OR lower(btrim(i.category)) = lower(btrim($5)))
          AND NOT EXISTS (
            SELECT 1 FROM accessory_movements v
            WHERE v.company_id = m.company_id AND v.voided_movement_id = m.movement_id
          )
        GROUP BY m.model_id, mdl.name, i.item_id, i.name, i.unit
        ORDER BY out_qty DESC, lower(COALESCE(mdl.name, m.model_id)), lower(i.name)
      `, [companyId, fromDate, toDate, modelFilter, categoryFilter]),
      pool.query(`
        SELECT m.movement_date,
               COUNT(*) FILTER (WHERE m.kind = 'IN') AS in_count,
               COUNT(*) FILTER (WHERE m.kind = 'OUT') AS out_count
        FROM accessory_movements m
        JOIN accessory_items i ON i.company_id = m.company_id AND i.item_id = m.item_id
        WHERE m.company_id = $1
          AND m.movement_date BETWEEN $2 AND $3
          AND m.kind IN ('IN', 'OUT')
          AND ($4::VARCHAR IS NULL OR m.model_id = $4)
          AND ($5::TEXT IS NULL OR lower(btrim(i.category)) = lower(btrim($5)))
          AND NOT EXISTS (
            SELECT 1 FROM accessory_movements v
            WHERE v.company_id = m.company_id AND v.voided_movement_id = m.movement_id
          )
        GROUP BY m.movement_date
        ORDER BY m.movement_date DESC
      `, [companyId, fromDate, toDate, modelFilter, categoryFilter])
    ]);

    const byItem = itemStatsRes.rows.map((row) => {
      const currentQty = milliToQty(qtyToMilli(row.current_qty));
      const minQty = milliToQty(qtyToMilli(row.min_qty));
      return {
        itemId: row.item_id,
        name: row.name,
        category: row.category || null,
        color: row.color || null,
        unit: row.unit,
        currentQty,
        minQty,
        isLowStock: minQty > 0 && currentQty <= minQty,
        inQty: milliToQty(qtyToMilli(row.in_qty)),
        outQty: milliToQty(qtyToMilli(row.out_qty)),
        adjustQty: milliToQty(qtyToMilli(row.adjust_qty)),
        movementCount: Number(row.movement_count || 0)
      };
    });

    const byUnitMap = new Map();
    for (const row of byItem) {
      const existing = byUnitMap.get(row.unit) || { unit: row.unit, inMilli: 0, outMilli: 0, currentMilli: 0 };
      existing.inMilli += qtyToMilli(row.inQty);
      existing.outMilli += qtyToMilli(row.outQty);
      existing.currentMilli += qtyToMilli(row.currentQty);
      byUnitMap.set(row.unit, existing);
    }

    return {
      range: { fromDate, toDate },
      summary: {
        ...summary,
        inMovements: dailyStatsRes.rows.reduce((sum, r) => sum + Number(r.in_count || 0), 0),
        outMovements: dailyStatsRes.rows.reduce((sum, r) => sum + Number(r.out_count || 0), 0)
      },
      byUnit: [...byUnitMap.values()].map((u) => ({
        unit: u.unit,
        inQty: milliToQty(u.inMilli),
        outQty: milliToQty(u.outMilli),
        currentQty: milliToQty(u.currentMilli)
      })),
      byItem,
      byModel: modelStatsRes.rows.map((row) => ({
        modelId: row.model_id,
        modelName: row.model_name,
        itemId: row.item_id,
        itemName: row.item_name,
        unit: row.unit,
        outQty: milliToQty(qtyToMilli(row.out_qty)),
        movementCount: Number(row.movement_count || 0)
      })),
      byDay: dailyStatsRes.rows.map((row) => ({
        date: row.movement_date instanceof Date
          ? row.movement_date.toISOString().slice(0, 10)
          : String(row.movement_date || '').slice(0, 10),
        inCount: Number(row.in_count || 0),
        outCount: Number(row.out_count || 0)
      })),
      lowStockItems: items.filter((item) => item.isLowStock)
    };
  }

  async function getBotSummary(companyId, dateValue) {
    const date = dateValue ? parseIsoDate(dateValue, 'INVALID_DATE') : tashkentTodayIso();
    const [companyRes, stats] = await Promise.all([
      pool.query(`SELECT company_id, company_name FROM activation_companies WHERE company_id = $1`, [companyId]),
      getStatistics(companyId, { fromDate: date, toDate: date })
    ]);
    return {
      companyId,
      companyName: companyRes.rows[0]?.company_name || companyId,
      date,
      summary: stats.summary,
      byUnit: stats.byUnit,
      todayMovements: stats.byItem.filter((row) => row.inQty > 0 || row.outQty > 0),
      lowStockItems: stats.lowStockItems
    };
  }

  // ---------------- Telegram Access Management ----------------

  async function listAccessUsers(companyId) {
    const result = await pool.query(`
      SELECT company_id, telegram_id, label, is_active, assigned_by_type, assigned_by_id, assigned_at, updated_at
      FROM accessory_access_users
      WHERE company_id = $1 AND is_active = TRUE
      ORDER BY assigned_at DESC, telegram_id
    `, [companyId]);
    return {
      users: result.rows.map((row) => ({
        companyId: row.company_id,
        telegramId: row.telegram_id,
        label: row.label || null,
        isActive: Boolean(row.is_active),
        assignedByType: row.assigned_by_type,
        assignedById: row.assigned_by_id,
        assignedAt: row.assigned_at,
        updatedAt: row.updated_at
      }))
    };
  }

  async function grantAccessUser(companyId, actorInfo, body = {}) {
    const actor = normalizeActor(actorInfo);
    const telegramId = requireTelegramId(body.telegramId, 'INVALID_TELEGRAM_ID');
    const label = optionalText(body.label, 'INVALID_ACCESS_LABEL', 120);
    const result = await pool.query(`
      INSERT INTO accessory_access_users (
        company_id, telegram_id, label, is_active, assigned_by_type, assigned_by_id, assigned_at, updated_at
      ) VALUES ($1, $2, $3, TRUE, $4, $5, NOW(), NOW())
      ON CONFLICT (company_id, telegram_id) DO UPDATE
      SET label = COALESCE(EXCLUDED.label, accessory_access_users.label),
          is_active = TRUE,
          assigned_by_type = EXCLUDED.assigned_by_type,
          assigned_by_id = EXCLUDED.assigned_by_id,
          updated_at = NOW()
      RETURNING *
    `, [companyId, telegramId, label, actor.type, actor.id]);
    const row = result.rows[0];
    return {
      user: {
        companyId: row.company_id,
        telegramId: row.telegram_id,
        label: row.label || null,
        isActive: Boolean(row.is_active),
        assignedByType: row.assigned_by_type,
        assignedById: row.assigned_by_id,
        assignedAt: row.assigned_at,
        updatedAt: row.updated_at
      }
    };
  }

  async function revokeAccessUser(companyId, _actorInfo, telegramIdValue) {
    const telegramId = requireTelegramId(telegramIdValue, 'INVALID_TELEGRAM_ID');
    const result = await pool.query(`
      UPDATE accessory_access_users
      SET is_active = FALSE, updated_at = NOW()
      WHERE company_id = $1 AND telegram_id = $2 AND is_active = TRUE
      RETURNING company_id, telegram_id, is_active
    `, [companyId, telegramId]);
    if (!result.rows[0]) throw accessoryError('ACCESS_USER_NOT_FOUND', 404);
    return { revoked: true, telegramId };
  }

  return {
    listModels,
    listItems,
    getCatalog,
    createItem,
    updateItem,
    recordMovement,
    voidMovement,
    listMovements,
    getStatistics,
    getBotSummary,
    listAccessUsers,
    grantAccessUser,
    revokeAccessUser
  };
}

module.exports = { createAccessoriesService };
