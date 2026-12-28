'use strict';
const { ticketEntryId, legacyLocalTicketEntryId } = require('../../../../../packages/contracts/ticketEntryIdentity.cjs');

const { canonicalStringify, computePayloadHash } = require('../canonicalPayload.cjs');
const { enqueueWorkerNotification } = require('../../workers/workerNotifications.cjs');
const { validateCompanyScope } = require('../../../auth/auth.cjs');
const { businessDate } = require('../../../../../packages/domain/periodWriteGuard.cjs');
const {
  MAX_OPERATIONS,
  validateOperationEnvelope,
  validateCommandPayload
} = require('../payloadValidation.cjs');
const { isAllowedGrandfatheredPair } = require('../../../../../packages/domain/partyPolicy.cjs');
const { allocatePattaNumbers, partyPattaNumbers, unavailablePattaNumbers } = require('../../../../../packages/domain/pattaSequence.cjs');
const { executeWorkbookOperation, appendChange } = require('../workbookOperations.cjs');
const { acquireCompanyChangeLock } = require('../changeFeedWatermark.cjs');
const { assertOperationAllowedUnderPurgeFence } = require('../historicalPurgeFence.cjs');
const { executeStajDebtCommand } = require('../stajDebtOperations.cjs');

function dateOnly(value) {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value || '').slice(0, 10);
}

async function resolveTicketPeriodForDate(client, companyId, effectiveDate, requestedPeriodId = null, allowPrintedPattaCarryForward = false) {
  const openPeriodsResult = await client.query(`SELECT id, start_date::text AS start_date, end_date::text AS end_date FROM periods
    WHERE company_id = $1 AND is_closed = 0 ORDER BY start_date DESC, id DESC`, [companyId]);
  const openPeriods = openPeriodsResult.rows || [];
  const matchingPeriods = openPeriods.filter((period) => {
    const startDate = dateOnly(period.start_date);
    const endDate = period.end_date ? dateOnly(period.end_date) : null;
    return effectiveDate >= startDate && (!endDate || effectiveDate <= endDate);
  });
  if (matchingPeriods.length > 1) {
    throw createOpError('PERIOD_SCOPE_MISMATCH', 'Work date belongs to more than one open period');
  }
  const matchingPeriod = matchingPeriods[0];
  if (matchingPeriod) {
    // Legacy commands did not capture a period. Resolve from their recorded work date.
    if (!requestedPeriodId || requestedPeriodId === matchingPeriod.id) return matchingPeriod.id;
    throw createOpError('PERIOD_SCOPE_MISMATCH', 'Captured ticket period differs from the open period containing the work date',
      { effectiveDate, requestedPeriodId, openPeriodId: matchingPeriod.id });
  }

  // A printed party can remain unentered across month close. In that case the
  // captured (current) open period is the accounting period, even though the
  // ticket retains the original work/print date.
  if (allowPrintedPattaCarryForward && requestedPeriodId) {
    const requestedPeriod = openPeriods.find((period) => period.id === requestedPeriodId);
    if (requestedPeriod) return requestedPeriod.id;
  }

  // Legacy companies without periods retain an unknown period, not a fabricated one.
  if (!openPeriods.length && !requestedPeriodId) return null;

  const requestedPeriod = openPeriods.find((period) => period.id === requestedPeriodId);
  const scope = requestedPeriod || openPeriods[0] || null;
  const range = scope
    ? `${dateOnly(scope.start_date)}${scope.end_date ? ` — ${dateOnly(scope.end_date)}` : ' дан бошлаб'}`
    : 'очиқ давр';
  throw createOpError(
    'PERIOD_SCOPE_MISMATCH',
    `Ticket sanasi (${effectiveDate}) ochiq davr (${range}) oralig‘ida emas`,
    { effectiveDate, requestedPeriodId, openPeriodId: scope?.id || null }
  );
}

/**
 * Creates operation execution handler for Fastify.
 *
 * @param {import('pg').Pool} pool
 */
function createOperationsHandler(pool) {
  return async function handleOperations(req, reply) {
    const { operations } = req.body || {};
    if (!Array.isArray(operations) || operations.length === 0) {
      return reply.code(400).send({
        success: false,
        error: { code: 'INVALID_REQUEST', message: 'Request body must contain non-empty "operations" array' }
      });
    }
    if (operations.length > MAX_OPERATIONS) {
      return reply.code(400).send({
        success: false,
        error: { code: 'TOO_MANY_OPERATIONS', message: `A request may contain at most ${MAX_OPERATIONS} operations` }
      });
    }

    const results = [];

    for (const op of operations) {
      try {
        results.push(await processSingleOperation(pool, req, op));
      } catch (error) {
        req.log?.error({ err: error, operationId: op?.operationId, commandType: op?.commandType },
          'Sync operation failed; identical retry required');
        // Earlier operations may have committed. The caller must replay the identical batch.
        return reply.code(503).send({
          success: false,
          error: { code: 'SYNC_RETRY_REQUIRED', message: 'Sync could not be confirmed; retry the same operations' }
        });
      }
    }

    return reply.send({
      success: true,
      results
    });
  };
}

function createOperationStatusHandler(pool) {
  return async function handleOperationStatuses(req, reply) {
    const operations = req.body?.operations;
    if (!Array.isArray(operations) || operations.length === 0 || operations.length > MAX_OPERATIONS) {
      return reply.code(400).send({
        success: false,
        error: { code: 'INVALID_OPERATION_STATUS_REQUEST', message: 'operations must contain between 1 and 100 identities' }
      });
    }

    const seen = new Set();
    for (const operation of operations) {
      if (!operation || typeof operation !== 'object' || Array.isArray(operation)
        || typeof operation.operationId !== 'string' || !operation.operationId.trim()
        || operation.operationId.length > 128
        || typeof operation.payloadHash !== 'string' || !/^[a-f0-9]{64}$/.test(operation.payloadHash)) {
        return reply.code(400).send({
          success: false,
          error: { code: 'INVALID_OPERATION_STATUS_REQUEST', message: 'Each operation requires a valid operationId and payloadHash' }
        });
      }
      if (seen.has(operation.operationId)) {
        return reply.code(400).send({
          success: false,
          error: { code: 'INVALID_OPERATION_STATUS_REQUEST', message: 'operationId values must be unique' }
        });
      }
      seen.add(operation.operationId);
    }

    const companyId = req.auth.companyId;
    const rows = await pool.query(`
      SELECT operation_id, payload_hash, result_json, server_revision, accepted_at
      FROM operations_dedup
      WHERE company_id = $1 AND operation_id = ANY($2::varchar[])
    `, [companyId, operations.map((operation) => operation.operationId)]);
    const acceptedById = new Map(rows.rows.map((row) => [row.operation_id, row]));
    // A reviewer may cancel an allocation held for review from another device.
    // Report that final decision so the submitting device can settle its copy.
    const unaccepted = operations.filter((operation) => !acceptedById.has(operation.operationId));
    const fences = unaccepted.length ? await pool.query(`
      SELECT original_operation_id, original_payload_hash, resolution_operation_id, reason, created_at
      FROM allocation_resolution_fences
      WHERE company_id = $1 AND original_operation_id = ANY($2::varchar[])
    `, [companyId, unaccepted.map((operation) => operation.operationId)]) : { rows: [] };
    const fenceById = new Map(fences.rows.map((row) => [row.original_operation_id, row]));

    return reply.send({
      success: true,
      results: operations.map((operation) => {
        const accepted = acceptedById.get(operation.operationId);
        const fence = fenceById.get(operation.operationId);
        if (!accepted && fence && fence.original_payload_hash === operation.payloadHash) {
          return {
            operationId: operation.operationId,
            payloadHash: fence.original_payload_hash,
            status: 'CANCELLED',
            resolutionOperationId: fence.resolution_operation_id,
            reason: fence.reason,
            cancelledAt: fence.created_at instanceof Date ? fence.created_at.toISOString() : fence.created_at
          };
        }
        if (!accepted) return { operationId: operation.operationId, status: 'NOT_FOUND' };
        if (accepted.payload_hash !== operation.payloadHash) {
          return { operationId: operation.operationId, status: 'IDEMPOTENCY_CONFLICT' };
        }
        return {
          operationId: operation.operationId,
          payloadHash: accepted.payload_hash,
          status: 'APPLIED',
          serverRevision: accepted.server_revision,
          cursor: accepted.result_json?.cursor || null,
          ...(accepted.result_json?.periodId ? { periodId: accepted.result_json.periodId } : {}),
          committedAt: accepted.accepted_at,
          isReplay: true
        };
      })
    });
  };
}

async function canonicalDedupEntityId(client, companyId, entityType, entityId) {
  // Dedup stores the mutation's target ID, which can differ from a legacy request ID.
  const aliases = {
    model: ['model_id_aliases', 'legacy_model_id', 'canonical_model_id'],
    party: ['party_id_aliases', 'legacy_party_id', 'canonical_party_id']
  };
  if (aliases[entityType]) {
    const [table, legacy, canonical] = aliases[entityType];
    const result = await client.query(`SELECT ${canonical} FROM ${table} WHERE company_id = $1 AND ${legacy} = $2`,
      [companyId, entityId]);
    return String(result.rows[0]?.[canonical] || entityId);
  }
  // Worker commands validate and store numeric IDs; there is no worker alias table.
  if (entityType === 'worker' && Number.isSafeInteger(Number(entityId)) && Number(entityId) > 0) {
    return String(Number(entityId));
  }
  return String(entityId);
}

/**
 * Processes a single operation inside ONE isolated PostgreSQL transaction.
 */
