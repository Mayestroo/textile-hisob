'use strict';
const { ticketEntryId } = require('../../../../../packages/contracts/ticketEntryIdentity.cjs');
const { partyPattaNumbers } = require('../../../../../packages/domain/pattaSequence.cjs');

/**
 * Local Transactional Command Pipeline
 * Phase 2 — Step 3: Local Transactional Command Pipeline & Durable Outbox (Correction Pass)
 *
 * Implements the core local write seam in Electron Main.
 * Enforces:
 * - INV-01: Idempotency (one operationId = one immutable semantic command via canonical SHA-256 fingerprint)
 * - INV-02: Atomicity (canonical fact + outbox committed in ONE SQLite transaction)
 * - INV-03: Projection purity (totals never stored as mutable canonical state)
 * - INV-11: PENDING_SYNC ticket excluded from authoritative accounting
 * - Company isolation: active company, command company, DB path company must agree
 * - Model operations integrity: all ticket entries must match target model operations
 * - Causal dependency validation: sequence and dependency integrity
 */

const { isSafeCompanyId } = require('../core/companyPath.cjs');
const { getCompanyDatabase } = require('../core/databaseManager.cjs');
const { insertOutboxOperation, getOperation, updateOperationStatus, getTicketSubmitEvidence } = require('../outbox/outboxManager.cjs');
const { rebuildCompanyProjections } = require('../readers/projectionReader.cjs');
const { canonicalStringify, computePayloadHash } = require('../core/canonicalPayload.cjs');
const { assertPeriodOpen } = require('../../../../../packages/domain/periodWriteGuard.cjs');

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function createCommandError(code, message, details = {}) {
  const err = new Error(`[CommandError: ${code}] ${message}`);
  err.name = 'CommandError';
  err.code = code;
  err.details = details;
  return err;
}

function validateCompanyContext(activeCompanyId, commandCompanyId) {
  if (!commandCompanyId || typeof commandCompanyId !== 'string' || !isSafeCompanyId(commandCompanyId)) {
    throw createCommandError('INVALID_COMPANY_ID', `Invalid companyId: "${commandCompanyId}"`);
  }
  if (activeCompanyId && activeCompanyId !== commandCompanyId) {
    throw createCommandError(
      'CROSS_COMPANY_REJECTED',
      `Active company context (${activeCompanyId}) does not match command companyId (${commandCompanyId})`
    );
  }
}

function assertPositiveSafeInteger(val, fieldName) {
  if (typeof val !== 'number' || !Number.isSafeInteger(val) || val <= 0) {
    throw createCommandError(
      'INVALID_TICKET_QUANTITY',
      `Field "${fieldName}" must be a positive safe integer (> 0). Received: ${String(val)} (${typeof val})`
    );
  }
  return val;
}

function assertFiniteNumber(val, fieldName) {
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw createCommandError(
      'INVALID_QUANTITY',
      `Field "${fieldName}" must be a finite number. Received: ${String(val)} (${typeof val})`
    );
  }
  return val;
}

function assertNonEmptyString(val, fieldName) {
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw createCommandError('INVALID_FIELD', `Field "${fieldName}" must be a non-empty string. Received: ${String(val)}`);
  }
  return val.trim();
}

function assertCanonicalTicketUuid(val) {
  const ticketId = assertNonEmptyString(val, 'ticketId');
  if (!CANONICAL_UUID.test(ticketId)) {
    throw createCommandError('INVALID_TICKET_UUID', 'ticketId must be an RFC 4122 canonical UUID');
  }
  return ticketId;
}

/**
 * Validates causal dependency and sequence consistency.
 *
 * Rules:
 * - dependsOnOperationId cannot equal operationId (self-dependency rejected)
 * - when dependsOnOperationId is absent: causalSequence must be 0 (if provided, must be safe integer 0)
 * - when dependsOnOperationId is present: causalSequence must be a safe integer >= 1
 *
 * @param {string} operationId
 * @param {string|null|undefined} dependsOnOperationId
 * @param {number|null|undefined} causalSequence
 * @returns {number} Validated causal sequence integer
 */
function validateCausalOrdering(operationId, dependsOnOperationId, causalSequence) {
  if (dependsOnOperationId !== undefined && dependsOnOperationId !== null && String(dependsOnOperationId).trim() !== '') {
    const depId = String(dependsOnOperationId).trim();
    if (depId === operationId) {
      throw createCommandError(
        'SELF_CAUSAL_DEPENDENCY',
        `Operation "${operationId}" cannot depend on itself`
      );
    }
    if (causalSequence !== undefined && causalSequence !== null) {
      if (typeof causalSequence !== 'number' || !Number.isSafeInteger(causalSequence) || causalSequence < 1) {
        throw createCommandError(
          'INVALID_CAUSAL_SEQUENCE',
          `When dependsOnOperationId is present, causalSequence must be a safe integer >= 1. Received: ${String(causalSequence)}`
        );
      }
      return causalSequence;
    }
    return 1;
  } else {
    // No dependency present
    if (causalSequence !== undefined && causalSequence !== null) {
      if (typeof causalSequence !== 'number' || !Number.isSafeInteger(causalSequence) || causalSequence < 0) {
        throw createCommandError(
          'INVALID_CAUSAL_SEQUENCE',
          `causalSequence must be a non-negative safe integer (>= 0). Received: ${String(causalSequence)}`
        );
      }
      if (causalSequence !== 0) {
        throw createCommandError(
          'INVALID_CAUSAL_SEQUENCE',
          `When dependsOnOperationId is absent, causalSequence must be 0. Received: ${String(causalSequence)}`
        );
      }
    }
    return 0;
  }
}

/**
 * Executes a SubmitTicketCommand inside ONE SQLite transaction.
 *
 * @param {string} baseUserDataPath
 * @param {string} activeCompanyId
 * @param {object} command
 * @param {object} [options={}] Test-only options (failure injection hooks)
 * @param {object} [options.testHooks]
 * @param {() => void} [options.testHooks.afterFactInsert]
 * @param {() => void} [options.testHooks.afterOutboxInsert]
 * @param {() => void} [options.testHooks.beforeCommit]
 * @returns {object} CommandResult
 */
