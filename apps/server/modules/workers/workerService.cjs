'use strict';

const crypto = require('crypto');
const { assertCompanyAccess, resolveAdminAccess } = require('../admin/adminAccess.cjs');
const { loadPayroll, validatePeriodId } = require('./payrollValuation.cjs');
const { canonicalStringify, computePayloadHash } = require('../sync/canonicalPayload.cjs');

const PIN_WINDOW_MS = 10 * 60 * 1000;
const PIN_ATTEMPT_LIMIT = 5;

function workerError(code, statusCode, message = code) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

function normalizeWorkerParams(input) {
  const companyId = String(input?.companyId || '').trim();
  const workerId = Number(input?.workerId);
  const telegramId = String(input?.telegramId || '').trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(companyId)) throw workerError('INVALID_COMPANY_ID', 400);
  if (!Number.isSafeInteger(workerId) || workerId < 0) throw workerError('INVALID_WORKER_ID', 400);
  if (!/^\d{1,24}$/.test(telegramId)) throw workerError('INVALID_TELEGRAM_ID', 400);
  return { companyId, workerId, telegramId };
}

async function withTransaction(pool, callback) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch {}
    throw error;
  } finally {
    client.release();
  }
}

async function getWorkerBindingByTelegram(pool, telegramId) {
  if (!/^\d{1,24}$/.test(String(telegramId || ''))) throw workerError('INVALID_TELEGRAM_ID', 400);
  const result = await pool.query(
    `SELECT b.telegram_id, b.company_id, b.worker_id, b.username, b.linked_at, w.name AS worker_name
     FROM worker_telegram_bindings b
     JOIN workers w ON w.company_id = b.company_id AND w.id = b.worker_id
     WHERE b.telegram_id = $1 AND w.status = 'ACTIVE'`,
    [String(telegramId)]
  );
  return result.rows[0] || null;
}

async function getWorkerBindingByWorker(pool, companyId, workerId) {
  const normalized = normalizeWorkerParams({ companyId, workerId, telegramId: '0' });
  const result = await pool.query(
    `SELECT b.telegram_id, b.company_id, b.worker_id, b.username, b.linked_at, w.name AS worker_name
     FROM worker_telegram_bindings b
     JOIN workers w ON w.company_id = b.company_id AND w.id = b.worker_id
     WHERE b.company_id = $1 AND b.worker_id = $2 AND w.status = 'ACTIVE'`,
    [normalized.companyId, normalized.workerId]
  );
  return result.rows[0] || null;
}

async function getWorkerForEnrollment(pool, companyId, workerId, options = {}) {
  const pinRequired = options.pinRequired !== false;
  const normalized = normalizeWorkerParams({ companyId, workerId, telegramId: '0' });
  const result = await pool.query(
    `SELECT w.id AS worker_id, w.company_id, w.name AS worker_name, w.status, w.staj,
            EXISTS (SELECT 1 FROM worker_credentials c WHERE c.company_id = w.company_id AND c.worker_id = w.id) AS pin_configured
     FROM workers w
     JOIN activation_companies company ON company.company_id = w.company_id AND company.is_active = TRUE
     WHERE w.company_id = $1 AND w.id = $2`,
    [normalized.companyId, normalized.workerId]
  );
  const worker = result.rows[0];
  if (!worker || worker.status !== 'ACTIVE') throw workerError('WORKER_NOT_FOUND', 404);
  return {
    ...worker,
    pin_required: pinRequired,
    pin_configured: worker.pin_configured === true
  };
}

function hashWorkerPin(pin, salt = crypto.randomBytes(16)) {
  if (typeof pin !== 'string' || !pin.trim()) return null;
  const hash = crypto.scryptSync(pin.trim(), salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return { salt, hash };
}

function verifyWorkerPin(pin, salt, expectedHash) {
  if (typeof pin !== 'string' || !pin.trim()) return false;
  try {
    const actual = crypto.scryptSync(pin.trim(), salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
    return actual.length === expectedHash.length && crypto.timingSafeEqual(actual, expectedHash);
  } catch {
    return false;
  }
}

async function claimWorkerBinding(pool, input, options = {}) {
  const pinRequired = options.pinRequired !== false;
  const params = normalizeWorkerParams(input);
  const username = String(input?.username || '').slice(0, 64);
  const result = await withTransaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`novda:worker-binding:${params.companyId}:${params.workerId}`]);
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`novda:worker-telegram:${params.telegramId}`]);

    const existingTelegram = await client.query(
      `SELECT telegram_id, company_id, worker_id, username FROM worker_telegram_bindings WHERE telegram_id = $1 FOR UPDATE`,
      [params.telegramId]
    );
    if (existingTelegram.rows.length) {
      const binding = existingTelegram.rows[0];
      if (binding.company_id !== params.companyId || Number(binding.worker_id) !== params.workerId) {
        return { error: workerError('TELEGRAM_ACCOUNT_ALREADY_BOUND', 409) };
      }
    }

    const workerResult = await client.query(
      `SELECT w.id, w.company_id, w.name, w.status, credential.pin_salt, credential.pin_hash
       FROM workers w
       JOIN activation_companies company ON company.company_id = w.company_id AND company.is_active = TRUE
       LEFT JOIN worker_credentials credential ON credential.company_id = w.company_id AND credential.worker_id = w.id
       WHERE w.company_id = $1 AND w.id = $2 FOR UPDATE OF w`,
      [params.companyId, params.workerId]
    );
    const worker = workerResult.rows[0];
    if (!worker || worker.status !== 'ACTIVE') return { error: workerError('WORKER_NOT_FOUND', 404) };
    if (existingTelegram.rows.length) {
      // A lost-response retry has the same public DTO as a fresh claim. Read the
      // current active worker name, retain the stored username, and require no PIN
      // or additional write for the already verified, identical binding.
      return { binding: { ...existingTelegram.rows[0], worker_name: worker.name } };
    }
    if (pinRequired && (!worker.pin_salt || !worker.pin_hash)) {
      return { error: workerError('WORKER_ENROLLMENT_NOT_CONFIGURED', 409) };
    }
    if (pinRequired && !verifyWorkerPin(input?.pin, worker.pin_salt, worker.pin_hash)) {
      const attempts = await client.query(
        `SELECT failed_count, window_started_at FROM worker_binding_limits
         WHERE telegram_id = $1 AND company_id = $2 FOR UPDATE`,
        [params.telegramId, params.companyId]
      );
      const previous = attempts.rows[0];
      const now = Date.now();
      const inWindow = previous && Number.isFinite(Date.parse(previous.window_started_at))
        && now - Date.parse(previous.window_started_at) < PIN_WINDOW_MS;
      if (inWindow && Number(previous.failed_count) >= PIN_ATTEMPT_LIMIT) {
        return { error: workerError('WORKER_PIN_RATE_LIMITED', 429) };
      }
      if (!previous) {
        await client.query(
          `INSERT INTO worker_binding_limits (telegram_id, company_id, failed_count, window_started_at)
           VALUES ($1, $2, 1, NOW())`,
          [params.telegramId, params.companyId]
        );
      } else if (inWindow) {
        await client.query(
          `UPDATE worker_binding_limits SET failed_count = failed_count + 1, updated_at = NOW()
           WHERE telegram_id = $1 AND company_id = $2`,
          [params.telegramId, params.companyId]
        );
      } else {
        await client.query(
          `UPDATE worker_binding_limits SET failed_count = 1, window_started_at = NOW(), updated_at = NOW()
           WHERE telegram_id = $1 AND company_id = $2`,
          [params.telegramId, params.companyId]
        );
      }
      return { error: workerError('WORKER_PIN_INVALID', 401) };
    }

    const claimed = await client.query(
      `SELECT telegram_id FROM worker_telegram_bindings WHERE company_id = $1 AND worker_id = $2 FOR UPDATE`,
      [params.companyId, params.workerId]
    );
    if (claimed.rows.length) return { error: workerError('WORKER_ALREADY_BOUND', 409) };

    await client.query(
      `INSERT INTO worker_telegram_bindings (telegram_id, company_id, worker_id, username)
       VALUES ($1, $2, $3, $4)`,
      [params.telegramId, params.companyId, params.workerId, username]
    );
    await client.query(
      `DELETE FROM worker_binding_limits WHERE telegram_id = $1 AND company_id = $2`,
      [params.telegramId, params.companyId]
    );
    return {
      binding: {
        telegram_id: params.telegramId,
        company_id: params.companyId,
        worker_id: params.workerId,
        worker_name: worker.name,
        username
      }
    };
  });
  if (result.error) throw result.error;
  return result.binding;
}