async function processSingleOperation(pool, req, op, options = {}) {
  let client = null;
  let transactionStarted = false;
  let transactionUncertain = false;
  let discardClient = false;
  let envelope = null;
  try {
    // Envelope and tenant checks happen before acquiring a connection or mutation lock.
    envelope = validateOperationEnvelope(op);
    try {
      validateCompanyScope(req, envelope.companyId);
    } catch (error) {
      if (error?.code === 'AUTH_REQUIRED' || error?.code === 'COMPANY_SCOPE_MISMATCH') {
        error[Symbol.for('hisob.sync.applicationError')] = true;
      }
      throw error;
    }
    const companyId = req.auth.companyId;

    client = await pool.connect();
    transactionUncertain = true;
    await client.query('BEGIN');
    transactionStarted = true;
    transactionUncertain = false;

    // The same company lock fences bootstrap snapshots from uncommitted log IDs.
    await acquireCompanyChangeLock(client, req.auth.companyId);

    const { operationId, commandType, entityType, entityId, payloadHash, baseRevision, payload: parsedPayload } = envelope;

    // Acquire transaction-level advisory lock on companyId:operationId
    // to serialize concurrent requests for the same operation deterministically
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1 || ':' || $2))`, [companyId, operationId]);

    // 2. Independently canonicalize payload and verify hash
    const serverCanonical = canonicalStringify(parsedPayload);
    const serverHash = computePayloadHash(serverCanonical);
    const suppliedHash = payloadHash;

    if (suppliedHash !== serverHash) {
      throw createOpError(
        'PAYLOAD_HASH_MISMATCH',
        `Supplied payload hash (${suppliedHash}) does not match server computed hash (${serverHash})`
      );
    }

    // Resolve accepted receipts before applying today's business validation.
    // A retry cannot mutate facts, and it must return the persisted acceptance
    // result even if current rules would route a brand-new command to review.
    // Envelope/company and canonical payload-hash checks above still bind the
    // receipt to the authenticated tenant and exact original payload.
    const dedupRes = await client.query(
      `SELECT company_id, operation_id, command_type, entity_type, entity_id,
              payload_hash, result_json, server_revision, accepted_at
       FROM operations_dedup
       WHERE company_id = $1 AND operation_id = $2
       FOR UPDATE`,
      [companyId, operationId]
    );

    if (dedupRes.rows.length > 0) {
      const existing = dedupRes.rows[0];
      if (existing.payload_hash === serverHash && existing.command_type === commandType &&
          existing.entity_type === entityType &&
          await canonicalDedupEntityId(client, companyId, entityType, existing.entity_id) ===
          await canonicalDedupEntityId(client, companyId, entityType, entityId)) {
        // Replay: exact semantic match
        transactionUncertain = true;
        await client.query('COMMIT');
        transactionStarted = false;
        transactionUncertain = false;
        return {
          operationId,
          status: 'APPLIED',
          payloadHash: serverHash,
          serverRevision: existing.server_revision,
          cursor: existing.result_json?.cursor || null,
          ...(existing.result_json?.periodId ? { periodId: existing.result_json.periodId } : {}),
          committedAt: existing.accepted_at,
          isReplay: true
        };
      } else {
        // An identical payload alone does not identify the command or target.
        throw createOpError(
          'IDEMPOTENCY_CONFLICT',
          `Operation "${operationId}" was previously executed with different semantic payload`
        );
      }
    }

    // STAJ writes stay fail-closed until an owner-approved evidence and verifier
    // workflow exists. A reference/hash/note supplied by the submitting client
    // is not proof that a debt was verified. Exact receipts accepted before a
    // future policy change remain replayable above; no new STAJ write can be
    // accepted through the generic workbook outbox in the meantime.
    if (['RegisterStajDebt', 'AllocateStajDebt', 'ReverseStajDebtAllocation'].includes(commandType)) {
      throw createOpError('STAJ_DEBT_OPERATIONS_DISABLED',
        'STAJ debt writes require an approved evidence-verification workflow and are currently disabled');
    }

    // Accepted receipts take precedence over cancellation state. The shared
    // company/operation lock ensures cancellation cannot race a first accept:
    // whichever transaction commits first determines the authoritative result.
    // The company/operation advisory locks already serialize cancellation with acceptance.
    // Immutable evidence is SELECT/INSERT-only for the runtime role; row locks require UPDATE.
    const cancellationFence = await client.query(`SELECT original_payload_hash FROM allocation_resolution_fences
      WHERE company_id = $1 AND original_operation_id = $2`, [companyId, operationId]);
    if (cancellationFence.rows.length) {
      const fence = cancellationFence.rows[0];
      const result = fence.original_payload_hash === serverHash
        ? { operationId, status: 'REJECTED', payloadHash: serverHash, error: { code: 'ALLOCATION_CANCELLED', message: 'Allocation was authoritatively cancelled' } }
        : { operationId, status: 'REJECTED', payloadHash: serverHash, error: { code: 'ALLOCATION_CANCELLED_IDENTITY_MISMATCH', message: 'Operation id is fenced by a different immutable payload' } };
      await client.query('COMMIT');
      transactionStarted = false;
      return result;
    }

    // 3. New operations must satisfy current payload, purge-generation and
    // business validation. Rejections retain the client's immutable outbox row.
    const validatedPayload = validateCommandPayload(commandType, parsedPayload, {
      companyId,
      operation: envelope,
      baseRevision,
      auth: req.auth
    });
    await assertOperationAllowedUnderPurgeFence(client, companyId, req, envelope, validatedPayload);

    // 4. Authoritative Command Execution & CAS Validation
    let mutationResult = null;
    if (commandType === 'SubmitTicket') {
      mutationResult = await executeSubmitTicket(client, companyId, operationId, validatedPayload, serverCanonical);
    } else if (commandType === 'UpdateTicket') {
      mutationResult = await executeUpdateTicket(client, companyId, operationId, validatedPayload);
    } else if (commandType === 'RecordProductionAdjustment') {
      mutationResult = await executeRecordAdjustment(client, companyId, operationId, validatedPayload, serverCanonical, req);
    } else if (commandType === 'ReverseProductionAdjustment') {
      mutationResult = await executeReverseAdjustment(client, companyId, operationId, validatedPayload, serverCanonical, req);
    } else if (commandType === 'CreateParty') {
      mutationResult = await executeCreateParty(client, companyId, operationId, validatedPayload, serverCanonical);
    } else if (commandType === 'CloseParty') {
      mutationResult = await executeCloseParty(client, companyId, operationId, validatedPayload, serverCanonical);
    } else if (commandType === 'ResolveMigrationReconciliationCandidate') {
      mutationResult = await executeResolveCandidate(client, companyId, operationId, validatedPayload, serverCanonical, req);
    } else if (['RegisterStajDebt', 'AllocateStajDebt', 'ReverseStajDebtAllocation'].includes(commandType)) {
      mutationResult = await executeStajDebtCommand(client, companyId, operationId, commandType, validatedPayload, req);
    } else if ([
      'UpsertModel', 'DeactivateModel', 'UpsertWorker', 'DeactivateWorker', 'ActivateWorker',
       'CreatePeriod', 'UpdatePeriod', 'ClosePeriod', 'UpdateParty', 'ArchivePartyHistory',
       'UpdateBatchSettings', 'CompletePattaBatch', 'CompletePartySeries', 'DeleteTicket'
    ].includes(commandType)) {
      mutationResult = await executeWorkbookOperation(
        client,
        companyId,
        operationId,
        commandType,
        validatedPayload,
        serverCanonical,
        envelope,
        { executeCreateParty, deviceId: req.auth.deviceId, adminTelegramId: req.auth.adminTelegramId || null }
      );
    } else {
      throw createOpError('UNKNOWN_COMMAND', `Unsupported command type: "${commandType}"`);
    }

    const { serverRevision, entityId: targetEntityId, changeId, committedAt } = mutationResult;

    // Optional failure injection hook for testing atomicity
    if (typeof options.testHookBeforeCommit === 'function') {
      await options.testHookBeforeCommit();
    }

    // 5. Store Dedup durable record
    const resultJson = {
      status: 'APPLIED',
      serverRevision,
      cursor: String(changeId),
      ...(mutationResult.periodId ? { periodId: mutationResult.periodId } : {}),
      committedAt
    };

    await client.query(
      `INSERT INTO operations_dedup (
        company_id, operation_id, command_type, entity_type, entity_id,
        payload_hash, result_json, server_revision, accepted_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        companyId,
        operationId,
        commandType,
        entityType,
        targetEntityId,
        serverHash,
        resultJson,
        serverRevision,
        committedAt
      ]
    );

    transactionUncertain = true;
    await client.query('COMMIT');
    transactionStarted = false;
    transactionUncertain = false;

    return {
      operationId,
      status: 'APPLIED',
      payloadHash: serverHash,
      serverRevision,
      cursor: String(changeId),
      ...(mutationResult.periodId ? { periodId: mutationResult.periodId } : {}),
      committedAt,
      isReplay: false
    };
  } catch (err) {
    let rollbackFailed = false;
    if (client && transactionStarted) {
      try {
        await client.query('ROLLBACK');
        transactionStarted = false;
      } catch (_rollbackError) {
        rollbackFailed = true;
      }
    }

    if (err?.code === '23505' && err?.constraint === 'idx_tickets_party_patta') {
      err[Symbol.for('hisob.sync.applicationError')] = true;
    }
    discardClient = transactionUncertain || rollbackFailed || !err?.[Symbol.for('hisob.sync.applicationError')];
    if (discardClient) throw err;

    const code = err.code || 'OPERATION_FAILED';
    const isConflict = code === 'IDEMPOTENCY_CONFLICT' || code === 'REVISION_CONFLICT' || code === 'ALLOCATION_REVIEW_REQUIRED';
    const status = isConflict ? 'CONFLICT' : 'REJECTED';

    // Preserve server-authenticated immutable identity for a later authorized
    // cancellation. Do not let a reviewer manufacture an operation/hash pair.
    if (code === 'ALLOCATION_REVIEW_REQUIRED' && client && envelope) {
      const canonical = canonicalStringify(envelope.payload);
      await client.query(`INSERT INTO allocation_review_candidates
        (company_id,original_operation_id,command_type,entity_type,entity_id,original_payload_hash,
         original_payload_json,review_code,review_reason)
        VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,'ALLOCATION_REVIEW_REQUIRED',$8)
        ON CONFLICT (company_id,original_operation_id) DO NOTHING`,
      [envelope.companyId, envelope.operationId, envelope.commandType, envelope.entityType, envelope.entityId,
        computePayloadHash(canonical), canonical, err.message]);
    }

    return {
      operationId: envelope?.operationId || (typeof op?.operationId === 'string' && op.operationId.trim() ? op.operationId.trim() : 'unknown'),
      status,
      error: {
        code,
        message: err.message,
        details: err.details || null
      }
    };
  } finally {
    if (client) {
      client.release(discardClient ? new Error('Sync transaction outcome uncertain') : undefined);
    }
  }
}