function executeSubmitTicketCommand(baseUserDataPath, activeCompanyId, command, options = {}) {
  if (!command || typeof command !== 'object') {
    throw createCommandError('INVALID_COMMAND_PAYLOAD', 'SubmitTicketCommand must be a valid object');
  }

  const companyId = assertNonEmptyString(command.companyId, 'companyId');
  validateCompanyContext(activeCompanyId, companyId);

  const commandId = assertNonEmptyString(command.commandId, 'commandId');
  const operationId = assertNonEmptyString(command.operationId, 'operationId');
  const ticketId = assertCanonicalTicketUuid(command.ticketId);
  const modelId = assertNonEmptyString(command.modelId, 'modelId');
  const partyNumber = assertNonEmptyString(command.partyNumber, 'partyNumber');
  const partyRecordId = command.partyRecordId === undefined || command.partyRecordId === null || command.partyRecordId === ''
    ? null
    : assertNonEmptyString(command.partyRecordId, 'partyRecordId');
  for (const field of ['strictParty', 'strictPatta']) {
    if (command[field] !== undefined && typeof command[field] !== 'boolean') {
      throw createCommandError('INVALID_TICKET_VALIDATION_MODE', `${field} must be a boolean when provided`);
    }
  }
  const periodId = command.periodId === undefined || command.periodId === null || command.periodId === ''
    ? null
    : assertNonEmptyString(command.periodId, 'periodId');

  if (typeof command.pattaNumber !== 'number' || !Number.isSafeInteger(command.pattaNumber) || command.pattaNumber < 0) {
    throw createCommandError(
      'INVALID_PATTA_NUMBER',
      `pattaNumber must be a non-negative safe integer. Received: ${String(command.pattaNumber)}`
    );
  }
  const pattaNumber = command.pattaNumber;

  const qty = assertPositiveSafeInteger(command.qty, 'qty');
  const replacesTicketId = command.replacesTicketId === undefined || command.replacesTicketId === null || command.replacesTicketId === ''
    ? null
    : assertCanonicalTicketUuid(command.replacesTicketId);

  if (!Array.isArray(command.entries) || command.entries.length === 0) {
    throw createCommandError('INVALID_ENTRIES', 'Ticket entries must be a non-empty array');
  }

  // Validate each entry structure
  const entries = command.entries.map((entry, idx) => {
    if (!entry || typeof entry !== 'object') {
      throw createCommandError('INVALID_ENTRY', `Entry at index ${idx} must be an object`);
    }
    const opName = assertNonEmptyString(entry.opName, `entries[${idx}].opName`);
    const workerId = entry.workerId;
    if (workerId === undefined || workerId === null || (typeof workerId !== 'number' && typeof workerId !== 'string') || String(workerId).trim() === '') {
      throw createCommandError('INVALID_WORKER_ID', `Entry at index ${idx} has invalid workerId: ${String(workerId)}`);
    }
    return {
      workerId: typeof workerId === 'number' ? workerId : String(workerId).trim(),
      opName,
      qty: entry.qty === undefined || entry.qty === null ? qty : assertPositiveSafeInteger(entry.qty, `entries[${idx}].qty`),
      workerNameSnapshot: typeof entry.workerNameSnapshot === 'string' ? entry.workerNameSnapshot.trim() : null,
      rateSnapshot: entry.rateSnapshot !== undefined && entry.rateSnapshot !== null ? assertFiniteNumber(entry.rateSnapshot, 'rateSnapshot') : null,
      brak: typeof entry.brak === 'string' ? entry.brak : null
    };
  });

  // One operation may be split between workers, but an allocation identity is
  // unique and the aggregate may never exceed the issued patta quantity.
  const allocations = new Map();
  for (const entry of entries) {
    const key = JSON.stringify([entry.opName, String(entry.workerId)]);
    if (allocations.has(key)) throw createCommandError('DUPLICATE_WORK_ALLOCATION', 'The same worker and operation cannot be allocated twice on one patta');
    const total = (allocations.get(entry.opName) || 0) + entry.qty;
    if (total > qty) throw createCommandError('PATTA_OPERATION_OVERALLOCATED', 'Operation allocations cannot exceed the issued patta quantity');
    allocations.set(key, true);
    allocations.set(entry.opName, total);
  }

  const db = getCompanyDatabase(baseUserDataPath, companyId);
  const submittedAt = typeof command.submittedAt === 'string' ? command.submittedAt : new Date().toISOString();

  // Execute inside an ACID SQLite IMMEDIATE transaction
  const result = db.transaction(() => {
    // 1. Check idempotency: operationId in local_outbox
    const existingOp = getOperation(db, companyId, operationId);
    let depOpId = typeof command.dependsOnOperationId === 'string' && command.dependsOnOperationId.trim() !== ''
      ? command.dependsOnOperationId.trim()
      : null;
    let causalSeq = validateCausalOrdering(operationId, depOpId, command.causalSequence);

    // Preserve a saved dependency on an exact retry, and derive new issuance
    // links under the same IMMEDIATE transaction as the ticket/outbox commit.
    // This closes the read-before-write race with a concurrent local issuance.
    if (existingOp && !depOpId) {
      depOpId = existingOp.depends_on_operation_id || null;
      causalSeq = Number(existingOp.causal_sequence || 0);
    } else if (!existingOp && partyRecordId && !depOpId) {
      const issuanceCandidates = db.prepare(`SELECT operation_id, command_type, payload_json, causal_sequence
        FROM local_outbox WHERE company_id = ? AND command_type IN ('CreateParty', 'CompletePattaBatch')
          AND status <> 'SUPERSEDED' ORDER BY rowid DESC`).all(companyId);
      for (const candidate of issuanceCandidates) {
        let body;
        try { body = JSON.parse(candidate.payload_json); } catch { continue; }
        const parties = candidate.command_type === 'CompletePattaBatch' ? body.parties : [body];
        if (!Array.isArray(parties) || !parties.some((party) => String(party.partyRecordId || party.id || '') === partyRecordId)) continue;
        depOpId = candidate.operation_id;
        causalSeq = Math.max(1, Number(candidate.causal_sequence || 0) + 1);
        break;
      }
    }
    validateCausalOrdering(operationId, depOpId, causalSeq);

    // Construct and fingerprint immutable intent after resolving its dependency.
    const normalizedPayload = {
      commandId, operationId, companyId, ticketId, modelId, periodId, partyNumber, pattaNumber, qty,
      entries: entries.map((e) => ({
        brak: e.brak || null, opName: e.opName, qty: e.qty,
        rateSnapshot: e.rateSnapshot !== null && e.rateSnapshot !== undefined ? e.rateSnapshot : null,
        workerId: e.workerId, workerNameSnapshot: e.workerNameSnapshot || null
      })),
      partyRecordId,
      ...(command.strictParty === undefined ? {} : { strictParty: command.strictParty }),
      ...(command.strictPatta === undefined ? {} : { strictPatta: command.strictPatta }),
      ...(command.allocationVersion === 1 ? { allocationVersion: 1 } : {}),
      konveyer: command.konveyer ? String(command.konveyer).trim() : null,
      size: command.size ? String(command.size).trim() : null,
      color: command.color ? String(command.color).trim() : null,
      originDeviceId: command.originDeviceId ? String(command.originDeviceId).trim() : null,
      originUserId: command.originUserId ? String(command.originUserId).trim() : null,
      effectiveDate: command.effectiveDate ? String(command.effectiveDate).trim() : null,
      dependsOnOperationId: depOpId,
      causalSequence: causalSeq,
      submittedAt: typeof command.submittedAt === 'string' ? command.submittedAt : null
    };
    const payloadJson = canonicalStringify(normalizedPayload);
    const payloadHash = computePayloadHash(payloadJson);

    if (existingOp) {
      if (
        existingOp.company_id === companyId &&
        existingOp.command_type === 'SubmitTicket' &&
        existingOp.entity_id === ticketId &&
        existingOp.payload_hash === payloadHash
      ) {
        return {
          commandId,
          operationId,
          entityId: ticketId,
          status: 'PENDING_SYNC',
          committed: true,
          isReplay: true
        };
      }
      throw createCommandError(
        'IDEMPOTENCY_CONFLICT',
        `Operation "${operationId}" was already executed with different semantic payload or parameters`
      );
    }
    // Printed pattas may be entered after their print month has closed. Keep
    // their original effective date, but account them in the current open
    // period when the command is tied to a canonical printed party.
    const carryForwardPrintedPatta = Boolean(periodId && partyRecordId);
    if (!carryForwardPrintedPatta) assertPeriodOpen(db, companyId, command.effectiveDate, submittedAt);

    if (periodId) {
      const period = db.prepare(`SELECT id FROM periods WHERE company_id = ? AND id = ? AND is_closed = 0
        ${carryForwardPrintedPatta ? '' : 'AND start_date <= ? AND (end_date IS NULL OR end_date >= ?)'} `)
        .get(companyId, periodId, ...(carryForwardPrintedPatta ? [] : [command.effectiveDate || submittedAt.slice(0, 10), command.effectiveDate || submittedAt.slice(0, 10)]));
      if (!period) throw createCommandError('PERIOD_SCOPE_MISMATCH', 'Captured ticket period does not contain the work date or is not open');
    }

    // 2. Check duplicate ticket ID
    const existingTicket = db.prepare('SELECT id FROM tickets WHERE id = ?').get(ticketId);
    if (existingTicket) {
      throw createCommandError('DUPLICATE_TICKET_ID', `Ticket with ID "${ticketId}" already exists`);
    }

    // A corrected entry may replace this patta's earlier ticket only when the
    // server never accepted it and holds it for allocation review. The held
    // evidence stays on the server for the reviewer; locally it stops counting.
    if (replacesTicketId) {
      const replaced = db.prepare(`SELECT id, model_id, party_number, patta_number, status FROM tickets
        WHERE company_id = ? AND id = ?`).get(companyId, replacesTicketId);
      const evidence = getTicketSubmitEvidence(db, companyId, replacesTicketId);
      if (!replaced || replaced.status !== 'PENDING_SYNC' || !evidence.inAllocationReview
        || replaced.model_id !== modelId || String(replaced.party_number) !== String(partyNumber)
        || Number(replaced.patta_number) !== pattaNumber) {
        throw createCommandError('REPLACEMENT_NOT_ELIGIBLE',
          'Faqat server ko‘rib chiqishga olgan, shu partiya va pattaga tegishli ticketni almashtirish mumkin');
      }
      db.prepare(`UPDATE tickets SET status = 'VOIDED' WHERE company_id = ? AND id = ?`).run(companyId, replacesTicketId);
      const heldOperations = db.prepare(`SELECT operation_id FROM local_outbox WHERE company_id = ? AND entity_type = 'ticket'
        AND entity_id = ? AND status IN ('PENDING', 'CONFLICT', 'DEAD_LETTER')`).all(companyId, replacesTicketId);
      for (const held of heldOperations) {
        updateOperationStatus(db, companyId, held.operation_id, 'SUPERSEDED', 'SUPERSEDED_BY_CORRECTED_TICKET');
      }
    }

    // Mirror the server's idx_tickets_party_patta: a printed patta is occupied
    // by any non-voided ticket. Refuse a second one here, where it can still be
    // corrected, instead of queuing a submission the server must reject.
    if (partyRecordId) {
      const occupant = db.prepare(`SELECT id, status FROM tickets
        WHERE company_id = ? AND party_record_id = ? AND patta_number = ? AND status <> 'VOIDED'
        LIMIT 1`).get(companyId, partyRecordId, pattaNumber);
      if (occupant) {
        // A pending delete still occupies the patta on the server until it syncs.
        throw createCommandError('DUPLICATE_PATTA', occupant.status === 'PENDING_DELETE'
          ? `Partiya ${partyNumber}, patta ${pattaNumber} o‘chirilishi hali serverga yetmagan. Sinxronlangach qayta kiriting.`
          : `Partiya ${partyNumber}, patta ${pattaNumber} allaqachon kiritilgan. Xato bo‘lsa, mavjud pattani tahrirlang.`);
      }
    }

    // 3. Validate foreign keys and model operations schema
    const modelRow = db.prepare('SELECT id, operations_json FROM models WHERE id = ? AND company_id = ?').get(modelId, companyId);
    if (!modelRow) {
      throw createCommandError('MODEL_NOT_FOUND', `Model "${modelId}" not found for company "${companyId}"`);
    }

    const partyRow = partyRecordId
      ? db.prepare('SELECT id, party_number, ish_soni_per_patta, patta_numbers_json FROM parties WHERE id = ? AND company_id = ?').get(partyRecordId, companyId)
      : null;
    if (partyRecordId && !partyRow) {
      throw createCommandError('PARTY_NOT_FOUND', `Party "${partyRecordId}" not found for company "${companyId}"`);
    }
    // A party with an explicit number list owns exactly those numbers, which
    // may be non-contiguous; a number between them belongs to another party.
    if (partyRow?.patta_numbers_json) {
      const owned = partyPattaNumbers({ patta_numbers_json: partyRow.patta_numbers_json });
      if (owned.length && !owned.includes(Number(pattaNumber))) {
        throw createCommandError('PATTA_NUMBER_OUT_OF_RANGE',
          `Patta ${pattaNumber} partiya ${partyRow.party_number || partyNumber} raqamlariga kirmaydi (${owned.join(', ')}).`);
      }
    }
    // The server accepts a linked printed ticket only at its issued per-patta
    // quantity; anything else is parked for accountant review. Refuse it here
    // so the operator can correct it instead of creating a stuck sync conflict.
    const issuedQty = partyRow ? Number(partyRow.ish_soni_per_patta) : NaN;
    if (partyRow && Number.isSafeInteger(issuedQty) && issuedQty > 0 && qty !== issuedQty) {
      throw createCommandError('ISSUED_QUANTITY_MISMATCH',
        `Partiya ${partyRow.party_number || partyNumber} har bir pattasi ${issuedQty} dona qilib chiqarilgan, ish soni ${qty} kiritildi. `
        + `Ish sonini ${issuedQty} qiling; kam tikilgan bo‘lsa, ishchilar taqsimotiga kamroq miqdor yozing.`);
    }

    let modelOps = [];
    try {
      modelOps = JSON.parse(modelRow.operations_json || '[]');
    } catch (e) {
      modelOps = [];
    }
    if (!Array.isArray(modelOps)) {
      modelOps = [];
    }

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const opExists = modelOps.some((op) => {
        if (!op) return false;
        if (typeof op === 'string') return op === entry.opName;
        return op.name === entry.opName;
      });
      if (!opExists) {
        throw createCommandError(
          'UNKNOWN_OPERATION',
          `Operation "${entry.opName}" at entry index ${i} is not defined in model "${modelId}" operations`
        );
      }
    }

    const workerCheckStmt = db.prepare('SELECT id FROM workers WHERE id = ? AND company_id = ?');
    for (const entry of entries) {
      const workerRow = workerCheckStmt.get(entry.workerId, companyId);
      if (!workerRow) {
        throw createCommandError('WORKER_NOT_FOUND', `Worker "${entry.workerId}" not found for company "${companyId}"`);
      }
    }

    // 5. Insert ticket fact with status = 'PENDING_SYNC'
    db.prepare(`
      INSERT INTO tickets (
        id, company_id, model_id, period_id, party_number, party_record_id, patta_number,
        qty, size, color, konveyer, status, is_closed, submitted_at, created_at, provenance
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, 'PENDING_SYNC', 0, ?, ?, 'LOCAL_COMMAND'
      )
    `).run(
      ticketId,
      companyId,
      modelId,
      periodId,
      partyNumber,
      partyRecordId,
      pattaNumber,
      qty,
      command.size || null,
      command.color || null,
      command.konveyer || null,
      submittedAt,
      submittedAt
    );

    // 6. Insert ticket entries
    const insertEntryStmt = db.prepare(`
      INSERT INTO ticket_entries (
        id, ticket_id, company_id, op_name, worker_id,
        worker_name_snapshot, rate_snapshot, brak, qty, created_at
      ) VALUES (
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?
      )
    `);

    entries.forEach((e, idx) => {
      const entryId = ticketEntryId(ticketId, idx);
      insertEntryStmt.run(
        entryId,
        ticketId,
        companyId,
        e.opName,
        e.workerId,
        e.workerNameSnapshot,
        e.rateSnapshot,
        e.brak,
        e.qty,
        submittedAt
      );
    });

    // Test failure hook: after fact insert, before outbox insert
    if (typeof options?.testHooks?.afterFactInsert === 'function') {
      options.testHooks.afterFactInsert();
    }

    // 7. Insert outbox operation
    insertOutboxOperation(db, {
      operation_id: operationId,
      company_id: companyId,
      command_type: 'SubmitTicket',
      entity_type: 'ticket',
      entity_id: ticketId,
      payload_json: payloadJson,
      payload_hash: payloadHash,
      depends_on_operation_id: depOpId,
      causal_sequence: causalSeq,
      status: 'PENDING',
      created_at: submittedAt
    });

    // Test failure hook: after outbox insert, before commit
    if (typeof options?.testHooks?.afterOutboxInsert === 'function') {
      options.testHooks.afterOutboxInsert();
    }

    // Test failure hook: immediately before commit completion
    if (typeof options?.testHooks?.beforeCommit === 'function') {
      options.testHooks.beforeCommit();
    }

    return {
      commandId,
      operationId,
      entityId: ticketId,
      status: 'PENDING_SYNC',
      committed: true
    };
  }).immediate();

  // Rebuild pure domain projections after successful commit
  try {
    result.projections = rebuildCompanyProjections(baseUserDataPath, companyId);
  } catch (projErr) {
    console.warn('[CommandPipeline] Post-commit projection rebuild warning:', projErr.message);
  }

  return result;
}

