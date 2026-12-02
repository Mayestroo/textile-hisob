'use strict';

/**
 * SQLite Projection Read Adapter (Narrow Test/Verification Seam)
 * Phase 2 — Step 2
 *
 * Provides read-only fact extraction from Step 1 SQLite database for parity
 * verification and deterministic projection testing.
 *
 * This module is read-only. It does not redirect legacy JSON reads or write
 * projection caches;  callers explicitly opt into its canonical projection.
 */

const { getCompanyDatabase } = require('../core/databaseManager.cjs');
const { partyPattaNumbers, releasedPattaNumbers } = require('../../../../../packages/domain/pattaSequence.cjs');

/**
 * Loads normalized TicketFact objects from SQLite for a given company.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {string} companyId
 * @returns {Array<object>} Array of TicketFact objects
 */
function loadTicketFactsFromSqlite(db, companyId, period = null) {
  const periodFilter = period
    ? ` AND (
        t.period_id = ? OR (
          t.period_id IS NULL AND date(t.submitted_at) >= date(?)
          AND (? IS NULL OR date(t.submitted_at) <= date(?))
        )
      )`
    : '';
  const periodParams = period
    ? [period.id, period.startDate, period.endDate || null, period.endDate || null]
    : [];
  const ticketsQuery = db.prepare(`
     SELECT t.id, t.model_id, t.period_id, t.party_number, t.party_record_id, t.patta_number, t.qty,
            t.size, t.color, t.konveyer, t.status, t.is_closed, t.server_revision, t.submitted_at
    FROM tickets t
    WHERE t.company_id = ?${periodFilter}
    ORDER BY t.id ASC
  `);
  const ticketRows = ticketsQuery.all(companyId, ...periodParams);

  const entriesQuery = db.prepare(`
    SELECT e.id, e.ticket_id, e.op_name, e.worker_id, e.worker_name_snapshot,
           e.rate_snapshot, e.brak, e.qty
    FROM ticket_entries e
    INNER JOIN tickets t ON t.id = e.ticket_id AND t.company_id = e.company_id
    WHERE e.company_id = ? AND t.company_id = ?${periodFilter}
    ORDER BY e.id ASC
  `);
  const entryRows = entriesQuery.all(companyId, companyId, ...periodParams);

  // Group entries by ticket_id
  const entriesByTicket = new Map();
  for (const e of entryRows) {
    let list = entriesByTicket.get(e.ticket_id);
    if (!list) {
      list = [];
      entriesByTicket.set(e.ticket_id, list);
    }
    list.push({
      entryId: e.id,
      workerId: e.worker_id,
      opName: e.op_name,
      workerNameSnapshot: e.worker_name_snapshot,
      rateSnapshot: e.rate_snapshot !== null ? Number(e.rate_snapshot) : undefined,
      qty: Number(e.qty),
      brak: e.brak || undefined
    });
  }

  return ticketRows.map((t) => ({
    id: t.id,
    ticketId: t.id,
    companyId,
    modelId: t.model_id,
    periodId: t.period_id || undefined,
    partyNumber: t.party_number,
    partyRecordId: t.party_record_id,
    pattaNumber: t.patta_number,
    qty: Number(t.qty),
    size: t.size,
    color: t.color,
    konveyer: t.konveyer,
    status: t.status,
    isClosed: Boolean(t.is_closed),
    serverRevision: Number(t.server_revision || 0),
    submittedAt: t.submitted_at,
    entries: entriesByTicket.get(t.id) || []
  }));
}

// Read-only picker data. Keep closed periods available without changing the open-period workbook projection.
function loadAdjustmentSources(db, companyId, modelId, workerId, opName) {
  return db.prepare(`SELECT t.id AS originalTicketId, e.id AS originalEntryId,
      t.period_id AS originalPeriodId, p.name AS periodName, p.start_date AS periodStartDate,
      e.rate_snapshot AS originalRateSnapshot, t.party_number AS partyNumber, t.patta_number AS pattaNumber
    FROM ticket_entries e
    JOIN tickets t ON t.id = e.ticket_id AND t.company_id = e.company_id
    LEFT JOIN periods p ON p.id = t.period_id AND p.company_id = t.company_id
    WHERE e.company_id = ? AND t.company_id = ? AND t.model_id = ?
      AND e.worker_id = ? AND e.op_name = ? AND t.status = 'CONFIRMED'
    ORDER BY t.submitted_at DESC, t.id, e.id`)
    .all(companyId, companyId, modelId, workerId, opName);
}