function resolveTicketValidationMode(payload = {}, companyPolicy = null) {
  const defaultStrictValidation = companyPolicy?.require_ticket_validation !== false;
  return {
    strictParty: payload.strictParty ?? defaultStrictValidation,
    strictPatta: payload.strictPatta ?? defaultStrictValidation
  };
}

async function assertCanonicalTicketIssuance(client, companyId, ticket, commandType) {
  if (!ticket.party_record_id) {
    // An accepted free-mode ticket is its own quantity authority. Editing it
    // must not invent a printed party or change its recorded accounting scope.
    const qty = Number(ticket.qty);
    if (!ticket.period_id || !Number.isSafeInteger(qty) || qty <= 0) {
      throw createOpError('ALLOCATION_REVIEW_REQUIRED', `${commandType} has no verifiable free-mode quantity or accounting period`);
    }
    const period = await client.query(`SELECT id FROM periods
      WHERE company_id = $1 AND id = $2 AND is_closed = 0`, [companyId, ticket.period_id]);
    if (!period.rows.length) throw createOpError('TICKET_NOT_EDITABLE', 'Free-mode ticket accounting period is not open');
    return qty;
  }
  const result = await client.query(`SELECT ish_soni_per_patta
    FROM parties WHERE company_id = $1 AND id = $2 FOR UPDATE`, [companyId, ticket.party_record_id]);
  const issued = Number(result.rows[0]?.ish_soni_per_patta);
  if (!Number.isSafeInteger(issued) || issued <= 0) {
    throw createOpError('ALLOCATION_REVIEW_REQUIRED', 'The printed party has no trustworthy per-patta issuance quantity; preserve this operation for review');
  }
  if (Number(ticket.qty) !== issued) {
    throw createOpError('ALLOCATION_REVIEW_REQUIRED', 'Ticket quantity does not match authoritative issuance; preserve this operation for correction and review');
  }
  return issued;
}

