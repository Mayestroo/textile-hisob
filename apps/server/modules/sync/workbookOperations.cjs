'use strict';

const { canonicalStringify, computePayloadHash } = require('./canonicalPayload.cjs');
const { enqueueWorkerNotification } = require('../workers/workerNotifications.cjs');

function workbookError(code, message) {
  const error = new Error(message);
  error[Symbol.for('hisob.sync.applicationError')] = true;
  error.code = code;
  return error;
}

function calendarDate(value) {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value || '').slice(0, 10);
}

function assertBaseRevision(payload, currentRevision, entityName) {
  const expected = Number(currentRevision || 0);
  if (payload.baseRevision !== undefined && payload.baseRevision !== null && payload.baseRevision !== expected) {
    const error = workbookError('REVISION_CONFLICT', `${entityName} revision conflict; expected ${expected}, supplied ${payload.baseRevision}`);
    error.details = { currentRevision: expected, baseRevision: payload.baseRevision };
    throw error;
  }
  return expected + 1;
}

function appendChange(client, companyId, entityType, entityId, revision, operationId, changeType, payload, committedAt) {
  return client.query(`
    INSERT INTO change_log (
      company_id, entity_type, entity_id, entity_revision, operation_id, change_type, payload_json, committed_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
    RETURNING change_id, committed_at
  `, [companyId, entityType, String(entityId), revision, operationId, changeType, canonicalStringify(payload), committedAt || new Date().toISOString()]);
}

async function assertActiveModel(client, companyId, modelId) {
  const alias = await client.query(`SELECT canonical_model_id FROM model_id_aliases
    WHERE company_id = $1 AND legacy_model_id = $2`, [companyId, modelId]);
  const canonicalModelId = alias.rows[0]?.canonical_model_id || modelId;
  const result = await client.query(
    `SELECT id FROM models WHERE company_id = $1 AND id = $2 AND status = 'ACTIVE'`,
    [companyId, canonicalModelId]
  );
  if (!result.rows.length) throw workbookError('MODEL_NOT_FOUND', `Active model "${modelId}" was not found`);
  return canonicalModelId;
}

