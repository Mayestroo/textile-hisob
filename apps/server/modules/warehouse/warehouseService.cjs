'use strict';

const crypto = require('crypto');
const {
  warehouseError, requireUuid, requireText, optionalText, requireEntityId,
  parseGrams, gramsToKg, kgToGrams, gramsToNumeric, formatRollCode, normalizeRollCode, parseIsoDate
} = require('./warehouseRules.cjs');

// Fabric roll lifecycle:
//   IN_STOCK --take--> IN_CUTTING --return(leftover kg)--> IN_STOCK
//                                 --finish-------------> USED_UP
//   IN_STOCK --void (never taken)--> VOIDED
// A roll belongs to exactly one model; taking it for any other model is refused,
// so fabrics of different models never mix on the cutting table.
// Every change writes one roll_movements row with a client op id, so a repeated
// scan or a retried request is applied once.

const BUSINESS_TIME_ZONE = 'Asia/Tashkent';
const MAX_LIST_ROWS = 500;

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
      // Two requests with the same op id raced; the retry sees the stored op and replays it.
      if (attempt === 0 && error?.code === '23505' && error?.constraint === 'uq_roll_movements_op') continue;
      throw error;
    } finally {
      client.release();
    }
  }
}

async function resolveModel(client, companyId, modelIdValue, code = 'MODEL_NOT_FOUND') {
  const modelId = requireEntityId(modelIdValue, 'INVALID_MODEL_ID');
  const result = await client.query(`
    SELECT m.id, m.name
    FROM models m
    WHERE m.company_id = $1
      AND m.id = COALESCE((SELECT canonical_model_id FROM model_id_aliases
                           WHERE company_id = $1 AND legacy_model_id = $2), $2)
  `, [companyId, modelId]);
  const row = result.rows[0];
  if (!row) throw warehouseError(code, 404);
  return { modelId: row.id, name: row.name };
}

const ROLL_SELECT = `
  SELECT r.*, m.name AS model_name, t.name AS fabric_type_name, c.name AS taken_by_name
  FROM fabric_rolls r
  JOIN models m ON m.company_id = r.company_id AND m.id = r.model_id
  JOIN fabric_types t ON t.company_id = r.company_id AND t.fabric_type_id = r.fabric_type_id
  LEFT JOIN cutters c ON c.company_id = r.company_id AND c.cutter_id = r.taken_by_cutter
`;