async function executeUpdateTicket(client, companyId, operationId, payload) {
  const ticketId = payload.ticketId;
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1 || ':ticket:' || $2))`, [companyId, ticketId]);
  const ticketResult = await client.query(`SELECT id, model_id, qty, status, is_closed, server_revision, party_record_id, party_number, patta_number, period_id
    FROM tickets WHERE company_id = $1 AND id = $2 FOR UPDATE`, [companyId, ticketId]);
  const ticket = ticketResult.rows[0];
  if (!ticket) throw createOpError('TICKET_NOT_FOUND', `Ticket "${ticketId}" was not found`);
  if (ticket.status === 'VOIDED' || ticket.is_closed) {
    throw createOpError('TICKET_NOT_EDITABLE', 'Deleted or closed-period tickets cannot be edited');
  }
  await assertCanonicalTicketIssuance(client, companyId, ticket, 'UpdateTicket');
  if (Number(ticket.server_revision || 0) !== payload.baseRevision) {
    throw createOpError('REVISION_CONFLICT', `Ticket revision conflict; current revision is ${ticket.server_revision}`);
  }

  const modelResult = await client.query(`SELECT operations_json, status FROM models
    WHERE company_id = $1 AND id = $2`, [companyId, ticket.model_id]);
  const model = modelResult.rows[0];
  if (!model) throw createOpError('MODEL_NOT_FOUND', `Ticket model "${ticket.model_id}" was not found`);
  if (model.status !== 'ACTIVE') throw createOpError('MODEL_INACTIVE', `Ticket model "${ticket.model_id}" is inactive`);
  let modelOperations = model.operations_json;
  if (typeof modelOperations === 'string') {
    try { modelOperations = JSON.parse(modelOperations); } catch { modelOperations = []; }
  }
  if (!Array.isArray(modelOperations)) modelOperations = [];
  const operationNames = new Set(modelOperations.map((entry) => typeof entry === 'string' ? entry : entry?.name));
  for (const entry of payload.entries) {
    if (!operationNames.has(entry.opName)) {
      throw createOpError('UNKNOWN_OPERATION', `Operation "${entry.opName}" is not defined in the ticket model`);
    }
  }

  // Lock the existing work before replacing rows. A model's current tariff is not
  // evidence of the rate at which this ticket's work was originally recorded.
  const oldResult = await client.query(`SELECT id, op_name, worker_id, rate_snapshot, brak, qty FROM ticket_entries
    WHERE company_id = $1 AND ticket_id = $2 FOR UPDATE`, [companyId, ticketId]);
  const oldById = new Map(oldResult.rows.map((row) => [row.id, row]));
  // Older desktop versions persisted a different deterministic ID for their own
  // submitted work. Accept only an exact alias of the locked canonical entry;
  // never fall back from an arbitrary client ID to an operation-name guess.
  for (const row of oldResult.rows) {
    const prefix = `${ticketId}_entry_`;
    const ordinal = row.id.startsWith(prefix) ? Number(row.id.slice(prefix.length)) : NaN;
    if (Number.isSafeInteger(ordinal) && ordinal > 0 && row.id === ticketEntryId(ticketId, ordinal - 1)) {
      oldById.set(legacyLocalTicketEntryId(ticketId, ordinal - 1, row.op_name, row.worker_id), row);
    }
  }
  const oldByName = new Map();
  for (const row of oldResult.rows) {
    const list = oldByName.get(row.op_name) || [];
    list.push(row);
    oldByName.set(row.op_name, list);
  }
  const claimedIds = new Set();
  const inputCountsByOperation = new Map();
  for (const entry of payload.entries) {
    inputCountsByOperation.set(entry.opName, (inputCountsByOperation.get(entry.opName) || 0) + 1);
  }
  const resolvedEntries = payload.entries.map((entry) => {
    const candidates = oldByName.get(entry.opName) || [];
    const original = entry.entryId ? oldById.get(entry.entryId)
      : candidates.length === 1 && inputCountsByOperation.get(entry.opName) === 1 ? candidates[0] : null;
    if ((entry.entryId && (!original || original.op_name !== entry.opName)) ||
        (!entry.entryId && candidates.length > 1) || (original && claimedIds.has(original.id))) {
      throw createOpError('AMBIGUOUS_TICKET_ENTRY', `Cannot identify original work for operation "${entry.opName}"`);
    }
    if (original) claimedIds.add(original.id);
    return { entry, original };
  });

  const workerIds = [...new Set(payload.entries.map((entry) => Number(entry.workerId)))];
  const workersResult = await client.query(`SELECT id, name, status FROM workers
    WHERE company_id = $1 AND id = ANY($2::int[])`, [companyId, workerIds]);
  const workers = new Map(workersResult.rows.map((worker) => [Number(worker.id), worker]));
  for (const workerId of workerIds) {
    const worker = workers.get(workerId);
    if (!worker) throw createOpError('WORKER_NOT_FOUND', `Worker "${workerId}" was not found`);
    if (worker.status !== 'ACTIVE') throw createOpError('WORKER_INACTIVE', `Worker "${workerId}" is inactive`);
  }

  const serverRevision = Number(ticket.server_revision || 0) + 1;
  const committedAt = new Date().toISOString();
  const reservedIds = new Set(oldById.keys());
  const editQtyByOperation = new Map();
  const editIdentities = new Set();
  const entries = resolvedEntries.map(({ entry, original }, index) => ({
    entryId: original?.id || (() => {
      let candidate = index + 1;
      while (reservedIds.has(`${ticketId}_edit_${operationId}_entry_${candidate}`)) candidate++;
      const id = `${ticketId}_edit_${operationId}_entry_${candidate}`;
      reservedIds.add(id);
      return id;
    })(),
    opName: entry.opName,
    workerId: Number(entry.workerId),
    workerNameSnapshot: workers.get(Number(entry.workerId)).name,
    rateSnapshot: original?.rate_snapshot == null ? null : Number(original.rate_snapshot),
    brak: original?.brak ?? null,
    qty: entry.qty ?? Number(original?.qty ?? ticket.qty)
  }));
  for (const entry of entries) {
    if (!Number.isSafeInteger(entry.qty) || entry.qty <= 0) {
      throw createOpError('INVALID_ALLOCATION_QTY', 'Worker allocation quantity must be a positive whole number');
    }
    const identity = JSON.stringify([entry.opName, entry.workerId]);
    if (editIdentities.has(identity)) throw createOpError('DUPLICATE_WORK_ALLOCATION', 'The same worker-operation allocation was submitted more than once');
    editIdentities.add(identity);
    const total = (editQtyByOperation.get(entry.opName) || 0) + entry.qty;
    if (total > Number(ticket.qty)) throw createOpError('PATTA_OPERATION_OVERALLOCATED', 'Operation allocations cannot exceed the issued patta quantity');
    editQtyByOperation.set(entry.opName, total);
  }
  await client.query(`DELETE FROM ticket_entries WHERE company_id = $1 AND ticket_id = $2`, [companyId, ticketId]);
  for (const entry of entries) {
    await client.query(`INSERT INTO ticket_entries (
      id, ticket_id, company_id, op_name, worker_id, worker_name_snapshot,
      rate_snapshot, brak, qty, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`, [
      entry.entryId, ticketId, companyId, entry.opName, entry.workerId,
      entry.workerNameSnapshot, entry.rateSnapshot, entry.brak, entry.qty, committedAt
    ]);
  }
  await client.query(`UPDATE tickets SET server_revision = $3 WHERE company_id = $1 AND id = $2`,
    [companyId, ticketId, serverRevision]);
  const change = await appendChange(client, companyId, 'ticket', ticketId, serverRevision,
    operationId, 'UPDATE', { ticketId, status: ticket.status, entries }, committedAt);
  return {
    serverRevision,
    entityId: ticketId,
    changeId: Number(change.rows[0].change_id),
    committedAt
  };
}

async function executeSubmitTicket(client, companyId, operationId, payload, canonicalJson) {
  const {
    ticketId,
    modelId: requestedModelId,
    partyNumber,
    pattaNumber,
    strictParty: requestedStrictParty,
    strictPatta: requestedStrictPatta,
    qty,
    entries,
    partyRecordId: requestedPartyRecordId,
    konveyer,
    size,
    color,
    submittedAt
  } = payload;
  const modelAlias = await client.query(`SELECT canonical_model_id FROM model_id_aliases
    WHERE company_id = $1 AND legacy_model_id = $2`, [companyId, requestedModelId]);
  const modelId = modelAlias.rows[0]?.canonical_model_id || requestedModelId;
  const partyAlias = requestedPartyRecordId
    ? await client.query(`SELECT canonical_party_id FROM party_id_aliases
      WHERE company_id = $1 AND legacy_party_id = $2`, [companyId, requestedPartyRecordId])
    : null;
  const partyRecordId = partyAlias?.rows[0]?.canonical_party_id || requestedPartyRecordId;

  // Match the desktop command: a printed patta can retain its original work
  // date while being entered in a captured open accounting period. The party
  // evidence and requested open period are validated below before any insert.
  const carryForwardPrintedPatta = Boolean(payload.periodId && partyRecordId);
  if (!carryForwardPrintedPatta) {
    await assertServerPeriodOpen(client, companyId, payload.effectiveDate, submittedAt);
  }
  const effectiveDate = businessDate(payload.effectiveDate, submittedAt);

  const activationPolicy = await client.query(`
    SELECT require_ticket_validation, is_active
    FROM activation_companies WHERE company_id = $1 FOR SHARE
  `, [companyId]);
  const companyPolicy = activationPolicy.rows[0];
  if (companyPolicy && !companyPolicy.is_active) throw createOpError('COMPANY_POLICY_INACTIVE', 'The company activation policy is inactive');
  // Company activation policy supplies the default for older clients and for
  // tickets that do not carry per-ticket mode choices. The Patta screen's
  // explicit switches are part of the canonical ticket command and must govern
  // that ticket so the server matches the validation the operator selected.
  const { strictParty, strictPatta } = resolveTicketValidationMode({
    strictParty: requestedStrictParty,
    strictPatta: requestedStrictPatta
  }, companyPolicy);
  const isFreeModeTicket = !strictParty && !partyRecordId;
  if (strictParty && !partyRecordId) {
    throw createOpError('PARTY_RECORD_REQUIRED', 'A printed party is required while strict ticket validation is enabled');
  }
  if (strictPatta && Number(pattaNumber) <= 0) {
    throw createOpError('PATTA_NUMBER_REQUIRED', 'A positive patta number is required while strict patta validation is enabled');
  }

  // 1. Canonical Ticket ID uniqueness check (Approach A: Canonical UUID Identity)
  const idRes = await client.query(
    `SELECT id FROM tickets WHERE company_id = $1 AND id = $2`,
    [companyId, ticketId]
  );
  if (idRes.rows.length > 0) {
    throw createOpError('DUPLICATE_TICKET_ID', `Ticket with ID "${ticketId}" already exists`);
  }

  const modelRes = await client.query(
    `SELECT id, operations_json, status FROM models WHERE company_id = $1 AND id = $2`,
    [companyId, modelId]
  );
  if (modelRes.rows.length === 0) {
    throw createOpError('MODEL_NOT_FOUND', `Model "${modelId}" not found for company "${companyId}"`);
  }
  if (modelRes.rows[0].status !== 'ACTIVE') throw createOpError('MODEL_INACTIVE', `Model "${modelId}" is inactive`);

  let modelOperations = [];
  try {
    const storedOperations = modelRes.rows[0].operations_json;
    modelOperations = typeof storedOperations === 'string' ? JSON.parse(storedOperations) : (storedOperations || []);
  } catch (error) {
    modelOperations = [];
  }
  if (!Array.isArray(modelOperations)) modelOperations = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const knownOperation = modelOperations.some((modelOperation) => {
      if (typeof modelOperation === 'string') return modelOperation === entry.opName;
      return modelOperation && modelOperation.name === entry.opName;
    });
    if (!knownOperation) {
      throw createOpError('UNKNOWN_OPERATION', `Operation "${entry.opName}" at entry index ${index} is not defined in model "${modelId}" operations`);
    }
  }

  // A patta-operation can be split across workers. The issued quantity remains
  // on the ticket; each entry stores only its worker's allocation. Retain the
  // legacy default for old clients that submit one full-quantity entry.
  const allocatedByOperation = new Map();
  const allocationIdentities = new Set();
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const allocatedQty = entry.qty == null ? Number(qty) : Number(entry.qty);
    if (!Number.isSafeInteger(allocatedQty) || allocatedQty <= 0) {
      throw createOpError('INVALID_ALLOCATION_QTY', `entries[${index}].qty must be a positive whole-number allocation`);
    }
    const identity = JSON.stringify([String(entry.opName), String(entry.workerId)]);
    if (allocationIdentities.has(identity)) {
      throw createOpError('DUPLICATE_WORK_ALLOCATION', 'The same worker-operation allocation was submitted more than once');
    }
    allocationIdentities.add(identity);
    const total = (allocatedByOperation.get(entry.opName) || 0) + allocatedQty;
    if (total > Number(qty)) {
      throw createOpError('PATTA_OPERATION_OVERALLOCATED', 'Operation allocations cannot exceed the issued patta quantity');
    }
    allocatedByOperation.set(entry.opName, total);
    entry.qty = allocatedQty;
  }

  const workerIds = [...new Set(entries.map((entry) => entry.workerId))];
  for (const workerId of workerIds) {
    const workerRes = await client.query(
      `SELECT id, status FROM workers WHERE company_id = $1 AND id = $2`,
      [companyId, workerId]
    );
    if (workerRes.rows.length === 0) {
      throw createOpError('WORKER_NOT_FOUND', `Worker "${workerId}" not found for company "${companyId}"`);
    }
    if (workerRes.rows[0].status !== 'ACTIVE') throw createOpError('WORKER_INACTIVE', `Worker "${workerId}" is inactive`);
  }

  if (partyRecordId) {
    const partyRes = await client.query(
      `SELECT p.id, p.party_number, p.model_id, p.patta_count, p.ish_soni_per_patta, p.patta_numbers_json, p.status, p.closed_at,
        COALESCE(p.patta_start_number, r.patta_start_number) AS patta_start_number,
        COALESCE(p.patta_end_number, r.patta_end_number) AS patta_end_number
       FROM parties p
       LEFT JOIN protected_party_patta_ranges r ON r.company_id = p.company_id AND r.party_record_id = p.id
       WHERE p.company_id = $1 AND p.id = $2 FOR UPDATE OF p`, [companyId, partyRecordId]
    );
    if (partyRes.rows.length === 0) {
      throw createOpError('PARTY_NOT_FOUND', `Party "${partyRecordId}" not found for company "${companyId}"`);
    }
    const party = partyRes.rows[0];
    const partyModelAlias = await client.query(`SELECT canonical_model_id FROM model_id_aliases
      WHERE company_id = $1 AND legacy_model_id = $2`, [companyId, party.model_id]);
    const canonicalPartyModelId = partyModelAlias.rows[0]?.canonical_model_id || party.model_id;
    if (party.party_number !== partyNumber || canonicalPartyModelId !== modelId) {
      throw createOpError('PARTY_IDENTITY_MISMATCH', 'Ticket party identity does not match its printed party record');
    }
    // A closed party (finished series, completed month, deleted) takes no new work:
    // after a series is finished numbering restarts, so the old party is unrelated.
    // Work entered offline before the closure is still accepted when it syncs.
    if (party.status === 'CLOSED') {
      const closedAtMs = party.closed_at ? new Date(party.closed_at).getTime() : NaN;
      const enteredAtMs = submittedAt ? new Date(submittedAt).getTime() : NaN;
      if (!(Number.isFinite(closedAtMs) && Number.isFinite(enteredAtMs) && enteredAtMs < closedAtMs)) {
        throw createOpError('PARTY_CLOSED', 'This party is closed and cannot take new work');
      }
    }
    // A linked printed ticket must still match authoritative issuance even if
    // a validation switch is off. Only unlinked free-mode work uses entered qty.
    const issuedQty = Number(party.ish_soni_per_patta);
    if (!Number.isSafeInteger(issuedQty) || issuedQty <= 0) {
      throw createOpError('ALLOCATION_REVIEW_REQUIRED', 'This printed party has no reliable per-patta issued quantity; preserve this operation for review');
    }
    if (Number(qty) !== issuedQty) {
      throw createOpError('ALLOCATION_REVIEW_REQUIRED', 'Ticket quantity does not match authoritative issuance; preserve this operation for correction and review');
    }
    // An explicit list may be non-contiguous: a number between its min and
    // max can belong to another party, so membership is exact.
    if (Array.isArray(party.patta_numbers_json) && party.patta_numbers_json.length) {
      if (!partyPattaNumbers(party).includes(Number(pattaNumber))) {
        throw createOpError('PATTA_NUMBER_OUT_OF_RANGE', 'Ticket patta number is not one of the numbers printed for this party');
      }
    } else if (party.patta_start_number !== null && party.patta_end_number !== null
      && (Number(pattaNumber) < Number(party.patta_start_number) || Number(pattaNumber) > Number(party.patta_end_number))) {
      throw createOpError('PATTA_NUMBER_OUT_OF_RANGE', 'Ticket patta number is outside the assigned party-series range');
    }
  }

  const serverRevision = 1;
  const now = submittedAt || new Date().toISOString();
  const periodId = await resolveTicketPeriodForDate(client, companyId, effectiveDate, payload.periodId || null, Boolean(partyRecordId));
  // New allocation-aware clients must carry verifiable accounting-period
  // evidence. Keep the no-period fallback only for legacy payloads; never turn
  // a newly entered ticket into an unattributed fact when period authority is
  // unavailable.
  if (!periodId && (isFreeModeTicket || Number(payload.allocationVersion) >= 1)) {
    throw createOpError('ALLOCATION_REVIEW_REQUIRED',
      'New ticket has no verifiable open accounting period; preserve this operation for review');
  }

  // 3. Insert Authoritative Ticket Fact
  await client.query(
    `INSERT INTO tickets (
      id, company_id, model_id, period_id, party_number, party_record_id, patta_number,
      qty, size, color, konveyer, status, is_closed, submitted_at, created_at, server_revision
    ) VALUES (
      $1, $2, $3, $4, $5, $6, $7,
      $8, $9, $10, $11, 'CONFIRMED', 0, $12, NOW(), $13
    )`,
    [
      ticketId,
      companyId,
      modelId,
      periodId,
      partyNumber,
      partyRecordId,
      pattaNumber,
      qty,
      size || null,
      color || null,
      konveyer || null,
      now,
      serverRevision
    ]
  );

  // 4. Insert Ticket Entries & Queue Worker Notifications
  if (Array.isArray(entries)) {
    const notifyByWorker = new Map();
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const entryId = ticketEntryId(ticketId, i);
      await client.query(
        `INSERT INTO ticket_entries (
          id, ticket_id, company_id, op_name, worker_id, worker_name_snapshot,
          rate_snapshot, brak, qty, created_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7, $8, $9, NOW()
        )`,
        [
          entryId,
          ticketId,
          companyId,
          e.opName,
          e.workerId,
          e.workerNameSnapshot || null,
          e.rateSnapshot !== undefined ? e.rateSnapshot : null,
          e.brak || null,
          e.qty
        ]
      );
      const wid = Number(e.workerId);
      if (Number.isSafeInteger(wid) && wid > 0) {
        if (!notifyByWorker.has(wid)) notifyByWorker.set(wid, { qty: 0, knownAmount: 0, hasUnknownRate: false, operations: [] });
        const bucket = notifyByWorker.get(wid);
        const eqty = Number(e.qty) || 0;
        const hasNumericRate = (typeof e.rateSnapshot === 'number'
          || (typeof e.rateSnapshot === 'string' && e.rateSnapshot.trim() !== ''))
          && Number.isFinite(Number(e.rateSnapshot));
        const rateVal = hasNumericRate ? Number(e.rateSnapshot) : null;
        bucket.qty += eqty;
        if (rateVal == null) bucket.hasUnknownRate = true;
        else bucket.knownAmount += eqty * rateVal;
        bucket.operations.push({ opName: e.opName, qty: eqty, rate: rateVal, amount: rateVal == null ? null : eqty * rateVal });
      }
    }
    if (notifyByWorker.size > 0) {
      let modelName = modelId;
      try {
        await client.query('SAVEPOINT novda_notify_model');
        const mRes = await client.query('SELECT name FROM models WHERE company_id = $1 AND id = $2 LIMIT 1', [companyId, modelId]);
        if (mRes.rows[0]?.name) modelName = mRes.rows[0].name;
        await client.query('RELEASE SAVEPOINT novda_notify_model');
      } catch {
        try { await client.query('ROLLBACK TO SAVEPOINT novda_notify_model'); } catch {}
      }
      for (const [wid, info] of notifyByWorker.entries()) {
        await enqueueWorkerNotification(client, {
          companyId,
          workerId: wid,
          eventType: 'TICKET_SUBMITTED',
          dedupKey: `ticket:${ticketId}:worker:${wid}`,
          payload: {
            ticketId,
            modelId,
            modelName,
            partyNumber,
            pattaNumber,
            size: size || null,
            color: color || null,
            qty: info.qty,
            knownAmount: info.knownAmount,
            hasUnknownRate: info.hasUnknownRate,
            operations: info.operations
          }
        });
      }
    }
  }

  // 5. Append-only Change Log
  const clRes = await client.query(
    `INSERT INTO change_log (
      company_id, entity_type, entity_id, entity_revision, operation_id, change_type, payload_json, committed_at
    ) VALUES ($1, 'ticket', $2, $3, $4, 'INSERT', $5, NOW())
    RETURNING change_id, committed_at`,
    [companyId, ticketId, serverRevision, operationId, canonicalStringify({ ...payload, periodId })]
  );

  return {
    serverRevision,
    entityId: ticketId,
    periodId,
    changeId: clRes.rows[0].change_id,
    committedAt: clRes.rows[0].committed_at
  };
}

async function executeRecordAdjustment(client, companyId, operationId, payload, canonicalJson, req) {
  const {
    adjustmentId,
    modelId,
    workerId,
    opName,
    deltaQty,
    reason,
    status
  } = payload;

  await assertServerPeriodOpen(client, companyId, payload.effectiveDate, payload.createdAt);

  const modelRes = await client.query(
    `SELECT id FROM models WHERE company_id = $1 AND id = $2`,
    [companyId, modelId]
  );
  if (modelRes.rows.length === 0) {
    throw createOpError('MODEL_NOT_FOUND', `Model "${modelId}" not found for company "${companyId}"`);
  }
  const workerRes = await client.query(
    `SELECT id FROM workers WHERE company_id = $1 AND id = $2`,
    [companyId, workerId]
  );
  if (workerRes.rows.length === 0) {
    throw createOpError('WORKER_NOT_FOUND', `Worker "${workerId}" not found for company "${companyId}"`);
  }

  let source = null;
  if (payload.originalTicketId) {
    const sourceRes = await client.query(
      `SELECT t.period_id, e.rate_snapshot FROM ticket_entries e
       JOIN tickets t ON t.company_id = e.company_id AND t.id = e.ticket_id
       WHERE e.company_id = $1 AND t.id = $2 AND e.id = $3 AND t.model_id = $4
         AND e.worker_id = $5 AND e.op_name = $6 AND t.status = 'CONFIRMED'
       FOR UPDATE OF t, e`,
      [companyId, payload.originalTicketId, payload.originalEntryId, modelId, workerId, opName]
    );
    if (sourceRes.rows.length !== 1) {
      throw createOpError('ORIGINAL_ENTRY_MISMATCH', 'Original entry must be confirmed work matching company, ticket, model, worker and operation');
    }
    source = sourceRes.rows[0];
    if (source.period_id !== null) {
      const periodRes = await client.query('SELECT id FROM periods WHERE company_id = $1 AND id = $2',
        [companyId, source.period_id]);
      if (periodRes.rows.length !== 1) throw createOpError('ORIGINAL_PERIOD_NOT_FOUND', 'Original period does not belong to company');
    }
  }

  const serverRevision = 1;
  const authoritativeStatus = status === undefined ? 'APPROVED' : status;
  const trustedAuditActor = resolveTrustedAuditActor(req);

  const inserted = await client.query(
    `INSERT INTO production_adjustments (
      adjustment_id, company_id, model_id, worker_id, op_name,
      delta_qty, reason, status, server_revision, created_at, created_by,
      original_ticket_id, original_entry_id, original_period_id, original_rate_snapshot, attribution_status
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW(), $10, $11, $12, $13, $14, $15)
    RETURNING created_at`,
    [
      adjustmentId,
      companyId,
      modelId,
      workerId,
      opName,
      deltaQty,
      reason || 'MANUAL_ADJUSTMENT',
      authoritativeStatus,
      serverRevision,
      trustedAuditActor,
      payload.originalTicketId || null, payload.originalEntryId || null,
      source?.period_id ?? null, source?.rate_snapshot ?? null,
       source?.period_id != null ? 'RESOLVED' : 'UNRESOLVED'
    ]
  );

  const clRes = await client.query(
    `INSERT INTO change_log (
      company_id, entity_type, entity_id, entity_revision, operation_id, change_type, payload_json, committed_at
    ) VALUES ($1, 'production_adjustment', $2, $3, $4, 'INSERT', $5, NOW())
    RETURNING change_id, committed_at`,
    [companyId, adjustmentId, serverRevision, operationId, canonicalStringify({
      adjustmentId, modelId, workerId, opName, deltaQty,
      reason: reason || 'MANUAL_ADJUSTMENT', status: authoritativeStatus,
       createdAt: new Date(inserted.rows[0].created_at).toISOString(), createdBy: trustedAuditActor,
       originalTicketId: payload.originalTicketId || null, originalEntryId: payload.originalEntryId || null,
       originalPeriodId: source?.period_id ?? null,
       originalRateSnapshot: source?.rate_snapshot === null || source?.rate_snapshot === undefined ? null : Number(source.rate_snapshot),
        attributionStatus: source?.period_id != null ? 'RESOLVED' : 'UNRESOLVED'
    })]
  );

  return {
    serverRevision,
    entityId: adjustmentId,
    changeId: clRes.rows[0].change_id,
    committedAt: clRes.rows[0].committed_at
  };
}

async function executeReverseAdjustment(client, companyId, operationId, payload, canonicalJson, req) {
  const {
    adjustmentId,
    reversalId,
    originalAdjustmentId,
    baseRevision,
    reason
  } = payload;

  const effectiveReversalId = reversalId || adjustmentId;
  const trustedAuditActor = resolveTrustedAuditActor(req);
  await assertServerPeriodOpen(client, companyId, payload.effectiveDate, payload.createdAt);

  // 1. Fetch original adjustment with row lock
  const origRes = await client.query(
    `SELECT adjustment_id, model_id, worker_id, op_name, delta_qty, status, server_revision,
       original_adjustment_id, provenance, original_ticket_id, original_entry_id,
       original_period_id, original_rate_snapshot, attribution_status
     FROM production_adjustments
     WHERE company_id = $1 AND adjustment_id = $2
     FOR UPDATE`,
    [companyId, originalAdjustmentId]
  );

  if (origRes.rows.length === 0) {
    throw createOpError('ENTITY_NOT_FOUND', `Original adjustment "${originalAdjustmentId}" not found`);
  }

  const orig = origRes.rows[0];
  if (orig.status === 'REVERSED') {
    throw createOpError('ALREADY_REVERSED', `Adjustment "${originalAdjustmentId}" is already reversed`);
  }
  if (orig.status !== 'APPROVED') {
    throw createOpError(
      'CANNOT_REVERSE_UNAPPROVED',
      `Cannot reverse adjustment "${originalAdjustmentId}" with status "${orig.status}". Only APPROVED adjustments can be reversed.`
    );
  }
  if (orig.original_adjustment_id || orig.provenance === 'REVERSAL') {
    throw createOpError('REVERSAL_OF_REVERSAL', 'Cannot reverse a reversal');
  }

  // 2. CAS Base Revision Check
  if (baseRevision !== undefined && baseRevision !== null) {
    if (orig.server_revision !== baseRevision) {
      const casErr = createOpError(
        'REVISION_CONFLICT',
        `Revision conflict on adjustment "${originalAdjustmentId}". Expected: ${orig.server_revision}, supplied: ${baseRevision}`
      );
      casErr.details = { currentRevision: orig.server_revision, baseRevision };
      throw casErr;
    }
  }

  const nextRevision = orig.server_revision + 1;

  // 3. Update original adjustment to REVERSED
  await client.query(
    `UPDATE production_adjustments
     SET status = 'REVERSED', server_revision = $1
     WHERE company_id = $2 AND adjustment_id = $3`,
    [nextRevision, companyId, originalAdjustmentId]
  );

  // 4. Insert reversal adjustment
  const inserted = await client.query(
    `INSERT INTO production_adjustments (
      adjustment_id, company_id, model_id, worker_id, op_name,
       delta_qty, reason, status, server_revision, created_at, created_by, original_adjustment_id, provenance,
       original_ticket_id, original_entry_id, original_period_id, original_rate_snapshot, attribution_status
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'REVERSED', 1, NOW(), $8, $9, 'REVERSAL', $10, $11, $12, $13, $14)
    RETURNING created_at`,
    [
      effectiveReversalId,
      companyId,
      orig.model_id,
      orig.worker_id,
      orig.op_name,
      -Number(orig.delta_qty),
      reason || `Reversal of ${originalAdjustmentId}`,
      trustedAuditActor,
       originalAdjustmentId,
       orig.original_ticket_id, orig.original_entry_id, orig.original_period_id,
       orig.original_rate_snapshot, orig.attribution_status
    ]
  );

  // 5. Change log for the update of original
  await client.query(
    `INSERT INTO change_log (
      company_id, entity_type, entity_id, entity_revision, operation_id, change_type, payload_json, committed_at
    ) VALUES ($1, 'production_adjustment', $2, $3, $4, 'UPDATE', $5, NOW())`,
    [companyId, originalAdjustmentId, nextRevision, operationId, canonicalStringify({
      adjustmentId: originalAdjustmentId, status: 'REVERSED'
    })]
  );

  // 6. Change log for the insertion of reversal
  const clRes = await client.query(
    `INSERT INTO change_log (
      company_id, entity_type, entity_id, entity_revision, operation_id, change_type, payload_json, committed_at
    ) VALUES ($1, 'production_adjustment', $2, 1, $3, 'INSERT', $4, NOW())
    RETURNING change_id, committed_at`,
    [companyId, effectiveReversalId, operationId, canonicalStringify({
      adjustmentId: effectiveReversalId, originalAdjustmentId,
      modelId: orig.model_id, workerId: Number(orig.worker_id), opName: orig.op_name,
      deltaQty: -Number(orig.delta_qty), reason: reason || `Reversal of ${originalAdjustmentId}`,
       status: 'REVERSED', createdAt: new Date(inserted.rows[0].created_at).toISOString(), createdBy: trustedAuditActor,
       originalTicketId: orig.original_ticket_id, originalEntryId: orig.original_entry_id,
       originalPeriodId: orig.original_period_id,
       originalRateSnapshot: orig.original_rate_snapshot == null ? null : Number(orig.original_rate_snapshot),
       attributionStatus: orig.attribution_status || 'UNRESOLVED'
    })]
  );

  return {
    serverRevision: nextRevision,
    entityId: effectiveReversalId,
    changeId: clRes.rows[0].change_id,
    committedAt: clRes.rows[0].committed_at
  };
}

async function executeCreateParty(client, companyId, operationId, payload, canonicalJson, options = {}) {
  const partyAlias = await client.query(`SELECT canonical_party_id FROM party_id_aliases
    WHERE company_id = $1 AND legacy_party_id = $2`, [companyId, payload.partyRecordId]);
  const partyRecordId = partyAlias.rows[0]?.canonical_party_id || payload.partyRecordId;
  const partyNumber = payload.partyNumber;
  const modelAlias = await client.query(`SELECT canonical_model_id FROM model_id_aliases
    WHERE company_id = $1 AND legacy_model_id = $2`, [companyId, payload.modelId]);
  const modelId = modelAlias.rows[0]?.canonical_model_id || payload.modelId;
  if (Number(payload.baseRevision || 0) !== 0) {
    throw createOpError('REVISION_CONFLICT', 'A new party must start at revision zero');
  }
  if (!Number.isSafeInteger(Number(payload.pattaCount)) || Number(payload.pattaCount) < 1) {
    throw createOpError('INVALID_PATTA_COUNT', 'A printed party must contain at least one patta');
  }

  // Serialize all authoritative reads and the insert for this company/number.
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1 || ':party:' || $2))`, [companyId, partyNumber]);

  const modelRes = await client.query(
    `SELECT id FROM models WHERE company_id = $1 AND id = $2`,
    [companyId, modelId]
  );
  if (modelRes.rows.length === 0) {
    throw createOpError('MODEL_NOT_FOUND', `Model "${modelId}" not found for company "${companyId}"`);
  }

  // Existing exceptions are represented by persisted, company-scoped approval rows.
  const activePartyRes = await client.query(
    `SELECT p.id, p.company_id, p.party_number, p.model_id, p.status,
            e.collision_group_id
     FROM parties p
      LEFT JOIN legacy_party_collision_exceptions e
        ON e.company_id = p.company_id AND e.party_id = p.id
       AND e.party_number = p.party_number AND e.status = 'ACTIVE'
      WHERE p.company_id = $1 AND p.party_number = $2 AND p.status != 'CLOSED'
      FOR UPDATE OF p`,
    [companyId, partyNumber]
  );
  const candidateException = await client.query(
    `SELECT collision_group_id FROM legacy_party_collision_exceptions
     WHERE company_id = $1 AND party_id = $2 AND party_number = $3 AND status = 'ACTIVE'`,
    [companyId, partyRecordId, partyNumber]
  );
  const candidate = {
    id: partyRecordId,
    company_id: companyId,
    party_number: partyNumber,
    status: 'ACTIVE',
    collision_group_id: candidateException.rows[0]?.collision_group_id || null
  };
  if (activePartyRes.rows.length > 0 && !isAllowedGrandfatheredPair(activePartyRes.rows, candidate)) {
    throw createOpError(
      'ACTIVE_PARTY_EXISTS',
      `Active party #${partyNumber} already exists for company "${companyId}" (ID: ${activePartyRes.rows[0].id}, status: ${activePartyRes.rows[0].status})`
    );
  }

  // 3. Check Party ID primary key uniqueness
  const idRes = await client.query(
    `SELECT id FROM parties WHERE company_id = $1 AND id = $2`,
    [companyId, partyRecordId]
  );
  if (idRes.rows.length > 0) {
    throw createOpError('DUPLICATE_PARTY_ID', `Party with ID "${partyRecordId}" already exists`);
  }

  const serverRevision = 1;
  let pattaStartNumber = null;
  let pattaEndNumber = null;
  let pattaNumbers = null;
  let cumulativePattaCount = 0;
  if (Number(payload.pattaCount || 0) > 0) {
    await client.query(`INSERT INTO company_patta_sequences(company_id, next_patta_number)
      VALUES ($1, 1) ON CONFLICT (company_id) DO NOTHING`, [companyId]);
    const sequence = await client.query(`SELECT next_patta_number FROM company_patta_sequences
      WHERE company_id = $1 FOR UPDATE`, [companyId]);
    const currentNextPattaNumber = Number(sequence.rows[0].next_patta_number);
    const partyRanges = await client.query(`SELECT p.patta_numbers_json,
      COALESCE(p.patta_start_number, r.patta_start_number) AS patta_start_number,
      COALESCE(p.patta_end_number, r.patta_end_number) AS patta_end_number,
      p.status, p.is_closed, p.is_archived, p.is_reusable, p.ended_at, p.month_closed_period_id
      FROM parties p LEFT JOIN protected_party_patta_ranges r
        ON r.company_id = p.company_id AND r.party_record_id = p.id
      WHERE p.company_id = $1`, [companyId]);
    if (options.preservePrintedRange) {
      const range = require('../../../../../packages/domain/legacyPattaBatch.cjs').capturedPattaRange(payload);
      if (!range) throw createOpError('LEGACY_PATTA_EVIDENCE_REQUIRED', 'Original printed patta range is missing');
      const overlaps = partyRanges.rows.some((party) => party.status !== 'CLOSED' && !party.is_archived
        && Number(party.patta_start_number) <= range.end && Number(party.patta_end_number) >= range.start);
      if (overlaps) throw createOpError('LEGACY_PATTA_RANGE_CONFLICT', 'Original printed patta range overlaps an active server issuance');
      pattaStartNumber = range.start;
      pattaEndNumber = range.end;
    } else if (Array.isArray(payload.pattaNumbers)) {
      // Paper already carries these numbers. Accept them exactly, or refuse
      // loudly when another device issued one of them first; never renumber.
      if (payload.pattaNumbers.length !== Number(payload.pattaCount)) {
        throw createOpError('INVALID_PATTA_NUMBERS', 'pattaNumbers must contain exactly pattaCount numbers');
      }
      const taken = unavailablePattaNumbers({
        pattaNumbers: payload.pattaNumbers, parties: partyRanges.rows, nextPattaNumber: currentNextPattaNumber
      });
      if (taken.length) {
        throw createOpError('PATTA_RANGE_CONFLICT',
          `Patta numbers ${taken.join(', ')} are already issued or frozen; reprint after sync`);
      }
      pattaNumbers = payload.pattaNumbers.map(Number);
    } else {
      pattaNumbers = allocatePattaNumbers({
        nextPattaNumber: currentNextPattaNumber,
        pattaCount: Number(payload.pattaCount),
        parties: partyRanges.rows
      }).pattaNumbers;
    }
    if (pattaNumbers) {
      pattaStartNumber = Math.min(...pattaNumbers);
      pattaEndNumber = Math.max(...pattaNumbers);
    }
    if (!Number.isSafeInteger(pattaEndNumber)) {
      throw createOpError('INVALID_PATTA_COUNT', 'Patta sequence exceeds the safe integer range');
    }
    cumulativePattaCount = pattaEndNumber;
    await client.query(`UPDATE company_patta_sequences SET next_patta_number = GREATEST(next_patta_number, $2), updated_at = NOW()
      WHERE company_id = $1`, [companyId, pattaEndNumber + 1]);
  }

  // 4. Insert Authoritative Party Fact
  await client.query(
    `INSERT INTO parties (
      id, company_id, party_number, physical_party_number, model_id, model_name, color,
      patta_count, cumulative_patta_count, patta_start_number, patta_end_number,
      ish_soni_per_patta, total_ish_soni,
       ish_soni, cumulative_ish_soni, sizes_json, size_order_json, printed_at, is_closed, status,
      server_revision, created_at, updated_at, patta_numbers_json
    ) VALUES (
      $1, $2, $3, $4, $5, $6, $7,
      $8, $9, $10, $11, $12, $13,
       $14, $15, $16, $17, $18, 0, 'ACTIVE',
       $19, NOW(), NOW(), $20::jsonb
    )`,
    [
      partyRecordId,
      companyId,
      partyNumber,
      payload.physicalPartyNumber || partyNumber,
      modelId,
      payload.modelName || null,
      payload.color || null,
      payload.pattaCount ?? 0,
      cumulativePattaCount,
      pattaStartNumber,
      pattaEndNumber,
      payload.ishSoniPerPatta !== undefined ? payload.ishSoniPerPatta : null,
      payload.totalIshSoni !== undefined ? payload.totalIshSoni : null,
      payload.ishSoni ?? 0,
      payload.cumulativeIshSoni ?? 0,
      payload.sizes !== undefined ? JSON.stringify(payload.sizes) : null,
      payload.sizeOrder !== undefined ? JSON.stringify(payload.sizeOrder) : null,
      payload.printedAt || new Date().toISOString(),
      serverRevision,
      pattaNumbers ? JSON.stringify(pattaNumbers) : null
    ]
  );

  // 5. Append-only Change Log
  const clRes = await client.query(
    `INSERT INTO change_log (
      company_id, entity_type, entity_id, entity_revision, operation_id, change_type, payload_json, committed_at
    ) VALUES ($1, 'party', $2, $3, $4, 'INSERT', $5, NOW())
    RETURNING change_id, committed_at`,
    [companyId, partyRecordId, serverRevision, operationId, JSON.stringify({
      ...payload,
      cumulativePattaCount,
      pattaStartNumber,
      pattaEndNumber,
      ...(pattaNumbers ? { pattaNumbers } : {})
    })]
  );

  return {
    serverRevision,
    entityId: partyRecordId,
    changeId: clRes.rows[0].change_id,
    committedAt: clRes.rows[0].committed_at
  };
}