/**
 * Executes a RecordProductionAdjustmentCommand inside ONE SQLite transaction.
 *
 * @param {string} baseUserDataPath
 * @param {string} activeCompanyId
 * @param {object} command
 * @param {object} [options={}] Test-only options (failure injection hooks)
 * @returns {object} CommandResult
 */
function executeRecordAdjustmentCommand(baseUserDataPath, activeCompanyId, command, options = {}) {
  if (!command || typeof command !== 'object') {
    throw createCommandError('INVALID_COMMAND_PAYLOAD', 'RecordProductionAdjustmentCommand must be a valid object');
  }
  if (['original_ticket_id', 'original_entry_id', 'original_period_id', 'original_rate_snapshot', 'attribution_status',
    'originalPeriodId', 'originalRateSnapshot', 'attributionStatus']
    .some((field) => Object.prototype.hasOwnProperty.call(command, field))) {
    throw createCommandError('FORGED_ADJUSTMENT_ATTRIBUTION', 'Original period, rate and attribution aliases are not accepted');
  }

  const companyId = assertNonEmptyString(command.companyId, 'companyId');
  validateCompanyContext(activeCompanyId, companyId);

  const commandId = assertNonEmptyString(command.commandId, 'commandId');
  const operationId = assertNonEmptyString(command.operationId, 'operationId');
  const adjustmentId = assertNonEmptyString(command.adjustmentId, 'adjustmentId');
  const modelId = assertNonEmptyString(command.modelId, 'modelId');
  const opName = assertNonEmptyString(command.opName, 'opName');
  const reason = assertNonEmptyString(command.reason, 'reason');
  const createdBy = assertNonEmptyString(command.createdBy, 'createdBy');

  const workerId = command.workerId;
  if (workerId === undefined || workerId === null || (typeof workerId !== 'number' && typeof workerId !== 'string') || String(workerId).trim() === '') {
    throw createCommandError('INVALID_WORKER_ID', 'workerId is required and must be non-empty');
  }

  const deltaQty = assertFiniteNumber(command.deltaQty, 'deltaQty');
  if (deltaQty === 0) {
    throw createCommandError('INVALID_DELTA_QUANTITY', 'deltaQty cannot be zero');
  }

  let status = 'APPROVED';
  if (command.status !== undefined && command.status !== null) {
    if (command.status !== 'APPROVED' && command.status !== 'PENDING_REVIEW') {
      throw createCommandError('INVALID_ADJUSTMENT_STATUS', `Status must be APPROVED or PENDING_REVIEW, received: ${String(command.status)}`);
    }
    status = command.status;
  }

  const depOpId = typeof command.dependsOnOperationId === 'string' && command.dependsOnOperationId.trim() !== ''
    ? command.dependsOnOperationId.trim()
    : null;
  const causalSeq = validateCausalOrdering(operationId, depOpId, command.causalSequence);

  const createdAt = typeof command.createdAt === 'string' ? command.createdAt : new Date().toISOString();

  // Construct deterministic canonical payload
  const normalizedPayload = {
    commandId,
    operationId,
    companyId,
    adjustmentId,
    modelId,
    workerId: typeof workerId === 'number' ? workerId : String(workerId).trim(),
    opName,
    deltaQty,
    reason,
    createdBy,
    status,
    provenance: command.provenance ? String(command.provenance).trim() : 'MANUAL_CORRECTION',
    createdAt: typeof command.createdAt === 'string' ? command.createdAt : null,
    dependsOnOperationId: depOpId,
    causalSequence: causalSeq
  };
  const sourceFields = ['originalTicketId', 'originalEntryId'];
  if (sourceFields.some((field) => command[field] !== undefined)) {
    normalizedPayload.originalTicketId = assertNonEmptyString(command.originalTicketId, 'originalTicketId');
    normalizedPayload.originalEntryId = assertNonEmptyString(command.originalEntryId, 'originalEntryId');
  }

  const payloadJson = canonicalStringify(normalizedPayload);
  const payloadHash = computePayloadHash(payloadJson);

  const db = getCompanyDatabase(baseUserDataPath, companyId);

  const result = db.transaction(() => {
    assertPeriodOpen(db, companyId, command.effectiveDate, createdAt);
    // 1. Check idempotency in local_outbox
    const existingOp = getOperation(db, companyId, operationId);
    if (existingOp) {
      if (
        existingOp.company_id === companyId &&
        existingOp.command_type === 'RecordProductionAdjustment' &&
        existingOp.entity_id === adjustmentId &&
        existingOp.payload_hash === payloadHash
      ) {
        return {
          commandId,
          operationId,
          entityId: adjustmentId,
          status,
          committed: true,
          isReplay: true
        };
      }
      throw createCommandError(
        'IDEMPOTENCY_CONFLICT',
        `Operation "${operationId}" was already executed with different semantic payload or parameters`
      );
    }

    // 2. Check duplicate adjustment ID
    const existingAdj = db.prepare('SELECT adjustment_id FROM production_adjustments WHERE adjustment_id = ?').get(adjustmentId);
    if (existingAdj) {
      throw createCommandError('DUPLICATE_ADJUSTMENT_ID', `Adjustment with ID "${adjustmentId}" already exists`);
    }

    // 3. Verify foreign keys
    const modelRow = db.prepare('SELECT id FROM models WHERE id = ? AND company_id = ?').get(modelId, companyId);
    if (!modelRow) {
      throw createCommandError('MODEL_NOT_FOUND', `Model "${modelId}" not found for company "${companyId}"`);
    }

    const workerRow = db.prepare('SELECT id FROM workers WHERE id = ? AND company_id = ?').get(workerId, companyId);
    if (!workerRow) {
      throw createCommandError('WORKER_NOT_FOUND', `Worker "${workerId}" not found for company "${companyId}"`);
    }

    let source = null;
    if (normalizedPayload.originalTicketId) {
      source = db.prepare(`SELECT t.period_id, e.rate_snapshot FROM ticket_entries e
        JOIN tickets t ON t.id = e.ticket_id AND t.company_id = e.company_id
        WHERE e.company_id = ? AND t.id = ? AND e.id = ?
          AND t.model_id = ? AND e.worker_id = ? AND e.op_name = ? AND t.status = 'CONFIRMED'`)
        .get(companyId, normalizedPayload.originalTicketId, normalizedPayload.originalEntryId, modelId, workerId, opName);
      if (!source) throw createCommandError('ORIGINAL_ENTRY_MISMATCH', 'Original entry must be confirmed work matching company, ticket, model, worker and operation');
      if (source.period_id !== null && !db.prepare('SELECT id FROM periods WHERE company_id = ? AND id = ?')
        .get(companyId, source.period_id)) {
        throw createCommandError('ORIGINAL_PERIOD_NOT_FOUND', 'Original period does not belong to company');
      }
    }

    // 4. Insert canonical production adjustment fact
    db.prepare(`
      INSERT INTO production_adjustments (
        adjustment_id, company_id, model_id, worker_id, op_name, delta_qty,
        reason, status, provenance, created_at, created_by, original_adjustment_id,
        original_ticket_id, original_entry_id, original_period_id, original_rate_snapshot, attribution_status
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, null, ?, ?, ?, ?, ?
      )
    `).run(
      adjustmentId,
      companyId,
      modelId,
      workerId,
      opName,
      deltaQty,
      reason,
      status,
      command.provenance || 'MANUAL_CORRECTION',
      createdAt,
      createdBy,
      normalizedPayload.originalTicketId || null,
      normalizedPayload.originalEntryId || null,
      source?.period_id ?? null,
      source?.rate_snapshot ?? null,
      source?.period_id != null ? 'RESOLVED' : 'UNRESOLVED'
    );

    // Test failure hook: after fact insert, before outbox insert
    if (typeof options?.testHooks?.afterFactInsert === 'function') {
      options.testHooks.afterFactInsert();
    }

    // 5. Insert outbox operation
    insertOutboxOperation(db, {
      operation_id: operationId,
      company_id: companyId,
      command_type: 'RecordProductionAdjustment',
      entity_type: 'production_adjustment',
      entity_id: adjustmentId,
      payload_json: payloadJson,
      payload_hash: payloadHash,
      depends_on_operation_id: depOpId,
      causal_sequence: causalSeq,
      status: 'PENDING',
      created_at: createdAt
    });

    // Test failure hook: after outbox insert, before commit
    if (typeof options?.testHooks?.afterOutboxInsert === 'function') {
      options.testHooks.afterOutboxInsert();
    }

    // Test failure hook: immediately before commit completion
    if (typeof options?.testHooks?.beforeCommit === 'function') {
      options.testHooks.beforeCommit();
    }

    return {
      commandId,
      operationId,
      entityId: adjustmentId,
      status,
      committed: true
    };
  }).immediate();

  try {
    result.projections = rebuildCompanyProjections(baseUserDataPath, companyId);
  } catch (projErr) {
    console.warn('[CommandPipeline] Post-commit projection rebuild warning:', projErr.message);
  }

  return result;
}