function rollView(row) {
  return {
    rollId: row.roll_id,
    code: row.roll_code,
    receiptId: row.receipt_id,
    fabricTypeId: row.fabric_type_id,
    fabricTypeName: row.fabric_type_name,
    modelId: row.model_id,
    modelName: row.model_name,
    color: row.color,
    initialKg: gramsToKg(kgToGrams(row.initial_kg)),
    currentKg: gramsToKg(kgToGrams(row.current_kg)),
    status: row.status,
    takenKg: row.taken_kg === null ? null : gramsToKg(kgToGrams(row.taken_kg)),
    takenBy: row.taken_by_cutter ? { cutterId: row.taken_by_cutter, name: row.taken_by_name } : null,
    takenAt: row.taken_at,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

async function loadRoll(client, companyId, where, params, lock) {
  const result = await client.query(`${ROLL_SELECT} WHERE r.company_id = $1 AND ${where}${lock ? ' FOR UPDATE OF r' : ''}`,
    [companyId, ...params]);
  return result.rows[0] || null;
}

async function lockRollByCode(client, companyId, codeValue) {
  const code = normalizeRollCode(codeValue);
  const row = await loadRoll(client, companyId, 'r.roll_code = $2', [code], true);
  if (!row) throw warehouseError('ROLL_NOT_FOUND', 404);
  return row;
}

// Returns true when this op was already applied to this roll as this kind.
async function priorOp(client, companyId, opId, rollId, kind) {
  const result = await client.query(
    `SELECT roll_id, kind FROM roll_movements WHERE company_id = $1 AND op_id = $2`,
    [companyId, opId]
  );
  const row = result.rows[0];
  if (!row) return null;
  if ((rollId && row.roll_id !== rollId) || row.kind !== kind) throw warehouseError('OP_ID_CONFLICT', 409);
  return row;
}

async function insertMovement(client, values) {
  await client.query(`
    INSERT INTO roll_movements (
      company_id, movement_id, op_id, roll_id, kind, kg_delta, kg_after, consumed_kg,
      model_id, previous_model_id, color, cutter_id, scanner_id, device_id, note
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
  `, [
    values.companyId, crypto.randomUUID(), values.opId, values.rollId, values.kind,
    gramsToNumeric(values.deltaGrams), gramsToNumeric(values.afterGrams),
    values.consumedGrams === undefined ? null : gramsToNumeric(values.consumedGrams),
    values.modelId, values.previousModelId || null, values.color,
    values.actor.cutterId || null, values.actor.scannerId || null, values.actor.deviceId || null,
    values.note || null
  ]);
}

async function reloadRoll(client, companyId, rollId) {
  return rollView(await loadRoll(client, companyId, 'r.roll_id = $2', [rollId], false));
}

function deviceActor(deviceAuth) {
  return { deviceId: deviceAuth.deviceId };
}

function cutterActor(scanner, cutter) {
  return { cutterId: cutter.cutterId, scannerId: scanner.scannerId };
}

function createWarehouseService(pool) {
  // ---------------- Catalog ----------------

  async function listModels(companyId) {
    const result = await pool.query(`
      SELECT m.id, m.name,
             COUNT(r.roll_id) FILTER (WHERE r.status = 'IN_STOCK') AS rolls_in_stock,
             COALESCE(SUM(r.current_kg) FILTER (WHERE r.status = 'IN_STOCK'), 0) AS kg_in_stock
      FROM models m
      LEFT JOIN fabric_rolls r ON r.company_id = m.company_id AND r.model_id = m.id
      WHERE m.company_id = $1
        AND NOT EXISTS (SELECT 1 FROM model_id_aliases a WHERE a.company_id = m.company_id AND a.legacy_model_id = m.id)
      GROUP BY m.id, m.name
      ORDER BY (COUNT(r.roll_id) FILTER (WHERE r.status = 'IN_STOCK') > 0) DESC, lower(m.name), m.id
    `, [companyId]);
    return result.rows.map((row) => ({
      modelId: row.id, name: row.name,
      rollsInStock: Number(row.rolls_in_stock), kgInStock: gramsToKg(kgToGrams(row.kg_in_stock))
    }));
  }

  async function listFabricTypes(companyId) {
    const result = await pool.query(
      `SELECT fabric_type_id, name FROM fabric_types WHERE company_id = $1 AND is_active ORDER BY lower(name)`,
      [companyId]
    );
    return result.rows.map((row) => ({ fabricTypeId: row.fabric_type_id, name: row.name }));
  }

  async function createFabricType(deviceAuth, body) {
    const name = requireText(body?.name, 'INVALID_FABRIC_TYPE_NAME', 120);
    const fabricTypeId = crypto.randomUUID();
    await pool.query(`
      INSERT INTO fabric_types (company_id, fabric_type_id, name, created_by_device)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (company_id, (lower(btrim(name)))) DO NOTHING
    `, [deviceAuth.companyId, fabricTypeId, name, deviceAuth.deviceId]);
    // A name that already exists returns the existing type (and reactivates it).
    const result = await pool.query(`
      UPDATE fabric_types SET is_active = TRUE
      WHERE company_id = $1 AND lower(btrim(name)) = lower(btrim($2))
      RETURNING fabric_type_id, name
    `, [deviceAuth.companyId, name]);
    const row = result.rows[0];
    return { fabricTypeId: row.fabric_type_id, name: row.name, created: row.fabric_type_id === fabricTypeId };
  }

  // ---------------- Receipts ----------------

  async function createReceipt(deviceAuth, body) {
    const receiptId = requireUuid(body?.receiptId, 'INVALID_RECEIPT_ID');
    const receiptDate = parseIsoDate(body?.receiptDate, 'INVALID_RECEIPT_DATE');
    const supplier = optionalText(body?.supplier, 'INVALID_SUPPLIER', 200);
    const note = optionalText(body?.note, 'INVALID_NOTE', 500);
    await pool.query(`
      INSERT INTO fabric_receipts (company_id, receipt_id, receipt_date, supplier, note, created_by_device)
      VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (company_id, receipt_id) DO NOTHING
    `, [deviceAuth.companyId, receiptId, receiptDate, supplier, note, deviceAuth.deviceId]);
    const stored = (await pool.query(
      `SELECT receipt_id, to_char(receipt_date, 'YYYY-MM-DD') AS receipt_date, supplier, note, created_at
       FROM fabric_receipts WHERE company_id = $1 AND receipt_id = $2`,
      [deviceAuth.companyId, receiptId]
    )).rows[0];
    if (stored.receipt_date !== receiptDate || stored.supplier !== supplier || stored.note !== note) {
      throw warehouseError('RECEIPT_ID_CONFLICT', 409);
    }
    return { receiptId, receiptDate, supplier, note, createdAt: stored.created_at };
  }

  async function listReceipts(companyId) {
    const result = await pool.query(`
      SELECT f.receipt_id, to_char(f.receipt_date, 'YYYY-MM-DD') AS receipt_date, f.supplier, f.note, f.created_at,
             COUNT(r.roll_id) FILTER (WHERE r.status <> 'VOIDED') AS roll_count,
             COALESCE(SUM(r.initial_kg) FILTER (WHERE r.status <> 'VOIDED'), 0) AS total_kg
      FROM fabric_receipts f
      LEFT JOIN fabric_rolls r ON r.company_id = f.company_id AND r.receipt_id = f.receipt_id
      WHERE f.company_id = $1
      GROUP BY f.receipt_id
      ORDER BY f.receipt_date DESC, f.created_at DESC
      LIMIT 200
    `, [companyId]);
    return result.rows.map((row) => ({
      receiptId: row.receipt_id, receiptDate: row.receipt_date, supplier: row.supplier, note: row.note,
      createdAt: row.created_at, rollCount: Number(row.roll_count), totalKg: gramsToKg(kgToGrams(row.total_kg))
    }));
  }

  // ---------------- Rolls (warehouse desktop) ----------------

  async function registerRoll(deviceAuth, body) {
    const companyId = deviceAuth.companyId;
    const opId = requireUuid(body?.opId, 'INVALID_OP_ID');
    const receiptId = requireUuid(body?.receiptId, 'INVALID_RECEIPT_ID');
    const fabricTypeId = requireUuid(body?.fabricTypeId, 'INVALID_FABRIC_TYPE_ID');
    const color = requireText(body?.color, 'INVALID_COLOR', 64);
    const grams = parseGrams(body?.kg);
    return inTransaction(pool, async (client) => {
      const prior = await priorOp(client, companyId, opId, null, 'RECEIVED');
      if (prior) return { roll: await reloadRoll(client, companyId, prior.roll_id), replay: true };
      const model = await resolveModel(client, companyId, body?.modelId);
      const receipt = await client.query(`SELECT 1 FROM fabric_receipts WHERE company_id = $1 AND receipt_id = $2`, [companyId, receiptId]);
      if (!receipt.rows[0]) throw warehouseError('RECEIPT_NOT_FOUND', 404);
      const fabricType = await client.query(
        `SELECT 1 FROM fabric_types WHERE company_id = $1 AND fabric_type_id = $2 AND is_active`, [companyId, fabricTypeId]);
      if (!fabricType.rows[0]) throw warehouseError('FABRIC_TYPE_NOT_FOUND', 404);
      const sequence = await client.query(`
        INSERT INTO company_roll_sequences (company_id, last_number) VALUES ($1, 1)
        ON CONFLICT (company_id) DO UPDATE SET last_number = company_roll_sequences.last_number + 1
        RETURNING last_number
      `, [companyId]);
      const rollNumber = Number(sequence.rows[0].last_number);
      const rollId = crypto.randomUUID();
      await client.query(`
        INSERT INTO fabric_rolls (company_id, roll_id, roll_number, roll_code, receipt_id, fabric_type_id,
                                  model_id, color, initial_kg, current_kg)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)
      `, [companyId, rollId, rollNumber, formatRollCode(rollNumber), receiptId, fabricTypeId,
        model.modelId, color, gramsToNumeric(grams)]);
      await insertMovement(client, {
        companyId, opId, rollId, kind: 'RECEIVED', deltaGrams: grams, afterGrams: grams,
        modelId: model.modelId, color, actor: deviceActor(deviceAuth)
      });
      return { roll: await reloadRoll(client, companyId, rollId), replay: false };
    });
  }

  async function adjustRoll(deviceAuth, code, body) {
    const companyId = deviceAuth.companyId;
    const opId = requireUuid(body?.opId, 'INVALID_OP_ID');
    const grams = parseGrams(body?.kg);
    const note = requireText(body?.note, 'NOTE_REQUIRED', 500);
    return inTransaction(pool, async (client) => {
      const row = await lockRollByCode(client, companyId, code);
      if (await priorOp(client, companyId, opId, row.roll_id, 'ADJUSTED')) return { roll: rollView(row), replay: true };
      if (row.status !== 'IN_STOCK') throw warehouseError('ROLL_NOT_IN_STOCK', 409, { status: row.status });
      if (grams > kgToGrams(row.initial_kg)) throw warehouseError('KG_EXCEEDS_INITIAL', 409, { initialKg: gramsToKg(kgToGrams(row.initial_kg)) });
      const before = kgToGrams(row.current_kg);
      await client.query(`UPDATE fabric_rolls SET current_kg = $3, revision = revision + 1, updated_at = NOW()
        WHERE company_id = $1 AND roll_id = $2`, [companyId, row.roll_id, gramsToNumeric(grams)]);
      await insertMovement(client, {
        companyId, opId, rollId: row.roll_id, kind: 'ADJUSTED', deltaGrams: grams - before, afterGrams: grams,
        modelId: row.model_id, color: row.color, actor: deviceActor(deviceAuth), note
      });
      return { roll: await reloadRoll(client, companyId, row.roll_id), replay: false };
    });
  }

  async function changeRollModel(deviceAuth, code, body) {
    const companyId = deviceAuth.companyId;
    const opId = requireUuid(body?.opId, 'INVALID_OP_ID');
    const note = requireText(body?.note, 'NOTE_REQUIRED', 500);
    return inTransaction(pool, async (client) => {
      const row = await lockRollByCode(client, companyId, code);
      if (await priorOp(client, companyId, opId, row.roll_id, 'MODEL_CHANGED')) return { roll: rollView(row), replay: true };
      if (row.status !== 'IN_STOCK') throw warehouseError('ROLL_NOT_IN_STOCK', 409, { status: row.status });
      const model = await resolveModel(client, companyId, body?.modelId);
      const color = body?.color === undefined || body?.color === null || body?.color === ''
        ? row.color : requireText(body.color, 'INVALID_COLOR', 64);
      if (model.modelId === row.model_id && color === row.color) throw warehouseError('NOTHING_TO_CHANGE', 409);
      await client.query(`UPDATE fabric_rolls SET model_id = $3, color = $4, revision = revision + 1, updated_at = NOW()
        WHERE company_id = $1 AND roll_id = $2`, [companyId, row.roll_id, model.modelId, color]);
      const grams = kgToGrams(row.current_kg);
      await insertMovement(client, {
        companyId, opId, rollId: row.roll_id, kind: 'MODEL_CHANGED', deltaGrams: 0, afterGrams: grams,
        modelId: model.modelId, previousModelId: row.model_id, color, actor: deviceActor(deviceAuth), note
      });
      return { roll: await reloadRoll(client, companyId, row.roll_id), replay: false };
    });
  }

  async function voidRoll(deviceAuth, code, body) {
    const companyId = deviceAuth.companyId;
    const opId = requireUuid(body?.opId, 'INVALID_OP_ID');
    const note = requireText(body?.note, 'NOTE_REQUIRED', 500);
    return inTransaction(pool, async (client) => {
      const row = await lockRollByCode(client, companyId, code);
      if (await priorOp(client, companyId, opId, row.roll_id, 'VOIDED')) return { roll: rollView(row), replay: true };
      if (row.status !== 'IN_STOCK') throw warehouseError('ROLL_NOT_IN_STOCK', 409, { status: row.status });
      const history = await client.query(
        `SELECT 1 FROM roll_movements WHERE company_id = $1 AND roll_id = $2 AND kind NOT IN ('RECEIVED', 'ADJUSTED', 'MODEL_CHANGED') LIMIT 1`,
        [companyId, row.roll_id]);
      // A roll that was ever cut is real history; only a wrongly registered roll is voided.
      if (history.rows[0]) throw warehouseError('ROLL_HAS_CUTTING_HISTORY', 409);
      const grams = kgToGrams(row.current_kg);
      await client.query(`UPDATE fabric_rolls SET status = 'VOIDED', revision = revision + 1, updated_at = NOW()
        WHERE company_id = $1 AND roll_id = $2`, [companyId, row.roll_id]);
      await insertMovement(client, {
        companyId, opId, rollId: row.roll_id, kind: 'VOIDED', deltaGrams: -grams, afterGrams: grams,
        modelId: row.model_id, color: row.color, actor: deviceActor(deviceAuth), note
      });
      return { roll: await reloadRoll(client, companyId, row.roll_id), replay: false };
    });
  }

  async function listRolls(companyId, query = {}) {
    const filters = ['r.company_id = $1'];
    const params = [companyId];
    if (query.status) {
      const status = String(query.status).toUpperCase();
      if (!['IN_STOCK', 'IN_CUTTING', 'USED_UP', 'VOIDED'].includes(status)) throw warehouseError('INVALID_STATUS', 400);
      params.push(status); filters.push(`r.status = $${params.length}`);
    }
    if (query.modelId) { params.push(requireEntityId(query.modelId, 'INVALID_MODEL_ID')); filters.push(`r.model_id = $${params.length}`); }
    if (query.receiptId) { params.push(requireUuid(query.receiptId, 'INVALID_RECEIPT_ID')); filters.push(`r.receipt_id = $${params.length}`); }
    const result = await pool.query(`${ROLL_SELECT} WHERE ${filters.join(' AND ')} ORDER BY r.roll_number DESC LIMIT ${MAX_LIST_ROWS}`, params);
    return result.rows.map(rollView);
  }

  async function getRollDetails(companyId, code) {
    const row = await loadRoll(pool, companyId, 'r.roll_code = $2', [normalizeRollCode(code)], false);
    if (!row) throw warehouseError('ROLL_NOT_FOUND', 404);
    const movements = await pool.query(`
      SELECT mv.kind, mv.kg_delta, mv.kg_after, mv.consumed_kg, mv.model_id, mv.previous_model_id, mv.color,
             mv.note, mv.created_at, mv.device_id, c.name AS cutter_name, m.name AS model_name
      FROM roll_movements mv
      LEFT JOIN cutters c ON c.company_id = mv.company_id AND c.cutter_id = mv.cutter_id
      LEFT JOIN models m ON m.company_id = mv.company_id AND m.id = mv.model_id
      WHERE mv.company_id = $1 AND mv.roll_id = $2
      ORDER BY mv.created_at, mv.movement_id
    `, [companyId, row.roll_id]);
    return {
      roll: rollView(row),
      movements: movements.rows.map((mv) => ({
        kind: mv.kind,
        kgDelta: gramsToKg(kgToGrams(mv.kg_delta)),
        kgAfter: gramsToKg(kgToGrams(mv.kg_after)),
        consumedKg: mv.consumed_kg === null ? null : gramsToKg(kgToGrams(mv.consumed_kg)),
        modelId: mv.model_id, modelName: mv.model_name, previousModelId: mv.previous_model_id,
        color: mv.color, note: mv.note, createdAt: mv.created_at,
        by: mv.cutter_name ? { type: 'CUTTER', name: mv.cutter_name } : { type: 'DEVICE', deviceId: mv.device_id }
      }))
    };
  }

  async function getStock(companyId) {
    const result = await pool.query(`
      SELECT r.model_id, m.name AS model_name, r.color, r.fabric_type_id, t.name AS fabric_type_name,
             COUNT(*) FILTER (WHERE r.status = 'IN_STOCK') AS rolls_in_stock,
             COALESCE(SUM(r.current_kg) FILTER (WHERE r.status = 'IN_STOCK'), 0) AS kg_in_stock,
             COUNT(*) FILTER (WHERE r.status = 'IN_CUTTING') AS rolls_in_cutting,
             COALESCE(SUM(r.taken_kg) FILTER (WHERE r.status = 'IN_CUTTING'), 0) AS kg_in_cutting
      FROM fabric_rolls r
      JOIN models m ON m.company_id = r.company_id AND m.id = r.model_id
      JOIN fabric_types t ON t.company_id = r.company_id AND t.fabric_type_id = r.fabric_type_id
      WHERE r.company_id = $1 AND r.status IN ('IN_STOCK', 'IN_CUTTING')
      GROUP BY r.model_id, m.name, r.color, r.fabric_type_id, t.name
      ORDER BY lower(m.name), lower(r.color), lower(t.name)
    `, [companyId]);
    const rows = result.rows.map((row) => ({
      modelId: row.model_id, modelName: row.model_name, color: row.color,
      fabricTypeId: row.fabric_type_id, fabricTypeName: row.fabric_type_name,
      rollsInStock: Number(row.rolls_in_stock), kgInStock: gramsToKg(kgToGrams(row.kg_in_stock)),
      rollsInCutting: Number(row.rolls_in_cutting), kgInCutting: gramsToKg(kgToGrams(row.kg_in_cutting))
    }));
    const totals = rows.reduce((sum, row) => ({
      rollsInStock: sum.rollsInStock + row.rollsInStock,
      gramsInStock: sum.gramsInStock + kgToGrams(row.kgInStock),
      rollsInCutting: sum.rollsInCutting + row.rollsInCutting,
      gramsInCutting: sum.gramsInCutting + kgToGrams(row.kgInCutting)
    }), { rollsInStock: 0, gramsInStock: 0, rollsInCutting: 0, gramsInCutting: 0 });
    return {
      rows,
      totals: {
        rollsInStock: totals.rollsInStock, kgInStock: gramsToKg(totals.gramsInStock),
        rollsInCutting: totals.rollsInCutting, kgInCutting: gramsToKg(totals.gramsInCutting)
      }
    };
  }

  // Fabric consumed by closed cuttings, per model and per cutter, between two business dates.
  async function getConsumption(companyId, query = {}) {
    const from = parseIsoDate(query.from, 'INVALID_FROM_DATE');
    const to = parseIsoDate(query.to, 'INVALID_TO_DATE');
    if (from > to) throw warehouseError('INVALID_DATE_RANGE', 400);
    const params = [companyId, from, to, BUSINESS_TIME_ZONE];
    const range = `mv.company_id = $1 AND mv.consumed_kg IS NOT NULL
      AND (mv.created_at AT TIME ZONE $4)::date BETWEEN $2::date AND $3::date`;
    const byModel = await pool.query(`
      SELECT mv.model_id, m.name AS model_name, mv.color, COUNT(*) AS cuttings, SUM(mv.consumed_kg) AS consumed_kg
      FROM roll_movements mv
      LEFT JOIN models m ON m.company_id = mv.company_id AND m.id = mv.model_id
      WHERE ${range}
      GROUP BY mv.model_id, m.name, mv.color
      ORDER BY lower(COALESCE(m.name, mv.model_id)), lower(mv.color)
    `, params);
    const byCutter = await pool.query(`
      SELECT mv.cutter_id, c.name AS cutter_name, COUNT(*) AS cuttings, SUM(mv.consumed_kg) AS consumed_kg
      FROM roll_movements mv
      LEFT JOIN cutters c ON c.company_id = mv.company_id AND c.cutter_id = mv.cutter_id
      WHERE ${range}
      GROUP BY mv.cutter_id, c.name
      ORDER BY lower(COALESCE(c.name, ''))
    `, params);
    const kg = (value) => gramsToKg(kgToGrams(value));
    return {
      from, to,
      byModel: byModel.rows.map((row) => ({ modelId: row.model_id, modelName: row.model_name, color: row.color,
        cuttings: Number(row.cuttings), consumedKg: kg(row.consumed_kg) })),
      byCutter: byCutter.rows.map((row) => ({ cutterId: row.cutter_id, name: row.cutter_name,
        cuttings: Number(row.cuttings), consumedKg: kg(row.consumed_kg) })),
      totalKg: gramsToKg(byModel.rows.reduce((sum, row) => sum + kgToGrams(row.consumed_kg), 0))
    };
  }

  // ---------------- Cutting (scanner) ----------------

  async function scanRoll(companyId, code) {
    const row = await loadRoll(pool, companyId, 'r.roll_code = $2', [normalizeRollCode(code)], false);
    if (!row) throw warehouseError('ROLL_NOT_FOUND', 404);
    return { roll: rollView(row) };
  }

  async function takeRoll(scanner, cutter, code, body) {
    const companyId = scanner.companyId;
    const opId = requireUuid(body?.opId, 'INVALID_OP_ID');
    return inTransaction(pool, async (client) => {
      const row = await lockRollByCode(client, companyId, code);
      if (await priorOp(client, companyId, opId, row.roll_id, 'TAKEN')) return { roll: rollView(row), replay: true };
      if (row.status === 'IN_CUTTING') {
        throw warehouseError('ROLL_ALREADY_IN_CUTTING', 409, { takenBy: row.taken_by_name, takenAt: row.taken_at });
      }
      if (row.status === 'USED_UP') throw warehouseError('ROLL_USED_UP', 409);
      if (row.status === 'VOIDED') throw warehouseError('ROLL_VOIDED', 409);
      const selected = await resolveModel(client, companyId, body?.modelId);
      if (selected.modelId !== row.model_id) {
        throw warehouseError('ROLL_MODEL_MISMATCH', 409, {
          rollModel: { modelId: row.model_id, name: row.model_name },
          selectedModel: selected
        });
      }
      const grams = kgToGrams(row.current_kg);
      await client.query(`
        UPDATE fabric_rolls SET status = 'IN_CUTTING', taken_kg = current_kg, taken_by_cutter = $3, taken_at = NOW(),
               revision = revision + 1, updated_at = NOW()
        WHERE company_id = $1 AND roll_id = $2
      `, [companyId, row.roll_id, cutter.cutterId]);
      await insertMovement(client, {
        companyId, opId, rollId: row.roll_id, kind: 'TAKEN', deltaGrams: -grams, afterGrams: grams,
        modelId: row.model_id, color: row.color, actor: cutterActor(scanner, cutter)
      });
      return { roll: await reloadRoll(client, companyId, row.roll_id), replay: false };
    });
  }

  async function closeCutting(scanner, cutter, code, opId, kind, leftoverGrams) {
    const companyId = scanner.companyId;
    return inTransaction(pool, async (client) => {
      const row = await lockRollByCode(client, companyId, code);
      if (await priorOp(client, companyId, opId, row.roll_id, kind)) return { roll: rollView(row), replay: true };
      if (row.status !== 'IN_CUTTING') throw warehouseError('ROLL_NOT_IN_CUTTING', 409, { status: row.status });
      const takenGrams = kgToGrams(row.taken_kg);
      if (leftoverGrams > takenGrams) {
        throw warehouseError('LEFTOVER_EXCEEDS_TAKEN', 409, { takenKg: gramsToKg(takenGrams) });
      }
      const status = kind === 'RETURNED' ? 'IN_STOCK' : 'USED_UP';
      await client.query(`
        UPDATE fabric_rolls SET status = $3, current_kg = $4, taken_kg = NULL, taken_by_cutter = NULL, taken_at = NULL,
               revision = revision + 1, updated_at = NOW()
        WHERE company_id = $1 AND roll_id = $2
      `, [companyId, row.roll_id, status, gramsToNumeric(leftoverGrams)]);
      await insertMovement(client, {
        companyId, opId, rollId: row.roll_id, kind,
        deltaGrams: leftoverGrams, afterGrams: leftoverGrams, consumedGrams: takenGrams - leftoverGrams,
        modelId: row.model_id, color: row.color, actor: cutterActor(scanner, cutter)
      });
      return {
        roll: await reloadRoll(client, companyId, row.roll_id),
        consumedKg: gramsToKg(takenGrams - leftoverGrams),
        replay: false
      };
    });
  }

  async function returnRoll(scanner, cutter, code, body) {
    const opId = requireUuid(body?.opId, 'INVALID_OP_ID');
    const leftoverGrams = parseGrams(body?.leftoverKg, { code: 'INVALID_LEFTOVER_KG' });
    return closeCutting(scanner, cutter, code, opId, 'RETURNED', leftoverGrams);
  }

  async function finishRoll(scanner, cutter, code, body) {
    const opId = requireUuid(body?.opId, 'INVALID_OP_ID');
    return closeCutting(scanner, cutter, code, opId, 'USED_UP', 0);
  }

  async function listCutterRolls(scanner, cutter) {
    const result = await pool.query(`${ROLL_SELECT} WHERE r.company_id = $1 AND r.status = 'IN_CUTTING' AND r.taken_by_cutter = $2
      ORDER BY r.taken_at DESC`, [scanner.companyId, cutter.cutterId]);
    return result.rows.map(rollView);
  }

  return {
    listModels, listFabricTypes, createFabricType,
    createReceipt, listReceipts,
    registerRoll, adjustRoll, changeRollModel, voidRoll, listRolls, getRollDetails, getStock, getConsumption,
    scanRoll, takeRoll, returnRoll, finishRoll, listCutterRolls
  };
}

module.exports = { createWarehouseService, rollView, BUSINESS_TIME_ZONE };