async function unbindWorkerTelegramBinding(pool, input) {
  const companyId = String(input?.companyId || '').trim();
  const workerId = Number(input?.workerId);
  const telegramId = String(input?.telegramId || '').trim();
  const adminTelegramId = String(input?.adminTelegramId || '').trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(companyId)) throw workerError('INVALID_COMPANY_ID', 400);
  if (!Number.isSafeInteger(workerId) || workerId <= 0) throw workerError('INVALID_WORKER_ID', 400);
  if (!/^\d{1,24}$/.test(telegramId) || !/^\d{1,24}$/.test(adminTelegramId)) {
    throw workerError('INVALID_TELEGRAM_ID', 400);
  }

  const access = await resolveAdminAccess(pool, adminTelegramId);
  try {
    assertCompanyAccess(access, companyId);
  } catch (error) {
    throw workerError(error.code || 'ADMIN_COMPANY_SCOPE_REQUIRED', 403);
  }

  return withTransaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`novda:worker-binding:${companyId}:${workerId}`]);
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`novda:worker-telegram:${telegramId}`]);
    const existingResult = await client.query(`
      SELECT binding.telegram_id, binding.company_id, binding.worker_id, worker.name AS worker_name
      FROM worker_telegram_bindings binding
      JOIN workers worker ON worker.company_id = binding.company_id AND worker.id = binding.worker_id
      WHERE binding.company_id = $1 AND binding.worker_id = $2
      FOR UPDATE OF binding
    `, [companyId, workerId]);
    const existing = existingResult.rows[0];
    if (!existing) throw workerError('WORKER_BINDING_NOT_FOUND', 404);
    if (String(existing.telegram_id) !== telegramId) throw workerError('WORKER_BINDING_MISMATCH', 409);

    await client.query(`DELETE FROM worker_telegram_bindings
      WHERE company_id = $1 AND worker_id = $2 AND telegram_id = $3`, [companyId, workerId, telegramId]);
    await client.query(`INSERT INTO worker_telegram_binding_events (
      company_id, worker_id, telegram_id, actor_telegram_id, event_type
    ) VALUES ($1, $2, $3, $4, 'UNBOUND')`, [companyId, workerId, telegramId, adminTelegramId]);
    return { companyId, workerId, telegramId, workerName: existing.worker_name, unboundBy: adminTelegramId };
  });
}

async function resolveBoundWorker(client, params) {
  const result = await client.query(
    `SELECT w.id AS worker_id, w.company_id, w.name AS worker_name, w.status, w.staj
     FROM worker_telegram_bindings b
     JOIN workers w ON w.company_id = b.company_id AND w.id = b.worker_id
     WHERE b.telegram_id = $1 AND b.company_id = $2 AND b.worker_id = $3`,
    [params.telegramId, params.companyId, params.workerId]
  );
  if (!result.rows.length || result.rows[0].status !== 'ACTIVE') throw workerError('WORKER_BINDING_REQUIRED', 403);
  return result.rows[0];
}

async function getWorkerProfile(pool, input) {
  const params = normalizeWorkerParams(input);
  const client = await pool.connect();
  try {
    const worker = await resolveBoundWorker(client, params);
    const payroll = await loadPayroll(client, params.companyId, input?.periodId, worker);
    const row = payroll.workers[0];
    let payout = { paid: false, amount: null, paidAt: null };
    if (payroll.period?.periodId) {
      payout = await loadWorkerPayoutStatus(client, params.companyId, worker.worker_id, payroll.period.periodId);
    }
    return {
      worker_id: worker.worker_id,
      worker_name: worker.worker_name,
      company_id: worker.company_id,
      period_name: payroll.period ? `${payroll.period.name}${payroll.period.isClosed ? ' · qayta hisoblangan (arxiv o‘zgarmagan)' : ''}` : 'Davr mavjud emas',
      period: payroll.period,
      periodId: payroll.period?.periodId || null,
      payout,
      pieceworkGross: row.pieceworkGross, oklad: row.oklad, gross: row.gross,
      magazin: row.magazin, avans: row.avans, jarima: row.jarima, staj: row.staj, foiz: row.foiz, net: row.net,
      accountingStatus: row.accountingStatus, accountingReasons: row.accountingReasons,
      syncStatus: row.syncStatus, earningsLabel: row.earningsLabel,
      unknownEntryCount: row.unknownEntryCount, unknownQuantity: row.unknownQuantity,
      unresolvedAdjustmentCount: row.unresolvedAdjustmentCount,
      pieces: row.pieces, rawQuantity: row.rawQuantity, models_breakdown: row.models_breakdown
    };
  } finally {
    client.release();
  }
}