async function executeUpsertModel(client, companyId, operationId, payload, canonicalJson, envelope) {
  const modelAlias = await client.query(`SELECT canonical_model_id FROM model_id_aliases
    WHERE company_id = $1 AND legacy_model_id = $2`, [companyId, payload.modelId]);
  const modelId = modelAlias.rows[0]?.canonical_model_id || payload.modelId;
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1 || ':model-name:' || lower($2)))`, [companyId, payload.name]);
  const duplicate = await client.query(
    `SELECT id FROM models WHERE company_id = $1 AND lower(name) = lower($2) AND id <> $3 AND status = 'ACTIVE' LIMIT 1`,
    [companyId, payload.name, modelId]
  );
  if (duplicate.rows.length) throw workbookError('MODEL_NAME_EXISTS', `Model name "${payload.name}" is already in use`);

  const currentResult = await client.query(
    `SELECT id, status, server_revision FROM models WHERE company_id = $1 AND id = $2 FOR UPDATE`,
    [companyId, modelId]
  );
  const current = currentResult.rows[0];
  const baseRevision = envelope.baseRevision === undefined || envelope.baseRevision === null ? 0 : envelope.baseRevision;
  const revision = assertBaseRevision(payload, current?.server_revision || 0, 'Model');
  if (!current && baseRevision !== 0) throw workbookError('REVISION_CONFLICT', 'A new model must start at revision zero');
  if (current && current.status !== 'ACTIVE') throw workbookError('MODEL_INACTIVE', `Model "${modelId}" is inactive`);

  const now = new Date().toISOString();
  const operations = JSON.stringify(payload.operations || []);
  const pattaOrder = JSON.stringify(payload.pattaOpsOrder || []);
  if (current) {
    await client.query(`
      UPDATE models SET name = $1, hisob_sheet_name = $2, title = $3, party = $4, color = $5,
        size = $6, operations_json = $7::jsonb, patta_ops_order_json = $8::jsonb,
        server_revision = $9, updated_at = $10
      WHERE company_id = $11 AND id = $12
    `, [payload.name, payload.hisobSheetName || `${payload.name}-hisob`, payload.title || `Model- ${payload.name}`,
      payload.party || '', payload.color || '', payload.size || '', operations, pattaOrder, revision, now, companyId, modelId]);
    for (const rename of payload.operationRenames || []) {
      await client.query(`UPDATE ticket_entries entry_row SET op_name = $1
        FROM tickets ticket_row
        WHERE entry_row.company_id = $2 AND ticket_row.company_id = entry_row.company_id
          AND ticket_row.id = entry_row.ticket_id AND ticket_row.model_id = $3 AND entry_row.op_name = $4`,
      [rename.toName, companyId, modelId, rename.fromName]);
      await client.query(`UPDATE production_adjustments SET op_name = $1
        WHERE company_id = $2 AND model_id = $3 AND op_name = $4`,
      [rename.toName, companyId, modelId, rename.fromName]);
    }
  } else {
    await client.query(`
      INSERT INTO models (
        id, company_id, name, hisob_sheet_name, title, party, color, size,
        operations_json, patta_ops_order_json, status, server_revision, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, 'ACTIVE', 1, $11, $11)
    `, [modelId, companyId, payload.name, payload.hisobSheetName || `${payload.name}-hisob`, payload.title || `Model- ${payload.name}`,
      payload.party || '', payload.color || '', payload.size || '', operations, pattaOrder, now]);
    await client.query(`
      INSERT INTO patta_batch_settings (company_id, model_id, updated_at)
      VALUES ($1, $2, $3) ON CONFLICT (company_id, model_id) DO NOTHING
    `, [companyId, modelId, now]);
  }
  const change = await appendChange(client, companyId, 'model', modelId, revision, operationId,
    current ? 'UPDATE' : 'INSERT', payload, now);
  return { serverRevision: revision, entityId: modelId, changeId: change.rows[0].change_id, committedAt: change.rows[0].committed_at };
}

async function executeDeactivateModel(client, companyId, operationId, payload, envelope) {
  const currentResult = await client.query(
    `SELECT id, status, server_revision FROM models WHERE company_id = $1 AND id = $2 FOR UPDATE`,
    [companyId, payload.modelId]
  );
  const current = currentResult.rows[0];
  if (!current) throw workbookError('MODEL_NOT_FOUND', `Model "${payload.modelId}" was not found`);
  if (current.status !== 'ACTIVE') throw workbookError('MODEL_INACTIVE', `Model "${payload.modelId}" is already inactive`);
  const revision = assertBaseRevision({ baseRevision: envelope.baseRevision }, current.server_revision, 'Model');
  const now = new Date().toISOString();
  await client.query(`UPDATE models SET status = 'INACTIVE', server_revision = $1, updated_at = $2 WHERE company_id = $3 AND id = $4`,
    [revision, now, companyId, payload.modelId]);
  const change = await appendChange(client, companyId, 'model', payload.modelId, revision, operationId, 'UPDATE',
    { modelId: payload.modelId, status: 'INACTIVE', updatedAt: now }, now);
  return { serverRevision: revision, entityId: payload.modelId, changeId: change.rows[0].change_id, committedAt: change.rows[0].committed_at };
}

async function executeUpsertWorker(client, companyId, operationId, payload, canonicalJson, envelope, options = {}) {
  const workerId = Number(payload.workerId);
  const currentResult = await client.query(
    `SELECT id, status, server_revision FROM workers WHERE company_id = $1 AND id = $2 FOR UPDATE`,
    [companyId, workerId]
  );
  const current = currentResult.rows[0];
  if (!current) throw workbookError('WORKER_CREATE_USE_CREATE_WORKER', 'New workers must use the authoritative CreateWorker command');
  if (current && current.status !== 'ACTIVE') throw workbookError('WORKER_INACTIVE', `Worker "${workerId}" is inactive`);
  const revision = assertBaseRevision({ baseRevision: envelope.baseRevision }, current?.server_revision || 0, 'Worker');
  const now = new Date().toISOString();
  await client.query(`
    UPDATE workers SET name = $1, staj = $2, role = $3, server_revision = $4, updated_at = $5
    WHERE company_id = $6 AND id = $7
  `, [payload.name, payload.staj, payload.role, revision, now, companyId, workerId]);

  const adjustmentProvenance = options.adminTelegramId ? 'ADMIN_WEBAPP' : 'WORKBOOK_COMMAND';
  for (const adjustment of payload.balanceAdjustments || []) {
    if (['OKLAD', 'MAGAZIN'].includes(adjustment.type) && !adjustment.periodId) {
      throw workbookError('PERIOD_REQUIRED', `${adjustment.type} requires an explicit period`);
    }
    if (adjustment.periodId) {
      const period = await client.query(`SELECT id FROM periods WHERE company_id = $1 AND id = $2 AND is_closed = 0 FOR SHARE`, [companyId, adjustment.periodId]);
      if (!period.rows.length) throw workbookError('PERIOD_CLOSED', `Period "${adjustment.periodId}" is not open`);
    }
    await client.query(`
      INSERT INTO worker_adjustments (id, company_id, worker_id, type, amount, source_id, provenance, created_at, period_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    `, [adjustment.adjustmentId, companyId, workerId, adjustment.type, adjustment.amountDelta, adjustment.adjustmentId,
      adjustmentProvenance, now, adjustment.periodId || null]);
    await enqueueWorkerNotification(client, {
      companyId,
      workerId,
      eventType: 'ADJUSTMENT_POSTED',
      dedupKey: `adjustment:${adjustment.adjustmentId}`,
      payload: {
        type: adjustment.type,
        amount: adjustment.amountDelta,
        periodId: adjustment.periodId || null,
        createdAt: now
      }
    });
  }

  const changePayload = options.adminTelegramId
    ? { ...payload, adminTelegramId: options.adminTelegramId, source: 'ADMIN_WEBAPP' }
    : payload;
  const change = await appendChange(client, companyId, 'worker', String(workerId), revision, operationId,
    'UPDATE', changePayload, now);
  return { serverRevision: revision, entityId: String(workerId), changeId: change.rows[0].change_id, committedAt: change.rows[0].committed_at };
}

async function executeDeactivateWorker(client, companyId, operationId, payload, envelope, options = {}) {
  const workerId = Number(payload.workerId);
  const currentResult = await client.query(`SELECT id, status, server_revision FROM workers WHERE company_id = $1 AND id = $2 FOR UPDATE`, [companyId, workerId]);
  const current = currentResult.rows[0];
  if (!current) throw workbookError('WORKER_NOT_FOUND', `Worker "${workerId}" was not found`);
  if (current.status !== 'ACTIVE') throw workbookError('WORKER_INACTIVE', `Worker "${workerId}" is already inactive`);
  const revision = assertBaseRevision({ baseRevision: envelope.baseRevision }, current.server_revision, 'Worker');
  const now = new Date().toISOString();
  await client.query(`UPDATE workers SET status = 'INACTIVE', server_revision = $1, updated_at = $2 WHERE company_id = $3 AND id = $4`,
    [revision, now, companyId, workerId]);
  const changePayload = {
    workerId, status: 'INACTIVE', updatedAt: now,
    ...(options.adminTelegramId ? { adminTelegramId: options.adminTelegramId, source: 'ADMIN_WEBAPP' } : {})
  };
  const change = await appendChange(client, companyId, 'worker', String(workerId), revision, operationId, 'UPDATE', changePayload, now);
  return { serverRevision: revision, entityId: String(workerId), changeId: change.rows[0].change_id, committedAt: change.rows[0].committed_at };
}

async function executeActivateWorker(client, companyId, operationId, payload, envelope, options = {}) {
  const workerId = Number(payload.workerId);
  const currentResult = await client.query(`SELECT id, name, staj, role, status, server_revision
    FROM workers WHERE company_id = $1 AND id = $2 FOR UPDATE`, [companyId, workerId]);
  const current = currentResult.rows[0];
  if (!current) throw workbookError('WORKER_NOT_FOUND', `Worker "${workerId}" was not found`);
  if (current.status === 'ACTIVE') throw workbookError('WORKER_ALREADY_ACTIVE', `Worker "${workerId}" is already active`);
  const revision = assertBaseRevision({ baseRevision: envelope.baseRevision }, current.server_revision, 'Worker');
  const now = new Date().toISOString();
  await client.query(`UPDATE workers SET status = 'ACTIVE', server_revision = $1, updated_at = $2
    WHERE company_id = $3 AND id = $4`, [revision, now, companyId, workerId]);
  const changePayload = {
    id: workerId,
    workerId,
    name: current.name,
    staj: Number(current.staj || 0),
    role: current.role || null,
    status: 'ACTIVE',
    updatedAt: now,
    ...(options.adminTelegramId ? { adminTelegramId: options.adminTelegramId, source: 'ADMIN_WEBAPP' } : {})
  };
  const change = await appendChange(client, companyId, 'worker', String(workerId), revision, operationId, 'UPDATE', changePayload, now);
  return { serverRevision: revision, entityId: String(workerId), changeId: change.rows[0].change_id, committedAt: now };
}

async function executeCreatePeriod(client, companyId, operationId, payload, envelope) {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1 || ':periods'))`, [companyId]);
  const periodId = payload.periodId;
  const existing = await client.query(`SELECT id FROM periods WHERE company_id = $1 AND id = $2`, [companyId, periodId]);
  if (existing.rows.length) throw workbookError('PERIOD_EXISTS', `Period "${periodId}" already exists`);
  const openPeriod = await client.query(`SELECT id FROM periods WHERE company_id = $1 AND is_closed = 0 FOR UPDATE`, [companyId]);
  if (openPeriod.rows.length) throw workbookError('OPEN_PERIOD_EXISTS', `Open period "${openPeriod.rows[0].id}" must be closed first`);
  if (Number(envelope.baseRevision || 0) !== 0) throw workbookError('REVISION_CONFLICT', 'A new period must start at revision zero');
  const now = new Date().toISOString();
  await client.query(`
    INSERT INTO periods (id, company_id, name, start_date, is_closed, status, server_revision, created_at, updated_at)
    VALUES ($1, $2, $3, $4::date, 0, 'OPEN', 1, $5, $5)
  `, [periodId, companyId, payload.name, payload.startDate, now]);
  const change = await appendChange(client, companyId, 'period', periodId, 1, operationId, 'INSERT', payload, now);
  return { serverRevision: 1, entityId: periodId, changeId: change.rows[0].change_id, committedAt: change.rows[0].committed_at };
}