/**
 * Loads ProductionAdjustmentFact objects from SQLite if available.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {string} companyId
 * @returns {Array<object>} Array of ProductionAdjustmentFact objects
 */
function loadProductionAdjustmentFactsFromSqlite(db, companyId) {
  // Check if production_adjustments table exists
  const tableCheck = db.prepare(`
    SELECT count(*) as count FROM sqlite_master WHERE type='table' AND name='production_adjustments'
  `).get();

  if (!tableCheck || tableCheck.count === 0) {
    return [];
  }

  const query = db.prepare(`
    SELECT adjustment_id, company_id, model_id, worker_id, op_name, delta_qty,
           reason, status, provenance, created_at, created_by, original_adjustment_id,
           original_ticket_id, original_entry_id, original_period_id, original_rate_snapshot, attribution_status
    FROM production_adjustments
    WHERE company_id = ?
    ORDER BY adjustment_id ASC
  `);
  const rows = query.all(companyId);

  return rows.map((r) => ({
    adjustmentId: r.adjustment_id,
    companyId: r.company_id,
    modelId: r.model_id,
    workerId: r.worker_id,
    opName: r.op_name,
    deltaQty: Number(r.delta_qty),
    reason: r.reason,
    status: r.status,
    provenance: r.provenance,
    createdAt: r.created_at,
    createdBy: r.created_by,
    originalAdjustmentId: r.original_adjustment_id || undefined,
    originalTicketId: r.original_ticket_id,
    originalEntryId: r.original_entry_id,
    originalPeriodId: r.original_period_id,
    originalRateSnapshot: r.original_rate_snapshot,
    attributionStatus: r.attribution_status
  }));
}

const { buildHisobProjections } = require('./projectionEngine.cjs');

function parseJson(value, fallback) {
  if (typeof value !== 'string' || value.trim() === '') return fallback;
  try {
    const parsed = JSON.parse(value);
    return parsed === null || parsed === undefined ? fallback : parsed;
  } catch {
    return fallback;
  }
}

function loadModelsFromSqlite(db, companyId, projections) {
  const rows = db.prepare(`
    SELECT id, company_id, name, hisob_sheet_name, title, party, color, size,
           operations_json, patta_ops_order_json, server_revision
    FROM models
    WHERE company_id = ? AND status = 'ACTIVE'
    ORDER BY id ASC
  `).all(companyId);

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    hisobSheetName: row.hisob_sheet_name || `${row.name}-hisob`,
    title: row.title || `Model- ${row.name}`,
    party: row.party || '',
    color: row.color || '',
    size: row.size || '',
    operations: parseJson(row.operations_json, []),
    pattaOpsOrder: parseJson(row.patta_ops_order_json, []),
    serverRevision: Number(row.server_revision || 0),
    hisobQuantities: projections.optimistic[row.id] || {}
  }));
}

function loadWorkersFromSqlite(db, companyId, periodId = null) {
  const rows = db.prepare(`
    SELECT id, company_id, name, staj, role, status, server_revision,
            COALESCE((
              SELECT SUM(a.amount)
             FROM worker_adjustments a
              WHERE a.company_id = w.company_id
                AND a.worker_id = w.id
                AND (? IS NULL OR a.period_id = ?)
                AND a.type = 'AVANS'
                AND a.status = 'POSTED'
           ), 0) AS avans,
           COALESCE((
             SELECT SUM(a.amount)
             FROM worker_adjustments a
              WHERE a.company_id = w.company_id
                AND a.worker_id = w.id
                AND (? IS NULL OR a.period_id = ?)
                AND a.type = 'JARIMA'
                AND a.status = 'POSTED'
            ), 0) AS jarima,
            COALESCE((
              SELECT SUM(a.amount)
              FROM worker_adjustments a
               WHERE a.company_id = w.company_id
                 AND a.worker_id = w.id
                 AND a.period_id = ?
                 AND a.type = 'OKLAD'
                 AND a.status = 'POSTED'
            ), 0) AS oklad,
            COALESCE((
              SELECT SUM(a.amount)
              FROM worker_adjustments a
               WHERE a.company_id = w.company_id
                 AND a.worker_id = w.id
                 AND a.period_id = ?
                 AND a.type = 'MAGAZIN'
                 AND a.status = 'POSTED'
            ), 0) AS magazin,
            updated_at
    FROM workers w
    WHERE company_id = ? AND status = 'ACTIVE'
    ORDER BY id ASC
  `).all(periodId, periodId, periodId, periodId, periodId, periodId, companyId);

  return rows.map((row) => ({
    id: Number(row.id),
    name: row.name,
    staj: Number(row.staj || 0),
    role: row.role || undefined,
    status: row.status,
    serverRevision: Number(row.server_revision || 0),
    avans: Number(row.avans || 0),
    jarima: Number(row.jarima || 0),
    oklad: Number(row.oklad || 0),
    magazin: Number(row.magazin || 0),
    updatedAt: row.updated_at ? Date.parse(row.updated_at) || undefined : undefined
  }));
}