async function getWorkerTickets(pool, input, limit = 8) {
  const params = normalizeWorkerParams(input);
  const safeLimit = Math.max(1, Math.min(50, Number(limit) || 8));
  const client = await pool.connect();
  try {
    const worker = await resolveBoundWorker(client, params);
    const periodResult = await client.query(
      `SELECT id FROM periods
       WHERE company_id = $1 AND is_closed = 0 ORDER BY start_date DESC, id DESC LIMIT 1`,
      [params.companyId]
    );
    const period = periodResult.rows[0] || null;
    if (!period) return { workerId: worker.worker_id, tickets: [] };
    const result = await client.query(
      `SELECT t.id AS ticket_id, t.model_id, m.name AS model_name, t.period_id, t.party_number, t.patta_number, t.size, t.color,
              t.qty::TEXT AS qty, t.submitted_at,
              SUM(e.qty)::TEXT AS my_qty,
              STRING_AGG(DISTINCT e.op_name, ', ' ORDER BY e.op_name) AS my_operations
        FROM tickets t JOIN ticket_entries e ON e.company_id = t.company_id AND e.ticket_id = t.id
        LEFT JOIN models m ON m.company_id = t.company_id AND m.id = t.model_id
        WHERE t.company_id = $1 AND e.worker_id = $2 AND t.status = 'CONFIRMED' AND t.is_closed = 0
          AND t.period_id = $3
        GROUP BY t.id, t.model_id, m.name, t.period_id, t.party_number, t.patta_number, t.size, t.color, t.qty, t.submitted_at
        ORDER BY t.submitted_at DESC, t.id DESC LIMIT $4`,
      [params.companyId, params.workerId, period.id, safeLimit]
    );
    return { workerId: worker.worker_id, tickets: result.rows };
  } finally {
    client.release();
  }
}

function finiteRate(value) {
  return (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) && Number.isFinite(Number(value));
}

function buildRatesMap(models) {
  const rates = new Map();
  for (const model of models || []) {
    for (const operation of model.operations || []) {
      if (operation && operation.name != null) {
        rates.set(JSON.stringify([String(model.id), String(operation.name)]), finiteRate(operation.rate) ? Number(operation.rate) : null);
      }
    }
  }
  return rates;
}