async function executeUpdatePeriod(client, companyId, operationId, payload, envelope) {
  const currentResult = await client.query(`SELECT id, name, start_date::text AS start_date, is_closed, server_revision FROM periods WHERE company_id = $1 AND id = $2 FOR UPDATE`, [companyId, payload.periodId]);
  const current = currentResult.rows[0];
  if (!current) throw workbookError('PERIOD_NOT_FOUND', `Period "${payload.periodId}" was not found`);
  if (current.is_closed) throw workbookError('PERIOD_CLOSED', 'Closed periods cannot be updated');
  const revision = assertBaseRevision({ baseRevision: envelope.baseRevision }, current.server_revision, 'Period');
  const now = new Date().toISOString();
  await client.query(`UPDATE periods SET name = $1, start_date = $2::date, server_revision = $3, updated_at = $4 WHERE company_id = $5 AND id = $6`,
    [payload.name, payload.startDate, revision, now, companyId, payload.periodId]);
  const change = await appendChange(client, companyId, 'period', payload.periodId, revision, operationId, 'UPDATE', payload, now);
  return { serverRevision: revision, entityId: payload.periodId, changeId: change.rows[0].change_id, committedAt: change.rows[0].committed_at };
}

async function readPeriodArchiveSource(client, companyId, period) {
  const models = await client.query(`SELECT id, name, hisob_sheet_name, title, party, color, size, operations_json, patta_ops_order_json
    FROM models WHERE company_id = $1 ORDER BY id`, [companyId]);
  const workers = await client.query(`SELECT w.id, w.name, w.staj, w.role,
      COALESCE(SUM(a.amount) FILTER (WHERE a.type = 'AVANS'), 0) AS avans,
      COALESCE(SUM(a.amount) FILTER (WHERE a.type = 'JARIMA'), 0) AS jarima,
      COALESCE(SUM(a.amount) FILTER (WHERE a.type = 'OKLAD' AND a.status = 'POSTED'), 0) AS oklad,
      COALESCE(SUM(a.amount) FILTER (WHERE a.type = 'MAGAZIN' AND a.status = 'POSTED'), 0) AS magazin
      FROM workers w LEFT JOIN worker_adjustments a ON a.company_id = w.company_id AND a.worker_id = w.id AND a.period_id = $2
      WHERE w.company_id = $1 GROUP BY w.id, w.company_id, w.name, w.staj, w.role ORDER BY w.id`, [companyId, period.id]);
  const parties = await client.query(`SELECT p.id, p.party_number,
      COALESCE(a.canonical_model_id, p.model_id) AS model_id,
      p.model_name, p.color, p.patta_count, p.cumulative_patta_count,
      COALESCE(p.patta_start_number, r.patta_start_number) AS patta_start_number,
      COALESCE(p.patta_end_number, r.patta_end_number) AS patta_end_number,
       ish_soni_per_patta, total_ish_soni, ish_soni, cumulative_ish_soni, sizes_json, size_order_json, printed_at,
       p.is_closed, p.closed_at, p.archived_patta_numbers_json, p.patta_numbers_json
      FROM parties p
      LEFT JOIN model_id_aliases a ON a.company_id = p.company_id AND a.legacy_model_id = p.model_id
      LEFT JOIN protected_party_patta_ranges r ON r.company_id = p.company_id AND r.party_record_id = p.id
       WHERE p.company_id = $1 AND (p.status != 'CLOSED' OR p.printed_at::date >= $2::date AND p.printed_at::date <= $3::date
         OR EXISTS (SELECT 1 FROM tickets t WHERE t.company_id = p.company_id AND t.party_record_id = p.id AND t.period_id = $4))
      ORDER BY p.printed_at, p.id`,
       [companyId, period.start_date, period.end_date || period.start_date, period.id]);
  const tickets = await client.query(`SELECT id, model_id, period_id, party_number, party_record_id, patta_number, qty, size, color, konveyer, status, submitted_at
      FROM tickets WHERE company_id = $1 AND (period_id = $2 OR (period_id IS NULL AND submitted_at::date >= $3::date AND submitted_at::date <= $4::date))
      ORDER BY submitted_at, id`, [companyId, period.id, period.start_date, period.end_date || period.start_date]);
  const settings = await client.query(`SELECT c.available_sizes_json, b.model_id, b.party_number, b.is_custom_party, b.total_ish_soni, b.color, b.sizes_json
      FROM company_batch_settings c LEFT JOIN patta_batch_settings b ON b.company_id = c.company_id
      WHERE c.company_id = $1 ORDER BY b.model_id`, [companyId]);
  const ticketIds = tickets.rows.map((row) => row.id);
  let entryRows = [];
  if (ticketIds.length) {
    const entries = await client.query(`SELECT ticket_id, op_name, worker_id, worker_name_snapshot, rate_snapshot, brak
      FROM ticket_entries WHERE company_id = $1 AND ticket_id = ANY($2::varchar[]) ORDER BY ticket_id, id`, [companyId, ticketIds]);
    entryRows = entries.rows;
  }
  const entriesByTicket = new Map();
  for (const entry of entryRows) {
    const list = entriesByTicket.get(entry.ticket_id) || [];
    list.push({ opName: entry.op_name, workerId: entry.worker_id, workerNameSnapshot: entry.worker_name_snapshot, rateSnapshot: entry.rate_snapshot == null ? null : Number(entry.rate_snapshot), brak: entry.brak || undefined });
    entriesByTicket.set(entry.ticket_id, list);
  }
  const pattaBatchConfigs = Object.fromEntries(settings.rows.filter((row) => row.model_id).map((row) => [row.model_id, {
    partyNumber: row.party_number || '', isCustomParty: row.is_custom_party, totalIshSoni: row.total_ish_soni || '',
    color: row.color || undefined, sizes: row.sizes_json || {}
  }]));
  const submittedTickets = tickets.rows.map((row) => ({
     id: row.id, modelId: row.model_id, partyNumber: row.party_number, partyRecordId: row.party_record_id,
     periodId: row.period_id,
    pattaNumber: row.patta_number, qty: Number(row.qty), size: row.size || '', color: row.color || '',
    konveyer: row.konveyer || '', status: row.status,
    submittedAt: row.submitted_at instanceof Date ? row.submitted_at.toISOString() : String(row.submitted_at),
    entries: entriesByTicket.get(row.id) || []
  }));
  const printedPartyHistory = parties.rows.map((row) => ({
    id: row.id, partyNumber: row.party_number, modelId: row.model_id, modelName: row.model_name || '', color: row.color || '',
    pattaCount: row.patta_count, cumulativePattaCount: row.cumulative_patta_count,
    pattaStartNumber: row.patta_start_number === null ? undefined : Number(row.patta_start_number),
    pattaEndNumber: row.patta_end_number === null ? undefined : Number(row.patta_end_number),
    ...(Array.isArray(row.patta_numbers_json) && row.patta_numbers_json.length ? { pattaNumbers: row.patta_numbers_json.map(Number) } : {}),
    ishSoniPerPatta: row.ish_soni_per_patta === null ? undefined : Number(row.ish_soni_per_patta),
    totalIshSoni: row.total_ish_soni === null ? undefined : Number(row.total_ish_soni),
    ishSoni: Number(row.ish_soni || 0), cumulativeIshSoni: Number(row.cumulative_ish_soni || 0),
    sizes: row.sizes_json || {},
    ...(row.size_order_json == null ? {} : { sizeOrder: row.size_order_json }),
    printedAt: row.printed_at instanceof Date ? row.printed_at.toISOString() : (row.printed_at ? String(row.printed_at) : undefined),
    isClosed: Boolean(row.is_closed), closedAt: row.closed_at instanceof Date ? row.closed_at.toISOString() : row.closed_at,
    archivedPattaNumbers: row.archived_patta_numbers_json || []
  }));
  const periodData = {
    id: period.id, name: period.name, startDate: calendarDate(period.start_date),
    endDate: period.end_date ? calendarDate(period.end_date) : undefined, isClosed: true,
    closedAt: new Date().toISOString(), archiveFilename: period.archive_filename || undefined
  };
  return {
    period: periodData,
    stajDebtLedgerVersion: 1,
    stajDeductionMode: 'RECURRING',
    archivedAt: new Date().toISOString(),
    models: models.rows.map((row) => ({
      id: row.id, name: row.name, hisobSheetName: row.hisob_sheet_name, title: row.title, party: row.party,
      color: row.color, size: row.size, operations: row.operations_json || [], pattaOpsOrder: row.patta_ops_order_json || [], hisobQuantities: {}
    })),
    workers: workers.rows.map((row) => ({ id: row.id, name: row.name, staj: Number(row.staj || 0), role: row.role || undefined,
      avans: Number(row.avans || 0), jarima: Number(row.jarima || 0),
      oklad: Number(row.oklad || 0), magazin: Number(row.magazin || 0) })),
    printedPartyHistory,
    submittedTickets,
    pattaBatchConfigs,
    availableSizes: settings.rows[0]?.available_sizes_json || [],
    completedPartiesCount: 0,
    rolledOverPartiesCount: 0
  };
}