async function executeCloseParty(client, companyId, operationId, payload, canonicalJson) {
  const partyAlias = await client.query(`SELECT canonical_party_id FROM party_id_aliases
    WHERE company_id = $1 AND legacy_party_id = $2`, [companyId, payload.partyRecordId]);
  const partyRecordId = partyAlias.rows[0]?.canonical_party_id || payload.partyRecordId;

  // Serialize identity reads before resolving the number used by the shared
  // company/number lock. The identity lock avoids reading a row while another
  // close operation is resolving the same party.
  await client.query(
    `SELECT pg_advisory_xact_lock(hashtext($1 || ':party-identity:' || $2))`,
    [companyId, partyRecordId]
  );

  const partyNumberRes = await client.query(
    `SELECT party_number FROM parties WHERE company_id = $1 AND id = $2`,
    [companyId, partyRecordId]
  );

  if (partyNumberRes.rows.length === 0) {
    throw createOpError('PARTY_NOT_FOUND', `Party "${partyRecordId}" not found for company "${companyId}"`);
  }

  const partyNumber = partyNumberRes.rows[0].party_number;

  // Use the same company/number lock as CreateParty and the database trigger.
  await client.query(
    `SELECT pg_advisory_xact_lock(hashtext($1 || ':party:' || $2))`,
    [companyId, partyNumber]
  );

  // Re-read and lock the authoritative target row after the number lock is held.
  const partyRes = await client.query(
    `SELECT id, party_number, status, server_revision FROM parties
      WHERE company_id = $1 AND id = $2
     FOR UPDATE`,
    [companyId, partyRecordId]
  );

  if (partyRes.rows.length === 0) {
    throw createOpError('PARTY_NOT_FOUND', `Party "${partyRecordId}" not found for company "${companyId}"`);
  }

  const existing = partyRes.rows[0];

  if (payload.baseRevision !== undefined && payload.baseRevision !== null && payload.baseRevision !== existing.server_revision) {
    const conflict = createOpError('REVISION_CONFLICT', `Revision conflict on party "${partyRecordId}"`);
    conflict.details = { currentRevision: existing.server_revision, baseRevision: payload.baseRevision };
    throw conflict;
  }

  // 2. Validate current status is ACTIVE
  if (existing.status === 'CLOSED') {
    throw createOpError('PARTY_ALREADY_CLOSED', `Party "${partyRecordId}" is already closed`);
  }

  const newRevision = existing.server_revision + 1;

  // 3. Transition to CLOSED
  const updateRes = await client.query(
    `UPDATE parties
     SET status = 'CLOSED', is_closed = 1, closed_at = NOW(), server_revision = $3, updated_at = NOW()
     WHERE company_id = $1 AND id = $2
     RETURNING closed_at`,
    [companyId, partyRecordId, newRevision]
  );

  const closedAt = updateRes.rows[0].closed_at;

  // 4. Append-only Change Log
  const clRes = await client.query(
    `INSERT INTO change_log (
      company_id, entity_type, entity_id, entity_revision, operation_id, change_type, payload_json, committed_at
    ) VALUES ($1, 'party', $2, $3, $4, 'UPDATE', $5, NOW())
    RETURNING change_id, committed_at`,
    [companyId, partyRecordId, newRevision, operationId, canonicalStringify({
      partyRecordId,
      status: 'CLOSED',
      isClosed: true,
      closedAt: closedAt instanceof Date ? closedAt.toISOString() : String(closedAt)
    })]
  );

  return {
    serverRevision: newRevision,
    entityId: partyRecordId,
    changeId: clRes.rows[0].change_id,
    committedAt: clRes.rows[0].committed_at,
    closedAt
  };
}