function compressPattaNumbers(numbers) {
  const ranges = [];
  for (const number of numbers) {
    const last = ranges[ranges.length - 1];
    if (last && number === last.end + 1) last.end = number;
    else ranges.push({ start: number, end: number });
  }
  return ranges;
}

function loadPartiesFromSqlite(db, companyId) {
  const rows = db.prepare(`
     SELECT p.id, p.company_id, p.party_number,
            COALESCE(a.canonical_model_id, p.model_id) AS model_id,
             p.model_name, p.color,
            patta_count, cumulative_patta_count, ish_soni_per_patta,
             total_ish_soni, ish_soni, cumulative_ish_soni, sizes_json, size_order_json,
             printed_at, is_closed, closed_at, ended_at, ended_operation_id, month_closed_period_id, archived_patta_numbers_json,
            status, server_revision, p.patta_numbers_json,
            COALESCE(p.patta_start_number, r.patta_start_number) AS patta_start_number,
            COALESCE(p.patta_end_number, r.patta_end_number) AS patta_end_number
     FROM parties p
     LEFT JOIN model_id_aliases a ON a.company_id = p.company_id AND a.legacy_model_id = p.model_id
     LEFT JOIN protected_party_patta_ranges r ON r.company_id = p.company_id AND r.party_record_id = p.id
     WHERE p.company_id = ? AND p.is_archived = 0
     ORDER BY p.created_at ASC, p.id ASC
  `).all(companyId);

  return rows.map((row) => ({
    id: row.id,
    companyId: row.company_id,
    partyNumber: row.party_number,
    modelId: row.model_id,
    modelName: row.model_name || '',
    color: row.color || '',
    pattaCount: Number(row.patta_count || 0),
    cumulativePattaCount: Number(row.cumulative_patta_count || 0),
    pattaStartNumber: row.patta_start_number === null ? undefined : Number(row.patta_start_number),
    pattaEndNumber: row.patta_end_number === null ? undefined : Number(row.patta_end_number),
    ...(row.patta_numbers_json ? { pattaNumbers: partyPattaNumbers({ patta_numbers_json: row.patta_numbers_json }) } : {}),
    ishSoniPerPatta: row.ish_soni_per_patta === null ? undefined : Number(row.ish_soni_per_patta),
    totalIshSoni: row.total_ish_soni === null ? undefined : Number(row.total_ish_soni),
    ishSoni: Number(row.ish_soni || 0),
    cumulativeIshSoni: Number(row.cumulative_ish_soni || 0),
    sizes: parseJson(row.sizes_json, {}),
    ...(row.size_order_json == null ? {} : { sizeOrder: parseJson(row.size_order_json, []) }),
    printedAt: row.printed_at || undefined,
    isClosed: Boolean(row.is_closed) || row.status === 'CLOSED',
    closedAt: row.closed_at || undefined,
    endedAt: row.ended_at || null,
    endedOperationId: row.ended_operation_id || null,
    monthClosedPeriodId: row.month_closed_period_id || null,
    archivedPattaNumbers: parseJson(row.archived_patta_numbers_json, []),
    serverRevision: Number(row.server_revision || 0)
  }));
}

function loadPeriodsFromSqlite(db, companyId) {
  const rows = db.prepare(`
     SELECT id, company_id, name, start_date, end_date, is_closed, closed_at, close_operation_id,
           notes, archive_filename, status, server_revision
    FROM periods
    WHERE company_id = ?
    ORDER BY start_date DESC, id DESC
  `).all(companyId);

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    startDate: row.start_date,
    endDate: row.end_date || undefined,
    isClosed: Boolean(row.is_closed),
    closedAt: row.closed_at || undefined,
    closeOperationId: row.close_operation_id || null,
    notes: row.notes || undefined,
    archiveFilename: row.archive_filename || undefined,
    serverRevision: Number(row.server_revision || 0)
  }));
}

