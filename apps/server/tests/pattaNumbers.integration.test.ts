import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { canonicalStringify, computePayloadHash } from '../modules/sync/canonicalPayload.cjs';

const { processSingleOperation } = require('../modules/sync/handlers/operations.cjs');
const { verifyFreshPostgres16TestEnvironment } = require('../../../scripts/verify/database/verify-pg16-test-env.cjs');

const disposableUrl = process.env.NOVDA_DISPOSABLE_PG === '1' && !process.env.DATABASE_URL
  ? process.env.NOVDA_PG_URL
  : undefined;
const describeDisposable = disposableUrl ? describe : describe.skip;

describeDisposable('PostgreSQL 16 exact patta numbers (paper = PC = server)', () => {
  const companyId = `company_patta_numbers_${process.pid}`;
  const schemaName = `novda_patta_numbers_${process.pid}_${Date.now().toString(36)}`;
  const quotedSchema = `"${schemaName}"`;
  const req = { auth: { companyId, deviceId: 'device-workbook-test', clientVersion: '1.0.0' } };
  let adminPool: Pool | undefined;
  let pool: Pool | undefined;
  let schemaCreated = false;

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
      'deploy_historical_purge_fence_migration.sql',
      'deploy_party_patta_numbers_migration.sql'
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

  let seq = 0;
  const ids = (name: string) => { seq += 1; return { commandId: `cmd_${name}_${seq}`, operationId: `op_${name}_${seq}`, companyId }; };
  const partyPayload = (partyRecordId: string, partyNumber: string, pattaCount: number, pattaNumbers?: number[]) => ({
    ...ids(`party_${partyRecordId}`), partyRecordId, partyNumber, modelId: 'pn_model', modelName: 'PN model',
    pattaCount, ishSoniPerPatta: 10, totalIshSoni: 10 * pattaCount, ishSoni: 10 * pattaCount,
    sizes: { M: pattaCount }, printedAt: '2026-11-03T10:00:00.000Z', ...(pattaNumbers ? { pattaNumbers } : {})
  });
  const storedNumbers = async (partyRecordId: string) => (await pool!.query(`SELECT patta_numbers_json, patta_start_number,
      patta_end_number, is_reusable FROM parties WHERE company_id = $1 AND id = $2`, [companyId, partyRecordId])).rows[0];
  const nextPatta = async () => Number((await pool!.query(
    'SELECT next_patta_number FROM company_patta_sequences WHERE company_id = $1', [companyId])).rows[0].next_patta_number);
  const archive = (partyRecordIds: string[]) => apply('ArchivePartyHistory', 'party_history', companyId,
    { ...ids('archive'), partyRecordIds });
  const ticket = (n: number, partyRecordId: string, partyNumber: string, pattaNumber: number) => {
    const ticketId = `00000000-0000-4000-8000-${String(700000 + n).padStart(12, '0')}`;
    return apply('SubmitTicket', 'ticket', ticketId, {
      ...ids('ticket'), ticketId, modelId: 'pn_model', periodId: 'pn_period', partyNumber, partyRecordId,
      pattaNumber, qty: 10, effectiveDate: '2026-11-03', submittedAt: '2026-11-03T11:00:00.000Z',
      entries: [{ opName: 'Sew', workerId: 951, qty: 10 }]
    });
  };

  it('stores client numbers verbatim, refills a deleted party gap and checks exact ticket membership', async () => {
    expect(await apply('UpsertModel', 'model', 'pn_model', {
      ...ids('model'), modelId: 'pn_model', name: 'PN model', operations: [{ id: 'sew', name: 'Sew', rate: 1 }], pattaOpsOrder: ['Sew']
    })).toMatchObject({ status: 'APPLIED' });
    await pool!.query(`INSERT INTO workers (id, company_id, name, status) VALUES (951, $1, 'Ali', 'ACTIVE')`, [companyId]);
    await pool!.query(`INSERT INTO periods (id, company_id, name, start_date, is_closed, status)
      VALUES ('pn_period', $1, 'Open', '2026-11-01', 0, 'OPEN')`, [companyId]);
    await pool!.query(`INSERT INTO company_patta_sequences(company_id, next_patta_number) VALUES ($1, 2741)
      ON CONFLICT (company_id) DO UPDATE SET next_patta_number = 2741`, [companyId]);

    // 260 (2741) -> 261 (2742..2749) -> 260 deleted before any ticket.
    expect(await apply('CreateParty', 'party', 'p260a', partyPayload('p260a', '260', 1, [2741]))).toMatchObject({ status: 'APPLIED' });
    expect(await apply('CreateParty', 'party', 'p261', partyPayload('p261', '261', 8,
      [2742, 2743, 2744, 2745, 2746, 2747, 2748, 2749]))).toMatchObject({ status: 'APPLIED' });
    expect(await nextPatta()).toBe(2750);
    expect(await archive(['p260a'])).toMatchObject({ status: 'APPLIED' });
    expect((await storedNumbers('p260a')).is_reusable).toBe(true);

    // The PC prints 260 with [2741, 2750, 2751, 2752]; the server keeps them as-is.
    expect(await apply('CreateParty', 'party', 'p260b', partyPayload('p260b', '260', 4, [2741, 2750, 2751, 2752])))
      .toMatchObject({ status: 'APPLIED' });
    expect(await storedNumbers('p260b')).toMatchObject({ patta_numbers_json: [2741, 2750, 2751, 2752],
      patta_start_number: 2741, patta_end_number: 2752 });
    expect(await nextPatta()).toBe(2753);

    // A second PC that still printed 2750 for its own party is refused, not renumbered.
    expect(await apply('CreateParty', 'party', 'p_other_pc', partyPayload('p_other_pc', '263', 1, [2750])))
      .toMatchObject({ status: 'REJECTED', error: { code: 'PATTA_RANGE_CONFLICT' } });
    expect(await storedNumbers('p_other_pc')).toBeUndefined();

    // Without a list (an older PC) the server allocates past everything held.
    expect(await apply('CreateParty', 'party', 'p262', partyPayload('p262', '262', 2))).toMatchObject({ status: 'APPLIED' });
    expect((await storedNumbers('p262')).patta_numbers_json).toEqual([2753, 2754]);

    // 2743 lies between 2741 and 2752 but belongs to 261, not 260.
    expect(await ticket(1, 'p260b', '260', 2743)).toMatchObject({ status: 'REJECTED', error: { code: 'PATTA_NUMBER_OUT_OF_RANGE' } });
    expect(await ticket(2, 'p260b', '260', 2750)).toMatchObject({ status: 'APPLIED' });
    expect(await ticket(3, 'p261', '261', 2743)).toMatchObject({ status: 'APPLIED' });
  });

  it('accepts different pattas of one party sent at the same moment from two devices', async () => {
    const numbers = [2755, 2756, 2757, 2758, 2759, 2760, 2761, 2762];
    expect(await apply('CreateParty', 'party', 'p_parallel', partyPayload('p_parallel', '280', 8, numbers))).toMatchObject({ status: 'APPLIED' });
    const reqB = { auth: { ...req.auth, deviceId: 'device-workbook-test-b' } };
    const results = await Promise.all(numbers.map((pattaNumber, index) => {
      const ticketId = `00000000-0000-4000-8000-${String(710000 + index).padStart(12, '0')}`;
      const payload = { ...ids('parallel'), ticketId, modelId: 'pn_model', periodId: 'pn_period', partyNumber: '280',
        partyRecordId: 'p_parallel', pattaNumber, qty: 10, effectiveDate: '2026-11-03', submittedAt: '2026-11-03T11:00:00.000Z',
        entries: [{ opName: 'Sew', workerId: 951, qty: 10 }] };
      return processSingleOperation(pool, index % 2 ? reqB : req, operation('SubmitTicket', 'ticket', ticketId, payload));
    }));
    expect(results.map((result: any) => result.status)).toEqual(numbers.map(() => 'APPLIED'));
    expect((await pool!.query(`SELECT patta_number FROM tickets WHERE company_id = $1 AND party_record_id = 'p_parallel'
      ORDER BY patta_number`, [companyId])).rows.map((row: any) => Number(row.patta_number))).toEqual(numbers);
  });

  it('freezes a party deleted after its tickets and keeps the unused rest of a gap free', async () => {
    // 261 already has a ticket: deleting it must not release 2742..2749.
    expect(await archive(['p261'])).toMatchObject({ status: 'APPLIED' });
    expect((await storedNumbers('p261')).is_reusable).toBe(false);
    expect(await apply('CreateParty', 'party', 'p261_reuse', partyPayload('p261_reuse', '264', 1, [2742])))
      .toMatchObject({ status: 'REJECTED', error: { code: 'PATTA_RANGE_CONFLICT' } });
  });

  it('freezes released numbers when the month closes and continues the numbering', async () => {
    expect(await apply('CreateParty', 'party', 'p270', partyPayload('p270', '270', 2, [2763, 2764]))).toMatchObject({ status: 'APPLIED' });
    expect(await archive(['p270'])).toMatchObject({ status: 'APPLIED' });
    expect((await storedNumbers('p270')).is_reusable).toBe(true);
    await pool!.query(`UPDATE tickets SET is_closed = 1 WHERE company_id = $1`, [companyId]);
    const closed = await apply('ClosePeriod', 'period', 'pn_period', { ...ids('close'), periodId: 'pn_period', endDate: '2026-11-30',
      nextPeriod: { id: 'pn_period_dec', name: 'December', startDate: '2026-12-01' } }, 1);
    if (closed.status !== 'APPLIED') throw new Error(`ClosePeriod failed: ${JSON.stringify(closed)}`);
    const frozen = await pool!.query(`SELECT is_reusable, month_closed_period_id FROM parties WHERE company_id = $1 AND id = 'p270'`, [companyId]);
    expect(frozen.rows[0]).toEqual({ is_reusable: false, month_closed_period_id: 'pn_period' });
    expect(await apply('CreateParty', 'party', 'p270_reuse', partyPayload('p270_reuse', '271', 1, [2763])))
      .toMatchObject({ status: 'REJECTED', error: { code: 'PATTA_RANGE_CONFLICT' } });
    // Numbering after a month close continues from the high-water mark.
    expect(await nextPatta()).toBe(2765);
  });
});