async function executeResolveCandidate(client, companyId, operationId, payload, canonicalJson, req) {
  const {
    candidateId,
    decision,
    reason,
    sourceReference
  } = payload;

  // Device authentication establishes tenant/device scope only. It does not
  // establish an operator identity or accounting permission. Never use role or
  // identity claims supplied by the client payload for this decision.
  assertReconciliationAuthority(req);
  const trustedOperatorId = req.auth.operator.operatorId;
  const trustedOperatorRole = req.auth.operator.role;

  if (!candidateId || typeof candidateId !== 'string') {
    throw createOpError('INVALID_FIELD', 'candidateId is required and must be a non-empty string');
  }
  if (!decision || typeof decision !== 'string') {
    throw createOpError('INVALID_FIELD', 'decision is required and must be a non-empty string');
  }
  if (!reason || typeof reason !== 'string') {
    throw createOpError('INVALID_FIELD', 'reason is required and must be a non-empty string');
  }
  if (payload.operatorId !== undefined && payload.operatorId !== trustedOperatorId) {
    throw createOpError('OPERATOR_INTENT_MISMATCH', 'Authenticated operator does not match the intended reconciliation operator');
  }

  const validDecisions = [
    'CONFIRM_LEGACY_AS_ADJUSTMENT',
    'REJECT_LEGACY_DIFFERENCE',
    'LINK_TO_MISSING_SOURCE',
    'DEFER_REVIEW'
  ];
  if (!validDecisions.includes(decision)) {
    throw createOpError('INVALID_DECISION', `decision must be one of: ${validDecisions.join(', ')}`);
  }

  const authorizedRoles = ['admin', 'accountant'];
  if (!authorizedRoles.includes(trustedOperatorRole)) {
    throw createOpError(
      'UNAUTHORIZED_ROLE',
      `Trusted operator "${trustedOperatorId}" with role "${trustedOperatorRole}" is not authorized to resolve reconciliation candidates.`
    );
  }

  // Acquire row-level lock on candidate
  const candRes = await client.query(
    `SELECT * FROM migration_reconciliation_candidates
     WHERE company_id = $1 AND candidate_id = $2
     FOR UPDATE`,
    [companyId, candidateId]
  );

  if (candRes.rows.length === 0) {
    throw createOpError('CANDIDATE_NOT_FOUND', `Reconciliation candidate "${candidateId}" not found for company "${companyId}"`);
  }

  const candidate = candRes.rows[0];
  await assertServerPeriodOpen(client, companyId, payload.effectiveDate, candidate.created_at);

  // Conflict Guard on Candidate Level
  const existingFinalDecision = (
    candidate.status === 'APPROVED' ? 'CONFIRM_LEGACY_AS_ADJUSTMENT' : (candidate.status === 'REJECTED' ? 'REJECT_LEGACY_DIFFERENCE' : null)
  );

  if (existingFinalDecision && existingFinalDecision !== decision) {
    throw createOpError(
      'CONFLICTING_DECISION_REJECTED',
      `Candidate "${candidateId}" already has final resolution "${existingFinalDecision}". Cannot apply conflicting decision "${decision}".`
    );
  }

  if (existingFinalDecision === decision) {
    const existingRes = await client.query(
      `SELECT created_adjustment_id, decided_at FROM migration_reconciliation_resolutions
       WHERE company_id = $1 AND candidate_id = $2 AND decision = $3
       ORDER BY created_at DESC LIMIT 1`,
      [companyId, candidateId, decision]
    );
    const existingLog = await client.query(
      `SELECT change_id, committed_at FROM change_log
       WHERE company_id = $1 AND entity_type = 'reconciliation_candidate' AND entity_id = $2
       ORDER BY change_id DESC LIMIT 1`, [companyId, candidateId]
    );
    return {
      serverRevision: 1,
      entityId: candidateId,
      changeId: existingLog.rows[0]?.change_id || 0,
      committedAt: existingLog.rows[0]?.committed_at || existingRes.rows[0]?.decided_at || new Date().toISOString()
    };
  }

  // Anti-tampering check
  if (payload.modelId !== undefined && payload.modelId !== candidate.model_id) {
    throw createOpError('CANDIDATE_TAMPERING_REJECTED', `Supplied modelId does not match candidate modelId`);
  }
  const workerMatches = payload.workerId === undefined || payload.workerId === null ||
    payload.workerId === candidate.worker_id ||
    (typeof payload.workerId === 'string' && payload.workerId === `${candidate.worker_id}`);
  if (!workerMatches) {
    throw createOpError('CANDIDATE_TAMPERING_REJECTED', `Supplied workerId does not match candidate workerId`);
  }
  if (payload.opName !== undefined && payload.opName !== candidate.operation_name) {
    throw createOpError('CANDIDATE_TAMPERING_REJECTED', `Supplied opName does not match candidate opName`);
  }
  if (payload.deltaQty !== undefined && payload.deltaQty !== null && payload.deltaQty !== Number(candidate.delta_qty)) {
    throw createOpError('CANDIDATE_TAMPERING_REJECTED', `Supplied deltaQty does not match candidate deltaQty`);
  }

  const committedAt = new Date().toISOString();
  let createdAdjustmentId = null;
  let nextCandidateStatus = 'PENDING_REVIEW';
  let changeType = 'UPDATE';
  let serverRevision = 1;

  if (decision === 'CONFIRM_LEGACY_AS_ADJUSTMENT') {
    // The server owns the adjustment identity and all accounting coordinates.
    createdAdjustmentId = `adj_rec_${candidate.candidate_id}_${operationId}`.slice(0, 128);
    nextCandidateStatus = 'APPROVED';

    // Insert into production_adjustments
    await client.query(
      `INSERT INTO production_adjustments (
        adjustment_id, company_id, model_id, worker_id, op_name, delta_qty,
        reason, status, server_revision, created_at, created_by, original_adjustment_id
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'APPROVED', 1, $8, $9, NULL)`,
      [
        createdAdjustmentId,
        companyId,
        candidate.model_id,
        candidate.worker_id,
        candidate.operation_name,
        candidate.delta_qty,
        `Historical reconciliation approval: ${reason}`,
        committedAt,
        trustedOperatorId
      ]
    );

    // Update candidate
    await client.query(
      `UPDATE migration_reconciliation_candidates SET
        status = 'APPROVED',
        resolution_decision = 'CONFIRM_LEGACY_AS_ADJUSTMENT',
        resolution_operator_id = $1,
        resolved_at = $2,
        created_adjustment_id = $3
      WHERE company_id = $4 AND candidate_id = $5`,
      [trustedOperatorId, committedAt, createdAdjustmentId, companyId, candidateId]
    );
  } else if (decision === 'REJECT_LEGACY_DIFFERENCE') {
    nextCandidateStatus = 'REJECTED';
    await client.query(
      `UPDATE migration_reconciliation_candidates SET
        status = 'REJECTED',
        resolution_decision = 'REJECT_LEGACY_DIFFERENCE',
        resolution_operator_id = $1,
        resolved_at = $2
      WHERE company_id = $3 AND candidate_id = $4`,
      [trustedOperatorId, committedAt, companyId, candidateId]
    );
  } else if (decision === 'LINK_TO_MISSING_SOURCE') {
    nextCandidateStatus = 'LINKED_SOURCE_PENDING';
    await client.query(
      `UPDATE migration_reconciliation_candidates SET
        status = 'LINKED_SOURCE_PENDING',
        resolution_decision = 'LINK_TO_MISSING_SOURCE',
        resolution_operator_id = $1,
        resolved_at = $2,
        source_reference = $3
      WHERE company_id = $4 AND candidate_id = $5`,
      [trustedOperatorId, committedAt, sourceReference || null, companyId, candidateId]
    );
  } else if (decision === 'DEFER_REVIEW') {
    nextCandidateStatus = 'PENDING_REVIEW';
    await client.query(
      `UPDATE migration_reconciliation_candidates SET
        status = 'PENDING_REVIEW'
      WHERE company_id = $1 AND candidate_id = $2`,
      [companyId, candidateId]
    );
  }

  // Insert audit record
  const resolutionId = `res_rec_${Date.now()}_${require('crypto').randomBytes(4).toString('hex')}`;
  const sourceHash = candidate.source_snapshot_hash || '2b94d9ef90a9c3d9eb43f8267f36bd9b6b5bf5f27f76df9a413453ade2747a6c';

  await client.query(
    `INSERT INTO migration_reconciliation_resolutions (
      resolution_id, candidate_id, company_id, decision, operator_id,
      operator_role, reason, decided_at, source_snapshot_hash, legacy_qty,
      derived_qty, delta_qty, created_adjustment_id, source_reference,
      resolution_provenance, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'OPERATOR_RECONCILIATION_RESOLUTION', $15)`,
    [
      resolutionId,
      candidateId,
      companyId,
      decision,
      trustedOperatorId,
      trustedOperatorRole,
      reason,
      committedAt,
      sourceHash,
      candidate.legacy_qty,
      candidate.ticket_derived_qty,
      candidate.delta_qty,
      createdAdjustmentId,
      sourceReference || null,
      committedAt
    ]
  );

  // Append change log
  const logRes = await client.query(
    `INSERT INTO change_log (
      company_id, entity_type, entity_id, entity_revision,
      operation_id, change_type, payload_json, committed_at
    ) VALUES ($1, 'reconciliation_candidate', $2, $3, $4, $5, $6::jsonb, $7)
    RETURNING change_id`,
    [
      companyId,
      candidateId,
      serverRevision,
      operationId,
      changeType,
      canonicalJson,
      committedAt
    ]
  );

  const changeId = logRes.rows[0].change_id;

  return {
    serverRevision,
    entityId: candidateId,
    changeId,
    committedAt
  };
}

