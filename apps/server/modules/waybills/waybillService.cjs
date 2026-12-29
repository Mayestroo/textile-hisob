'use strict';

const crypto = require('node:crypto');
const {
  MAX_ITEMS_PER_WAYBILL,
  PRINT_EVENT_TYPES,
  waybillError,
  requireUuid,
  optionalUuid,
  requireEntityId,
  requireText,
  optionalText,
  normalizePackLabel,
  parsePositiveInt,
  parseOptionalNonNegativeDecimal,
  parseIsoDate,
  tashkentTodayIso,
  formatWaybillNo,
  round2,
  computeWaybillHash,
  computeWaybillTotals,
  normalizeAdjustmentDelta,
  normalizeDateString
} = require('./waybillRules.cjs');

const MAX_LIST_LIMIT = 300;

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
      if (attempt === 0 && error?.code === '23505' && (
        error?.constraint === 'uq_waybills_op'
        || error?.constraint === 'uq_finished_goods_adjustments_op'
        || error?.constraint === 'uq_waybill_events_op'
      )) {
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
  throw waybillError('WAYBILL_ACTOR_REQUIRED', 401);
}

async function lockModels(client, companyId, modelIds) {
  const uniqueSorted = [...new Set(modelIds.map(String))].sort();
  for (const modelId of uniqueSorted) {
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtext($1))`,
      [`${companyId}:waybill_model:${modelId}`]
    );
  }
}

async function resolveCanonicalModelsMap(client, companyId, rawModelIds) {
  const unique = [...new Set(rawModelIds.map(String))];
  if (unique.length === 0) return new Map();

  const aliasRes = await client.query(`
    SELECT legacy_model_id, canonical_model_id
    FROM model_id_aliases
    WHERE company_id = $1 AND legacy_model_id = ANY($2::varchar[])
  `, [companyId, unique]);
  const aliasMap = new Map(aliasRes.rows.map((r) => [r.legacy_model_id, r.canonical_model_id]));
  const canonicalIds = [...new Set(unique.map((id) => aliasMap.get(id) || id))];

  const modelRes = await client.query(`
    SELECT id, name
    FROM models
    WHERE company_id = $1 AND id = ANY($2::varchar[])
  `, [companyId, canonicalIds]);
  const modelById = new Map(modelRes.rows.map((r) => [r.id, r]));

  const resolved = new Map();
  for (const rawId of unique) {
    const canonId = aliasMap.get(rawId) || rawId;
    const row = modelById.get(canonId);
    if (!row) throw waybillError('MODEL_NOT_FOUND', 404, { modelId: rawId });
    resolved.set(rawId, { modelId: row.id, name: row.name });
  }
  return resolved;
}

async function computeModelStockTx(client, companyId, modelId) {
  const [prodRes, adjRes, dispRes] = await Promise.all([
    client.query(`
      SELECT COALESCE(SUM(t.qty), 0)::bigint AS qty
      FROM tickets t
      LEFT JOIN model_id_aliases a ON a.company_id = t.company_id AND a.legacy_model_id = t.model_id
      WHERE t.company_id = $1
        AND t.status = 'CONFIRMED'
        AND COALESCE(a.canonical_model_id, t.model_id) = $2
    `, [companyId, modelId]),
    client.query(`
      SELECT COALESCE(SUM(qty_delta), 0)::bigint AS qty
      FROM finished_goods_adjustments
      WHERE company_id = $1 AND model_id = $2
    `, [companyId, modelId]),
    client.query(`
      SELECT COALESCE(SUM(wi.qty), 0)::bigint AS qty
      FROM waybill_items wi
      JOIN waybills w ON w.company_id = wi.company_id AND w.waybill_id = wi.waybill_id
      WHERE wi.company_id = $1
        AND wi.model_id = $2
        AND w.status = 'ISSUED'
    `, [companyId, modelId])
  ]);
  const producedQty = Number(prodRes.rows[0]?.qty || 0);
  const adjustmentNetQty = Number(adjRes.rows[0]?.qty || 0);
  const dispatchedQty = Number(dispRes.rows[0]?.qty || 0);
  return {
    producedQty,
    adjustmentNetQty,
    dispatchedQty,
    remainingQty: producedQty + adjustmentNetQty - dispatchedQty
  };
}

function mapRecipient(row) {
  return {
    recipientId: row.recipient_id,
    name: row.name,
    phone: row.phone || null,
    receiverPerson: row.receiver_person || null,
    vehicleNumber: row.vehicle_number || null,
    address: row.address || null,
    note: row.note || null,
    isActive: Boolean(row.is_active),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapWaybillHeader(row) {
  return {
    waybillId: row.waybill_id,
    opId: row.op_id,
    waybillNo: row.waybill_no,
    seqYear: Number(row.seq_year),
    seqNumber: Number(row.seq_number),
    dispatchDate: normalizeDateString(row.dispatch_date),
    status: row.status,
    senderCompany: row.sender_company,
    recipientId: row.recipient_id || null,
    recipientName: row.recipient_name,
    recipientPhone: row.recipient_phone || null,
    senderPerson: row.sender_person,
    receiverPerson: row.receiver_person,
    vehicleNumber: row.vehicle_number,
    driverName: row.driver_name || null,
    note: row.note || null,
    showPrices: Boolean(row.show_prices),
    currency: row.currency || 'UZS',
    itemCount: Number(row.item_count),
    totalQty: Number(row.total_qty),
    totalPacks: row.total_packs === null || row.total_packs === undefined ? null : Number(row.total_packs),
    totalAmount: row.total_amount === null || row.total_amount === undefined ? null : round2(row.total_amount),
    payloadSha256: row.payload_sha256,
    printStatus: row.print_status,
    printCount: Number(row.print_count || 0),
    firstPrintedAt: row.first_printed_at || null,
    lastPrintedAt: row.last_printed_at || null,
    voidReason: row.void_reason || null,
    voidedAt: row.voided_at || null,
    voidedByType: row.voided_by_type || null,
    voidedById: row.voided_by_id || null,
    createdByType: row.created_by_type,
    createdById: row.created_by_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapWaybillItem(row) {
  return {
    itemId: row.item_id,
    waybillId: row.waybill_id,
    lineNo: Number(row.line_no),
    modelId: row.model_id,
    modelName: row.model_name_snapshot,
    partyRecordId: row.party_record_id || null,
    partyNumber: row.party_number_snapshot || null,
    color: row.color_snapshot || null,
    size: row.size_snapshot || null,
    qty: Number(row.qty),
    packCount: row.pack_count === null || row.pack_count === undefined ? null : Number(row.pack_count),
    packLabel: row.pack_label || null,
    unitPrice: row.unit_price === null || row.unit_price === undefined ? null : round2(row.unit_price),
    lineTotal: row.line_total === null || row.line_total === undefined ? null : round2(row.line_total),
    note: row.note || null,
    createdAt: row.created_at
  };
}

function mapWaybillEvent(row) {
  return {
    eventId: row.event_id,
    waybillId: row.waybill_id,
    eventType: row.event_type,
    copyNumber: row.copy_number === null || row.copy_number === undefined ? null : Number(row.copy_number),
    note: row.note || null,
    meta: row.meta_json || {},
    actorType: row.actor_type,
    actorId: row.actor_id,
    createdAt: row.created_at
  };
}

function mapAdjustment(row) {
  return {
    adjustmentId: row.adjustment_id,
    opId: row.op_id,
    modelId: row.model_id,
    modelName: row.model_name_snapshot,
    kind: row.kind,
    qtyDelta: Number(row.qty_delta),
    effectiveDate: normalizeDateString(row.effective_date),
    partyNumber: row.party_number || null,
    color: row.color || null,
    size: row.size || null,
    reason: row.reason,
    actorType: row.actor_type,
    actorId: row.actor_id,
    createdAt: row.created_at
  };
}

async function fetchFullWaybill(client, companyId, waybillId) {
  const [headerRes, itemsRes, eventsRes] = await Promise.all([
    client.query(`SELECT * FROM waybills WHERE company_id = $1 AND waybill_id = $2`, [companyId, waybillId]),
    client.query(`
      SELECT * FROM waybill_items
      WHERE company_id = $1 AND waybill_id = $2
      ORDER BY line_no ASC
    `, [companyId, waybillId]),
    client.query(`
      SELECT * FROM waybill_events
      WHERE company_id = $1 AND waybill_id = $2
      ORDER BY created_at ASC, event_id ASC
    `, [companyId, waybillId])
  ]);
  const header = headerRes.rows[0];
  if (!header) return null;
  return {
    ...mapWaybillHeader(header),
    items: itemsRes.rows.map(mapWaybillItem),
    events: eventsRes.rows.map(mapWaybillEvent)
  };
}

function createWaybillService(pool) {
  async function getNextWaybillNoPreview(companyId, dispatchDate) {
    const year = Number((dispatchDate || tashkentTodayIso()).slice(0, 4));
    const res = await pool.query(`
      SELECT last_number FROM company_waybill_sequences
      WHERE company_id = $1 AND seq_year = $2
    `, [companyId, year]);
    const next = Number(res.rows[0]?.last_number || 0) + 1;
    return formatWaybillNo(year, next);
  }

  /**
   * Cumulative ALL-TIME finished goods balance across all canonical models,
   * plus monthly/yearly statistics and period-scoped inflow/outflow metrics.
   */
  async function getBalance(companyId, filters = {}) {
    const today = tashkentTodayIso();
    const hasYearParam = filters.year !== undefined && filters.year !== null && String(filters.year).trim() !== '';
    const statYear = hasYearParam ? Number.parseInt(filters.year, 10) : null;
    const yearFilter = Number.isInteger(statYear) && statYear >= 2000 && statYear <= 2200 ? statYear : null;
    const fromDate = filters.fromDate ? parseIsoDate(filters.fromDate, 'INVALID_DATE_RANGE') : `${today.slice(0, 7)}-01`;
    const toDate = filters.toDate ? parseIsoDate(filters.toDate, 'INVALID_DATE_RANGE') : today;
    if (fromDate > toDate) throw waybillError('INVALID_DATE_RANGE', 400);

    const [
      modelsRes,
      producedRes,
      cutRes,
      adjustRes,
      dispatchedRes,
      periodProdRes,
      periodDispRes,
      periodAdjRes,
      monthlyProdRes,
      monthlyDispRes,
      monthlyAdjRes,
      nextWaybillNo
    ] = await Promise.all([
      pool.query(`
        SELECT m.id, m.name, m.color
        FROM models m
        WHERE m.company_id = $1
          AND NOT EXISTS (
            SELECT 1 FROM model_id_aliases a
            WHERE a.company_id = m.company_id AND a.legacy_model_id = m.id
          )
        ORDER BY lower(m.name), m.id
      `, [companyId]),
      pool.query(`
        SELECT COALESCE(a.canonical_model_id, t.model_id) AS model_id,
               COALESCE(SUM(t.qty), 0)::bigint AS produced_qty,
               COUNT(*)::int AS ticket_count,
               MAX((t.submitted_at AT TIME ZONE 'Asia/Tashkent')::date) AS last_produced_date
        FROM tickets t
        LEFT JOIN model_id_aliases a ON a.company_id = t.company_id AND a.legacy_model_id = t.model_id
        WHERE t.company_id = $1 AND t.status = 'CONFIRMED'
        GROUP BY COALESCE(a.canonical_model_id, t.model_id)
      `, [companyId]),
      pool.query(`
        SELECT COALESCE(a.canonical_model_id, p.model_id) AS model_id,
               COALESCE(SUM(COALESCE(p.total_ish_soni, p.ish_soni, 0)), 0)::bigint AS cut_qty,
               COUNT(*)::int AS party_count
        FROM parties p
        LEFT JOIN model_id_aliases a ON a.company_id = p.company_id AND a.legacy_model_id = p.model_id
        WHERE p.company_id = $1
          AND COALESCE(p.is_reusable, FALSE) = FALSE
        GROUP BY COALESCE(a.canonical_model_id, p.model_id)
      `, [companyId]),
      pool.query(`
        SELECT model_id,
               COALESCE(SUM(CASE WHEN kind = 'OPENING_BALANCE' THEN qty_delta ELSE 0 END), 0)::bigint AS opening_qty,
               COALESCE(SUM(CASE WHEN kind = 'RETURN' THEN qty_delta ELSE 0 END), 0)::bigint AS return_qty,
               COALESCE(SUM(CASE WHEN kind = 'DEFECT_WRITEOFF' THEN -qty_delta ELSE 0 END), 0)::bigint AS defect_qty,
               COALESCE(SUM(CASE WHEN kind = 'ADJUST' THEN qty_delta ELSE 0 END), 0)::bigint AS manual_adjust_qty,
               COALESCE(SUM(qty_delta), 0)::bigint AS net_qty
        FROM finished_goods_adjustments
        WHERE company_id = $1
        GROUP BY model_id
      `, [companyId]),
      pool.query(`
        SELECT wi.model_id,
               COALESCE(SUM(wi.qty), 0)::bigint AS dispatched_qty,
               COUNT(DISTINCT w.waybill_id)::int AS waybill_count,
               MAX(w.dispatch_date) AS last_dispatch_date
        FROM waybill_items wi
        JOIN waybills w ON w.company_id = wi.company_id AND w.waybill_id = wi.waybill_id
        WHERE wi.company_id = $1 AND w.status = 'ISSUED'
        GROUP BY wi.model_id
      `, [companyId]),
      pool.query(`
        SELECT COALESCE(a.canonical_model_id, t.model_id) AS model_id,
               COALESCE(SUM(t.qty), 0)::bigint AS qty
        FROM tickets t
        LEFT JOIN model_id_aliases a ON a.company_id = t.company_id AND a.legacy_model_id = t.model_id
        WHERE t.company_id = $1
          AND t.status = 'CONFIRMED'
          AND (t.submitted_at AT TIME ZONE 'Asia/Tashkent')::date BETWEEN $2::date AND $3::date
        GROUP BY COALESCE(a.canonical_model_id, t.model_id)
      `, [companyId, fromDate, toDate]),
      pool.query(`
        SELECT wi.model_id,
               COALESCE(SUM(wi.qty), 0)::bigint AS qty
        FROM waybill_items wi
        JOIN waybills w ON w.company_id = wi.company_id AND w.waybill_id = wi.waybill_id
        WHERE wi.company_id = $1
          AND w.status = 'ISSUED'
          AND w.dispatch_date BETWEEN $2::date AND $3::date
        GROUP BY wi.model_id
      `, [companyId, fromDate, toDate]),
      pool.query(`
        SELECT model_id, COALESCE(SUM(qty_delta), 0)::bigint AS qty
        FROM finished_goods_adjustments
        WHERE company_id = $1
          AND effective_date BETWEEN $2::date AND $3::date
        GROUP BY model_id
      `, [companyId, fromDate, toDate]),
      pool.query(`
        SELECT to_char((t.submitted_at AT TIME ZONE 'Asia/Tashkent')::date, 'YYYY-MM') AS ym,
               COALESCE(SUM(t.qty), 0)::bigint AS qty
        FROM tickets t
        WHERE t.company_id = $1 AND t.status = 'CONFIRMED'
        GROUP BY ym
      `, [companyId]),
      pool.query(`
        SELECT to_char(w.dispatch_date, 'YYYY-MM') AS ym,
               COALESCE(SUM(wi.qty), 0)::bigint AS qty,
               COUNT(DISTINCT w.waybill_id)::int AS waybill_count
        FROM waybill_items wi
        JOIN waybills w ON w.company_id = wi.company_id AND w.waybill_id = wi.waybill_id
        WHERE wi.company_id = $1 AND w.status = 'ISSUED'
        GROUP BY ym
      `, [companyId]),
      pool.query(`
        SELECT to_char(effective_date, 'YYYY-MM') AS ym,
               COALESCE(SUM(qty_delta), 0)::bigint AS qty
        FROM finished_goods_adjustments
        WHERE company_id = $1
        GROUP BY ym
      `, [companyId]),
      getNextWaybillNoPreview(companyId, today)
    ]);

    const producedMap = new Map(producedRes.rows.map((r) => [r.model_id, r]));
    const cutMap = new Map(cutRes.rows.map((r) => [r.model_id, r]));
    const adjustMap = new Map(adjustRes.rows.map((r) => [r.model_id, r]));
    const dispatchedMap = new Map(dispatchedRes.rows.map((r) => [r.model_id, r]));
    const periodProdMap = new Map(periodProdRes.rows.map((r) => [r.model_id, Number(r.qty || 0)]));
    const periodDispMap = new Map(periodDispRes.rows.map((r) => [r.model_id, Number(r.qty || 0)]));
    const periodAdjMap = new Map(periodAdjRes.rows.map((r) => [r.model_id, Number(r.qty || 0)]));

    const models = modelsRes.rows.map((m) => {
      const prod = producedMap.get(m.id);
      const cut = cutMap.get(m.id);
      const adj = adjustMap.get(m.id);
      const disp = dispatchedMap.get(m.id);

      const producedQty = Number(prod?.produced_qty || 0);
      const cutQty = Number(cut?.cut_qty || 0);
      const openingQty = Number(adj?.opening_qty || 0);
      const returnQty = Number(adj?.return_qty || 0);
      const defectQty = Number(adj?.defect_qty || 0);
      const manualAdjustQty = Number(adj?.manual_adjust_qty || 0);
      const adjustmentNetQty = Number(adj?.net_qty || 0);
      const dispatchedQty = Number(disp?.dispatched_qty || 0);
      const remainingQty = producedQty + adjustmentNetQty - dispatchedQty;

      return {
        modelId: m.id,
        name: m.name,
        defaultColor: m.color || null,
        cutQty,
        partyCount: Number(cut?.party_count || 0),
        producedQty,
        ticketCount: Number(prod?.ticket_count || 0),
        lastProducedDate: normalizeDateString(prod?.last_produced_date),
        openingQty,
        returnQty,
        defectQty,
        manualAdjustQty,
        adjustmentNetQty,
        dispatchedQty,
        waybillCount: Number(disp?.waybill_count || 0),
        lastDispatchDate: normalizeDateString(disp?.last_dispatch_date),
        remainingQty,
        periodProducedQty: periodProdMap.get(m.id) || 0,
        periodDispatchedQty: periodDispMap.get(m.id) || 0,
        periodAdjustQty: periodAdjMap.get(m.id) || 0
      };
    });

    const summary = models.reduce((acc, row) => {
      acc.modelCount += 1;
      if (row.remainingQty > 0) acc.inStockModelCount += 1;
      if (row.remainingQty < 0) acc.negativeModelCount += 1;
      acc.totalCutQty += row.cutQty;
      acc.totalProducedQty += row.producedQty;
      acc.totalOpeningQty += row.openingQty;
      acc.totalReturnQty += row.returnQty;
      acc.totalDefectQty += row.defectQty;
      acc.totalAdjustmentNetQty += row.adjustmentNetQty;
      acc.totalDispatchedQty += row.dispatchedQty;
      acc.totalRemainingQty += row.remainingQty;
      acc.periodProducedQty += row.periodProducedQty;
      acc.periodDispatchedQty += row.periodDispatchedQty;
      acc.periodAdjustQty += row.periodAdjustQty;
      return acc;
    }, {
      modelCount: 0,
      inStockModelCount: 0,
      negativeModelCount: 0,
      totalCutQty: 0,
      totalProducedQty: 0,
      totalOpeningQty: 0,
      totalReturnQty: 0,
      totalDefectQty: 0,
      totalAdjustmentNetQty: 0,
      totalDispatchedQty: 0,
      totalRemainingQty: 0,
      periodProducedQty: 0,
      periodDispatchedQty: 0,
      periodAdjustQty: 0
    });

    // Monthly & Yearly rollups (all history)
    const monthBuckets = new Map();
    const touchMonth = (ym) => {
      if (!ym || ym.length !== 7) return null;
      if (!monthBuckets.has(ym)) {
        monthBuckets.set(ym, {
          month: ym,
          year: Number(ym.slice(0, 4)),
          monthNum: Number(ym.slice(5, 7)),
          producedQty: 0,
          dispatchedQty: 0,
          adjustNetQty: 0,
          waybillCount: 0
        });
      }
      return monthBuckets.get(ym);
    };
    for (const r of monthlyProdRes.rows) {
      const b = touchMonth(r.ym);
      if (b) b.producedQty += Number(r.qty || 0);
    }
    for (const r of monthlyDispRes.rows) {
      const b = touchMonth(r.ym);
      if (b) {
        b.dispatchedQty += Number(r.qty || 0);
        b.waybillCount += Number(r.waybill_count || 0);
      }
    }
    for (const r of monthlyAdjRes.rows) {
      const b = touchMonth(r.ym);
      if (b) b.adjustNetQty += Number(r.qty || 0);
    }

    const monthlyStatsAll = [...monthBuckets.values()]
      .sort((a, b) => a.month.localeCompare(b.month))
      .map((row) => ({ ...row, netChange: row.producedQty + row.adjustNetQty - row.dispatchedQty }));

    let running = 0;
    const monthlyWithBalance = monthlyStatsAll.map((row) => {
      running += row.netChange;
      return { ...row, closingBalance: running };
    });

    const yearBuckets = new Map();
    for (const row of monthlyWithBalance) {
      const existing = yearBuckets.get(row.year) || {
        year: row.year,
        producedQty: 0,
        dispatchedQty: 0,
        adjustNetQty: 0,
        waybillCount: 0,
        netChange: 0,
        closingBalance: 0
      };
      existing.producedQty += row.producedQty;
      existing.dispatchedQty += row.dispatchedQty;
      existing.adjustNetQty += row.adjustNetQty;
      existing.waybillCount += row.waybillCount;
      existing.netChange += row.netChange;
      existing.closingBalance = row.closingBalance;
      yearBuckets.set(row.year, existing);
    }

    const availableYears = [...yearBuckets.keys()].sort((a, b) => b - a);
    const monthlyStats = yearFilter
      ? monthlyWithBalance.filter((r) => r.year === yearFilter).reverse()
      : [...monthlyWithBalance].reverse();
    const yearlyStats = [...yearBuckets.values()].sort((a, b) => b.year - a.year);

    return {
      today,
      nextWaybillNo,
      periodRange: { fromDate, toDate },
      selectedYear: yearFilter,
      availableYears,
      summary,
      models,
      monthlyStats,
      yearlyStats
    };
  }

  /**
   * Returns party/color/size details for a single model (for the hybrid waybill form).
   */
  async function getModelDetails(companyId, rawModelId) {
    const modelIdInput = requireEntityId(rawModelId, 'INVALID_MODEL_ID');
    const client = await pool.connect();
    try {
      const resolvedMap = await resolveCanonicalModelsMap(client, companyId, [modelIdInput]);
      const model = resolvedMap.get(modelIdInput);
      const [
        stock,
        partiesRes,
        partySizesRes,
        partyDispatchedSizesRes,
        sizesRes,
        modelDispatchedSizesRes
      ] = await Promise.all([
        computeModelStockTx(client, companyId, model.modelId),
        client.query(`
          WITH ticket_by_party AS (
            SELECT t.party_record_id,
                   SUM(t.qty)::bigint AS produced_qty
            FROM tickets t
            LEFT JOIN model_id_aliases a ON a.company_id = t.company_id AND a.legacy_model_id = t.model_id
            WHERE t.company_id = $1
              AND t.status = 'CONFIRMED'
              AND t.party_record_id IS NOT NULL
              AND COALESCE(a.canonical_model_id, t.model_id) = $2
            GROUP BY t.party_record_id
          ),
          dispatched_by_party AS (
            SELECT wi.party_record_id,
                   SUM(wi.qty)::bigint AS dispatched_qty
            FROM waybill_items wi
            JOIN waybills w ON w.company_id = wi.company_id AND w.waybill_id = wi.waybill_id
            WHERE wi.company_id = $1
              AND wi.model_id = $2
              AND wi.party_record_id IS NOT NULL
              AND w.status = 'ISSUED'
            GROUP BY wi.party_record_id
          )
          SELECT p.id AS party_record_id,
                 COALESCE(NULLIF(p.physical_party_number, ''), p.party_number) AS party_number,
                 p.color,
                 p.sizes_json,
                 p.size_order_json,
                 COALESCE(p.total_ish_soni, p.ish_soni, 0)::bigint AS cut_qty,
                 COALESCE(tp.produced_qty, 0)::bigint AS produced_qty,
                 COALESCE(dp.dispatched_qty, 0)::bigint AS dispatched_qty,
                 p.printed_at
          FROM parties p
          LEFT JOIN model_id_aliases a ON a.company_id = p.company_id AND a.legacy_model_id = p.model_id
          LEFT JOIN ticket_by_party tp ON tp.party_record_id = p.id
          LEFT JOIN dispatched_by_party dp ON dp.party_record_id = p.id
          WHERE p.company_id = $1
            AND COALESCE(a.canonical_model_id, p.model_id) = $2
            AND COALESCE(p.is_reusable, FALSE) = FALSE
          ORDER BY p.printed_at DESC NULLS LAST, p.created_at DESC
          LIMIT 100
        `, [companyId, model.modelId]),
        client.query(`
          SELECT t.party_record_id,
                 COALESCE(NULLIF(btrim(t.size), ''), '—') AS size,
                 SUM(t.qty)::bigint AS produced_qty
          FROM tickets t
          LEFT JOIN model_id_aliases a ON a.company_id = t.company_id AND a.legacy_model_id = t.model_id
          WHERE t.company_id = $1
            AND t.status = 'CONFIRMED'
            AND t.party_record_id IS NOT NULL
            AND COALESCE(a.canonical_model_id, t.model_id) = $2
          GROUP BY t.party_record_id, COALESCE(NULLIF(btrim(t.size), ''), '—')
        `, [companyId, model.modelId]),
        client.query(`
          SELECT wi.party_record_id,
                 COALESCE(NULLIF(btrim(wi.size_snapshot), ''), '—') AS size,
                 SUM(wi.qty)::bigint AS dispatched_qty
          FROM waybill_items wi
          JOIN waybills w ON w.company_id = wi.company_id AND w.waybill_id = wi.waybill_id
          WHERE wi.company_id = $1
            AND wi.model_id = $2
            AND wi.party_record_id IS NOT NULL
            AND w.status = 'ISSUED'
          GROUP BY wi.party_record_id, COALESCE(NULLIF(btrim(wi.size_snapshot), ''), '—')
        `, [companyId, model.modelId]),
        client.query(`
          SELECT COALESCE(NULLIF(btrim(t.size), ''), '—') AS size,
                 SUM(t.qty)::bigint AS qty
          FROM tickets t
          LEFT JOIN model_id_aliases a ON a.company_id = t.company_id AND a.legacy_model_id = t.model_id
          WHERE t.company_id = $1
            AND t.status = 'CONFIRMED'
            AND COALESCE(a.canonical_model_id, t.model_id) = $2
          GROUP BY COALESCE(NULLIF(btrim(t.size), ''), '—')
          ORDER BY size ASC
        `, [companyId, model.modelId]),
        client.query(`
          SELECT COALESCE(NULLIF(btrim(wi.size_snapshot), ''), '—') AS size,
                 SUM(wi.qty)::bigint AS dispatched_qty
          FROM waybill_items wi
          JOIN waybills w ON w.company_id = wi.company_id AND w.waybill_id = wi.waybill_id
          WHERE wi.company_id = $1
            AND wi.model_id = $2
            AND w.status = 'ISSUED'
          GROUP BY COALESCE(NULLIF(btrim(wi.size_snapshot), ''), '—')
        `, [companyId, model.modelId])
      ]);

      // Group per-party ticket and dispatched quantities by size
      const partyProducedBySize = new Map();
      for (const row of partySizesRes.rows || []) {
        const pid = row.party_record_id;
        if (!pid) continue;
        const map = partyProducedBySize.get(pid) || new Map();
        map.set(row.size, Number(row.produced_qty || 0));
        partyProducedBySize.set(pid, map);
      }
      const partyDispatchedBySize = new Map();
      for (const row of partyDispatchedSizesRes.rows || []) {
        const pid = row.party_record_id;
        if (!pid) continue;
        const map = partyDispatchedBySize.get(pid) || new Map();
        map.set(row.size, Number(row.dispatched_qty || 0));
        partyDispatchedBySize.set(pid, map);
      }

      const modelDispatchedBySize = new Map();
      for (const row of modelDispatchedSizesRes.rows || []) {
        modelDispatchedBySize.set(row.size, Number(row.dispatched_qty || 0));
      }

      const sortSizes = (names, orderArr) => {
        const rank = new Map();
        if (Array.isArray(orderArr)) {
          orderArr.forEach((s, idx) => {
            const key = String(s || '').trim();
            if (key && !rank.has(key)) rank.set(key, idx);
          });
        }
        return [...names].sort((a, b) => {
          if (a === '—' && b !== '—') return 1;
          if (b === '—' && a !== '—') return -1;
          const ra = rank.has(a) ? rank.get(a) : Number.MAX_SAFE_INTEGER;
          const rb = rank.has(b) ? rank.get(b) : Number.MAX_SAFE_INTEGER;
          if (ra !== rb) return ra - rb;
          return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
        });
      };

      const parties = partiesRes.rows.map((r) => {
        const producedQty = Number(r.produced_qty || 0);
        const dispatchedQty = Number(r.dispatched_qty || 0);
        const prodMap = partyProducedBySize.get(r.party_record_id) || new Map();
        const dispMap = partyDispatchedBySize.get(r.party_record_id) || new Map();
        const cutSizesObj = (r.sizes_json && typeof r.sizes_json === 'object' && !Array.isArray(r.sizes_json))
          ? r.sizes_json
          : {};
        const sizeNames = new Set([
          ...prodMap.keys(),
          ...dispMap.keys(),
          ...Object.keys(cutSizesObj).map((k) => String(k || '').trim()).filter((k) => {
            const rawCount = Number.parseInt(String(cutSizesObj[k] || 0), 10);
            return Boolean(k) && Number.isFinite(rawCount) && rawCount > 0;
          })
        ]);
        const sizes = sortSizes(sizeNames, r.size_order_json).map((sizeName) => {
          const pQty = prodMap.get(sizeName) || 0;
          const dQty = dispMap.get(sizeName) || 0;
          const rawCut = Object.prototype.hasOwnProperty.call(cutSizesObj, sizeName)
            ? Number.parseInt(String(cutSizesObj[sizeName] || 0), 10)
            : null;
          return {
            size: sizeName,
            producedQty: pQty,
            dispatchedQty: dQty,
            remainingQty: Math.max(0, pQty - dQty),
            cutPattaCount: rawCut !== null && Number.isFinite(rawCut) && rawCut > 0 ? rawCut : null
          };
        });

        return {
          partyRecordId: r.party_record_id,
          partyNumber: r.party_number || null,
          color: r.color || null,
          cutQty: Number(r.cut_qty || 0),
          producedQty,
          dispatchedQty,
          remainingQty: Math.max(0, producedQty - dispatchedQty),
          printedAt: r.printed_at || null,
          sizes
        };
      });

      const modelSizeNames = new Set([
        ...(sizesRes.rows || []).map((r) => r.size),
        ...modelDispatchedBySize.keys()
      ]);
      const modelProdBySize = new Map((sizesRes.rows || []).map((r) => [r.size, Number(r.qty || 0)]));
      const sizes = sortSizes(modelSizeNames, null).map((sizeName) => {
        const producedQty = modelProdBySize.get(sizeName) || 0;
        const dispatchedQty = modelDispatchedBySize.get(sizeName) || 0;
        return {
          size: sizeName,
          producedQty,
          dispatchedQty,
          remainingQty: Math.max(0, producedQty - dispatchedQty)
        };
      });

      return {
        model: {
          modelId: model.modelId,
          name: model.name,
          ...stock
        },
        parties,
        sizes
      };
    } finally {
      client.release();
    }
  }

  /**
   * Chronological drill-down ledger for one model:
   * tickets (+), adjustments (+/-), waybills (-), and voided waybills (audit info).
   */
  async function getModelLedger(companyId, rawModelId) {
    const modelIdInput = requireEntityId(rawModelId, 'INVALID_MODEL_ID');
    const client = await pool.connect();
    try {
      const resolvedMap = await resolveCanonicalModelsMap(client, companyId, [modelIdInput]);
      const model = resolvedMap.get(modelIdInput);

      const [stock, ticketsRes, adjRes, dispRes] = await Promise.all([
        computeModelStockTx(client, companyId, model.modelId),
        client.query(`
          SELECT (t.submitted_at AT TIME ZONE 'Asia/Tashkent')::date AS move_date,
                 COALESCE(NULLIF(btrim(t.party_number), ''), '—') AS party_number,
                 COALESCE(NULLIF(btrim(t.color), ''), '') AS color,
                 SUM(t.qty)::bigint AS qty,
                 COUNT(*)::int AS patta_count,
                 MAX(t.submitted_at) AS ts
          FROM tickets t
          LEFT JOIN model_id_aliases a ON a.company_id = t.company_id AND a.legacy_model_id = t.model_id
          WHERE t.company_id = $1
            AND t.status = 'CONFIRMED'
            AND COALESCE(a.canonical_model_id, t.model_id) = $2
          GROUP BY move_date, party_number, color
          ORDER BY move_date ASC, ts ASC
        `, [companyId, model.modelId]),
        client.query(`
          SELECT * FROM finished_goods_adjustments
          WHERE company_id = $1 AND model_id = $2
          ORDER BY effective_date ASC, created_at ASC
        `, [companyId, model.modelId]),
        client.query(`
          SELECT wi.item_id, wi.qty, wi.party_number_snapshot, wi.color_snapshot, wi.size_snapshot,
                 wi.pack_count, wi.note AS item_note,
                 w.waybill_id, w.waybill_no, w.dispatch_date, w.status, w.recipient_name,
                 w.vehicle_number, w.void_reason, w.voided_at, w.created_at
          FROM waybill_items wi
          JOIN waybills w ON w.company_id = wi.company_id AND w.waybill_id = wi.waybill_id
          WHERE wi.company_id = $1 AND wi.model_id = $2
          ORDER BY w.dispatch_date ASC, w.created_at ASC, wi.line_no ASC
        `, [companyId, model.modelId])
      ]);

      const entries = [];
      for (const r of ticketsRes.rows) {
        entries.push({
          entryId: `ticket-${normalizeDateString(r.move_date)}-${r.party_number}-${r.color}`,
          date: normalizeDateString(r.move_date),
          timestamp: r.ts,
          source: 'PRODUCTION',
          kind: 'PRODUCED',
          qtyDelta: Number(r.qty),
          reference: `Partiya #${r.party_number}`,
          detail: `${r.patta_count} ta patta${r.color ? ` · ${r.color}` : ''}`,
          waybillId: null,
          isVoided: false
        });
      }
      for (const r of adjRes.rows) {
        entries.push({
          entryId: `adj-${r.adjustment_id}`,
          date: normalizeDateString(r.effective_date),
          timestamp: r.created_at,
          source: 'ADJUSTMENT',
          kind: r.kind,
          qtyDelta: Number(r.qty_delta),
          reference: r.kind,
          detail: [
            r.reason,
            r.party_number ? `Partiya #${r.party_number}` : '',
            r.color || '',
            r.size || ''
          ].filter(Boolean).join(' · '),
          waybillId: null,
          isVoided: false
        });
      }
      for (const r of dispRes.rows) {
        const isVoided = r.status === 'VOIDED';
        entries.push({
          entryId: `wb-${r.item_id}`,
          date: normalizeDateString(r.dispatch_date),
          timestamp: r.created_at,
          source: 'WAYBILL',
          kind: isVoided ? 'WAYBILL_VOIDED' : 'DISPATCHED',
          qtyDelta: isVoided ? 0 : -Number(r.qty),
          originalQty: Number(r.qty),
          reference: r.waybill_no,
          detail: [
            r.recipient_name,
            r.vehicle_number,
            r.party_number_snapshot ? `Partiya #${r.party_number_snapshot}` : '',
            r.color_snapshot || '',
            r.size_snapshot || '',
            isVoided && r.void_reason ? `Bekor qilingan: ${r.void_reason}` : ''
          ].filter(Boolean).join(' · '),
          waybillId: r.waybill_id,
          isVoided
        });
      }

      entries.sort((a, b) => {
        if (a.date !== b.date) return a.date.localeCompare(b.date);
        const ta = new Date(a.timestamp).getTime() || 0;
        const tb = new Date(b.timestamp).getTime() || 0;
        return ta - tb;
      });

      let balance = 0;
      const ledger = entries.map((e) => {
        balance += e.qtyDelta;
        return { ...e, balanceAfter: balance };
      }).reverse();

      return {
        model: { modelId: model.modelId, name: model.name, ...stock },
        ledger,
        adjustments: adjRes.rows.map(mapAdjustment).reverse()
      };
    } finally {
      client.release();
    }
  }

  /**
   * Append-only adjustment for opening balance, returns, defect write-offs, or manual correction.
   */
  async function recordAdjustment(companyId, actorInfo, body = {}) {
    const actor = normalizeActor(actorInfo);
    const opId = requireUuid(body.opId, 'INVALID_OP_ID');
    const rawModelId = requireEntityId(body.modelId, 'INVALID_MODEL_ID');
    const kind = String(body.kind || '').trim().toUpperCase();
    const qtyDelta = normalizeAdjustmentDelta(kind, body.qty);
    const effectiveDate = body.effectiveDate
      ? parseIsoDate(body.effectiveDate, 'INVALID_DATE')
      : tashkentTodayIso();
    const partyNumber = optionalText(body.partyNumber, 'INVALID_PARTY_NUMBER', 64);
    const color = optionalText(body.color, 'INVALID_COLOR', 64);
    const size = optionalText(body.size, 'INVALID_SIZE', 64);
    const reason = requireText(body.reason, 'REASON_REQUIRED', 500);

    return inTransaction(pool, async (client) => {
      const priorRes = await client.query(
        `SELECT * FROM finished_goods_adjustments WHERE company_id = $1 AND op_id = $2`,
        [companyId, opId]
      );
      if (priorRes.rows[0]) {
        const prior = priorRes.rows[0];
        if (prior.kind !== kind || Number(prior.qty_delta) !== qtyDelta) {
          throw waybillError('OP_ID_CONFLICT', 409);
        }
        const stock = await computeModelStockTx(client, companyId, prior.model_id);
        return { replay: true, adjustment: mapAdjustment(prior), stock };
      }

      const resolvedMap = await resolveCanonicalModelsMap(client, companyId, [rawModelId]);
      const model = resolvedMap.get(rawModelId);

      await lockModels(client, companyId, [model.modelId]);
      const stockBefore = await computeModelStockTx(client, companyId, model.modelId);
      if (stockBefore.remainingQty + qtyDelta < 0) {
        throw waybillError('INSUFFICIENT_FINISHED_GOODS', 409, {
          modelId: model.modelId,
          modelName: model.name,
          availableQty: stockBefore.remainingQty,
          requestedDelta: qtyDelta
        });
      }

      const adjustmentId = crypto.randomUUID();
      const inserted = await client.query(`
        INSERT INTO finished_goods_adjustments (
          company_id, adjustment_id, op_id, model_id, model_name_snapshot,
          kind, qty_delta, effective_date, party_number, color, size, reason,
          actor_type, actor_id
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
        RETURNING *
      `, [
        companyId, adjustmentId, opId, model.modelId, model.name,
        kind, qtyDelta, effectiveDate, partyNumber, color, size, reason,
        actor.type, actor.id
      ]);

      return {
        replay: false,
        adjustment: mapAdjustment(inserted.rows[0]),
        stock: {
          ...stockBefore,
          adjustmentNetQty: stockBefore.adjustmentNetQty + qtyDelta,
          remainingQty: stockBefore.remainingQty + qtyDelta
        }
      };
    });
  }

  /**
   * Create and atomically issue a waybill (strict stock lock, sequential numbering, SHA-256 snapshot).
   */
  async function createWaybill(companyId, actorInfo, body = {}) {
    const actor = normalizeActor(actorInfo);
    const opId = requireUuid(body.opId, 'INVALID_OP_ID');
    const dispatchDate = body.dispatchDate
      ? parseIsoDate(body.dispatchDate, 'INVALID_DATE')
      : tashkentTodayIso();
    const seqYear = Number(dispatchDate.slice(0, 4));

    const senderCompany = requireText(body.senderCompany, 'SENDER_COMPANY_REQUIRED', 200);
    const recipientId = optionalUuid(body.recipientId, 'INVALID_RECIPIENT_ID');
    const recipientName = requireText(body.recipientName, 'RECIPIENT_NAME_REQUIRED', 200);
    const recipientPhone = optionalText(body.recipientPhone, 'INVALID_PHONE', 64);
    const senderPerson = requireText(body.senderPerson, 'SENDER_PERSON_REQUIRED', 160);
    const receiverPerson = requireText(body.receiverPerson, 'RECEIVER_PERSON_REQUIRED', 160);
    const vehicleNumber = requireText(body.vehicleNumber, 'VEHICLE_NUMBER_REQUIRED', 64);
    const driverName = optionalText(body.driverName, 'INVALID_DRIVER_NAME', 160);
    const note = optionalText(body.note, 'INVALID_NOTE', 1000);
    const showPrices = Boolean(body.showPrices);
    const currency = optionalText(body.currency, 'INVALID_CURRENCY', 12) || 'UZS';

    if (!Array.isArray(body.items) || body.items.length === 0) {
      throw waybillError('ITEMS_REQUIRED', 400);
    }
    if (body.items.length > MAX_ITEMS_PER_WAYBILL) {
      throw waybillError('TOO_MANY_ITEMS', 400);
    }

    const parsedItems = body.items.map((raw) => {
      const packLabel = normalizePackLabel(raw?.packLabel);
      return {
        rawModelId: requireEntityId(raw?.modelId, 'INVALID_MODEL_ID'),
        partyRecordId: optionalText(raw?.partyRecordId, 'INVALID_PARTY_ID', 128),
        partyNumber: optionalText(raw?.partyNumber, 'INVALID_PARTY_NUMBER', 64),
        color: optionalText(raw?.color, 'INVALID_COLOR', 64),
        size: optionalText(raw?.size, 'INVALID_SIZE', 64),
        qty: parsePositiveInt(raw?.qty, 'INVALID_QTY'),
        packLabel,
        packCount: packLabel ? null : parseOptionalNonNegativeDecimal(raw?.packCount, 'INVALID_PACK_COUNT', 1_000_000),
        unitPrice: parseOptionalNonNegativeDecimal(raw?.unitPrice, 'INVALID_PRICE', 1e12),
        note: optionalText(raw?.note, 'INVALID_ITEM_NOTE', 300)
      };
    });

    return inTransaction(pool, async (client) => {
      // 1. Idempotency replay check
      const priorRes = await client.query(
        `SELECT waybill_id FROM waybills WHERE company_id = $1 AND op_id = $2`,
        [companyId, opId]
      );
      if (priorRes.rows[0]) {
        const waybill = await fetchFullWaybill(client, companyId, priorRes.rows[0].waybill_id);
        return { replay: true, waybill };
      }

      // 2. Resolve canonical models
      const modelMap = await resolveCanonicalModelsMap(client, companyId, parsedItems.map((i) => i.rawModelId));
      const enrichedItems = parsedItems.map((item) => {
        const model = modelMap.get(item.rawModelId);
        return {
          ...item,
          modelId: model.modelId,
          modelName: model.name
        };
      });

      // 3. Deadlock-free advisory lock on all models in sorted order
      const requestedByModel = new Map();
      for (const item of enrichedItems) {
        requestedByModel.set(item.modelId, (requestedByModel.get(item.modelId) || 0) + item.qty);
      }
      await lockModels(client, companyId, [...requestedByModel.keys()]);

      // 4. Strictly enforce remaining stock >= requested qty per model
      const shortages = [];
      for (const [modelId, requestedQty] of requestedByModel.entries()) {
        const stock = await computeModelStockTx(client, companyId, modelId);
        if (requestedQty > stock.remainingQty) {
          const sample = enrichedItems.find((i) => i.modelId === modelId);
          shortages.push({
            modelId,
            modelName: sample?.modelName || modelId,
            availableQty: stock.remainingQty,
            requestedQty
          });
        }
      }
      if (shortages.length > 0) {
        throw waybillError('INSUFFICIENT_FINISHED_GOODS', 409, { shortages });
      }

      // 5. Allocate atomic sequential waybill number per company + year
      await client.query(`
        INSERT INTO company_waybill_sequences (company_id, seq_year, last_number)
        VALUES ($1, $2, 0)
        ON CONFLICT (company_id, seq_year) DO NOTHING
      `, [companyId, seqYear]);
      const seqRes = await client.query(`
        UPDATE company_waybill_sequences
        SET last_number = last_number + 1, updated_at = NOW()
        WHERE company_id = $1 AND seq_year = $2
        RETURNING last_number
      `, [companyId, seqYear]);
      const seqNumber = Number(seqRes.rows[0].last_number);
      const waybillNo = formatWaybillNo(seqYear, seqNumber);

      // 6. Totals & immutable SHA-256 snapshot hash
      const totals = computeWaybillTotals(enrichedItems, showPrices);
      const payloadSha256 = computeWaybillHash({
        waybillNo,
        dispatchDate,
        senderCompany,
        recipientName,
        recipientPhone,
        senderPerson,
        receiverPerson,
        vehicleNumber,
        driverName,
        note,
        showPrices,
        currency,
        totalQty: totals.totalQty,
        totalPacks: totals.totalPacks,
        totalAmount: totals.totalAmount,
        items: totals.items.map((it) => ({
          lineNo: it.lineNo,
          modelId: it.modelId,
          modelName: it.modelName,
          partyRecordId: it.partyRecordId,
          partyNumber: it.partyNumber,
          color: it.color,
          size: it.size,
          qty: it.qty,
          packCount: it.packCount,
          packLabel: it.packLabel,
          unitPrice: it.unitPrice,
          lineTotal: it.lineTotal,
          note: it.note
        }))
      });

      const waybillId = crypto.randomUUID();
      await client.query(`
        INSERT INTO waybills (
          company_id, waybill_id, op_id, waybill_no, seq_year, seq_number, dispatch_date, status,
          sender_company, recipient_id, recipient_name, recipient_phone,
          sender_person, receiver_person, vehicle_number, driver_name, note,
          show_prices, currency, item_count, total_qty, total_packs, total_amount,
          payload_sha256, print_status, print_count,
          created_by_type, created_by_id
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, 'ISSUED',
          $8, $9, $10, $11,
          $12, $13, $14, $15, $16,
          $17, $18, $19, $20, $21, $22,
          $23, 'PENDING', 0,
          $24, $25
        )
      `, [
        companyId, waybillId, opId, waybillNo, seqYear, seqNumber, dispatchDate,
        senderCompany, recipientId, recipientName, recipientPhone,
        senderPerson, receiverPerson, vehicleNumber, driverName, note,
        showPrices, currency, totals.itemCount, totals.totalQty, totals.totalPacks, totals.totalAmount,
        payloadSha256, actor.type, actor.id
      ]);

      for (const it of totals.items) {
        await client.query(`
          INSERT INTO waybill_items (
            company_id, item_id, waybill_id, line_no,
            model_id, model_name_snapshot, party_record_id, party_number_snapshot,
            color_snapshot, size_snapshot, qty, pack_count, pack_label, unit_price, line_total, note
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
        `, [
          companyId, crypto.randomUUID(), waybillId, it.lineNo,
          it.modelId, it.modelName, it.partyRecordId, it.partyNumber,
          it.color, it.size, it.qty, it.packCount, it.packLabel, it.unitPrice, it.lineTotal, it.note
        ]);
      }

      await client.query(`
        INSERT INTO waybill_events (
          company_id, event_id, waybill_id, op_id, event_type, copy_number, note, meta_json, actor_type, actor_id
        ) VALUES ($1, $2, $3, NULL, 'ISSUED', NULL, $4, $5::jsonb, $6, $7)
      `, [
        companyId, crypto.randomUUID(), waybillId,
        note || `Yuk xati shakllantirildi (${totals.totalQty} dona)`,
        JSON.stringify({ waybillNo, totalQty: totals.totalQty, itemCount: totals.itemCount }),
        actor.type, actor.id
      ]);

      const waybill = await fetchFullWaybill(client, companyId, waybillId);
      return { replay: false, waybill };
    });
  }

  async function listWaybills(companyId, filters = {}) {
    const conditions = ['w.company_id = $1'];
    const params = [companyId];
    const push = (val) => {
      params.push(val);
      return `$${params.length}`;
    };

    if (filters.status) {
      const status = String(filters.status).trim().toUpperCase();
      if (!['ISSUED', 'VOIDED'].includes(status)) throw waybillError('INVALID_STATUS', 400);
      conditions.push(`w.status = ${push(status)}`);
    }
    if (filters.printStatus) {
      const ps = String(filters.printStatus).trim().toUpperCase();
      if (!['PENDING', 'PRINTED', 'CANCELLED'].includes(ps)) throw waybillError('INVALID_PRINT_STATUS', 400);
      conditions.push(`w.print_status = ${push(ps)}`);
    }
    if (filters.fromDate) {
      conditions.push(`w.dispatch_date >= ${push(parseIsoDate(filters.fromDate, 'INVALID_DATE_RANGE'))}`);
    }
    if (filters.toDate) {
      conditions.push(`w.dispatch_date <= ${push(parseIsoDate(filters.toDate, 'INVALID_DATE_RANGE'))}`);
    }
    if (filters.modelId) {
      const modelRef = push(requireEntityId(filters.modelId, 'INVALID_MODEL_ID'));
      conditions.push(`EXISTS (SELECT 1 FROM waybill_items wi WHERE wi.company_id = w.company_id AND wi.waybill_id = w.waybill_id AND wi.model_id = ${modelRef})`);
    }
    if (filters.search && String(filters.search).trim()) {
      const needle = `%${String(filters.search).trim()}%`;
      const ref = push(needle);
      conditions.push(`(
        w.waybill_no ILIKE ${ref}
        OR w.recipient_name ILIKE ${ref}
        OR w.sender_person ILIKE ${ref}
        OR w.receiver_person ILIKE ${ref}
        OR w.vehicle_number ILIKE ${ref}
        OR COALESCE(w.note, '') ILIKE ${ref}
        OR EXISTS (SELECT 1 FROM waybill_items wi WHERE wi.company_id = w.company_id AND wi.waybill_id = w.waybill_id AND wi.model_name_snapshot ILIKE ${ref})
      )`);
    }

    const limit = Math.min(MAX_LIST_LIMIT, Math.max(1, Number.parseInt(filters.limit, 10) || 100));
    const whereClause = conditions.join(' AND ');
    const filterParams = [...params];
    const limitParam = push(limit);

    const [listRes, summaryRes] = await Promise.all([
      pool.query(`
        SELECT w.*,
               (SELECT json_agg(wi.model_name_snapshot ORDER BY wi.line_no)
                FROM waybill_items wi
                WHERE wi.company_id = w.company_id AND wi.waybill_id = w.waybill_id) AS model_names
        FROM waybills w
        WHERE ${whereClause}
        ORDER BY w.dispatch_date DESC, w.created_at DESC
        LIMIT ${limitParam}
      `, params),
      pool.query(`
        SELECT COUNT(*)::int AS total_count,
               COUNT(*) FILTER (WHERE w.status = 'ISSUED')::int AS issued_count,
               COUNT(*) FILTER (WHERE w.status = 'VOIDED')::int AS voided_count,
               COUNT(*) FILTER (WHERE w.status = 'ISSUED' AND w.print_status <> 'PRINTED')::int AS pending_print_count,
               COALESCE(SUM(CASE WHEN w.status = 'ISSUED' THEN w.total_qty ELSE 0 END), 0)::bigint AS total_issued_qty,
               COALESCE(SUM(CASE WHEN w.status = 'ISSUED' THEN COALESCE(w.total_amount, 0) ELSE 0 END), 0)::numeric AS total_issued_amount
        FROM waybills w
        WHERE ${whereClause}
      `, filterParams)
    ]);

    const s = summaryRes.rows[0] || {};
    return {
      waybills: listRes.rows.map((row) => ({
        ...mapWaybillHeader(row),
        modelNames: Array.isArray(row.model_names) ? row.model_names : []
      })),
      summary: {
        totalCount: Number(s.total_count || 0),
        issuedCount: Number(s.issued_count || 0),
        voidedCount: Number(s.voided_count || 0),
        pendingPrintCount: Number(s.pending_print_count || 0),
        totalIssuedQty: Number(s.total_issued_qty || 0),
        totalIssuedAmount: round2(s.total_issued_amount || 0)
      }
    };
  }

  async function getWaybill(companyId, waybillIdValue) {
    const waybillId = requireUuid(waybillIdValue, 'INVALID_WAYBILL_ID');
    const client = await pool.connect();
    try {
      const waybill = await fetchFullWaybill(client, companyId, waybillId);
      if (!waybill) throw waybillError('WAYBILL_NOT_FOUND', 404);
      return { waybill };
    } finally {
      client.release();
    }
  }

  async function recordPrintEvent(companyId, actorInfo, waybillIdValue, body = {}) {
    const actor = normalizeActor(actorInfo);
    const waybillId = requireUuid(waybillIdValue, 'INVALID_WAYBILL_ID');
    const opId = optionalUuid(body.opId, 'INVALID_OP_ID');
    const eventType = String(body.eventType || '').trim().toUpperCase();
    if (!PRINT_EVENT_TYPES.includes(eventType)) {
      throw waybillError('INVALID_EVENT_TYPE', 400);
    }
    const note = optionalText(body.note, 'INVALID_NOTE', 500);
    const copies = body.copies ? parsePositiveInt(body.copies, 'INVALID_COPIES', 20) : 2;

    return inTransaction(pool, async (client) => {
      if (opId) {
        const prior = await client.query(
          `SELECT waybill_id, event_type FROM waybill_events WHERE company_id = $1 AND op_id = $2`,
          [companyId, opId]
        );
        if (prior.rows[0]) {
          if (prior.rows[0].waybill_id !== waybillId || prior.rows[0].event_type !== eventType) {
            throw waybillError('OP_ID_CONFLICT', 409);
          }
          const waybill = await fetchFullWaybill(client, companyId, prior.rows[0].waybill_id);
          return { replay: true, waybill };
        }
      }

      const wbRes = await client.query(
        `SELECT * FROM waybills WHERE company_id = $1 AND waybill_id = $2 FOR UPDATE`,
        [companyId, waybillId]
      );
      const wb = wbRes.rows[0];
      if (!wb) throw waybillError('WAYBILL_NOT_FOUND', 404);
      if (wb.status === 'VOIDED' && eventType !== 'EXPORTED') {
        throw waybillError('WAYBILL_VOIDED_CANNOT_PRINT', 409);
      }

      let copyNumber = null;
      if (eventType === 'PRINT_COMPLETED') {
        const nextCount = Number(wb.print_count || 0) + 1;
        copyNumber = nextCount;
        await client.query(`
          UPDATE waybills
          SET print_status = 'PRINTED',
              print_count = $3,
              first_printed_at = COALESCE(first_printed_at, NOW()),
              last_printed_at = NOW(),
              updated_at = NOW()
          WHERE company_id = $1 AND waybill_id = $2
        `, [companyId, waybillId, nextCount]);
      } else if (eventType === 'REPRINTED') {
        const nextCount = Number(wb.print_count || 0) + 1;
        copyNumber = nextCount;
        await client.query(`
          UPDATE waybills
          SET print_status = 'PRINTED',
              print_count = $3,
              first_printed_at = COALESCE(first_printed_at, NOW()),
              last_printed_at = NOW(),
              updated_at = NOW()
          WHERE company_id = $1 AND waybill_id = $2
        `, [companyId, waybillId, nextCount]);
      } else if (eventType === 'PRINT_CANCELLED') {
        // Keep PRINTED status if it was previously printed at least once.
        if (Number(wb.print_count || 0) === 0) {
          await client.query(`
            UPDATE waybills
            SET print_status = 'CANCELLED', updated_at = NOW()
            WHERE company_id = $1 AND waybill_id = $2
          `, [companyId, waybillId]);
        }
      }

      await client.query(`
        INSERT INTO waybill_events (
          company_id, event_id, waybill_id, op_id, event_type, copy_number, note, meta_json, actor_type, actor_id
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10)
      `, [
        companyId, crypto.randomUUID(), waybillId, opId, eventType, copyNumber,
        note || null, JSON.stringify({ copies }), actor.type, actor.id
      ]);

      const waybill = await fetchFullWaybill(client, companyId, waybillId);
      return { replay: false, waybill };
    });
  }

  async function voidWaybill(companyId, actorInfo, waybillIdValue, body = {}) {
    const actor = normalizeActor(actorInfo);
    const waybillId = requireUuid(waybillIdValue, 'INVALID_WAYBILL_ID');
    const opId = optionalUuid(body.opId, 'INVALID_OP_ID');
    const reason = requireText(body.reason, 'REASON_REQUIRED', 500);

    return inTransaction(pool, async (client) => {
      if (opId) {
        const priorEvent = await client.query(
          `SELECT waybill_id, event_type FROM waybill_events WHERE company_id = $1 AND op_id = $2`,
          [companyId, opId]
        );
        if (priorEvent.rows[0]) {
          if (priorEvent.rows[0].waybill_id !== waybillId || priorEvent.rows[0].event_type !== 'VOIDED') {
            throw waybillError('OP_ID_CONFLICT', 409);
          }
          const waybill = await fetchFullWaybill(client, companyId, waybillId);
          return { replay: true, waybill };
        }
      }

      const wbRes = await client.query(
        `SELECT * FROM waybills WHERE company_id = $1 AND waybill_id = $2 FOR UPDATE`,
        [companyId, waybillId]
      );
      const wb = wbRes.rows[0];
      if (!wb) throw waybillError('WAYBILL_NOT_FOUND', 404);
      if (wb.status === 'VOIDED') {
        const waybill = await fetchFullWaybill(client, companyId, waybillId);
        return { replay: true, waybill };
      }

      await client.query(`
        UPDATE waybills
        SET status = 'VOIDED',
            void_reason = $3,
            voided_at = NOW(),
            voided_by_type = $4,
            voided_by_id = $5,
            updated_at = NOW()
        WHERE company_id = $1 AND waybill_id = $2
      `, [companyId, waybillId, reason, actor.type, actor.id]);

      await client.query(`
        INSERT INTO waybill_events (
          company_id, event_id, waybill_id, op_id, event_type, copy_number, note, meta_json, actor_type, actor_id
        ) VALUES ($1, $2, $3, $4, 'VOIDED', NULL, $5, $6::jsonb, $7, $8)
      `, [
        companyId, crypto.randomUUID(), waybillId, opId, reason,
        JSON.stringify({ waybillNo: wb.waybill_no, restoredQty: Number(wb.total_qty) }),
        actor.type, actor.id
      ]);

      const waybill = await fetchFullWaybill(client, companyId, waybillId);
      return { replay: false, waybill };
    });
  }

  async function listRecipients(companyId) {
    const res = await pool.query(`
      SELECT * FROM waybill_recipients
      WHERE company_id = $1 AND is_active = TRUE
      ORDER BY lower(name), recipient_id
    `, [companyId]);
    return { recipients: res.rows.map(mapRecipient) };
  }

  async function saveRecipient(companyId, actorInfo, body = {}) {
    const actor = normalizeActor(actorInfo);
    const name = requireText(body.name, 'RECIPIENT_NAME_REQUIRED', 160);
    const phone = optionalText(body.phone, 'INVALID_PHONE', 64);
    const receiverPerson = optionalText(body.receiverPerson, 'INVALID_RECEIVER_PERSON', 160);
    const vehicleNumber = optionalText(body.vehicleNumber, 'INVALID_VEHICLE_NUMBER', 64);
    const address = optionalText(body.address, 'INVALID_ADDRESS', 300);
    const note = optionalText(body.note, 'INVALID_NOTE', 500);
    const recipientId = optionalUuid(body.recipientId, 'INVALID_RECIPIENT_ID') || crypto.randomUUID();

    try {
      const res = await pool.query(`
        INSERT INTO waybill_recipients (
          company_id, recipient_id, name, phone, receiver_person, vehicle_number, address, note,
          is_active, created_by_type, created_by_id
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE, $9, $10)
        ON CONFLICT (company_id, recipient_id) DO UPDATE
        SET name = EXCLUDED.name,
            phone = EXCLUDED.phone,
            receiver_person = EXCLUDED.receiver_person,
            vehicle_number = EXCLUDED.vehicle_number,
            address = EXCLUDED.address,
            note = EXCLUDED.note,
            updated_at = NOW()
        RETURNING *
      `, [companyId, recipientId, name, phone, receiverPerson, vehicleNumber, address, note, actor.type, actor.id]);
      return { recipient: mapRecipient(res.rows[0]) };
    } catch (error) {
      if (error?.code === '23505' && error?.constraint === 'uq_waybill_recipients_active_name') {
        throw waybillError('RECIPIENT_NAME_TAKEN', 409);
      }
      throw error;
    }
  }

  return {
    getBalance,
    getModelDetails,
    getModelLedger,
    recordAdjustment,
    createWaybill,
    listWaybills,
    getWaybill,
    recordPrintEvent,
    voidWaybill,
    listRecipients,
    saveRecipient
  };
}

module.exports = { createWaybillService };