async function executeClosePeriod(client, companyId, operationId, payload, canonicalJson, envelope) {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1 || ':periods'))`, [companyId]);
  const periodResult = await client.query(`SELECT id, name, start_date::text AS start_date, end_date::text AS end_date, is_closed, archive_filename, server_revision
    FROM periods WHERE company_id = $1 AND id = $2 FOR UPDATE`, [companyId, payload.periodId]);
  const period = periodResult.rows[0];
  if (!period) throw workbookError('PERIOD_NOT_FOUND', `Period "${payload.periodId}" was not found`);
  if (period.is_closed) throw workbookError('PERIOD_ALREADY_CLOSED', `Period "${payload.periodId}" is already closed`);
  const revision = assertBaseRevision({ baseRevision: envelope.baseRevision }, period.server_revision, 'Period');
  if (payload.endDate < calendarDate(period.start_date)) throw workbookError('INVALID_PERIOD_RANGE', 'Period endDate precedes its start date');
  if (payload.nextPeriod.startDate <= payload.endDate) throw workbookError('INVALID_PERIOD_RANGE', 'Next period must start after the closed period end date');
  const next = await client.query(`SELECT id FROM periods WHERE company_id = $1 AND id = $2`, [companyId, payload.nextPeriod.id]);
  if (next.rows.length) throw workbookError('PERIOD_EXISTS', `Next period "${payload.nextPeriod.id}" already exists`);
  const open = await client.query(`SELECT id FROM periods WHERE company_id = $1 AND is_closed = 0 AND id <> $2 FOR UPDATE`, [companyId, period.id]);
  if (open.rows.length) throw workbookError('OPEN_PERIOD_EXISTS', 'Another open period already exists');

   const activeParties = await client.query(`SELECT id, sizes_json, archived_patta_numbers_json
     FROM parties WHERE company_id = $1 AND status != 'CLOSED' AND is_closed = 0 AND ended_at IS NULL ORDER BY id FOR UPDATE`, [companyId]);
  // Only accepted active facts fulfill work. Archive source/retention queries
  // intentionally keep VOIDED and other historical records independently.
  const periodTickets = await client.query(`SELECT party_record_id, patta_number FROM tickets
    WHERE company_id = $1 AND (period_id = $2 OR (period_id IS NULL AND submitted_at::date >= $3::date AND submitted_at::date <= $4::date))
      AND is_closed = 0 AND status = 'CONFIRMED' ORDER BY party_record_id, patta_number`, [companyId, period.id, period.start_date, payload.endDate]);
  const ticketsByParty = new Map();
  for (const ticket of periodTickets.rows) {
    const submitted = ticketsByParty.get(ticket.party_record_id) || [];
    submitted.push(Number(ticket.patta_number));
    ticketsByParty.set(ticket.party_record_id, submitted);
  }
  const completed = [];
  const rollover = [];
  for (const party of activeParties.rows) {
    const sizes = party.sizes_json;
    if (sizes !== null && sizes !== undefined && (!sizes || typeof sizes !== 'object' || Array.isArray(sizes))) {
      throw workbookError('INVALID_PARTY_SIZES', `Party "${party.id}" has invalid sizes`);
    }
    const totalPattas = Object.values(sizes || {}).reduce((total, count) => {
      const parsed = Number.parseInt(String(count || 0), 10);
      return parsed > 0 ? total + parsed : total;
    }, 0);
    const archivedValue = party.archived_patta_numbers_json;
    if (archivedValue !== null && archivedValue !== undefined && !Array.isArray(archivedValue)) {
      throw workbookError('INVALID_PARTY_ARCHIVE', `Party "${party.id}" has invalid archived patta numbers`);
    }
    const archived = (archivedValue || []).map(Number);
    if (archived.some((number) => !Number.isSafeInteger(number) || number < 0)) {
      throw workbookError('INVALID_PARTY_ARCHIVE', `Party "${party.id}" has invalid archived patta numbers`);
    }
    const submitted = ticketsByParty.get(party.id) || [];
    const completedPattaNumbers = new Set([...archived, ...submitted]);
    if (totalPattas > 0 && completedPattaNumbers.size >= totalPattas) {
      completed.push(party.id);
    } else {
      rollover.push({ partyRecordId: party.id, archivedPattaNumbers: [...completedPattaNumbers] });
    }
  }

  const archive = await readPeriodArchiveSource(client, companyId, { ...period, end_date: payload.endDate, archive_filename: payload.archiveFilename });
  archive.completedPartiesCount = completed.length;
  archive.rolledOverPartiesCount = rollover.length;
  const archiveJson = canonicalStringify(archive);
  const archiveHash = computePayloadHash(archiveJson);
  const now = new Date().toISOString();
  await client.query(`INSERT INTO period_archives (company_id, period_id, archive_json, sha256, archived_at)
    VALUES ($1, $2, $3::jsonb, $4, $5)
    ON CONFLICT (company_id, period_id) DO UPDATE SET archive_json = excluded.archive_json, sha256 = excluded.sha256, archived_at = excluded.archived_at`,
  [companyId, period.id, archiveJson, archiveHash, now]);

   await client.query(`UPDATE periods SET end_date = $1::date, is_closed = 1, closed_at = $2, archive_filename = $3,
     status = 'CLOSED', server_revision = $4, updated_at = $2, close_operation_id = $7 WHERE company_id = $5 AND id = $6`,
   [payload.endDate, now, payload.archiveFilename || null, revision, companyId, period.id, operationId]);
  await client.query(`INSERT INTO periods (id, company_id, name, start_date, is_closed, status, server_revision, created_at, updated_at)
    VALUES ($1, $2, $3, $4::date, 0, 'OPEN', 1, $5, $5)`,
  [payload.nextPeriod.id, companyId, payload.nextPeriod.name, payload.nextPeriod.startDate, now]);

  let lastChangeId = 0;
  const periodChange = await appendChange(client, companyId, 'period', period.id, revision, operationId, 'UPDATE',
     { ...payload, status: 'CLOSED', closedAt: now, closeOperationId: operationId, archiveSha256: archiveHash }, now);
  lastChangeId = Number(periodChange.rows[0].change_id);
  const nextPeriodChange = await appendChange(client, companyId, 'period', payload.nextPeriod.id, 1, operationId, 'INSERT',
    { ...payload.nextPeriod, periodId: payload.nextPeriod.id, companyId, isClosed: false }, now);
  lastChangeId = Number(nextPeriodChange.rows[0].change_id);

  for (const partyId of completed) {
    const partyRow = activeParties.rows.find((p) => p.id === partyId);
    const archivedValue = partyRow?.archived_patta_numbers_json;
    const archived = Array.isArray(archivedValue) ? archivedValue.map(Number) : [];
    const submitted = ticketsByParty.get(partyId) || [];
    const completedPattaNumbers = Array.from(new Set([...archived, ...submitted])).sort((a, b) => a - b);
    const updated = await client.query(`UPDATE parties SET status = 'CLOSED', is_closed = 1, closed_at = $1,
       archived_patta_numbers_json = $2::jsonb, month_closed_period_id = $5, server_revision = server_revision + 1, updated_at = $1
       WHERE company_id = $3 AND id = $4 RETURNING server_revision`,
     [now, JSON.stringify(completedPattaNumbers), companyId, partyId, period.id]);
    const change = await appendChange(client, companyId, 'party', partyId, updated.rows[0].server_revision, operationId, 'UPDATE',
       { partyRecordId: partyId, status: 'CLOSED', isClosed: true, closedAt: now, monthClosedPeriodId: period.id, archivedPattaNumbers: completedPattaNumbers }, now);
    lastChangeId = Number(change.rows[0].change_id);
  }
  for (const { partyRecordId: partyId, archivedPattaNumbers } of rollover) {
    const updated = await client.query(`UPDATE parties SET archived_patta_numbers_json = $1::jsonb,
      server_revision = server_revision + 1, updated_at = $2 WHERE company_id = $3 AND id = $4 RETURNING server_revision`,
    [JSON.stringify(archivedPattaNumbers), now, companyId, partyId]);
    const change = await appendChange(client, companyId, 'party', partyId, updated.rows[0].server_revision, operationId, 'UPDATE',
      { partyRecordId: partyId, archivedPattaNumbers }, now);
    lastChangeId = Number(change.rows[0].change_id);
  }

  // Parties deleted in the closing month never hand their numbers to the next
  // month: the sequence continues and old gaps are frozen.
  const frozen = await client.query(`UPDATE parties SET is_reusable = FALSE, month_closed_period_id = $3,
      server_revision = server_revision + 1, updated_at = $1
    WHERE company_id = $2 AND is_archived = TRUE AND is_reusable = TRUE AND ended_at IS NULL
      AND month_closed_period_id IS NULL RETURNING id, server_revision, closed_at`, [now, companyId, period.id]);
  for (const party of frozen.rows) {
    const change = await appendChange(client, companyId, 'party', party.id, party.server_revision, operationId, 'UPDATE',
      { partyRecordId: party.id, status: 'CLOSED', isClosed: true, isArchived: true, isReusable: false,
        monthClosedPeriodId: period.id,
        closedAt: party.closed_at instanceof Date ? party.closed_at.toISOString() : party.closed_at }, now);
    lastChangeId = Number(change.rows[0].change_id);
  }
  const closedTickets = await client.query(`UPDATE tickets SET is_closed = 1, server_revision = server_revision + 1
    WHERE company_id = $1 AND (period_id = $2 OR (period_id IS NULL AND submitted_at::date >= $3::date AND submitted_at::date <= $4::date))
      AND is_closed = 0 RETURNING id, server_revision`, [companyId, period.id, period.start_date, payload.endDate]);
  for (const ticket of closedTickets.rows) {
    const change = await appendChange(client, companyId, 'ticket', ticket.id, ticket.server_revision, operationId, 'UPDATE',
      { ticketId: ticket.id, isClosed: true }, now);
    lastChangeId = Number(change.rows[0].change_id);
  }
  const archiveChange = await appendChange(client, companyId, 'period_archive', period.id, 1, operationId, 'INSERT',
    { periodId: period.id, sha256: archiveHash, archivedAt: now }, now);
  lastChangeId = Number(archiveChange.rows[0].change_id);
  return { serverRevision: revision, entityId: period.id, changeId: lastChangeId, committedAt: now, archiveSha256: archiveHash };
}

async function executeUpdateParty(client, companyId, operationId, payload, canonicalJson, envelope) {
  const partyAlias = await client.query(`SELECT canonical_party_id FROM party_id_aliases
    WHERE company_id = $1 AND legacy_party_id = $2`, [companyId, payload.partyRecordId]);
  const partyRecordId = partyAlias.rows[0]?.canonical_party_id || payload.partyRecordId;
  const currentResult = await client.query(`SELECT * FROM parties WHERE company_id = $1 AND id = $2 FOR UPDATE`, [companyId, partyRecordId]);
  const current = currentResult.rows[0];
  if (!current) throw workbookError('PARTY_NOT_FOUND', `Party "${partyRecordId}" was not found`);
  if (current.status === 'CLOSED') throw workbookError('PARTY_ALREADY_CLOSED', 'Closed parties cannot be updated');
  if (Number(current.patta_count) !== Number(payload.pattaCount)) throw workbookError('IMMUTABLE_PATTA_RANGE', 'An existing printed party cannot change its patta count');
  const currentIssuedQty = current.ish_soni_per_patta;
  const requestedIssuedQty = payload.ishSoniPerPatta;
  const issuanceChanged = currentIssuedQty == null
    ? requestedIssuedQty != null
    : Number(currentIssuedQty) !== Number(requestedIssuedQty);
  if (issuanceChanged) throw workbookError('ISSUED_PATTA_QUANTITY_IMMUTABLE',
    'Per-patta issued quantity is fixed when the party issuance is accepted and cannot be changed through UpdateParty');
  const modelAlias = await client.query(`SELECT canonical_model_id FROM model_id_aliases
    WHERE company_id = $1 AND legacy_model_id = $2`, [companyId, current.model_id]);
  const canonicalCurrentModelId = modelAlias.rows[0]?.canonical_model_id || current.model_id;
  const canonicalPayloadModelId = await assertActiveModel(client, companyId, payload.modelId);
  if (canonicalCurrentModelId !== canonicalPayloadModelId || current.party_number !== payload.partyNumber) throw workbookError('IMMUTABLE_PARTY_IDENTITY', 'Party model and party number are immutable');
  const revision = assertBaseRevision({ baseRevision: envelope.baseRevision }, current.server_revision, 'Party');
  const now = new Date().toISOString();
  const protectedCollision = await client.query(`SELECT 1 FROM legacy_party_collision_exceptions
    WHERE company_id = $1 AND party_id = $2 AND status = 'ACTIVE' LIMIT 1`, [companyId, partyRecordId]);
  const result = protectedCollision.rows.length
    ? await client.query(`UPDATE parties SET ish_soni_per_patta = $1, total_ish_soni = $2, ish_soni = $3,
        cumulative_ish_soni = $4, server_revision = $5, updated_at = $6
        WHERE company_id = $7 AND id = $8 RETURNING id`,
      [payload.ishSoniPerPatta, payload.totalIshSoni, payload.ishSoni, payload.cumulativeIshSoni,
        revision, now, companyId, partyRecordId])
    : await client.query(`UPDATE parties SET model_name = $1, color = $2,
    cumulative_patta_count = $3, ish_soni_per_patta = $4, total_ish_soni = $5, ish_soni = $6,
    cumulative_ish_soni = $7, sizes_json = $8::jsonb, server_revision = $9, updated_at = $10
    WHERE company_id = $11 AND id = $12 RETURNING id`,
  [payload.modelName || null, payload.color || null, current.cumulative_patta_count,
    payload.ishSoniPerPatta, payload.totalIshSoni, payload.ishSoni, payload.cumulativeIshSoni,
    JSON.stringify(payload.sizes || {}), revision, now, companyId, partyRecordId]);
  const changePayload = protectedCollision.rows.length
    ? {
      partyRecordId,
      ishSoniPerPatta: payload.ishSoniPerPatta,
      totalIshSoni: payload.totalIshSoni,
      ishSoni: payload.ishSoni,
      cumulativeIshSoni: payload.cumulativeIshSoni,
      updatedAt: now
    }
    : (() => {
      const preservedOrder = current.size_order_json;
      const updatePayload = { ...payload };
      if (preservedOrder == null) delete updatePayload.sizeOrder;
      else updatePayload.sizeOrder = preservedOrder;
      return {
      ...updatePayload,
      cumulativePattaCount: Number(current.cumulative_patta_count || 0),
      pattaStartNumber: current.patta_start_number === null ? undefined : Number(current.patta_start_number),
      pattaEndNumber: current.patta_end_number === null ? undefined : Number(current.patta_end_number),
      // Issued numbers are immutable: echo the stored list, never the request's.
      ...(Array.isArray(current.patta_numbers_json) && current.patta_numbers_json.length
        ? { pattaNumbers: current.patta_numbers_json.map(Number) } : { pattaNumbers: undefined })
      };
    })();
  const change = await appendChange(client, companyId, 'party', partyRecordId, revision, operationId, 'UPDATE', changePayload, now);
  return { serverRevision: revision, entityId: result.rows[0].id, changeId: change.rows[0].change_id, committedAt: change.rows[0].committed_at };
}

async function executeUpdateBatchSettings(client, companyId, operationId, payload, envelope, options = {}) {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1 || ':batch-settings'))`, [companyId]);
  const currentResult = await client.query(`SELECT server_revision, available_sizes_json FROM company_batch_settings WHERE company_id = $1 FOR UPDATE`, [companyId]);
  const current = currentResult.rows[0];
  const revision = assertBaseRevision({ baseRevision: envelope.baseRevision }, current?.server_revision || 0, 'Batch settings');
  const availableSizes = payload.availableSizes === undefined
    ? (current?.available_sizes_json || [])
    : payload.availableSizes;
  const now = new Date().toISOString();
  await client.query(`INSERT INTO company_batch_settings (company_id, available_sizes_json, server_revision, updated_at)
    VALUES ($1, $2::jsonb, $3, $4)
    ON CONFLICT (company_id) DO UPDATE SET available_sizes_json = excluded.available_sizes_json,
      server_revision = excluded.server_revision, updated_at = excluded.updated_at`,
  [companyId, JSON.stringify(availableSizes), revision, now]);
  for (const config of payload.configs || []) {
    const modelId = await assertActiveModel(client, companyId, config.modelId);
    await client.query(`INSERT INTO patta_batch_settings (
       company_id, model_id, party_number, is_custom_party, total_ish_soni, color, sizes_json, size_names_json, server_revision, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, 1, $9)
    ON CONFLICT (company_id, model_id) DO UPDATE SET party_number = excluded.party_number,
      is_custom_party = excluded.is_custom_party, total_ish_soni = excluded.total_ish_soni,
       color = excluded.color, sizes_json = excluded.sizes_json,
       size_names_json = COALESCE(excluded.size_names_json, patta_batch_settings.size_names_json),
      server_revision = patta_batch_settings.server_revision + 1, updated_at = excluded.updated_at`,
    [companyId, modelId, config.partyNumber, config.isCustomParty, config.totalIshSoni, config.color || null,
       JSON.stringify(config.sizes || {}), config.sizeNames == null ? null : JSON.stringify(config.sizeNames), now]);
  }
  const change = await appendChange(client, companyId, 'batch_settings', companyId, revision, operationId,
    'UPDATE', { ...payload, availableSizes, companyId, serverRevision: revision }, now);
  return { serverRevision: revision, entityId: companyId, changeId: change.rows[0].change_id, committedAt: change.rows[0].committed_at };
}