function formatDateOnly(value) {
  if (!value) return null;
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

function normalizePayoutRow(row) {
  if (!row) return { paid: false, amount: null, paidAt: null };
  return {
    paid: true,
    amount: row.amount == null ? null : Number(row.amount),
    paidAt: row.paid_at instanceof Date ? row.paid_at.toISOString() : (row.paid_at || null)
  };
}

async function loadWorkerPayoutStatus(client, companyId, workerId, periodId) {
  if (!periodId) return { paid: false, amount: null, paidAt: null };
  try {
    const res = await client.query(
      `SELECT period_id, amount, paid_at FROM worker_payouts
       WHERE company_id = $1 AND worker_id = $2 AND period_id = $3 LIMIT 1`,
      [companyId, workerId, periodId]
    );
    return normalizePayoutRow(res.rows[0]);
  } catch {
    return { paid: false, amount: null, paidAt: null };
  }
}

async function loadWorkerPayoutMap(client, companyId, workerId, periodIds) {
  const map = new Map();
  if (!Array.isArray(periodIds) || !periodIds.length) return map;
  try {
    const res = await client.query(
      `SELECT period_id, amount, paid_at FROM worker_payouts
       WHERE company_id = $1 AND worker_id = $2 AND period_id = ANY($3::VARCHAR[])`,
      [companyId, workerId, periodIds]
    );
    for (const row of res.rows) {
      if (row && row.period_id) map.set(row.period_id, normalizePayoutRow(row));
    }
  } catch {
    // Graceful fallback if payouts table is unavailable
  }
  return map;
}

async function getWorkerPeriods(pool, input) {
  const params = normalizeWorkerParams(input);
  const client = await pool.connect();
  try {
    const worker = await resolveBoundWorker(client, params);
    const result = await client.query(
      `SELECT id, name, start_date::text AS start_date, end_date::text AS end_date, is_closed
       FROM periods
       WHERE company_id = $1
       ORDER BY is_closed ASC, start_date DESC NULLS LAST, id DESC
       LIMIT 60`,
      [params.companyId]
    );
    const periodIds = result.rows.map((r) => r.id);
    const payoutMap = await loadWorkerPayoutMap(client, params.companyId, worker.worker_id, periodIds);
    let currentAssigned = false;
    const periods = result.rows.map((row) => {
      const isClosed = Boolean(row.is_closed);
      const isCurrent = !isClosed && !currentAssigned;
      if (isCurrent) currentAssigned = true;
      return {
        periodId: row.id,
        name: row.name,
        startDate: formatDateOnly(row.start_date),
        endDate: formatDateOnly(row.end_date),
        isClosed,
        isCurrent,
        payout: payoutMap.get(row.id) || { paid: false, amount: null, paidAt: null }
      };
    });
    return { workerId: worker.worker_id, periods };
  } finally {
    client.release();
  }
}

async function loadPeriodRateMaps(client, companyId, openPeriodIds, closedPeriodIds) {
  const rateMapsByPeriod = new Map();
  let openRates = null;
  if (openPeriodIds.length > 0) {
    const modelsResult = await client.query(
      `SELECT id, operations_json AS operations FROM models WHERE company_id = $1`,
      [companyId]
    );
    openRates = buildRatesMap(modelsResult.rows);
    for (const id of openPeriodIds) rateMapsByPeriod.set(id, openRates);
  }
  if (closedPeriodIds.length > 0) {
    const archivesResult = await client.query(
      `SELECT period_id, archive_json, sha256 FROM period_archives
       WHERE company_id = $1 AND period_id = ANY($2::VARCHAR[])`,
      [companyId, closedPeriodIds]
    );
    for (const row of archivesResult.rows) {
      try {
        const parsed = typeof row.archive_json === 'string' ? JSON.parse(row.archive_json) : row.archive_json;
        const identity = parsed?.period;
        if (computePayloadHash(canonicalStringify(parsed)) === row.sha256
          && (parsed.companyId == null || parsed.companyId === companyId)
          && (!identity || (identity.id === row.period_id && (identity.companyId == null || identity.companyId === companyId)))
          && Array.isArray(parsed?.models)) {
          rateMapsByPeriod.set(row.period_id, buildRatesMap(parsed.models));
        }
      } catch {
        // invalid archive cannot establish a closing tariff
      }
    }
  }
  return { rateMapsByPeriod, openRates };
}

async function getWorkerPattalar(pool, input = {}) {
  const params = normalizeWorkerParams(input);
  const rawPeriodId = input?.periodId == null ? '' : String(input.periodId).trim();
  const isAllPeriods = rawPeriodId.toLowerCase() === 'all';
  const requestedPeriodId = isAllPeriods || !rawPeriodId ? null : validatePeriodId(rawPeriodId);
  const search = String(input?.search || '').trim().slice(0, 100);
  const limit = Math.max(1, Math.min(500, Number.parseInt(String(input?.limit ?? 200), 10) || 200));
  const offset = Math.max(0, Math.min(100000, Number.parseInt(String(input?.offset ?? 0), 10) || 0));

  const client = await pool.connect();
  try {
    const worker = await resolveBoundWorker(client, params);
    let selectedPeriod = null;
    let periodRows = [];
    if (isAllPeriods) {
      const pRes = await client.query(
        `SELECT id, name, start_date::text AS start_date, end_date::text AS end_date, is_closed
         FROM periods WHERE company_id = $1 ORDER BY start_date DESC NULLS LAST, id DESC LIMIT 120`,
        [params.companyId]
      );
      periodRows = pRes.rows;
    } else {
      const pRes = await client.query(
        `SELECT id, name, start_date::text AS start_date, end_date::text AS end_date, is_closed
         FROM periods
         WHERE company_id = $1 AND (($2::VARCHAR IS NOT NULL AND id = $2) OR ($2::VARCHAR IS NULL AND is_closed = 0))
         ORDER BY start_date DESC NULLS LAST, id DESC LIMIT 1`,
        [params.companyId, requestedPeriodId]
      );
      selectedPeriod = pRes.rows[0] || null;
      if (requestedPeriodId && !selectedPeriod) throw workerError('PERIOD_NOT_FOUND', 404);
      if (!selectedPeriod) {
        return {
          workerId: worker.worker_id,
          periodId: null,
          periodName: null,
          isAllPeriods: false,
          total: 0,
          offset,
          limit,
          hasMore: false,
          summary: { ticketCount: 0, totalMyQty: 0, knownAmount: 0, unknownRateCount: 0 },
          pattalar: []
        };
      }
      periodRows = [selectedPeriod];
    }

    const openIds = periodRows.filter((p) => !Boolean(p.is_closed)).map((p) => p.id);
    const closedIds = periodRows.filter((p) => Boolean(p.is_closed)).map((p) => p.id);
    const { rateMapsByPeriod, openRates } = await loadPeriodRateMaps(client, params.companyId, openIds, closedIds);

    const periodFilterSql = isAllPeriods
      ? ''
      : Boolean(selectedPeriod.is_closed)
        ? 'AND t.period_id = $3'
        : 'AND (t.period_id = $3 OR t.period_id IS NULL)';
    const queryParams = isAllPeriods
      ? [params.companyId, worker.worker_id]
      : [params.companyId, worker.worker_id, selectedPeriod.id];

    const result = await client.query(
      `SELECT t.id AS ticket_id,
              COALESCE(alias_m.canonical_model_id, t.model_id) AS model_id,
              COALESCE(m.name, COALESCE(alias_m.canonical_model_id, t.model_id)) AS model_name,
              t.period_id,
              pr.name AS period_name,
              COALESCE(pr.is_closed, 0) AS period_is_closed,
              COALESCE(NULLIF(BTRIM(t.party_number), ''), NULLIF(BTRIM(p.party_number), ''), '') AS party_number,
              t.patta_number,
              COALESCE(NULLIF(BTRIM(t.size), ''), '') AS size,
              COALESCE(NULLIF(BTRIM(t.color), ''), NULLIF(BTRIM(p.color), ''), '') AS color,
              COALESCE(NULLIF(BTRIM(t.konveyer), ''), '') AS konveyer,
              t.qty::TEXT AS ticket_qty,
              t.status,
              t.is_closed,
              t.submitted_at,
              e.op_name,
              e.qty::TEXT AS entry_qty,
              e.brak
       FROM ticket_entries e
       JOIN tickets t ON t.company_id = e.company_id AND t.id = e.ticket_id
       LEFT JOIN parties p ON p.company_id = t.company_id AND p.id = t.party_record_id
       LEFT JOIN model_id_aliases alias_m ON alias_m.company_id = t.company_id AND alias_m.legacy_model_id = t.model_id
       LEFT JOIN models m ON m.company_id = t.company_id AND m.id = COALESCE(alias_m.canonical_model_id, t.model_id)
       LEFT JOIN periods pr ON pr.company_id = t.company_id AND pr.id = t.period_id
       WHERE e.company_id = $1
         AND e.worker_id = $2
         AND t.status = 'CONFIRMED'
         ${periodFilterSql}
       ORDER BY t.submitted_at DESC, t.patta_number DESC, t.id DESC, e.op_name ASC`,
      queryParams
    );

    const grouped = new Map();
    for (const row of result.rows) {
      let patta = grouped.get(row.ticket_id);
      if (!patta) {
        patta = {
          ticketId: row.ticket_id,
          modelId: row.model_id,
          modelName: row.model_name || row.model_id,
          periodId: row.period_id || null,
          periodName: row.period_name || (selectedPeriod?.name ?? null),
          periodClosed: Boolean(row.period_is_closed),
          partyNumber: row.party_number || '-',
          pattaNumber: row.patta_number,
          size: row.size || '-',
          color: row.color || '-',
          konveyer: row.konveyer || '',
          ticketQty: Number(row.ticket_qty) || 0,
          status: row.status || 'CONFIRMED',
          isClosed: Boolean(row.is_closed),
          submittedAt: row.submitted_at,
          myQty: 0,
          knownAmount: 0,
          unknownRateCount: 0,
          myAmount: 0,
          operations: [],
          _opsByKey: new Map()
        };
        grouped.set(row.ticket_id, patta);
      }
      const entryQty = Number(row.entry_qty) || 0;
      const rateMap = row.period_id ? rateMapsByPeriod.get(row.period_id) : openRates;
      const rateKey = JSON.stringify([String(row.model_id), String(row.op_name)]);
      const rate = row.period_id == null
        ? (openRates && openRates.has(rateKey) ? openRates.get(rateKey) : null)
        : (rateMap && rateMap.has(rateKey) ? rateMap.get(rateKey) : null);
      const brakVal = row.brak != null && String(row.brak).trim() !== '' ? String(row.brak).trim() : null;
      const opKey = JSON.stringify([row.op_name, rate, brakVal || '']);
      let op = patta._opsByKey.get(opKey);
      if (!op) {
        op = { opName: row.op_name, qty: 0, rate, amount: null, brak: brakVal };
        patta._opsByKey.set(opKey, op);
        patta.operations.push(op);
      }
      op.qty += entryQty;
      patta.myQty += entryQty;
    }

    const searchLower = search.toLowerCase();
    const allPattalar = [];
    for (const patta of grouped.values()) {
      delete patta._opsByKey;
      for (const op of patta.operations) {
        if (op.rate == null) {
          op.amount = null;
          patta.unknownRateCount += 1;
        } else {
          op.amount = op.qty * op.rate;
          patta.knownAmount += op.amount;
        }
      }
      patta.myAmount = patta.unknownRateCount > 0 ? null : patta.knownAmount;
      if (searchLower) {
        const hay = [
          patta.modelName, patta.modelId, patta.partyNumber, patta.pattaNumber,
          patta.size, patta.color, patta.konveyer, patta.periodName,
          ...patta.operations.map((o) => o.opName)
        ].map((v) => String(v ?? '').toLowerCase());
        if (!hay.some((v) => v.includes(searchLower))) continue;
      }
      allPattalar.push(patta);
    }

    let totalMyQty = 0;
    let knownAmount = 0;
    let unknownRateCount = 0;
    for (const p of allPattalar) {
      totalMyQty += p.myQty;
      knownAmount += p.knownAmount;
      unknownRateCount += p.unknownRateCount;
    }

    const sliced = allPattalar.slice(offset, offset + limit);
    return {
      workerId: worker.worker_id,
      periodId: isAllPeriods ? 'all' : selectedPeriod.id,
      periodName: isAllPeriods ? 'Barcha oylar' : selectedPeriod.name,
      isAllPeriods,
      total: allPattalar.length,
      offset,
      limit,
      hasMore: offset + sliced.length < allPattalar.length,
      summary: {
        ticketCount: allPattalar.length,
        totalMyQty,
        knownAmount,
        unknownRateCount
      },
      pattalar: sliced
    };
  } finally {
    client.release();
  }
}

async function getWorkerStatistics(pool, input = {}) {
  const params = normalizeWorkerParams(input);
  const requestedPeriodId = validatePeriodId(input?.periodId);
  const client = await pool.connect();
  try {
    const worker = await resolveBoundWorker(client, params);
    const periodsResult = await client.query(
      `SELECT id, name, start_date::text AS start_date, end_date::text AS end_date, is_closed
       FROM periods
       WHERE company_id = $1
       ORDER BY start_date DESC NULLS LAST, id DESC
       LIMIT 24`,
      [params.companyId]
    );
    const periodRows = periodsResult.rows;
    if (requestedPeriodId && !periodRows.some((p) => p.id === requestedPeriodId)) {
      const checkRes = await client.query(
        `SELECT id, name, start_date::text AS start_date, end_date::text AS end_date, is_closed
         FROM periods WHERE company_id = $1 AND id = $2 LIMIT 1`,
        [params.companyId, requestedPeriodId]
      );
      if (!checkRes.rows[0]) throw workerError('PERIOD_NOT_FOUND', 404);
      periodRows.push(checkRes.rows[0]);
    }
    if (!periodRows.length) {
      return {
        workerId: worker.worker_id,
        selectedPeriodId: null,
        months: [],
        totals: { monthCount: 0, totalPieces: 0, totalPiecework: 0, totalGross: 0, totalNet: 0, totalTickets: 0, uniqueModels: 0 }
      };
    }

    const periodIds = periodRows.map((p) => p.id);
    const openPeriodId = periodRows.find((p) => !Boolean(p.is_closed))?.id || periodRows[0].id;
    const [opTicketCountsRes, monthTicketCountsRes] = await Promise.all([
      client.query(
        `SELECT t.period_id,
                COALESCE(alias_m.canonical_model_id, t.model_id) AS model_id,
                e.op_name,
                COUNT(DISTINCT t.id)::INTEGER AS ticket_count
         FROM ticket_entries e
         JOIN tickets t ON t.company_id = e.company_id AND t.id = e.ticket_id
         LEFT JOIN model_id_aliases alias_m ON alias_m.company_id = t.company_id AND alias_m.legacy_model_id = t.model_id
         WHERE e.company_id = $1
           AND e.worker_id = $2
           AND t.status = 'CONFIRMED'
           AND t.period_id = ANY($3::VARCHAR[])
         GROUP BY t.period_id, COALESCE(alias_m.canonical_model_id, t.model_id), e.op_name`,
        [params.companyId, worker.worker_id, periodIds]
      ),
      client.query(
        `SELECT t.period_id,
                COUNT(DISTINCT t.id)::INTEGER AS ticket_count
         FROM ticket_entries e
         JOIN tickets t ON t.company_id = e.company_id AND t.id = e.ticket_id
         WHERE e.company_id = $1
           AND e.worker_id = $2
           AND t.status = 'CONFIRMED'
           AND t.period_id = ANY($3::VARCHAR[])
         GROUP BY t.period_id`,
        [params.companyId, worker.worker_id, periodIds]
      )
    ]);

    const opTicketMap = new Map();
    for (const r of opTicketCountsRes.rows) {
      opTicketMap.set(JSON.stringify([r.period_id, String(r.model_id), String(r.op_name)]), Number(r.ticket_count) || 0);
    }
    const monthTicketMap = new Map();
    for (const r of monthTicketCountsRes.rows) {
      monthTicketMap.set(r.period_id, Number(r.ticket_count) || 0);
    }

    const months = [];
    const uniqueModelIds = new Set();
    let totalPieces = 0;
    let totalPiecework = 0;
    let totalGross = 0;
    let totalNet = 0;
    let totalTickets = 0;
    const payoutMap = await loadWorkerPayoutMap(client, params.companyId, worker.worker_id, periodIds);

    for (const pRow of periodRows) {
      const payroll = await loadPayroll(client, params.companyId, pRow.id, worker);
      const row = payroll.workers[0];
      const breakdown = row.models_breakdown || {};
      const models = Object.entries(breakdown).map(([modelId, m]) => {
        uniqueModelIds.add(modelId);
        const operations = (m.operations || []).map((op) => ({
          name: op.name,
          qty: Number(op.qty) || 0,
          rate: op.rate == null ? null : Number(op.rate),
          amount: op.amount == null ? null : Number(op.amount),
          ticketCount: opTicketMap.get(JSON.stringify([pRow.id, String(modelId), String(op.name)])) || 0
        })).sort((a, b) => (b.amount ?? b.qty) - (a.amount ?? a.qty));
        const unknownCount = operations.filter((op) => op.rate == null).length;
        return {
          modelId,
          name: m.name || modelId,
          pieces: Number(m.pieces) || 0,
          earnings: Number(m.earnings) || 0,
          unknownCount,
          operations
        };
      }).sort((a, b) => (b.earnings || b.pieces) - (a.earnings || a.pieces));

      const operationCount = models.reduce((sum, m) => sum + m.operations.length, 0);
      const ticketCount = monthTicketMap.get(pRow.id) || 0;
      const monthEntry = {
        periodId: pRow.id,
        name: pRow.name,
        startDate: formatDateOnly(pRow.start_date),
        endDate: formatDateOnly(pRow.end_date),
        isClosed: Boolean(pRow.is_closed),
        payout: payoutMap.get(pRow.id) || { paid: false, amount: null, paidAt: null },
        accountingStatus: row.accountingStatus,
        pieceworkGross: Number(row.pieceworkGross) || 0,
        oklad: Number(row.oklad) || 0,
        gross: Number(row.gross) || 0,
        magazin: Number(row.magazin) || 0,
        avans: Number(row.avans) || 0,
        jarima: Number(row.jarima) || 0,
        staj: Number(row.staj) || 0,
        foiz: Number(row.foiz) || 0,
        net: Number(row.net) || 0,
        pieces: Number(row.pieces) || 0,
        unknownEntryCount: Number(row.unknownEntryCount) || 0,
        unresolvedAdjustmentCount: Number(row.unresolvedAdjustmentCount) || 0,
        modelCount: models.length,
        operationCount,
        ticketCount,
        models
      };
      months.push(monthEntry);
      totalPieces += monthEntry.pieces;
      totalPiecework += monthEntry.pieceworkGross;
      totalGross += monthEntry.gross;
      totalNet += monthEntry.net;
      totalTickets += ticketCount;
    }

    return {
      workerId: worker.worker_id,
      selectedPeriodId: requestedPeriodId || openPeriodId,
      months,
      totals: {
        monthCount: months.length,
        totalPieces,
        totalPiecework,
        totalGross,
        totalNet,
        totalTickets,
        uniqueModels: uniqueModelIds.size
      }
    };
  } finally {
    client.release();
  }
}

async function getWorkerOperationDetails(pool, input) {
  const params = normalizeWorkerParams(input);
  const modelId = String(input?.modelId || '').trim();
  const opName = String(input?.opName || '').trim();
  if (!modelId || modelId.length > 128) throw workerError('INVALID_MODEL_ID', 400);
  if (!opName || opName.length > 256) throw workerError('INVALID_OP_NAME', 400);
  const periodId = validatePeriodId(input?.periodId);
  const client = await pool.connect();
  try {
    const worker = await resolveBoundWorker(client, params);
    const periodResult = await client.query(
      `SELECT id, name, is_closed FROM periods
       WHERE company_id = $1 AND (($2::VARCHAR IS NOT NULL AND id = $2) OR ($2::VARCHAR IS NULL AND is_closed = 0))
       ORDER BY start_date DESC NULLS LAST, id DESC LIMIT 1`,
      [params.companyId, periodId]
    );
    const period = periodResult.rows[0] || null;
    if (periodId && !period) throw workerError('PERIOD_NOT_FOUND', 404);
    if (!period) {
      return {
        workerId: worker.worker_id,
        periodId: null,
        modelId,
        modelName: null,
        opName,
        totalQty: 0,
        items: []
      };
    }
    const result = await client.query(
      `SELECT t.id AS ticket_id,
              t.model_id,
              m.name AS model_name,
              COALESCE(NULLIF(BTRIM(t.party_number), ''), NULLIF(BTRIM(p.party_number), ''), '') AS party_number,
              t.patta_number,
              COALESCE(NULLIF(BTRIM(t.size), ''), '') AS size,
              COALESCE(NULLIF(BTRIM(t.color), ''), NULLIF(BTRIM(p.color), ''), '') AS color,
              COALESCE(NULLIF(BTRIM(t.konveyer), ''), '') AS konveyer,
              t.qty::TEXT AS ticket_qty,
              t.submitted_at,
              SUM(e.qty)::TEXT AS qty
       FROM ticket_entries e
       JOIN tickets t ON t.company_id = e.company_id AND t.id = e.ticket_id
       LEFT JOIN parties p ON p.company_id = t.company_id AND p.id = t.party_record_id
       LEFT JOIN models m ON m.company_id = t.company_id AND m.id = t.model_id
       WHERE e.company_id = $1
         AND e.worker_id = $2
         AND t.status = 'CONFIRMED'
         AND (t.period_id = $3 OR t.period_id IS NULL)
         AND t.model_id = $4
         AND e.op_name = $5
       GROUP BY t.id, t.model_id, m.name, t.party_number, p.party_number, t.patta_number, t.size, t.color, p.color, t.konveyer, t.qty, t.submitted_at
       ORDER BY t.submitted_at DESC, t.patta_number DESC, t.id DESC`,
      [params.companyId, worker.worker_id, period.id, modelId, opName]
    );
    let totalQty = 0;
    const items = result.rows.map((row) => {
      const qtyNum = Number(row.qty) || 0;
      totalQty += qtyNum;
      return {
        ticketId: row.ticket_id,
        partyNumber: row.party_number || '-',
        pattaNumber: row.patta_number,
        size: row.size || '-',
        color: row.color || '-',
        konveyer: row.konveyer || '',
        ticketQty: row.ticket_qty != null ? Number(row.ticket_qty) : null,
        qty: qtyNum,
        submittedAt: row.submitted_at
      };
    });
    return {
      workerId: worker.worker_id,
      periodId: period.id,
      modelId,
      modelName: result.rows[0]?.model_name || modelId,
      opName,
      totalQty,
      items
    };
  } finally {
    client.release();
  }
}

function tashkentIsoDate(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tashkent',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(date);
}

function addDaysIso(isoDate, deltaDays) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function monthRange(monthStr) {
  const [y, m] = monthStr.split('-').map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return {
    month: monthStr,
    startDate: `${monthStr}-01`,
    endDate: `${monthStr}-${String(lastDay).padStart(2, '0')}`
  };
}

async function getWorkerAttendance(pool, input = {}) {
  const params = normalizeWorkerParams(input);
  const rawMonth = input?.month == null ? '' : String(input.month).trim();
  const targetMonth = /^\d{4}-(0[1-9]|1[0-2])$/.test(rawMonth) ? rawMonth : tashkentIsoDate().slice(0, 7);
  const { month, startDate, endDate } = monthRange(targetMonth);
  const client = await pool.connect();
  try {
    const worker = await resolveBoundWorker(client, params);
    let settings = { standardDayHours: 8, unexcusedPenalty: 0, nightShiftBonus: 0, davomatEnabled: false };
    try {
      const sRes = await client.query(
        `SELECT standard_day_hours, unexcused_penalty, night_shift_bonus, davomat_enabled
         FROM worker_attendance_settings WHERE company_id = $1 LIMIT 1`,
        [params.companyId]
      );
      const sRow = sRes.rows[0];
      if (sRow) {
        const hrs = Number(sRow.standard_day_hours);
        settings = {
          standardDayHours: Number.isFinite(hrs) && hrs > 0 && hrs <= 24 ? Math.round(hrs * 100) / 100 : 8,
          unexcusedPenalty: Math.max(0, Number(sRow.unexcused_penalty) || 0),
          nightShiftBonus: Math.max(0, Number(sRow.night_shift_bonus) || 0),
          davomatEnabled: sRow.davomat_enabled === true
        };
      }
    } catch {
      return { workerId: worker.worker_id, enabled: false, month, startDate, endDate, summary: null, days: [] };
    }
    if (!settings.davomatEnabled) {
      return {
        workerId: worker.worker_id,
        enabled: false,
        month,
        startDate,
        endDate,
        summary: null,
        days: []
      };
    }

    const [confirmedRes, marksRes] = await Promise.all([
      client.query(
        `SELECT attendance_date::text AS attendance_date
         FROM worker_attendance_days
         WHERE company_id = $1 AND attendance_date >= $2::date AND attendance_date <= $3::date
         ORDER BY attendance_date ASC`,
        [params.companyId, startDate, endDate]
      ),
      client.query(
        `SELECT attendance_date::text AS attendance_date, present, hours_worked, absence_reason, night_shift, note
         FROM worker_attendance
         WHERE company_id = $1 AND worker_id = $2
           AND attendance_date >= $3::date AND attendance_date <= $4::date
         ORDER BY attendance_date ASC`,
        [params.companyId, worker.worker_id, startDate, endDate]
      )
    ]);

    const confirmedDates = confirmedRes.rows.map((r) => formatDateOnly(r.attendance_date)).filter(Boolean);
    const marksByDate = new Map();
    for (const r of marksRes.rows) {
      const dateStr = formatDateOnly(r.attendance_date);
      if (dateStr) marksByDate.set(dateStr, r);
    }

    const allDates = [...new Set([...confirmedDates, ...marksByDate.keys()])].sort();
    const confirmedSet = new Set(confirmedDates);
    let presentDays = 0;
    let partialDays = 0;
    let excusedAbsentDays = 0;
    let unexcusedAbsentDays = 0;
    let nightShiftDays = 0;
    let totalHoursWorked = 0;

    const days = allDates.map((date) => {
      const mark = marksByDate.get(date);
      const isConfirmed = confirmedSet.has(date);
      if (!mark) {
        presentDays += 1;
        totalHoursWorked += settings.standardDayHours;
        return {
          date,
          confirmed: isConfirmed,
          status: 'PRESENT',
          present: true,
          hoursWorked: settings.standardDayHours,
          absenceReason: null,
          nightShift: false,
          note: null
        };
      }
      const isPresent = Boolean(mark.present);
      const hrs = mark.hours_worked == null ? null : Number(mark.hours_worked);
      const reason = mark.absence_reason || null;
      const nightShift = isPresent && Boolean(mark.night_shift);
      if (isPresent) {
        presentDays += 1;
        if (nightShift) nightShiftDays += 1;
        if (hrs != null && hrs > 0 && hrs < settings.standardDayHours) {
          partialDays += 1;
          totalHoursWorked += hrs;
        } else if (hrs != null && hrs > 0) {
          totalHoursWorked += hrs;
        } else {
          totalHoursWorked += settings.standardDayHours;
        }
      } else if (reason === 'EXCUSED') {
        excusedAbsentDays += 1;
      } else {
        unexcusedAbsentDays += 1;
      }
      return {
        date,
        confirmed: isConfirmed,
        status: isPresent
          ? (hrs != null && hrs > 0 && hrs < settings.standardDayHours ? 'PARTIAL' : 'PRESENT')
          : (reason === 'EXCUSED' ? 'EXCUSED' : 'UNEXCUSED'),
        present: isPresent,
        hoursWorked: isPresent ? (hrs != null ? hrs : settings.standardDayHours) : 0,
        absenceReason: reason,
        nightShift,
        note: mark.note || null
      };
    });

    const expectedPenalty = unexcusedAbsentDays * settings.unexcusedPenalty;
    const expectedNightBonus = nightShiftDays * settings.nightShiftBonus;
    return {
      workerId: worker.worker_id,
      enabled: true,
      month,
      startDate,
      endDate,
      standardDayHours: settings.standardDayHours,
      unexcusedPenalty: settings.unexcusedPenalty,
      nightShiftBonus: settings.nightShiftBonus,
      summary: {
        confirmedDays: confirmedDates.length,
        presentDays,
        partialDays,
        excusedAbsentDays,
        unexcusedAbsentDays,
        nightShiftDays,
        totalHoursWorked: Math.round(totalHoursWorked * 100) / 100,
        expectedPenalty,
        expectedNightBonus
      },
      days
    };
  } finally {
    client.release();
  }
}

async function getWorkerDailySummary(pool, input = {}) {
  const params = normalizeWorkerParams(input);
  const daysLimit = Math.max(7, Math.min(31, Number.parseInt(String(input?.days ?? 14), 10) || 14));
  const today = tashkentIsoDate();
  const yesterday = addDaysIso(today, -1);
  const startDate = addDaysIso(today, -(daysLimit - 1));
  const [ty, tm, td] = today.split('-').map(Number);
  const dow = new Date(Date.UTC(ty, tm - 1, td)).getUTCDay(); // 0=Sun..6=Sat
  const daysSinceMonday = (dow + 6) % 7;
  const weekStart = addDaysIso(today, -daysSinceMonday);
  const queryFrom = startDate < weekStart ? startDate : weekStart;

  const client = await pool.connect();
  try {
    const worker = await resolveBoundWorker(client, params);
    const periodsRes = await client.query(
      `SELECT id, is_closed FROM periods WHERE company_id = $1 ORDER BY start_date DESC NULLS LAST, id DESC LIMIT 24`,
      [params.companyId]
    );
    const openIds = periodsRes.rows.filter((p) => !Boolean(p.is_closed)).map((p) => p.id);
    const closedIds = periodsRes.rows.filter((p) => Boolean(p.is_closed)).map((p) => p.id);
    const { rateMapsByPeriod, openRates } = await loadPeriodRateMaps(client, params.companyId, openIds, closedIds);

    const rowsRes = await client.query(
      `SELECT (t.submitted_at AT TIME ZONE 'Asia/Tashkent')::date::text AS work_date,
              t.period_id,
              t.id AS ticket_id,
              COALESCE(alias_m.canonical_model_id, t.model_id) AS model_id,
              e.op_name,
              e.qty::TEXT AS qty
       FROM ticket_entries e
       JOIN tickets t ON t.company_id = e.company_id AND t.id = e.ticket_id
       LEFT JOIN model_id_aliases alias_m ON alias_m.company_id = t.company_id AND alias_m.legacy_model_id = t.model_id
       WHERE e.company_id = $1
         AND e.worker_id = $2
         AND t.status = 'CONFIRMED'
         AND (t.submitted_at AT TIME ZONE 'Asia/Tashkent')::date >= $3::date
         AND (t.submitted_at AT TIME ZONE 'Asia/Tashkent')::date <= $4::date`,
      [params.companyId, worker.worker_id, queryFrom, today]
    );

    const dayBuckets = new Map();
    const ensureBucket = (dateStr) => {
      if (!dayBuckets.has(dateStr)) {
        dayBuckets.set(dateStr, { date: dateStr, pieces: 0, knownAmount: 0, unknownCount: 0, tickets: new Set() });
      }
      return dayBuckets.get(dateStr);
    };

    for (const row of rowsRes.rows) {
      const workDate = formatDateOnly(row.work_date);
      if (!workDate) continue;
      const b = ensureBucket(workDate);
      const qty = Number(row.qty) || 0;
      b.pieces += qty;
      if (row.ticket_id) b.tickets.add(row.ticket_id);
      const rateMap = row.period_id ? rateMapsByPeriod.get(row.period_id) : openRates;
      const rateKey = JSON.stringify([String(row.model_id), String(row.op_name)]);
      const rate = row.period_id == null
        ? (openRates && openRates.has(rateKey) ? openRates.get(rateKey) : null)
        : (rateMap && rateMap.has(rateKey) ? rateMap.get(rateKey) : null);
      if (rate == null) {
        b.unknownCount += 1;
      } else {
        b.knownAmount += qty * rate;
      }
    }

    const toPublicDay = (dateStr) => {
      const b = dayBuckets.get(dateStr);
      return {
        date: dateStr,
        label: `${dateStr.slice(8, 10)}.${dateStr.slice(5, 7)}`,
        pieces: b ? b.pieces : 0,
        ticketCount: b ? b.tickets.size : 0,
        knownAmount: b ? b.knownAmount : 0,
        unknownCount: b ? b.unknownCount : 0
      };
    };

    const weekTickets = new Set();
    let weekPieces = 0;
    let weekKnownAmount = 0;
    let weekUnknownCount = 0;
    for (const [dateStr, b] of dayBuckets.entries()) {
      if (dateStr >= weekStart && dateStr <= today) {
        weekPieces += b.pieces;
        weekKnownAmount += b.knownAmount;
        weekUnknownCount += b.unknownCount;
        for (const tid of b.tickets) weekTickets.add(tid);
      }
    }

    const days = [];
    for (let i = 0; i < daysLimit; i++) {
      days.push(toPublicDay(addDaysIso(startDate, i)));
    }

    return {
      workerId: worker.worker_id,
      timezone: 'Asia/Tashkent',
      today: toPublicDay(today),
      yesterday: toPublicDay(yesterday),
      thisWeek: {
        startDate: weekStart,
        endDate: today,
        pieces: weekPieces,
        ticketCount: weekTickets.size,
        knownAmount: weekKnownAmount,
        unknownCount: weekUnknownCount
      },
      days
    };
  } finally {
    client.release();
  }
}

module.exports = {
  PIN_ATTEMPT_LIMIT,
  PIN_WINDOW_MS,
  workerError,
  normalizeWorkerParams,
  getWorkerBindingByTelegram,
  getWorkerBindingByWorker,
  getWorkerForEnrollment,
  claimWorkerBinding,
  unbindWorkerTelegramBinding,
  verifyWorkerPin,
  hashWorkerPin,
  getWorkerProfile,
  getWorkerPeriods,
  getWorkerPattalar,
  getWorkerStatistics,
  getWorkerAttendance,
  getWorkerDailySummary,
  getWorkerOperationDetails,
  getWorkerTickets
};