function createOpError(code, message, details = null) {
  const err = new Error(message);
  err[Symbol.for('hisob.sync.applicationError')] = true;
  err.code = code;
  if (details) err.details = details;
  return err;
}

function resolveTrustedAuditActor(req) {
  const operatorId = req?.auth?.operator?.operatorId;
  if (typeof operatorId === 'string' && operatorId.trim()) return operatorId.trim();

  const deviceId = req?.auth?.deviceId;
  if (typeof deviceId === 'string' && deviceId.trim()) return deviceId.trim();

  return 'SYSTEM';
}

async function assertServerPeriodOpen(client, companyId, effectiveDate, storedTimestamp) {
  const date = businessDate(effectiveDate, storedTimestamp);
  const result = await client.query(
    `SELECT id FROM periods WHERE company_id = $1 AND is_closed = 1
      AND start_date <= $2::date AND (end_date IS NULL OR end_date >= $2::date)
      ORDER BY start_date DESC LIMIT 1`, [companyId, date]
  );
  if (result.rows.length) {
    throw createOpError('PERIOD_CLOSED', `Business date ${date} belongs to closed period ${result.rows[0].id}`);
  }
}

function assertReconciliationAuthority(req) {
  const operator = req?.auth?.operator;
  if (!operator || !operator.operatorId || !operator.companyId || !operator.deviceId || !operator.isActive ||
      !['admin', 'accountant'].includes(operator.role) ||
      operator.companyId !== req?.auth?.companyId || operator.deviceId !== req?.auth?.deviceId) {
    throw createOpError(
      'RECONCILIATION_RBAC_BLOCKED',
      'A current, active admin or accountant operator session bound to this device and company is required.'
    );
  }
}

module.exports = {
  createOperationsHandler,
  createOperationStatusHandler,
  processSingleOperation,
  resolveTrustedAuditActor,
  resolveTicketValidationMode,
  executeUpdateTicket,
  resolveTicketPeriodForDate
};