async function executeCompletePattaBatch(client, companyId, operationId, payload, canonicalJson, options = {}) {
  const { isLegacyPattaBatch, capturedPattaRange } = require('../../../../packages/domain/legacyPattaBatch.cjs');
  const legacy = isLegacyPattaBatch(payload);
  const numbers = [...new Set(payload.parties.map((party) => party.partyNumber))].sort();
  if (numbers.length !== payload.parties.length) throw workbookError('ACTIVE_PARTY_EXISTS', 'Batch contains duplicate party numbers');
  for (const partyNumber of numbers) {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1 || ':party:' || $2))`, [companyId, partyNumber]);
  }
  let lastChangeId = 0;
  const canonicalPartyIds = [];
  for (const party of payload.parties) {
    const partyAlias = await client.query(`SELECT canonical_party_id FROM party_id_aliases
      WHERE company_id = $1 AND legacy_party_id = $2`, [companyId, party.partyRecordId]);
    const canonicalPartyRecordId = partyAlias.rows[0]?.canonical_party_id || party.partyRecordId;
    canonicalPartyIds.push(canonicalPartyRecordId);
    const canonicalParty = canonicalPartyRecordId === party.partyRecordId
      ? party : { ...party, partyRecordId: canonicalPartyRecordId };
    const existing = await client.query(`SELECT p.*,
      EXISTS (SELECT 1 FROM legacy_party_collision_exceptions e
        WHERE e.company_id = p.company_id AND e.party_id = p.id AND e.status = 'ACTIVE') AS is_protected
      FROM parties p WHERE p.company_id = $1 AND p.id = $2 FOR UPDATE`, [companyId, canonicalPartyRecordId]);
    let mutation;
    if (existing.rows.length) {
      if (legacy) {
        // Bootstrap or another accepted command may already carry this issuance.
        // Certify only matching paper, without reopening or overwriting the party.
        const current = existing.rows[0];
        const modelAlias = await client.query(`SELECT canonical_model_id FROM model_id_aliases
          WHERE company_id=$1 AND legacy_model_id=$2`, [companyId, canonicalParty.modelId]);
        const range = capturedPattaRange(canonicalParty);
        const sameQuantity = (a, b) => a == null ? b == null : b != null && Number(a) === Number(b);
        if (!range || current.party_number !== canonicalParty.partyNumber
          || current.model_id !== (modelAlias.rows[0]?.canonical_model_id || canonicalParty.modelId)
          || Number(current.patta_count) !== canonicalParty.pattaCount
          || Number(current.patta_start_number) !== range.start || Number(current.patta_end_number) !== range.end
          || !sameQuantity(current.ish_soni_per_patta, canonicalParty.ishSoniPerPatta)
          || canonicalStringify(current.sizes_json || {}) !== canonicalStringify(canonicalParty.sizes || {})
          || (canonicalParty.sizeOrder != null && canonicalStringify(current.size_order_json) !== canonicalStringify(canonicalParty.sizeOrder))) {
          throw workbookError('LEGACY_PATTA_ISSUANCE_CONFLICT', 'Stored party does not match the original printed issuance');
        }
        continue;
      }
      if (existing.rows[0].is_protected) continue;
      const itemEnvelope = { baseRevision: canonicalParty.baseRevision };
      mutation = await executeUpdateParty(client, companyId, operationId, canonicalParty, canonicalStringify(canonicalParty), itemEnvelope);
    } else {
      mutation = await options.executeCreateParty(client, companyId, operationId, canonicalParty, canonicalStringify(canonicalParty),
        { preservePrintedRange: legacy });
    }
    lastChangeId = Number(mutation.changeId || lastChangeId);
  }
  // Old completed paper is an issuance, not permission to overwrite today's
  // draft settings. Modern commands still require the exact captured CAS base.
  if (!legacy) {
    if (!Number.isSafeInteger(payload.batchSettingsBaseRevision) || payload.batchSettingsBaseRevision < 0) {
      throw workbookError('REVISION_CONFLICT', 'Batch settings revision is missing; reload before printing');
    }
    const settings = await executeUpdateBatchSettings(client, companyId, operationId, {
      availableSizes: payload.availableSizes,
      configs: payload.configs
    }, { baseRevision: payload.batchSettingsBaseRevision });
    lastChangeId = Math.max(lastChangeId, Number(settings.changeId || 0));
  }
  const batchChange = await appendChange(client, companyId, 'patta_batch', payload.batchId, 1, operationId, 'INSERT',
    { batchId: payload.batchId, parties: canonicalPartyIds }, new Date().toISOString());
  lastChangeId = Number(batchChange.rows[0].change_id);
  return { serverRevision: 1, entityId: payload.batchId, changeId: lastChangeId, committedAt: batchChange.rows[0].committed_at };
}

async function executeCompletePartySeries(client, companyId, operationId, payload) {
  const period = await client.query(`SELECT id, start_date::text AS start_date, end_date::text AS end_date FROM periods WHERE company_id = $1 AND id = $2 AND is_closed = 0 FOR UPDATE`, [companyId, payload.periodId]);
  if (!period.rows.length) throw workbookError('PERIOD_NOT_FOUND', `Open period "${payload.periodId}" was not found`);
  if (payload.endDate < calendarDate(period.rows[0].start_date) || (period.rows[0].end_date && payload.endDate > calendarDate(period.rows[0].end_date))) {
    throw workbookError('INVALID_PERIOD_RANGE', 'Party series close date is outside the open period');
  }
   const eligible = await client.query(`SELECT p.id, p.server_revision, p.closed_at, p.month_closed_period_id
     FROM parties p WHERE p.company_id = $1 AND p.is_archived = FALSE AND p.ended_at IS NULL
       AND ((p.status != 'CLOSED' AND p.is_closed = 0) OR EXISTS (
         SELECT 1 FROM periods closed WHERE closed.company_id = p.company_id AND closed.id = p.month_closed_period_id
           AND closed.is_closed = 1 AND closed.close_operation_id IS NOT NULL))
     ORDER BY p.id FOR UPDATE`, [companyId]);
   if (payload.finishScopeHash) {
     const { finishScopeHash } = require('../../../../packages/domain/pattaFinishScope.cjs');
     const [settings, sequence] = await Promise.all([
       client.query('SELECT server_revision FROM company_batch_settings WHERE company_id = $1', [companyId]),
       client.query('SELECT next_patta_number FROM company_patta_sequences WHERE company_id = $1', [companyId])
     ]);
     const actualHash = finishScopeHash({ companyId, periodId: payload.periodId,
       parties: eligible.rows.map((p) => ({ id: p.id, expectedRevision: Number(p.server_revision || 0) })),
       batchSettingsRevision: Number(settings.rows[0]?.server_revision || 0),
       nextPattaNumber: Number(sequence.rows[0]?.next_patta_number || 1) });
     if (actualHash !== payload.finishScopeHash) throw workbookError('FINISH_SCOPE_CHANGED', 'Party series changed; reload before finishing');
   }
   if (!eligible.rows.length) return { serverRevision: 0, entityId: payload.periodId, changeId: 0, committedAt: new Date().toISOString() };
   const now = new Date().toISOString();
   let lastChangeId = 0;
   for (const selected of eligible.rows) {
     const updated = await client.query(`UPDATE parties SET status = 'CLOSED', is_closed = 1,
       closed_at = COALESCE(closed_at, $1), ended_at = $1, ended_operation_id = $2,
       server_revision = server_revision + 1, updated_at = $1
       WHERE company_id = $3 AND id = $4 AND ended_at IS NULL RETURNING server_revision, closed_at`,
     [now, operationId, companyId, selected.id]);
     const party = updated.rows[0];
     const change = await appendChange(client, companyId, 'party', selected.id, party.server_revision, operationId, 'UPDATE',
       { partyRecordId: selected.id, status: 'CLOSED', isClosed: true, closedAt: party.closed_at instanceof Date ? party.closed_at.toISOString() : party.closed_at,
         endedAt: now, endedOperationId: operationId, monthClosedPeriodId: selected.month_closed_period_id }, now);
    lastChangeId = Number(change.rows[0].change_id);
  }
  // The new series starts at patta 1: every gap left by deleted parties closes.
  const endedArchived = await client.query(`UPDATE parties SET is_reusable = FALSE, ended_at = $1, ended_operation_id = $2,
      server_revision = server_revision + 1, updated_at = $1
    WHERE company_id = $3 AND is_archived = TRUE AND ended_at IS NULL RETURNING id, server_revision, closed_at`,
  [now, operationId, companyId]);
  for (const party of endedArchived.rows) {
    const change = await appendChange(client, companyId, 'party', party.id, party.server_revision, operationId, 'UPDATE',
      { partyRecordId: party.id, status: 'CLOSED', isClosed: true, isArchived: true, isReusable: false,
        closedAt: party.closed_at instanceof Date ? party.closed_at.toISOString() : party.closed_at,
        endedAt: now, endedOperationId: operationId }, now);
    lastChangeId = Number(change.rows[0].change_id);
  }
  const tickets = await client.query(`UPDATE tickets SET is_closed = 1, server_revision = server_revision + 1
    WHERE company_id = $1 AND (period_id = $2 OR (period_id IS NULL AND submitted_at::date >= $3::date AND submitted_at::date <= $4::date))
      AND is_closed = 0 RETURNING id, server_revision`, [companyId, payload.periodId, period.rows[0].start_date, payload.endDate]);
  for (const ticket of tickets.rows) {
    const change = await appendChange(client, companyId, 'ticket', ticket.id, ticket.server_revision, operationId, 'UPDATE',
      { ticketId: ticket.id, isClosed: true }, now);
    lastChangeId = Number(change.rows[0].change_id);
  }
  const [modelRows, settingsRows] = await Promise.all([
    client.query(`SELECT id, color FROM models WHERE company_id = $1 AND status = 'ACTIVE' ORDER BY id`, [companyId]),
    client.query(`SELECT available_sizes_json FROM company_batch_settings WHERE company_id = $1`, [companyId])
  ]);
  const availableSizes = settingsRows.rows[0]?.available_sizes_json || [];
  const configs = modelRows.rows.map((model) => ({
    modelId: model.id,
    partyNumber: '',
    isCustomParty: false,
    totalIshSoni: '',
    color: model.color || 'Кора',
    sizes: Object.fromEntries(availableSizes.map((size) => [size, '']))
  }));
  await executeUpdateBatchSettings(client, companyId, operationId, { configs }, { baseRevision: null }, { skipRevision: true });
  await client.query(`INSERT INTO company_patta_sequences(company_id, next_patta_number)
    VALUES ($1, 1) ON CONFLICT (company_id) DO NOTHING`, [companyId]);
  await client.query(`UPDATE company_patta_sequences SET next_patta_number = 1, updated_at = NOW()
    WHERE company_id = $1`, [companyId]);
  const seriesChange = await appendChange(client, companyId, 'party_series', payload.periodId, 1, operationId, 'UPDATE',
     { periodId: payload.periodId, partiesClosed: eligible.rows.length, ticketsClosed: tickets.rows.length,
      pattaSequenceReset: true, nextPattaNumber: 1 }, now);
  lastChangeId = Number(seriesChange.rows[0].change_id);
  return { serverRevision: 1, entityId: payload.periodId, changeId: lastChangeId, committedAt: now };
}

async function executeArchivePartyHistory(client, companyId, operationId, payload) {
  const ids = [...payload.partyRecordIds].sort();
  const current = await client.query(`SELECT p.id, p.is_archived, p.is_reusable, p.ended_at, p.month_closed_period_id,
      EXISTS (SELECT 1 FROM tickets t WHERE t.company_id = p.company_id AND t.party_record_id = p.id
        AND t.status <> 'VOIDED') AS has_ticket
    FROM parties p WHERE p.company_id = $1 AND p.id = ANY($2::varchar[]) ORDER BY p.id FOR UPDATE OF p`, [companyId, ids]);
  const foundIds = current.rows.map((row) => row.id);
  const foundIdSet = new Set(foundIds);
  const missingIds = ids.filter((id) => !foundIdSet.has(id));
  const now = new Date().toISOString();
  let lastChangeId = 0;
  for (const row of current.rows) {
    // Only a party deleted in the current open month before any ticket gives
    // its numbers back; anything else is hidden but its numbers stay frozen.
    // Archiving an archived party again keeps its earlier decision, so a
    // second PC's delete cannot freeze numbers that were already reprinted.
    const reusable = row.is_archived
      ? row.is_reusable === true
      : !row.ended_at && !row.month_closed_period_id && !row.has_ticket;
    const updated = await client.query(`UPDATE parties SET status = 'CLOSED', is_closed = 1, is_archived = TRUE, is_reusable = $4,
      closed_at = COALESCE(closed_at, $1), server_revision = server_revision + 1, updated_at = $1
      WHERE company_id = $2 AND id = $3 RETURNING server_revision`, [now, companyId, row.id, reusable]);
    const change = await appendChange(client, companyId, 'party', row.id, updated.rows[0].server_revision, operationId, 'UPDATE',
      { partyRecordId: row.id, status: 'CLOSED', isClosed: true, isArchived: true, isReusable: reusable, closedAt: now }, now);
    lastChangeId = Number(change.rows[0].change_id);
  }
  const aggregate = await appendChange(client, companyId, 'party_history', companyId, 1, operationId, 'UPDATE',
    { partyRecordIds: foundIds, missingPartyRecordIds: missingIds, archivedAt: now }, now);
  lastChangeId = Number(aggregate.rows[0].change_id);
  return { serverRevision: 1, entityId: companyId, changeId: lastChangeId, committedAt: now };
}

async function executeWorkbookOperation(client, companyId, operationId, commandType, payload, canonicalJson, envelope, options = {}) {
  switch (commandType) {
    case 'UpsertModel': return executeUpsertModel(client, companyId, operationId, payload, canonicalJson, envelope);
    case 'DeactivateModel': return executeDeactivateModel(client, companyId, operationId, payload, envelope);
    case 'UpsertWorker': return executeUpsertWorker(client, companyId, operationId, payload, canonicalJson, envelope, options);
    case 'DeactivateWorker': return executeDeactivateWorker(client, companyId, operationId, payload, envelope, options);
    case 'ActivateWorker': return executeActivateWorker(client, companyId, operationId, payload, envelope, options);
    case 'CreatePeriod': return executeCreatePeriod(client, companyId, operationId, payload, envelope);
    case 'UpdatePeriod': return executeUpdatePeriod(client, companyId, operationId, payload, envelope);
    case 'ClosePeriod': return executeClosePeriod(client, companyId, operationId, payload, canonicalJson, envelope);
    case 'UpdateParty': return executeUpdateParty(client, companyId, operationId, payload, canonicalJson, envelope);
    case 'ArchivePartyHistory': return executeArchivePartyHistory(client, companyId, operationId, payload);
    case 'UpdateBatchSettings': return executeUpdateBatchSettings(client, companyId, operationId, payload, envelope);
    case 'CompletePattaBatch': return executeCompletePattaBatch(client, companyId, operationId, payload, canonicalJson, options);
    case 'CompletePartySeries': return executeCompletePartySeries(client, companyId, operationId, payload);
    case 'DeleteTicket': return executeDeleteTicket(client, companyId, operationId, payload);
    default: throw workbookError('UNKNOWN_COMMAND', `Unsupported workbook command type: ${commandType}`);
  }
}

async function executeDeleteTicket(client, companyId, operationId, payload) {
  const current = await client.query(`SELECT id, status, is_closed FROM tickets
    WHERE company_id = $1 AND id = $2 FOR UPDATE`, [companyId, payload.ticketId]);
  if (!current.rows.length) throw workbookError('TICKET_NOT_FOUND', `Ticket "${payload.ticketId}" was not found`);
  if (current.rows[0].status === 'VOIDED') throw workbookError('TICKET_ALREADY_DELETED', 'Ticket has already been deleted');
  if (current.rows[0].is_closed) throw workbookError('TICKET_PERIOD_CLOSED', 'Tickets in a closed period cannot be deleted');
  const now = new Date().toISOString();
  const updated = await client.query(`UPDATE tickets SET status = 'VOIDED', server_revision = server_revision + 1
    WHERE company_id = $1 AND id = $2 RETURNING server_revision`, [companyId, payload.ticketId]);
  const change = await appendChange(client, companyId, 'ticket', payload.ticketId, updated.rows[0].server_revision,
    operationId, 'UPDATE', { ticketId: payload.ticketId, status: 'VOIDED' }, now);
  return { serverRevision: updated.rows[0].server_revision, entityId: payload.ticketId,
    changeId: Number(change.rows[0].change_id), committedAt: now };
}

async function getPeriodArchive(pool, companyId, periodId) {
  const result = await pool.query(`SELECT archive_json, sha256, archived_at FROM period_archives WHERE company_id = $1 AND period_id = $2`, [companyId, periodId]);
  if (!result.rows.length) throw workbookError('PERIOD_ARCHIVE_NOT_FOUND', `Archive for period "${periodId}" was not found`);
  return result.rows[0];
}

module.exports = {
  executeWorkbookOperation,
  readPeriodArchiveSource,
  getPeriodArchive,
  appendChange
};