/**
 * Executes a ReverseProductionAdjustmentCommand inside ONE SQLite transaction.
 *
 * @param {string} baseUserDataPath
 * @param {string} activeCompanyId
 * @param {object} command
 * @param {object} [options={}] Test-only options (failure injection hooks)
 * @returns {object} CommandResult
 */
function executeReverseAdjustmentCommand(baseUserDataPath, activeCompanyId, command, options = {}) {
  if (!command || typeof command !== 'object') {
    throw createCommandError('INVALID_COMMAND_PAYLOAD', 'ReverseProductionAdjustmentCommand must be a valid object');
  }
  if (['originalTicketId', 'originalEntryId', 'originalPeriodId', 'originalRateSnapshot', 'attributionStatus',
    'original_ticket_id', 'original_entry_id', 'original_period_id', 'original_rate_snapshot', 'attribution_status']
    .some((field) => Object.prototype.hasOwnProperty.call(command, field))) {
    throw createCommandError('FORGED_ADJUSTMENT_ATTRIBUTION', 'Reversal inherits original attribution');
  }

  const companyId = assertNonEmptyString(command.companyId, 'companyId');
  validateCompanyContext(activeCompanyId, companyId);

  const commandId = assertNonEmptyString(command.commandId, 'commandId');
  const operationId = assertNonEmptyString(command.operationId, 'operationId');
  const originalAdjustmentId = assertNonEmptyString(command.originalAdjustmentId, 'originalAdjustmentId');
  const createdBy = assertNonEmptyString(command.createdBy, 'createdBy');

  const reversalId = command.reversalAdjustmentId ? String(command.reversalAdjustmentId).trim() : `rev_${originalAdjustmentId}_${Date.now()}`;
  const createdAt = typeof command.createdAt === 'string' ? command.createdAt : new Date().toISOString();

  const depOpId = typeof command.dependsOnOperationId === 'string' && command.dependsOnOperationId.trim() !== ''
    ? command.dependsOnOperationId.trim()
    : null;
  const causalSeq = validateCausalOrdering(operationId, depOpId, command.causalSequence);

  // Construct deterministic canonical payload
  const normalizedPayload = {
    commandId,
    operationId,
    companyId,
    originalAdjustmentId,
    reversalAdjustmentId: command.reversalAdjustmentId ? String(command.reversalAdjustmentId).trim() : null,
    reason: command.reason ? String(command.reason).trim() : null,
    createdBy,
    createdAt: typeof command.createdAt === 'string' ? command.createdAt : null,
    dependsOnOperationId: depOpId,
    causalSequence: causalSeq
  };

  const payloadJson = canonicalStringify(normalizedPayload);
  const payloadHash = computePayloadHash(payloadJson);

  const db = getCompanyDatabase(baseUserDataPath, companyId);

  const result = db.transaction(() => {
    assertPeriodOpen(db, companyId, command.effectiveDate, createdAt);
    // 1. Check idempotency in local_outbox
    const existingOp = getOperation(db, companyId, operationId);
    if (existingOp) {
      if (
        existingOp.company_id === companyId &&
        existingOp.command_type === 'ReverseProductionAdjustment' &&
        existingOp.payload_hash === payloadHash
      ) {
        return {
          commandId,
          operationId,
          entityId: existingOp.entity_id,
          originalAdjustmentId,
          status: 'APPROVED',
          committed: true,
          isReplay: true
        };
      }
      throw createCommandError(
        'IDEMPOTENCY_CONFLICT',
        `Operation "${operationId}" was already executed with different semantic payload or parameters`
      );
    }

    // 2. Fetch original adjustment
    const original = db.prepare(`
      SELECT * FROM production_adjustments
      WHERE adjustment_id = ? AND company_id = ?
    `).get(originalAdjustmentId, companyId);

    if (!original) {
      throw createCommandError('REVERSAL_ORIGINAL_NOT_FOUND', `Original adjustment "${originalAdjustmentId}" not found for company "${companyId}"`);
    }

    if (original.status !== 'APPROVED') {
      throw createCommandError(
        'CANNOT_REVERSE_UNAPPROVED',
        `Cannot reverse adjustment "${originalAdjustmentId}" with status "${original.status}". Only APPROVED adjustments can be reversed.`
      );
    }

    if (original.original_adjustment_id || original.provenance === 'REVERSAL') {
      throw createCommandError('REVERSAL_OF_REVERSAL', `Cannot reverse an adjustment that is already a reversal: "${originalAdjustmentId}"`);
    }

    // 3. Check duplicate active reversal
    const existingReversal = db.prepare(`
      SELECT adjustment_id FROM production_adjustments
      WHERE original_adjustment_id = ? AND status = 'APPROVED'
    `).get(originalAdjustmentId);

    if (existingReversal) {
      throw createCommandError(
        'DUPLICATE_REVERSAL',
        `An approved reversal "${existingReversal.adjustment_id}" already exists for adjustment "${originalAdjustmentId}"`
      );
    }

    // 4. Insert new reversal fact (original remains completely untouched with status = 'APPROVED')
    const inverseDelta = -Number(original.delta_qty);
    const reason = command.reason || `Reversal of adjustment ${original.adjustment_id}: ${original.reason}`;
    const originalServerRevision = Number.isSafeInteger(original.server_revision)
      ? original.server_revision
      : 1;

    db.prepare(`
      INSERT INTO production_adjustments (
        adjustment_id, company_id, model_id, worker_id, op_name, delta_qty,
        reason, status, provenance, created_at, created_by, original_adjustment_id,
        original_ticket_id, original_entry_id, original_period_id, original_rate_snapshot, attribution_status
      ) VALUES (
        ?, ?, ?, ?, ?, ?,
        ?, 'APPROVED', 'REVERSAL', ?, ?, ?, ?, ?, ?, ?, ?
      )
    `).run(
      reversalId,
      companyId,
      original.model_id,
      original.worker_id,
      original.op_name,
      inverseDelta,
      reason,
      createdAt,
      createdBy,
      original.adjustment_id,
      original.original_ticket_id, original.original_entry_id, original.original_period_id,
      original.original_rate_snapshot, original.attribution_status
    );

    // Test failure hook: after fact insert, before outbox insert
    if (typeof options?.testHooks?.afterFactInsert === 'function') {
      options.testHooks.afterFactInsert();
    }

    // 5. Insert outbox operation
    insertOutboxOperation(db, {
      operation_id: operationId,
      company_id: companyId,
       command_type: 'ReverseProductionAdjustment',
       entity_type: 'production_adjustment',
       entity_id: reversalId,
       base_revision: originalServerRevision,
       payload_json: payloadJson,
      payload_hash: payloadHash,
      depends_on_operation_id: depOpId,
      causal_sequence: causalSeq,
      status: 'PENDING',
      created_at: createdAt
    });

    // Test failure hook: after outbox insert, before commit
    if (typeof options?.testHooks?.afterOutboxInsert === 'function') {
      options.testHooks.afterOutboxInsert();
    }

    // Test failure hook: immediately before commit completion
    if (typeof options?.testHooks?.beforeCommit === 'function') {
      options.testHooks.beforeCommit();
    }

    return {
      commandId,
      operationId,
      entityId: reversalId,
      originalAdjustmentId: original.adjustment_id,
      status: 'APPROVED',
      committed: true
    };
  }).immediate();

  try {
    result.projections = rebuildCompanyProjections(baseUserDataPath, companyId);
  } catch (projErr) {
    console.warn('[CommandPipeline] Post-commit projection rebuild warning:', projErr.message);
  }

  return result;
}