function loadBatchSettingsFromSqlite(db, companyId, models) {
  const companySettings = db.prepare(`
    SELECT available_sizes_json, server_revision FROM company_batch_settings WHERE company_id = ?
  `).get(companyId);
  const pending = db.prepare(`SELECT COUNT(*) AS count FROM local_outbox
    WHERE company_id = ? AND status IN ('PENDING', 'SENDING')
      AND (command_type = 'UpdateBatchSettings' OR (command_type = 'CompletePattaBatch'
        AND json_type(payload_json, '$.batchSettingsBaseRevision') = 'integer'))`).get(companyId);
  const configRows = db.prepare(`
    SELECT model_id, party_number, is_custom_party, total_ish_soni, color, sizes_json, size_names_json
    FROM patta_batch_settings WHERE company_id = ?
  `).all(companyId);
  const configs = Object.fromEntries(configRows.map((row) => [row.model_id, {
    partyNumber: row.party_number || '',
    isCustomParty: Boolean(row.is_custom_party),
    totalIshSoni: row.total_ish_soni || '',
    color: row.color || undefined,
    sizes: parseJson(row.sizes_json, {}),
    sizeNames: row.size_names_json == null ? null : parseJson(row.size_names_json, [])
  }]));
  for (const model of models) {
    if (!configs[model.id]) {
      configs[model.id] = {
        partyNumber: '',
        isCustomParty: false,
        totalIshSoni: '',
        color: model.color || undefined,
        sizes: {}
      };
    }
  }
  return {
    availableSizes: parseJson(companySettings?.available_sizes_json, []),
    batchSettingsServerRevision: Number(companySettings?.server_revision || 0),
    batchSettingsPrintRevision: Number(companySettings?.server_revision || 0) + Number(pending.count),
    pattaBatchConfigs: configs
  };
}

function loadPeriodArchiveFromSqlite(db, companyId, periodId) {
  const row = db.prepare(`
    SELECT archive_json, sha256, archived_at
    FROM period_archives WHERE company_id = ? AND period_id = ?
  `).get(companyId, periodId);
  if (!row) return null;
  return {
    data: parseJson(row.archive_json, null),
    sha256: row.sha256,
    archivedAt: row.archived_at
  };
}

function loadTicketFormsFromSqlite(db, companyId) {
  const rows = db.prepare(`
    SELECT model_id, form_json FROM local_ticket_forms WHERE company_id = ?
  `).all(companyId);
  return Object.fromEntries(rows.map((row) => [row.model_id, parseJson(row.form_json, {})]));
}

function toSubmittedTicket(fact) {
  return {
    id: fact.ticketId,
    companyId: fact.companyId,
    modelId: fact.modelId,
    periodId: fact.periodId,
    partyNumber: fact.partyNumber,
    partyRecordId: fact.partyRecordId || undefined,
    pattaNumber: Number(fact.pattaNumber),
    qty: Number(fact.qty),
    size: fact.size || undefined,
    color: fact.color || undefined,
    konveyer: fact.konveyer || undefined,
    status: fact.status,
    isClosed: fact.isClosed,
    serverRevision: fact.serverRevision,
    submittedAt: fact.submittedAt,
    entries: (fact.entries || []).map((entry) => ({
      entryId: entry.entryId,
      opName: entry.opName,
      workerId: entry.workerId,
      workerName: entry.workerNameSnapshot || '',
      workerNameSnapshot: entry.workerNameSnapshot || undefined,
      rateSnapshot: entry.rateSnapshot,
      qty: Number(entry.qty),
      brak: entry.brak
    }))
  };
}

/**
 * Loads the legacy-shaped workbook projection from canonical SQLite facts.
 * Every query is company-scoped and this function performs no SQLite writes.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {string} companyId
 * @returns {object}
 */
