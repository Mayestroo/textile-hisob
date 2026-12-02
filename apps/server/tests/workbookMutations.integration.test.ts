import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { canonicalStringify, computePayloadHash } from '../modules/sync/canonicalPayload.cjs';

const { processSingleOperation } = require('../modules/sync/handlers/operations.cjs');
const { getPeriodArchive } = require('../modules/sync/workbookOperations.cjs');
const { createAdminDashboardService } = require('../modules/admin/adminDashboard.cjs');
const { buildFastifyServer } = require('../app.cjs');
const { verifyFreshPostgres16TestEnvironment } = require('../../../scripts/verify/database/verify-pg16-test-env.cjs');

const disposableUrl = process.env.NOVDA_DISPOSABLE_PG === '1' && !process.env.DATABASE_URL
  ? process.env.NOVDA_PG_URL
  : undefined;
const describeDisposable = disposableUrl ? describe : describe.skip;

describeDisposable('PostgreSQL 16 workbook business mutation operations', () => {
  const companyId = `company_workbook_${process.pid}`;
  const schemaName = `novda_workbook_mutations_${process.pid}_${Date.now().toString(36)}`;
  const quotedSchema = `"${schemaName}"`;
  const req = { auth: { companyId, deviceId: 'device-workbook-test', clientVersion: '1.0.0' } };
  let adminPool: Pool | undefined;
  let pool: Pool | undefined;
  let schemaCreated = false;
let splitPeriodId: string | null = null;
let splitPartyId: string | null = null;

  beforeAll(async () => {
    if (!disposableUrl || process.env.NOVDA_DISPOSABLE_PG !== '1' || process.env.DATABASE_URL) {
      throw new Error('DISPOSABLE_POSTGRES_REQUIRED: workbook mutation integration requires explicit disposable PostgreSQL opt-in');
    }
    await verifyFreshPostgres16TestEnvironment(disposableUrl);
    adminPool = new Pool({ connectionString: disposableUrl });
    await adminPool.query(`CREATE SCHEMA ${quotedSchema}`);
    schemaCreated = true;
    pool = new Pool({ connectionString: disposableUrl, options: `-c search_path=${schemaName},public` });
    const migrations = [
      'schema.sql',
      'deploy_active_party_migration.sql',
      'deploy_operator_auth_migration.sql',
      'deploy_operator_auth_rate_limit_migration.sql',
      'deploy_reconciliation_migration.sql',
      'deploy_ticket_identity_party_fk_migration.sql',
      'deploy_exact_party_2_policy_migration.sql',
      'deploy_activation_migration.sql',
      'deploy_business_mutations_migration.sql',
      'deploy_activation_company_scope_migration.sql',
      'deploy_activation_policy_revision_migration.sql',
      'deploy_exact_party_2_company_scope_migration.sql',
      'deploy_activation_policy_device_sync_migration.sql',
      'deploy_free_mode_ticket_party_migration.sql',
      'deploy_patta_work_quantity_migration.sql',
      'deploy_canonical_ids_global_patta_sequence.sql',
      'deploy_production_adjustment_provenance_migration.sql',
      'deploy_patta_series_sequence_migration.sql',
      'deploy_patta_sequence_runtime_grant_migration.sql',
      'deploy_voided_ticket_patta_reuse_migration.sql',
      'deploy_company_admin_scope_migration.sql',
      'deploy_worker_telegram_unbind_migration.sql',
      'deploy_production_adjustment_attribution_migration.sql',
      'deploy_activation_policy_sync_count_migration.sql',
      'deploy_worker_adjustment_manual_payroll_types.sql',
      'deploy_model_batch_size_names_migration.sql',
      'deploy_party_size_order_migration.sql',
      'deploy_patta_lifecycle_provenance_migration.sql',
      'deploy_worker_onboarding_profile_migration.sql',
      'deploy_historical_purge_fence_migration.sql'
    ];
    for (const migration of migrations) {
      const sqlPath = migration === 'schema.sql'
        ? path.join(__dirname, '..', 'database', 'schema.sql')
        : path.join(__dirname, '..', 'database', 'migrations', migration);
      await pool.query(fs.readFileSync(sqlPath, 'utf8'));
    }
  }, 120_000);

  afterAll(async () => {
    try {
      if (schemaCreated && adminPool) await adminPool.query(`DROP SCHEMA ${quotedSchema} CASCADE`);
    } finally {
      if (pool) await pool.end();
      if (adminPool) await adminPool.end();
    }
  });

  function operation(commandType: string, entityType: string, entityId: string, payload: Record<string, any>, baseRevision = 0) {
    const wirePayload = JSON.parse(canonicalStringify(payload));
    return {
      operationId: wirePayload.operationId,
      companyId,
      commandType,
      entityType,
      entityId,
      baseRevision,
      payloadHash: computePayloadHash(canonicalStringify(wirePayload)),
      payload: wirePayload
    };
  }

  async function apply(commandType: string, entityType: string, entityId: string, payload: Record<string, any>, baseRevision = 0) {
    return processSingleOperation(pool, req, operation(commandType, entityType, entityId, payload, baseRevision));
  }

  it('accepts split patta allocations from canonical quantity and serializes competing stale updates', async () => {
    await apply('UpsertModel', 'model', 'patta_split_model', {
      commandId: 'cmd_patta_split_model', operationId: 'op_patta_split_model', companyId,
      modelId: 'patta_split_model', name: 'Split model',
      operations: [{ id: 'sew', name: 'Sew', rate: 2 }, { id: 'cut', name: 'Cut', rate: 1 }], pattaOpsOrder: ['Sew', 'Cut']
    });
    await pool!.query(`INSERT INTO workers (id, company_id, name, status) VALUES
      (901, $1, 'Ali', 'ACTIVE'), (902, $1, 'Vali', 'ACTIVE')`, [companyId]);
    splitPeriodId = `patta_split_period_${Date.now()}`;
    await pool!.query(`INSERT INTO periods (id, company_id, name, start_date, is_closed, status)
      VALUES ($2, $1, 'Open', '2026-01-01', 0, 'OPEN')`, [companyId, splitPeriodId]);
    const partyRecordId = `patta_split_party_${Date.now()}`;
    splitPartyId = partyRecordId;
    const earlyTicketId = '00000000-0000-4000-8000-000000009900';
    const earlySubmission = {
      commandId: 'cmd_before_issuance', operationId: 'op_before_issuance', companyId,
      ticketId: earlyTicketId, modelId: 'patta_split_model', periodId: splitPeriodId,
      partyNumber: 'Split-1', partyRecordId, pattaNumber: 3, qty: 100,
      effectiveDate: '2026-01-02', submittedAt: '2026-01-02T09:59:00.000Z',
      entries: [{ opName: 'Sew', workerId: 901, qty: 100 }]
    };
    const earlyResult = await apply('SubmitTicket', 'ticket', earlyTicketId, earlySubmission);
    expect(earlyResult.status).not.toBe('APPLIED');
    expect((await pool!.query('SELECT id FROM tickets WHERE company_id=$1 AND id=$2', [companyId, earlyTicketId])).rows)
      .toEqual([]);
    expect(await apply('CreateParty', 'party', partyRecordId, {
      commandId: 'cmd_split_party_issue', operationId: 'op_split_party_issue', companyId,
      partyRecordId, partyNumber: 'Split-1', modelId: 'patta_split_model', modelName: 'Split model',
      pattaCount: 3, ishSoniPerPatta: 100, totalIshSoni: 300, ishSoni: 300,
      sizes: { M: 3 }, printedAt: '2026-01-02T09:58:00.000Z'
    })).toMatchObject({ status: 'APPLIED' });

    expect(await apply('SubmitTicket', 'ticket', earlyTicketId, earlySubmission)).toMatchObject({ status: 'APPLIED' });
    expect((await pool!.query('SELECT id FROM tickets WHERE company_id=$1 AND id=$2', [companyId, earlyTicketId])).rows)
      .toEqual([{ id: earlyTicketId }]);

    const issuedQuantityEdit = await apply('UpdateParty', 'party', partyRecordId, {
      commandId: 'cmd_patta_prework_issuance_change', operationId: 'op_patta_prework_issuance_change', companyId,
      partyRecordId, partyNumber: 'Split-1', modelId: 'patta_split_model', modelName: 'Split model',
      pattaCount: 2, cumulativePattaCount: 2, ishSoniPerPatta: 101, totalIshSoni: 202,
      ishSoni: 202, cumulativeIshSoni: 202, sizes: { M: 2 }
    }, 1);
    expect(issuedQuantityEdit).toMatchObject({ status: 'REJECTED', error: { code: 'IMMUTABLE_PATTA_RANGE' } });

    const ticketId = '00000000-0000-4000-8000-000000009901';
    const submission = {
      commandId: 'cmd_patta_split_submit', operationId: 'op_patta_split_submit', companyId,
      ticketId, modelId: 'patta_split_model', periodId: splitPeriodId,
      partyNumber: 'Split-1', partyRecordId, pattaNumber: 1, qty: 100,
      strictParty: false, strictPatta: false, effectiveDate: '2026-01-02',
      submittedAt: '2026-01-02T10:00:00.000Z',
       entries: [{ opName: 'Sew', workerId: 901, qty: 40 }]
    };
    expect(await apply('SubmitTicket', 'ticket', ticketId, submission)).toMatchObject({ status: 'APPLIED' });
    expect((await pool!.query('SELECT qty FROM tickets WHERE company_id = $1 AND id = $2', [companyId, ticketId])).rows[0].qty)
      .toBe('100');
    expect((await pool!.query('SELECT worker_id,qty FROM ticket_entries WHERE company_id=$1 AND ticket_id=$2',
      [companyId, ticketId])).rows).toEqual([{ worker_id: 901, qty: '40' }]);
    expect(await apply('UpdateTicket', 'ticket', ticketId, {
      commandId: 'cmd_patta_add_second_worker', operationId: 'op_patta_add_second_worker', companyId,
      ticketId, baseRevision: 1,
      entries: [
        { entryId: `${ticketId}_entry_1`, opName: 'Sew', workerId: 901, qty: 40 },
        { opName: 'Sew', workerId: 902, qty: 60 }
      ]
    }, 1)).toMatchObject({ status: 'APPLIED' });
    expect((await pool!.query('SELECT worker_id, qty FROM ticket_entries WHERE company_id = $1 AND ticket_id = $2 ORDER BY worker_id', [companyId, ticketId])).rows)
      .toEqual([{ worker_id: 901, qty: '40' }, { worker_id: 902, qty: '60' }]);
    const issuanceEdit = await apply('UpdateParty', 'party', partyRecordId, {
      commandId: 'cmd_patta_issuance_change', operationId: 'op_patta_issuance_change', companyId,
      partyRecordId, partyNumber: 'Split-1', modelId: 'patta_split_model', modelName: 'Split model',
      pattaCount: 2, cumulativePattaCount: 2, ishSoniPerPatta: 101, totalIshSoni: 202,
      ishSoni: 202, cumulativeIshSoni: 202, sizes: { M: 2 }
    }, 1);
    expect(issuanceEdit).toMatchObject({ status: 'REJECTED', error: { code: 'IMMUTABLE_PATTA_RANGE' } });

    const splitEntryRows = (await pool!.query(`SELECT id,worker_id FROM ticket_entries
      WHERE company_id=$1 AND ticket_id=$2 AND op_name='Sew'`, [companyId, ticketId])).rows;
    const splitEntryIds = new Map(splitEntryRows.map((row) => [Number(row.worker_id), row.id]));
    const edit = (operationId: string, allocations: Array<{ workerId: number; qty: number }>) => ({
      commandId: `cmd_${operationId}`, operationId, companyId, ticketId, baseRevision: 2,
      entries: allocations.map(({ workerId, qty }) => ({
        opName: 'Sew', workerId, qty, entryId: splitEntryIds.get(workerId)
      }))
    });
    const competing = await Promise.all([
      apply('UpdateTicket', 'ticket', ticketId, edit('op_split_update_a', [{ workerId: 901, qty: 40 }, { workerId: 902, qty: 60 }]), 2),
      apply('UpdateTicket', 'ticket', ticketId, edit('op_split_update_b', [{ workerId: 901, qty: 40 }, { workerId: 902, qty: 61 }]), 2)
    ]);
    expect(competing.map((result) => result.status).sort()).toEqual(['APPLIED', 'CONFLICT']);
    expect(competing.find((result) => result.status === 'CONFLICT')?.error?.code).toBe('REVISION_CONFLICT');
    // Race a valid completion against an over-allocation from a second database
    // connection. processSingleOperation checks out its own PG client/transaction.
    const racingFinalization = await Promise.all([
      apply('UpdateTicket', 'ticket', ticketId, { ...edit('op_concurrent_60_40', [{ workerId: 901, qty: 60 }, { workerId: 902, qty: 40 }]), baseRevision: 3 }, 3),
      apply('UpdateTicket', 'ticket', ticketId, { ...edit('op_concurrent_60_60', [{ workerId: 901, qty: 60 }, { workerId: 902, qty: 60 }]), baseRevision: 3 }, 3)
    ]);
    expect(racingFinalization.some((result) => result.status === 'APPLIED')).toBe(true);
    const afterConcurrent = await pool!.query('SELECT server_revision FROM tickets WHERE company_id=$1 AND id=$2', [companyId, ticketId]);
    const multiOperation = await apply('UpdateTicket', 'ticket', ticketId, {
      commandId: 'cmd_multi_operation_bounds', operationId: 'op_multi_operation_bounds', companyId,
      ticketId, baseRevision: Number(afterConcurrent.rows[0].server_revision), entries: [
        { entryId: splitEntryIds.get(901), opName: 'Sew', workerId: 901, qty: 40 },
        { entryId: splitEntryIds.get(902), opName: 'Sew', workerId: 902, qty: 60 },
        { opName: 'Cut', workerId: 901, qty: 100 }
      ]
    }, Number(afterConcurrent.rows[0].server_revision));
    expect(multiOperation.status).toBe('APPLIED');
    const finalTotal = await pool!.query(`SELECT e.op_name, SUM(e.qty)::INTEGER AS allocated, MAX(t.qty)::INTEGER AS issued
      FROM ticket_entries e JOIN tickets t ON t.company_id=e.company_id AND t.id=e.ticket_id
      WHERE e.company_id=$1 AND e.ticket_id=$2 GROUP BY e.op_name`, [companyId, ticketId]);
    expect(finalTotal.rows).toEqual(expect.arrayContaining([
      { op_name: 'Sew', allocated: 100, issued: 100 }, { op_name: 'Cut', allocated: 100, issued: 100 }
    ]));
    const duplicateRaceRevision = Number((await pool!.query('SELECT server_revision FROM tickets WHERE company_id=$1 AND id=$2', [companyId, ticketId])).rows[0].server_revision);
    const duplicateRacePayload = {
      commandId: 'cmd_dup_a', operationId: 'op_duplicate_business_a', companyId, ticketId,
      baseRevision: duplicateRaceRevision, entries: [
        { entryId: splitEntryIds.get(901), opName: 'Sew', workerId: 901, qty: 40 },
        { entryId: splitEntryIds.get(902), opName: 'Sew', workerId: 902, qty: 60 },
        { opName: 'Cut', workerId: 901, qty: 100 }
      ]
    };
    const duplicateRace = await Promise.all([
      apply('UpdateTicket', 'ticket', ticketId, duplicateRacePayload, duplicateRaceRevision),
      apply('UpdateTicket', 'ticket', ticketId, { ...duplicateRacePayload, commandId: 'cmd_dup_b', operationId: 'op_duplicate_business_b' }, duplicateRaceRevision)
    ]);
    expect(duplicateRace.filter((result) => result.status === 'APPLIED')).toHaveLength(1);
    const earnings = await pool!.query(`SELECT op_name, worker_id, COUNT(*)::INTEGER AS rows
      FROM ticket_entries WHERE company_id=$1 AND ticket_id=$2 GROUP BY op_name, worker_id`, [companyId, ticketId]);
    expect(earnings.rows.every((row) => row.rows === 1)).toBe(true);
  });

  afterEach(async () => {
    if (splitPartyId && pool) {
      await pool.query(`UPDATE parties SET status = 'CLOSED', is_closed = 1 WHERE company_id = $1 AND id = $2`, [companyId, splitPartyId]);
      splitPartyId = null;
    }
    if (splitPeriodId && pool) {
      await pool.query(`UPDATE periods SET is_closed = 1, status = 'CLOSED', end_date = '2026-01-31'
        WHERE company_id = $1 AND id = $2`, [companyId, splitPeriodId]);
      splitPeriodId = null;
    }
  });

  it('creates and updates stable model identity with replay and revision conflict handling', async () => {
    const create = {
      commandId: 'cmd_model_create', operationId: 'op_model_create', companyId,
      modelId: 'Futbolka Erkaklar', name: 'Futbolka Erkaklar', title: 'Futbolka',
      operations: [{ id: 'op-cut', name: 'Cut', rate: 5 }], pattaOpsOrder: ['Cut']
    };
    const first = await apply('UpsertModel', 'model', create.modelId, create);
    const replay = await apply('UpsertModel', 'model', create.modelId, create);
    expect(first).toMatchObject({ status: 'APPLIED', serverRevision: 1 });
    expect(replay).toMatchObject({ status: 'APPLIED', isReplay: true });
    await pool!.query(`INSERT INTO workers (id, company_id, name) VALUES (99, $1, 'Rename Worker')`, [companyId]);
    await pool!.query(`INSERT INTO parties (id, company_id, party_number, physical_party_number, model_id, status)
      VALUES ('party_model_rename', $1, '88', '88', $2, 'ACTIVE')`, [companyId, create.modelId]);
    const ticketId = '00000000-0000-4000-8000-000000000811';
    await pool!.query(`INSERT INTO tickets (id, company_id, model_id, party_number, party_record_id, patta_number, qty, submitted_at)
      VALUES ($1, $2, $3, '88', 'party_model_rename', 1, 5, '2026-09-23T10:00:00Z')`, [ticketId, companyId, create.modelId]);
    await pool!.query(`INSERT INTO company_patta_sequences(company_id, next_patta_number)
      VALUES ($1, 2) ON CONFLICT (company_id) DO UPDATE SET next_patta_number = 2`, [companyId]);
    await pool!.query(`INSERT INTO ticket_entries (id, ticket_id, company_id, op_name, worker_id, qty)
      VALUES ('entry_model_rename', $1, $2, 'Cut', 99, 5)`, [ticketId, companyId]);

    const update = {
      ...create,
      commandId: 'cmd_model_update',
      operationId: 'op_model_update',
      name: 'Futbolka New',
      operations: [{ id: 'op-cut', name: 'Sew', rate: 5 }],
      pattaOpsOrder: ['Sew'],
      operationRenames: [{ fromName: 'Cut', toName: 'Sew' }]
    };
    expect(await apply('UpsertModel', 'model', create.modelId, update, 1)).toMatchObject({ status: 'APPLIED', serverRevision: 2 });
    expect(await apply('UpsertModel', 'model', create.modelId, { ...update, commandId: 'cmd_model_stale', operationId: 'op_model_stale' }, 1))
      .toMatchObject({ status: 'CONFLICT', error: { code: 'REVISION_CONFLICT' } });
    expect(await apply('DeactivateModel', 'model', create.modelId, {
      commandId: 'cmd_model_deactivate', operationId: 'op_model_deactivate', companyId, modelId: create.modelId
    }, 2)).toMatchObject({ status: 'APPLIED', serverRevision: 3 });
    const row = await pool!.query('SELECT id, name, server_revision FROM models WHERE company_id = $1 AND id = $2', [companyId, create.modelId]);
    expect(row.rows[0]).toMatchObject({ id: create.modelId, name: 'Futbolka New', server_revision: 3 });
    const operations = await pool!.query('SELECT operations_json, patta_ops_order_json FROM models WHERE company_id = $1 AND id = $2', [companyId, create.modelId]);
    expect(operations.rows[0].operations_json).toEqual([{ id: 'op-cut', name: 'Sew', rate: 5 }]);
    expect(operations.rows[0].patta_ops_order_json).toEqual(['Sew']);
    const renamedEntry = await pool!.query('SELECT op_name FROM ticket_entries WHERE company_id = $1 AND id = $2', [companyId, 'entry_model_rename']);
    expect(renamedEntry.rows[0].op_name).toBe('Sew');
    const inactive = await pool!.query('SELECT status FROM models WHERE company_id = $1 AND id = $2', [companyId, create.modelId]);
    expect(inactive.rows[0].status).toBe('INACTIVE');
  });

  it('creates periods and workers with ledger adjustments, then creates party and batch rows', async () => {
    const model = {
      commandId: 'cmd_model_2', operationId: 'op_model_2', companyId,
      modelId: 'model_2', name: 'Model 2', operations: [], pattaOpsOrder: []
    };
    expect(await apply('UpsertModel', 'model', 'model_2', model)).toMatchObject({ status: 'APPLIED' });
    const period = {
      commandId: 'cmd_period', operationId: 'op_period', companyId,
      periodId: 'period_2026_09', name: 'September', startDate: '2026-09-01'
    };
    const createdPeriod = await apply('CreatePeriod', 'period', period.periodId, period);
    if (createdPeriod.status !== 'APPLIED') throw new Error(`CreatePeriod failed: ${JSON.stringify(createdPeriod)}`);
    expect(await apply('UpdatePeriod', 'period', period.periodId, {
      commandId: 'cmd_period_update', operationId: 'op_period_update', companyId,
      periodId: period.periodId, name: 'September 2026', startDate: '2026-09-01'
    }, 1)).toMatchObject({ status: 'APPLIED', serverRevision: 2 });
    await pool!.query(`INSERT INTO workers (id, company_id, name, staj, status)
      VALUES (71, $1, 'Ali', 0, 'ACTIVE')`, [companyId]);
    const worker = {
      commandId: 'cmd_worker', operationId: 'op_worker', companyId,
      workerId: 71, name: 'Ali', staj: 4, role: 'Bichuvchi', status: 'ACTIVE',
      balanceAdjustments: [{ adjustmentId: 'adj_avans_71', type: 'AVANS', amountDelta: 50, periodId: period.periodId }]
    };
    expect(await apply('UpsertWorker', 'worker', '71', worker, 1)).toMatchObject({ status: 'APPLIED', serverRevision: 2 });
    const balance = await pool!.query('SELECT SUM(amount) AS total FROM worker_adjustments WHERE company_id = $1 AND worker_id = 71 AND type = $2', [companyId, 'AVANS']);
    expect(Number(balance.rows[0].total)).toBe(50);
    expect(await apply('UpsertWorker', 'worker', '71', {
      commandId: 'cmd_worker_update', operationId: 'op_worker_update', companyId,
      workerId: 71, name: 'Ali New', staj: 5, role: 'Tikuvchi', status: 'ACTIVE', balanceAdjustments: []
    }, 2)).toMatchObject({ status: 'APPLIED', serverRevision: 3 });
    expect(await apply('DeactivateWorker', 'worker', '71', {
      commandId: 'cmd_worker_deactivate', operationId: 'op_worker_deactivate', companyId, workerId: 71
    }, 3)).toMatchObject({ status: 'APPLIED', serverRevision: 4 });
    expect(await apply('ActivateWorker', 'worker', '71', {
      commandId: 'cmd_worker_activate', operationId: 'op_worker_activate', companyId, workerId: 71
    }, 4)).toMatchObject({ status: 'APPLIED', serverRevision: 5 });
    const reactivatedWorker = await pool!.query('SELECT status, server_revision FROM workers WHERE company_id = $1 AND id = 71', [companyId]);
    expect(reactivatedWorker.rows[0]).toMatchObject({ status: 'ACTIVE', server_revision: 5 });

    const party = {
      commandId: 'cmd_party', operationId: 'op_party', companyId,
      partyRecordId: 'party_1', partyNumber: '1', modelId: 'model_2', modelName: 'Model 2',
      pattaCount: 2, cumulativePattaCount: 2, ishSoniPerPatta: 50, totalIshSoni: 100, ishSoni: 100,
       cumulativeIshSoni: 100, sizes: { XXL: 1, M: 1 }, sizeOrder: ['XXL', 'M'], printedAt: '2026-09-23T10:00:00.000Z'
    };
    expect(await apply('CreateParty', 'party', party.partyRecordId, party)).toMatchObject({ status: 'APPLIED', serverRevision: 1 });
    expect((await pool!.query('SELECT size_order_json FROM parties WHERE company_id=$1 AND id=$2', [companyId, party.partyRecordId])).rows[0].size_order_json)
      .toEqual(['XXL', 'M']);
    const beforeFirstTicketChange = await apply('UpdateParty', 'party', party.partyRecordId, {
      commandId: 'cmd_party_change_issued_qty_before_work', operationId: 'op_party_change_issued_qty_before_work', companyId,
      partyRecordId: party.partyRecordId, partyNumber: party.partyNumber, modelId: party.modelId,
      modelName: party.modelName, color: party.color, pattaCount: 2, cumulativePattaCount: 2,
      ishSoniPerPatta: 55, totalIshSoni: 110, ishSoni: 110, cumulativeIshSoni: 110, sizes: { XXL: 1, M: 1 }
    }, 1);
    expect(beforeFirstTicketChange).toMatchObject({ status: 'REJECTED', error: { code: 'ISSUED_PATTA_QUANTITY_IMMUTABLE' } });
    const partyUpdate = await apply('UpdateParty', 'party', party.partyRecordId, {
      commandId: 'cmd_party_update', operationId: 'op_party_update', companyId,
      partyRecordId: party.partyRecordId, partyNumber: party.partyNumber, modelId: party.modelId,
      modelName: party.modelName, color: party.color, pattaCount: 2, cumulativePattaCount: 2,
       ishSoniPerPatta: 50, totalIshSoni: 100, ishSoni: 100, cumulativeIshSoni: 100, sizes: { XXL: 1, M: 1 }
    }, 1);
    if (partyUpdate.status !== 'APPLIED') throw new Error(`UpdateParty failed: ${JSON.stringify(partyUpdate)}`);
    expect(partyUpdate).toMatchObject({ status: 'APPLIED', serverRevision: 2 });
    expect((await pool!.query('SELECT size_order_json FROM parties WHERE company_id=$1 AND id=$2', [companyId, party.partyRecordId])).rows[0].size_order_json)
      .toEqual(['XXL', 'M']);

    const batch = {
      commandId: 'cmd_batch', operationId: 'op_batch', companyId, batchId: 'batch_1',
      batchSettingsBaseRevision: 0,
      parties: [{ commandId: 'cmd_batch', operationId: 'op_batch', companyId, partyRecordId: 'party_2', partyNumber: '2', modelId: 'model_2', modelName: 'Model 2', pattaCount: 2, sizes: { L: 2 }, printedAt: '2026-09-23T10:00:00.000Z' }],
      availableSizes: ['M', 'L'], configs: [{ modelId: 'model_2', partyNumber: '', isCustomParty: false, totalIshSoni: '', color: 'Qora', sizes: { M: '', L: '' } }]
    };
    const batchResult = await apply('CompletePattaBatch', 'patta_batch', 'batch_1', batch);
    if (batchResult.status !== 'APPLIED') throw new Error(`CompletePattaBatch failed: ${JSON.stringify(batchResult)}`);
    const settings = await pool!.query('SELECT available_sizes_json FROM company_batch_settings WHERE company_id = $1', [companyId]);
    expect(settings.rows[0].available_sizes_json).toEqual(['M', 'L']);
    expect(await apply('UpdateBatchSettings', 'batch_settings', companyId, {
      commandId: 'cmd_batch_settings', operationId: 'op_batch_settings', companyId,
      availableSizes: ['M', 'L', 'XL'],
      configs: [{ modelId: 'model_2', partyNumber: '', isCustomParty: false, totalIshSoni: '', color: 'Qora', sizes: { M: '', L: '', XL: '' } }]
    }, 1)).toMatchObject({ status: 'APPLIED', serverRevision: 2 });
    const parties = await pool!.query(`SELECT id, party_number FROM parties WHERE company_id = $1 AND model_id = 'model_2' ORDER BY id`, [companyId]);
    expect(parties.rows.map((row) => row.party_number)).toEqual(['1', '2']);

    await pool!.query(`INSERT INTO activation_companies (company_id, company_name, updated_by_telegram_id)
      VALUES ($1, 'Workbook test company', '274466315')`, [companyId]);
    await pool!.query(`INSERT INTO activation_company_admins (
      company_id, telegram_id, assigned_by_telegram_id, assignment_source
    ) VALUES ($1, '274466315', '274466315', 'TELEGRAM_ADMIN')`, [companyId]);
    const adminDashboard = createAdminDashboardService({ pool: pool! });
    const adminEdit = await adminDashboard.updateWorker('274466315', {
      companyId, workerId: 71, baseRevision: 5, name: 'Ali Admin', staj: 6, role: 'Tikuvchi',
      operationId: '00000000-0000-4000-8000-000000000711',
      commandId: '00000000-0000-4000-8000-000000000712',
      adjustment: {
        adjustmentId: '00000000-0000-4000-8000-000000000713',
        type: 'JARIMA', periodId: period.periodId, amountDelta: 15, description: 'WebApp audit check'
      }
    });
    expect(adminEdit).toMatchObject({ status: 'APPLIED', serverRevision: 6 });
    const adminEditedWorker = await pool!.query('SELECT name, staj, role, server_revision FROM workers WHERE company_id = $1 AND id = 71', [companyId]);
    expect(adminEditedWorker.rows[0]).toMatchObject({ name: 'Ali Admin', staj: '6', role: 'Tikuvchi', server_revision: 6 });
    const adminAdjustment = await pool!.query(`SELECT type, amount, period_id, provenance
      FROM worker_adjustments WHERE company_id = $1 AND id = '00000000-0000-4000-8000-000000000713'`, [companyId]);
    expect(adminAdjustment.rows[0]).toMatchObject({ type: 'JARIMA', amount: '15', period_id: period.periodId, provenance: 'ADMIN_WEBAPP' });
    const adminChange = await pool!.query(`SELECT payload_json FROM change_log
      WHERE company_id = $1 AND operation_id = '00000000-0000-4000-8000-000000000711'`, [companyId]);
    expect(adminChange.rows[0].payload_json).toMatchObject({ adminTelegramId: '274466315', source: 'ADMIN_WEBAPP' });
  });

  it('releases the unique party/patta key after DeleteTicket and still blocks active duplicates', async () => {
    const modelId = 'ticket-delete-reuse-model';
    const partyId = 'ticket-delete-reuse-party';
    const workerId = 882;
    const oldTicketId = '00000000-0000-4000-8000-000000000891';
    const replacementTicketId = '00000000-0000-4000-8000-000000000892';
    const duplicateTicketId = '00000000-0000-4000-8000-000000000893';
    await pool!.query(`INSERT INTO models (id, company_id, name, operations_json, status)
      VALUES ($1, $2, 'Delete Reuse Model', '[{"name":"Sew","rate":1}]', 'ACTIVE')`, [modelId, companyId]);
    await pool!.query(`INSERT INTO workers (id, company_id, name, status)
      VALUES ($1, $2, 'Delete Reuse Worker', 'ACTIVE')`, [workerId, companyId]);
    await pool!.query(`INSERT INTO parties (
      id, company_id, party_number, physical_party_number, model_id, patta_count,
      patta_start_number, patta_end_number, ish_soni_per_patta, status
    ) VALUES ($1, $2, '51', '51', $3, 1, 7, 7, 100, 'ACTIVE')`, [partyId, companyId, modelId]);
    await pool!.query(`INSERT INTO tickets (
      id, company_id, model_id, party_number, party_record_id, patta_number, qty, status,
      is_closed, submitted_at
    ) VALUES ($1, $2, $3, '51', $4, 7, 1, 'CONFIRMED', 0, '2026-10-07T10:00:00Z')`,
    [oldTicketId, companyId, modelId, partyId]);

    expect(await apply('DeleteTicket', 'ticket', oldTicketId, {
      commandId: 'cmd_ticket_delete_reuse', operationId: 'op_ticket_delete_reuse', companyId, ticketId: oldTicketId
    })).toMatchObject({ status: 'APPLIED' });
    expect(await apply('UpdateTicket', 'ticket', oldTicketId, {
      commandId: 'cmd_cancelled_replay', operationId: 'op_cancelled_replay', companyId,
      ticketId: oldTicketId, baseRevision: 1, entries: [{ opName: 'Sew', workerId, qty: 100 }]
    }, 1)).toMatchObject({ status: 'REJECTED', error: { code: 'TICKET_NOT_EDITABLE' } });

    const submit = (ticketId: string, operationId: string) => ({
      commandId: `cmd_${operationId}`, operationId, companyId, ticketId, modelId,
      partyNumber: '51', partyRecordId: partyId, pattaNumber: 7, qty: 100,
      effectiveDate: '2026-10-07', entries: [{ opName: 'Sew', workerId }]
    });
    expect(await apply('SubmitTicket', 'ticket', '00000000-0000-4000-8000-000000000894', {
      ...submit('00000000-0000-4000-8000-000000000894', 'op_ticket_forged_issued_qty'), qty: 101,
      entries: [{ opName: 'Sew', workerId, qty: 40 }]
    })).toMatchObject({ status: 'CONFLICT', error: { code: 'ALLOCATION_REVIEW_REQUIRED' } });
    expect(await apply('SubmitTicket', 'ticket', replacementTicketId,
      submit(replacementTicketId, 'op_ticket_replacement'))).toMatchObject({ status: 'APPLIED' });
    expect(await apply('SubmitTicket', 'ticket', duplicateTicketId,
      submit(duplicateTicketId, 'op_ticket_active_duplicate')))
      .toMatchObject({ status: 'REJECTED', error: { code: '23505' } });
    await pool!.query(`UPDATE parties SET status = 'CLOSED', is_closed = 1
      WHERE company_id = $1 AND id = $2`, [companyId, partyId]);
  });

  it('updates ticket worker assignments canonically, increments revision, and publishes replacement entries', async () => {
    const ticketId = '00000000-0000-4000-8000-000000000941';
    await pool!.query(`INSERT INTO models (id, company_id, name, operations_json, status)
      VALUES ('ticket-edit-model', $1, 'Ticket Edit Model', '[{"name":"Cut","rate":3},{"name":"Sew","rate":7}]', 'ACTIVE')`, [companyId]);
    await pool!.query(`INSERT INTO workers (id, company_id, name, status)
      VALUES (741, $1, 'Worker A', 'ACTIVE'), (742, $1, 'Worker B', 'ACTIVE')`, [companyId]);
    await pool!.query(`INSERT INTO parties (
      id, company_id, party_number, physical_party_number, model_id, patta_count,
      patta_start_number, patta_end_number, ish_soni_per_patta, status
    ) VALUES ('ticket-edit-party', $1, '29', '29', 'ticket-edit-model', 1, 303, 303, 116, 'ACTIVE')`, [companyId]);
    await pool!.query(`INSERT INTO tickets (
      id, company_id, model_id, party_number, party_record_id, patta_number, qty, status, is_closed, server_revision, submitted_at
    ) VALUES ($1, $2, 'ticket-edit-model', '29', 'ticket-edit-party', 303, 116, 'CONFIRMED', 0, 4, CURRENT_TIMESTAMP)`, [ticketId, companyId]);
    await pool!.query(`INSERT INTO ticket_entries (
      id, ticket_id, company_id, op_name, worker_id, worker_name_snapshot, rate_snapshot, qty
    ) VALUES ('ticket-edit-old-entry', $1, $2, 'Cut', 741, 'Worker A', 3, 116)`, [ticketId, companyId]);

    const updatePayload = {
      commandId: 'cmd-ticket-edit', operationId: 'op-ticket-edit', companyId, ticketId,
      entries: [{ opName: 'Sew', workerId: 742 }]
    };
    expect(await apply('UpdateTicket', 'ticket', ticketId, updatePayload, 4))
      .toMatchObject({ status: 'APPLIED', serverRevision: 5 });
    expect(await apply('UpdateTicket', 'ticket', ticketId, {
      ...updatePayload, commandId: 'cmd-ticket-edit-stale', operationId: 'op-ticket-edit-stale'
    }, 4)).toMatchObject({ status: 'CONFLICT', error: { code: 'REVISION_CONFLICT' } });

    const ticket = await pool!.query('SELECT server_revision FROM tickets WHERE company_id = $1 AND id = $2', [companyId, ticketId]);
    const entries = await pool!.query(`SELECT op_name, worker_id, worker_name_snapshot, rate_snapshot, qty
      FROM ticket_entries WHERE company_id = $1 AND ticket_id = $2`, [companyId, ticketId]);
    expect(ticket.rows[0].server_revision).toBe(5);
    expect(entries.rows).toHaveLength(1);
    expect(entries.rows[0]).toMatchObject({ op_name: 'Sew', worker_id: 742, worker_name_snapshot: 'Worker B' });
    expect(Number(entries.rows[0].qty)).toBe(116);
    expect(entries.rows[0].rate_snapshot).toBeNull(); // new work has no recorded historical rate
    const change = await pool!.query(`SELECT payload_json FROM change_log
      WHERE company_id = $1 AND entity_type = 'ticket' AND entity_id = $2
      ORDER BY change_id DESC LIMIT 1`, [companyId, ticketId]);
    expect(change.rows[0].payload_json.entries).toMatchObject([{ opName: 'Sew', workerId: 742, qty: 116 }]);
    await pool!.query(`UPDATE parties SET status = 'CLOSED', is_closed = 1 WHERE company_id = $1 AND id = 'ticket-edit-party'`, [companyId]);
  });

  it('accepts free-mode work without a synthetic party while preserving strict validation', async () => {
    const partyCountBefore = Number((await pool!.query('SELECT COUNT(*)::int AS count FROM parties WHERE company_id = $1', [companyId])).rows[0].count);
    await pool!.query(`INSERT INTO company_batch_settings (company_id, available_sizes_json) VALUES ($1, '[]')
      ON CONFLICT (company_id) DO UPDATE SET available_sizes_json = EXCLUDED.available_sizes_json`, [companyId]);
    await pool!.query(`
      INSERT INTO activation_companies (
        company_id, company_name, allowed_roles, require_ticket_validation, is_active,
        updated_by_telegram_id, updated_by_source
      ) VALUES ($1, 'Free Mode Fixture', ARRAY['admin'], FALSE, TRUE, '274466315', 'TELEGRAM_ADMIN')
      ON CONFLICT (company_id) DO UPDATE SET
        company_name = EXCLUDED.company_name, allowed_roles = EXCLUDED.allowed_roles,
        require_ticket_validation = FALSE, is_active = TRUE,
        updated_by_telegram_id = EXCLUDED.updated_by_telegram_id,
        updated_by_source = EXCLUDED.updated_by_source
    `, [companyId]);
    await pool!.query(`INSERT INTO models (id, company_id, name, operations_json, status)
      VALUES ('free-model', $1, 'Free Model', '[{"name":"Cut","rate":1}]', 'ACTIVE')`, [companyId]);
    await pool!.query(`INSERT INTO workers (id, company_id, name, status) VALUES (601, $1, 'Free Worker', 'ACTIVE')`, [companyId]);

    const ticketId = '00000000-0000-4000-8000-000000000901';
    const result = await apply('SubmitTicket', 'ticket', ticketId, {
      commandId: 'cmd-free-ticket', operationId: 'op-free-ticket', companyId,
      ticketId, modelId: 'free-model', partyNumber: '1', partyRecordId: null, pattaNumber: 1,
      qty: 5, effectiveDate: '2026-09-25', entries: [{ opName: 'Cut', workerId: 601 }]
    });

    expect(result).toMatchObject({ status: 'APPLIED', periodId: 'period_2026_09' });
    expect((await pool!.query('SELECT party_record_id FROM tickets WHERE company_id = $1 AND id = $2', [companyId, ticketId])).rows)
      .toEqual([{ party_record_id: null }]);
    expect((await pool!.query('SELECT COUNT(*)::int AS count FROM parties WHERE company_id = $1', [companyId])).rows[0].count).toBe(partyCountBefore);

    await pool!.query('UPDATE activation_companies SET require_ticket_validation = TRUE WHERE company_id = $1', [companyId]);
    const strictTicketId = '00000000-0000-4000-8000-000000000902';
    const strictResult = await apply('SubmitTicket', 'ticket', strictTicketId, {
      commandId: 'cmd-strict-ticket', operationId: 'op-strict-ticket', companyId,
      ticketId: strictTicketId, modelId: 'free-model', partyNumber: '1', partyRecordId: null, pattaNumber: 2,
      qty: 3, effectiveDate: '2026-09-25', entries: [{ opName: 'Cut', workerId: 601 }]
    });
    expect(strictResult).toMatchObject({ status: 'REJECTED', error: { code: 'PARTY_RECORD_REQUIRED' } });
    expect((await pool!.query('SELECT COUNT(*)::int AS count FROM tickets WHERE company_id = $1 AND id = $2', [companyId, strictTicketId])).rows[0].count).toBe(0);

    const perTicketFreeId = '00000000-0000-4000-8000-000000000903';
    const perTicketFreeResult = await apply('SubmitTicket', 'ticket', perTicketFreeId, {
      commandId: 'cmd-per-ticket-free', operationId: 'op-per-ticket-free', companyId,
      ticketId: perTicketFreeId, modelId: 'free-model', partyNumber: "No'malum Partiya",
      partyRecordId: null, pattaNumber: 0, strictParty: false, strictPatta: false,
      qty: 3, effectiveDate: '2026-09-25', entries: [{ opName: 'Cut', workerId: 601 }]
    });
    expect(perTicketFreeResult).toMatchObject({ status: 'APPLIED', periodId: 'period_2026_09' });
    expect((await pool!.query('SELECT party_record_id, patta_number FROM tickets WHERE company_id = $1 AND id = $2', [companyId, perTicketFreeId])).rows)
      .toEqual([{ party_record_id: null, patta_number: 0 }]);
    const otherFreeId = '00000000-0000-4000-8000-000000000904';
    expect(await apply('SubmitTicket', 'ticket', otherFreeId, {
      commandId: 'cmd-another-free', operationId: 'op-another-free', companyId,
      ticketId: otherFreeId, modelId: 'free-model', partyNumber: "No'malum Partiya",
      partyRecordId: null, pattaNumber: 0, strictParty: false, strictPatta: false,
      periodId: 'period_2026_09', allocationVersion: 1,
      qty: 3, effectiveDate: '2026-09-25', entries: [{ opName: 'Cut', workerId: 601, qty: 3 }]
    })).toMatchObject({ status: 'APPLIED' });
    expect((await pool!.query('SELECT COUNT(*)::int AS count FROM parties WHERE company_id = $1', [companyId])).rows[0].count).toBe(partyCountBefore);
  });

  it('closes a period atomically, rolls parties, stores an archive, and archives history without deletes', async () => {
    await pool!.query(`UPDATE parties SET status = 'CLOSED', is_closed = 1 WHERE company_id = $1 AND id = 'party_model_rename'`, [companyId]);
    const periodTickets = [
      ['00000000-0000-4000-8000-000000000821', 'party_1', '2'],
      ['00000000-0000-4000-8000-000000000822', 'party_1', '3'],
      ['00000000-0000-4000-8000-000000000823', 'party_2', '4']
    ];
    for (const [ticketId, partyRecordId, pattaNumber] of periodTickets) {
      const partyNumber = partyRecordId === 'party_1' ? '1' : '2';
      await pool!.query(`INSERT INTO tickets (
        id, company_id, model_id, period_id, party_number, party_record_id, patta_number, qty, submitted_at
      ) VALUES ($1, $2, 'model_2', 'period_2026_09', $3, $4, $5, 10, '2026-09-15T10:00:00Z')`,
        [ticketId, companyId, partyNumber, partyRecordId, Number(pattaNumber)]);
    }
    const payload = {
      commandId: 'cmd_period_close', operationId: 'op_period_close', companyId,
      periodId: 'period_2026_09', endDate: '2026-09-30',
      nextPeriod: { id: 'period_2026_10', name: 'October', startDate: '2026-10-01' },
      archiveFilename: 'archive_2026_09.json'
    };
    const closed = await apply('ClosePeriod', 'period', payload.periodId, payload, 2);
    if (closed.status !== 'APPLIED') throw new Error(`ClosePeriod failed: ${JSON.stringify(closed)}`);
    expect(closed).toMatchObject({ status: 'APPLIED', serverRevision: 3 });
    const periodRows = await pool!.query(`SELECT id, is_closed FROM periods WHERE company_id = $1
      AND id IN ('period_2026_09', 'period_2026_10') ORDER BY id`, [companyId]);
    expect(periodRows.rows).toEqual([
      expect.objectContaining({ id: 'period_2026_09', is_closed: 1 }),
      expect.objectContaining({ id: 'period_2026_10', is_closed: 0 })
    ]);
    const archive = await getPeriodArchive(pool, companyId, 'period_2026_09');
    expect(archive.archive_json).toMatchObject({ period: { id: 'period_2026_09' }, completedPartiesCount: 1, rolledOverPartiesCount: 1 });
    const app = buildFastifyServer({ pool, allowTestTokens: true, minClientVersion: '2.0.0' });
    await app.ready();
    const archiveResponse = await app.inject({
      method: 'GET',
      url: '/api/periods/period_2026_09/archive',
      headers: { authorization: `Bearer novda-test-token:${companyId}:device-archive-read`, 'x-client-version': '2.0.0' }
    });
    expect(archiveResponse.statusCode).toBe(200);
    expect(archiveResponse.json().archive.archive_json).toMatchObject({ period: { id: 'period_2026_09' } });
    await app.close();
    const partyRows = await pool!.query(`SELECT id, status, is_archived, archived_patta_numbers_json FROM parties
      WHERE company_id = $1 AND id IN ('party_1', 'party_2') ORDER BY id`, [companyId]);
    expect(partyRows.rows).toEqual([
      expect.objectContaining({ id: 'party_1', status: 'CLOSED', archived_patta_numbers_json: [2, 3] }),
      expect.objectContaining({ id: 'party_2', status: 'ACTIVE', archived_patta_numbers_json: [4] })
    ]);

    expect(await apply('CloseParty', 'party', 'party_2', {
      commandId: 'cmd_party_close', operationId: 'op_party_close', companyId, partyRecordId: 'party_2'
    }, 2)).toMatchObject({ status: 'APPLIED', serverRevision: 3 });
    const nextParty = {
      commandId: 'cmd_party_next', operationId: 'op_party_next', companyId,
      partyRecordId: 'party_4', partyNumber: '4', modelId: 'model_2', modelName: 'Model 2',
      pattaCount: 1, cumulativePattaCount: 4, ishSoniPerPatta: 25, totalIshSoni: 25, ishSoni: 25,
      cumulativeIshSoni: 155, sizes: { M: 1 }, printedAt: '2026-10-05T10:00:00.000Z'
    };
    expect(await apply('CreateParty', 'party', 'party_4', nextParty)).toMatchObject({ status: 'APPLIED' });
    await pool!.query(`INSERT INTO company_patta_sequences(company_id, next_patta_number)
      VALUES ($1, 578) ON CONFLICT (company_id) DO UPDATE SET next_patta_number = 578`, [companyId]);
    expect(await apply('CompletePartySeries', 'party_series', 'period_2026_10', {
      commandId: 'cmd_party_series', operationId: 'op_party_series', companyId,
      periodId: 'period_2026_10', endDate: '2026-10-31'
    })).toMatchObject({ status: 'APPLIED' });
    expect(Number((await pool!.query('SELECT next_patta_number FROM company_patta_sequences WHERE company_id = $1', [companyId])).rows[0].next_patta_number))
      .toBe(1);
    const newSeriesBatch = {
      commandId: 'cmd_series_batch', operationId: 'op_series_batch', companyId, batchId: 'batch_after_series',
      batchSettingsBaseRevision: 3,
      parties: [{ commandId: 'cmd_series_batch', operationId: 'op_series_batch', companyId,
        partyRecordId: 'party_after_series', partyNumber: '1', modelId: 'model_2', modelName: 'Model 2',
        pattaCount: 2, sizes: { M: 2 }, printedAt: '2026-11-01T10:00:00.000Z' }],
      availableSizes: ['M'], configs: [{ modelId: 'model_2', partyNumber: '', isCustomParty: false,
        totalIshSoni: '', color: 'Qora', sizes: { M: '' } }]
    };
    const afterSeriesResult = await apply('CompletePattaBatch', 'patta_batch', 'batch_after_series', newSeriesBatch);
    if (afterSeriesResult.status !== 'APPLIED') throw new Error(`CompletePattaBatch after series failed: ${JSON.stringify(afterSeriesResult)}`);
    expect((await pool!.query(`SELECT patta_start_number, patta_end_number FROM parties
      WHERE company_id = $1 AND id = 'party_after_series'`, [companyId])).rows)
      .toEqual([{ patta_start_number: 1, patta_end_number: 2 }]);
    await pool!.query(`INSERT INTO tickets (
      id, company_id, model_id, period_id, party_number, party_record_id, patta_number, qty, status, is_closed, submitted_at
    ) VALUES ('00000000-0000-4000-8000-000000000824', $1, 'model_2', 'period_2026_10', '1',
      'party_after_series', 2, 1, 'CONFIRMED', 0, '2026-11-01T10:00:00Z')`, [companyId]);
    expect((await pool!.query(`SELECT COUNT(*)::int AS count FROM tickets
      WHERE company_id = $1 AND patta_number = 2`, [companyId])).rows[0].count).toBe(2);

    const archived = { commandId: 'cmd_archive', operationId: 'op_archive', companyId, partyRecordIds: ['party_1', 'party_2', 'party_4', 'party_after_series'] };
    expect(await apply('ArchivePartyHistory', 'party_history', companyId, archived)).toMatchObject({ status: 'APPLIED' });
    const archivedRows = await pool!.query('SELECT COUNT(*) AS count FROM parties WHERE company_id = $1 AND is_archived = TRUE', [companyId]);
    expect(Number(archivedRows.rows[0].count)).toBe(4);
    expect(await apply('ArchivePartyHistory', 'party_history', companyId, {
      commandId: 'cmd_archive_stale_local_party', operationId: 'op_archive_stale_local_party',
      companyId, partyRecordIds: ['stale-local-party-record']
    })).toMatchObject({ status: 'APPLIED' });

    const reusedRangeBatch = {
      commandId: 'cmd_reused_archive_range', operationId: 'op_reused_archive_range', companyId,
      batchId: 'batch_reused_archive_range',
      batchSettingsBaseRevision: 4,
      parties: [{ commandId: 'cmd_reused_archive_range', operationId: 'op_reused_archive_range', companyId,
        partyRecordId: 'party_reused_archive_range', partyNumber: '91', modelId: 'model_2',
        pattaCount: 2, sizes: { M: 2 }, printedAt: '2026-11-02T10:00:00.000Z' }],
      availableSizes: ['M'],
      configs: [{ modelId: 'model_2', partyNumber: '', isCustomParty: false, totalIshSoni: '', color: 'Qora', sizes: { M: '' } }]
    };
    expect(await apply('CompletePattaBatch', 'patta_batch', reusedRangeBatch.batchId, reusedRangeBatch))
      .toMatchObject({ status: 'APPLIED' });
    // party_after_series [1, 2] already had a ticket on patta 2 when it was
    // archived, so its numbers stay frozen; the next party continues at 3.
    expect((await pool!.query(`SELECT id, is_reusable FROM parties
      WHERE company_id = $1 AND id = 'party_after_series'`, [companyId])).rows)
      .toEqual([{ id: 'party_after_series', is_reusable: false }]);
    expect((await pool!.query(`SELECT patta_start_number, patta_end_number, patta_numbers_json FROM parties
      WHERE company_id = $1 AND id = 'party_reused_archive_range'`, [companyId])).rows)
      .toEqual([{ patta_start_number: 3, patta_end_number: 4, patta_numbers_json: [3, 4] }]);
    await pool!.query(`UPDATE parties SET status = 'CLOSED', is_closed = 1
      WHERE company_id = $1 AND id = 'party_reused_archive_range'`, [companyId]);
  });

  it('rolls back every party when a completed batch contains an invalid model reference', async () => {
    const batch = {
      commandId: 'cmd_bad_batch', operationId: 'op_bad_batch', companyId, batchId: 'batch_bad',
      batchSettingsBaseRevision: 0, availableSizes: ['M'], configs: [],
      parties: [
        { commandId: 'cmd_bad_batch', operationId: 'op_bad_batch', companyId, partyRecordId: 'party_good', partyNumber: '91', modelId: 'model_2', pattaCount: 1 },
        { commandId: 'cmd_bad_batch', operationId: 'op_bad_batch', companyId, partyRecordId: 'party_bad', partyNumber: '92', modelId: 'missing_model', pattaCount: 1 }
      ]
    };
    expect(await apply('CompletePattaBatch', 'patta_batch', 'batch_bad', batch)).toMatchObject({ status: 'REJECTED', error: { code: 'MODEL_NOT_FOUND' } });
    const rows = await pool!.query('SELECT COUNT(*) AS count FROM parties WHERE company_id = $1 AND id IN ($2, $3)', [companyId, 'party_good', 'party_bad']);
    expect(Number(rows.rows[0].count)).toBe(0);
    const dedup = await pool!.query('SELECT COUNT(*) AS count FROM operations_dedup WHERE company_id = $1 AND operation_id = $2', [companyId, 'op_bad_batch']);
    expect(Number(dedup.rows[0].count)).toBe(0);
  });
});