/**
 * Executes a ResolveMigrationReconciliationCandidateCommand inside ONE SQLite transaction.
 *
 * Requirements:
 * - Local role checks are UX-only defense in depth; server authority is required
 * - Persists only an immutable pending intent and durable outbox operation locally
 * - Fails closed if candidate not found (CANDIDATE_NOT_FOUND)
 * - Idempotency: replay of same operationId/same decision returns deterministic replay (isReplay: true)
 * - Conflicting second decision: if candidate has final resolution ('APPROVED'/'REJECTED'), conflicting decision is rejected with CONFLICTING_DECISION_REJECTED
 * - Anti-tampering: coordinates (modelId, workerId, opName) and deltaQty are derived strictly from authoritative candidate record
 * - No decision mutates candidate, resolution, or adjustment facts before ACK
 * - Server-authoritative ACK/pull is the only path to final accounting state
 * - Rebuilds company projections
 *
 * @param {string} baseUserDataPath
 * @param {string} activeCompanyId
 * @param {object} command
 * @param {object} [options={}]
 * @returns {object} CommandResult
 */
function executeResolveReconciliationCandidateCommand(baseUserDataPath, activeCompanyId, command, options = {}) {
  if (!command || typeof command !== 'object') {
    throw createCommandError('INVALID_COMMAND_PAYLOAD', 'ResolveMigrationReconciliationCandidateCommand must be a valid object');
  }

  const companyId = assertNonEmptyString(command.companyId, 'companyId');
  validateCompanyContext(activeCompanyId, companyId);

  const commandId = assertNonEmptyString(command.commandId || `cmd_${Date.now()}`, 'commandId');
  const operationId = assertNonEmptyString(command.operationId, 'operationId');
  const candidateId = assertNonEmptyString(command.candidateId, 'candidateId');
  const operatorId = assertNonEmptyString(command.operatorId, 'operatorId');
  const operatorRole = assertNonEmptyString(command.operatorRole, 'operatorRole');
  const reason = assertNonEmptyString(command.reason, 'reason');
  const decision = assertNonEmptyString(command.decision, 'decision');

  const validDecisions = [
    'CONFIRM_LEGACY_AS_ADJUSTMENT',
    'REJECT_LEGACY_DIFFERENCE',
    'LINK_TO_MISSING_SOURCE',
    'DEFER_REVIEW'
  ];
  if (!validDecisions.includes(decision)) {
    throw createCommandError('INVALID_DECISION', `decision must be one of: ${validDecisions.join(', ')}. Received: "${decision}"`);
  }

  // Enforce operator role authorization
  const normalizedRole = operatorRole.trim().toLowerCase();
  const authorizedRoles = ['admin', 'accountant', 'head_accountant', 'accounting'];
  if (!authorizedRoles.includes(normalizedRole)) {
    throw createCommandError(
      'UNAUTHORIZED_ROLE',
      `Actor "${operatorId}" with role "${operatorRole}" is not authorized to resolve reconciliation differences. Requires admin or accountant role.`
    );
  }

  const sourceReference = typeof command.sourceReference === 'string' && command.sourceReference.trim()
    ? command.sourceReference.trim()
    : null;

  const depOpId = typeof command.dependsOnOperationId === 'string' && command.dependsOnOperationId.trim() !== ''
    ? command.dependsOnOperationId.trim()
    : null;
  const causalSeq = validateCausalOrdering(operationId, depOpId, command.causalSequence);

  const normalizedPayload = {
    commandId,
    operationId,
    companyId,
    candidateId,
    decision,
    operatorId,
    operatorRole,
    reason,
    sourceReference,
    adjustmentId: command.adjustmentId ? String(command.adjustmentId).trim() : null,
    dependsOnOperationId: depOpId,
    causalSequence: causalSeq
  };

  const payloadJson = canonicalStringify(normalizedPayload);
  const payloadHash = computePayloadHash(payloadJson);

  const db = getCompanyDatabase(baseUserDataPath, companyId);

  const result = db.transaction(() => {
    // 1. Check outbox idempotency
    const existingOp = getOperation(db, companyId, operationId);
    if (existingOp) {
      if (existingOp.payload_hash === payloadHash) {
        const cand = db.prepare(`SELECT * FROM migration_reconciliation_candidates WHERE company_id = ? AND candidate_id = ?`).get(companyId, candidateId);
        const authoritative = cand && (cand.status === 'APPROVED' || cand.status === 'REJECTED');
        return {
          commandId,
          operationId,
          entityId: candidateId,
          decision,
          status: authoritative ? cand.status : 'PENDING_SYNC',
          resolutionStatus: authoritative ? 'AUTHORITATIVE' : 'PENDING_SYNC',
          adjustmentId: authoritative ? cand.created_adjustment_id : null,
          committed: true,
          isReplay: true
        };
      }
      throw createCommandError(
        'IDEMPOTENCY_CONFLICT',
        `Operation "${operationId}" already exists with different payload hash`
      );
    }

    // 2. Fetch candidate from migration_reconciliation_candidates
    const candidate = db.prepare(`
      SELECT * FROM migration_reconciliation_candidates
      WHERE company_id = ? AND candidate_id = ?
    `).get(companyId, candidateId);

    if (!candidate) {
      throw createCommandError('CANDIDATE_NOT_FOUND', `Reconciliation candidate "${candidateId}" not found for company "${companyId}"`);
    }
    assertPeriodOpen(db, companyId, command.effectiveDate, candidate.created_at);

    // 3. Conflict Guard on Candidate Level
    const existingFinalDecision = candidate.resolution_decision || (
      candidate.status === 'APPROVED' ? 'CONFIRM_LEGACY_AS_ADJUSTMENT' : (candidate.status === 'REJECTED' ? 'REJECT_LEGACY_DIFFERENCE' : null)
    );

    if (existingFinalDecision) {
      if (existingFinalDecision === decision) {
        return {
          commandId,
          operationId,
          entityId: candidateId,
          decision,
          status: candidate.status,
          adjustmentId: candidate.created_adjustment_id,
          committed: true,
          isReplay: true
        };
      }
      throw createCommandError(
        'CONFLICTING_DECISION_REJECTED',
        `Candidate "${candidateId}" already has final resolution "${existingFinalDecision}". Cannot apply conflicting decision "${decision}".`
      );
    }

    // 4. Coordinates & Delta Anti-Tampering Check:
    if (command.modelId && String(command.modelId).trim() !== candidate.model_id) {
      throw createCommandError('CANDIDATE_TAMPERING_REJECTED', `Supplied modelId "${command.modelId}" does not match candidate modelId "${candidate.model_id}"`);
    }
    if (command.workerId !== undefined && command.workerId !== null && String(command.workerId).trim() !== String(candidate.worker_id).trim()) {
      throw createCommandError('CANDIDATE_TAMPERING_REJECTED', `Supplied workerId "${command.workerId}" does not match candidate workerId "${candidate.worker_id}"`);
    }
    if (command.opName && String(command.opName).trim() !== candidate.operation_name) {
      throw createCommandError('CANDIDATE_TAMPERING_REJECTED', `Supplied opName "${command.opName}" does not match candidate opName "${candidate.operation_name}"`);
    }
    if (command.deltaQty !== undefined && command.deltaQty !== null && Number(command.deltaQty) !== Number(candidate.delta_qty)) {
      throw createCommandError('CANDIDATE_TAMPERING_REJECTED', `Supplied deltaQty "${command.deltaQty}" does not match candidate deltaQty "${candidate.delta_qty}"`);
    }

    const nowIso = new Date().toISOString();
    let createdAdjustmentId = null;

    // The local transaction records intent only. Candidate state, audit rows, and
    // APPROVED adjustments are authoritative facts and must wait for server ACK.
    // Insert outbox operation
    insertOutboxOperation(db, {
      operation_id: operationId,
      company_id: companyId,
      command_type: 'ResolveMigrationReconciliationCandidate',
      entity_type: 'reconciliation_candidate',
      entity_id: candidateId,
      payload_json: payloadJson,
      payload_hash: payloadHash,
      depends_on_operation_id: depOpId,
      causal_sequence: causalSeq,
      status: 'PENDING',
      created_at: nowIso
    });

    return {
      commandId,
      operationId,
      entityId: candidateId,
      decision,
      status: 'PENDING_SYNC',
      resolutionStatus: 'PENDING_SYNC',
      adjustmentId: createdAdjustmentId,
      committed: true,
      isReplay: false
    };
  }).immediate();

  // Pending reconciliation intent has no accounting projection effect.
  try {
    result.projections = rebuildCompanyProjections(baseUserDataPath, companyId);
  } catch (projErr) {
    console.warn('[CommandPipeline] Post-commit projection rebuild warning:', projErr.message);
  }

  return result;
}

module.exports = {
  executeSubmitTicketCommand,
  executeRecordAdjustmentCommand,
  executeReverseAdjustmentCommand,
  executeResolveReconciliationCandidateCommand,
  validateCausalOrdering
};