function loadWorkbookProjectionFromSqlite(db, companyId) {
  const periods = loadPeriodsFromSqlite(db, companyId);
  const openPeriod = periods.find((period) => !period.isClosed);
  const visiblePeriod = openPeriod || periods[0];
  const tickets = loadTicketFactsFromSqlite(db, companyId, visiblePeriod);
  const visibleTickets = tickets.filter((ticket) => ticket.status !== 'VOIDED' && ticket.status !== 'PENDING_DELETE');
   const productionAdjustments = loadProductionAdjustmentFactsFromSqlite(db, companyId)
     .filter((adjustment) => visiblePeriod && adjustment.originalPeriodId === visiblePeriod.id);
  const projections = buildHisobProjections({ tickets: visibleTickets, productionAdjustments });
  const models = loadModelsFromSqlite(db, companyId, projections);
   const workers = loadWorkersFromSqlite(db, companyId, visiblePeriod?.id || null);
  const printedPartyHistory = loadPartiesFromSqlite(db, companyId);
  const batchSettings = loadBatchSettingsFromSqlite(db, companyId, models);
  // Tickets whose submission the server holds for allocation review were never
  // accepted. Mark them so the Patta screen can let the operator re-enter the
  // patta correctly instead of reporting it as already submitted.
  const reviewTicketIds = new Set(db.prepare(`SELECT entity_id FROM local_outbox
    WHERE company_id = ? AND command_type = 'SubmitTicket' AND status = 'CONFLICT'
      AND (last_error LIKE '%ALLOCATION_REVIEW_REQUIRED%' OR error_message LIKE '%ALLOCATION_REVIEW_REQUIRED%')`)
    .all(companyId).map((row) => row.entity_id));
  const submittedTickets = visibleTickets.map((fact) => ({
    ...toSubmittedTicket(fact),
    ...(reviewTicketIds.has(fact.ticketId) && fact.status === 'PENDING_SYNC' ? { allocationReview: true } : {})
  }));
  const nextPattaNumber = Number(db.prepare(`SELECT next_patta_number FROM company_patta_sequences WHERE company_id = ?`)
    .get(companyId)?.next_patta_number || 1);
  // Only numbers released in the current open month (deleted before any
  // ticket) and not held again by an active party are offered for reuse.
  const allocationRows = db.prepare(`SELECT p.patta_numbers_json,
      COALESCE(p.patta_start_number, r.patta_start_number) AS patta_start_number,
      COALESCE(p.patta_end_number, r.patta_end_number) AS patta_end_number,
      p.status, p.is_closed, p.is_archived, p.is_reusable, p.ended_at, p.month_closed_period_id
    FROM parties p LEFT JOIN protected_party_patta_ranges r
      ON r.company_id = p.company_id AND r.party_record_id = p.id
    WHERE p.company_id = ?`).all(companyId);
  const reusablePattaRanges = compressPattaNumbers(releasedPattaNumbers({ parties: allocationRows, nextPattaNumber: Number.MAX_SAFE_INTEGER }));
   const currentPeriod = visiblePeriod || {
    id: 'period_default',
    name: 'Default period',
    startDate: new Date().toISOString().slice(0, 10),
    isClosed: false
  };
  const seriesPartyNumbers = printedPartyHistory
    .filter((party) => !party.isArchived && !party.endedAt)
    .map((party) => Number.parseInt(String(party.partyNumber), 10))
    .filter((partyNumber) => Number.isSafeInteger(partyNumber) && partyNumber > 0);
  const seriesPartyNumberSet = new Set(seriesPartyNumbers);
  let nextPartyNumber = 1;
  while (seriesPartyNumberSet.has(nextPartyNumber)) nextPartyNumber += 1;

  return {
    companyId,
    workers,
    models,
    printedPartyHistory,
    submittedTickets,
    currentPeriod,
    periods,
    nextPartyNumber,
    nextPattaNumber,
    reusablePattaRanges,
    ticketForms: loadTicketFormsFromSqlite(db, companyId),
    pattaBatchConfigs: batchSettings.pattaBatchConfigs,
    availableSizes: batchSettings.availableSizes,
    batchSettingsServerRevision: batchSettings.batchSettingsServerRevision,
    batchSettingsPrintRevision: batchSettings.batchSettingsPrintRevision,
    deletedTicketIds: [],
    deletedPartyIds: [],
    deletedWorkerIds: [],
    deletedModelIds: [],
    projections
  };
}

/**
 * Rebuilds pure domain projections for a company from authoritative SQLite facts.
 *
 * @param {string} baseUserDataPath
 * @param {string} companyId
 * @returns {object} { optimistic, accounting, breakdown }
 */
function rebuildCompanyProjections(baseUserDataPath, companyId) {
  const db = getCompanyDatabase(baseUserDataPath, companyId);
   const periods = loadPeriodsFromSqlite(db, companyId);
   const visiblePeriod = periods.find((period) => !period.isClosed) || periods[0];
   const tickets = loadTicketFactsFromSqlite(db, companyId, visiblePeriod);
   const productionAdjustments = loadProductionAdjustmentFactsFromSqlite(db, companyId)
     .filter((adjustment) => visiblePeriod && adjustment.originalPeriodId === visiblePeriod.id);
  return buildHisobProjections({ tickets, productionAdjustments });
}

module.exports = {
  loadAdjustmentSources,
  loadTicketFactsFromSqlite,
  loadProductionAdjustmentFactsFromSqlite,
  loadWorkbookProjectionFromSqlite,
  rebuildCompanyProjections,
  loadPeriodArchiveFromSqlite
};
