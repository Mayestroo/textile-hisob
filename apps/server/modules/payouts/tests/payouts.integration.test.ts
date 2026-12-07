import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildFastifyServer } from '../../../app.cjs';
import { getServerPool, resetServerDatabase, closeServerPool } from '../../../infrastructure/db.cjs';
const { verifyFreshPostgres16TestEnvironment } = require('../../../../../scripts/verify/database/verify-pg16-test-env.cjs');

const COMPANY = 'comp_payouts';
const OTHER_COMPANY = 'comp_other';
const DEVICE_HEADERS = { authorization: `Bearer novda-test-token:${COMPANY}:office-pc`, 'x-client-version': '9.0.0' };
const OTHER_HEADERS = { authorization: `Bearer novda-test-token:${OTHER_COMPANY}:other-pc`, 'x-client-version': '9.0.0' };

const describePostgresIntegration = process.env.NOVDA_DISPOSABLE_PG === '1'
  && Boolean(process.env.NOVDA_PG_URL)
  && !process.env.DATABASE_URL
  ? describe
  : describe.skip;

describePostgresIntegration('Salary payouts (PostgreSQL)', () => {
  let app: any;
  let pool: any;

  const device = (method: string, url: string, payload?: unknown, headers = DEVICE_HEADERS) =>
    app.inject({ method, url, headers, payload });

  beforeAll(async () => {
    await verifyFreshPostgres16TestEnvironment(process.env.NOVDA_PG_URL);
    pool = getServerPool();
    await resetServerDatabase();
    for (const company of [COMPANY, OTHER_COMPANY]) {
      await pool.query(`INSERT INTO workers (id, company_id, name, status) VALUES (1, $1, 'Ali', 'ACTIVE'), (2, $1, 'Vali', 'ACTIVE')`, [company]);
      await pool.query(`INSERT INTO periods (id, company_id, name, start_date, end_date, is_closed, status, server_revision)
        VALUES ('nov', $1, 'Noyabr', '2026-11-01', '2026-11-30', 1, 'CLOSED', 1)`, [company]);
    }
    app = buildFastifyServer({ pool, allowTestTokens: true, businessMutationsEnabled: true });
    await app.ready();
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await closeServerPool();
  });

  it('marks and unmarks a worker of a closed month, keeping an audit of both', async () => {
    const marked = await device('POST', '/api/payouts/mark', { periodId: 'nov', workerId: 1, paid: true, amount: 1250000 });
    expect(marked.statusCode, marked.body).toBe(200);
    expect(marked.json().payout).toMatchObject({ workerId: 1, amount: 1250000 });

    // Marking again updates the amount instead of adding a second row.
    expect((await device('POST', '/api/payouts/mark', { periodId: 'nov', workerId: 1, paid: true, amount: 1300000 })).statusCode).toBe(200);
    await device('POST', '/api/payouts/mark', { periodId: 'nov', workerId: 2, paid: true, amount: 900000 });
    let list = await device('GET', '/api/payouts/list?periodId=nov');
    expect(list.json().payouts.map((row: any) => [row.workerId, row.amount])).toEqual([[1, 1300000], [2, 900000]]);

    expect((await device('POST', '/api/payouts/mark', { periodId: 'nov', workerId: 2, paid: false })).statusCode).toBe(200);
    list = await device('GET', '/api/payouts/list?periodId=nov');
    expect(list.json().payouts.map((row: any) => row.workerId)).toEqual([1]);

    const audit = await pool.query(`SELECT worker_id, paid, amount::int, device_id FROM worker_payout_events
      WHERE company_id = $1 ORDER BY created_at, worker_id`, [COMPANY]);
    expect(audit.rows.map((row: any) => [row.worker_id, row.paid])).toEqual([[1, true], [1, true], [2, true], [2, false]]);
    expect(audit.rows.every((row: any) => row.device_id === 'office-pc')).toBe(true);
  });

  it('keeps companies apart and refuses unknown periods and workers', async () => {
    expect((await device('GET', '/api/payouts/list?periodId=nov', undefined, OTHER_HEADERS)).json().payouts).toEqual([]);
    const period = await device('POST', '/api/payouts/mark', { periodId: 'dec', workerId: 1, paid: true, amount: 1 });
    expect(period.statusCode).toBe(404);
    expect(period.json().error.code).toBe('PERIOD_NOT_FOUND');
    const worker = await device('POST', '/api/payouts/mark', { periodId: 'nov', workerId: 99, paid: true, amount: 1 });
    expect(worker.statusCode).toBe(404);
    expect(worker.json().error.code).toBe('WORKER_NOT_FOUND');
    expect((await device('POST', '/api/payouts/mark', { periodId: 'nov', workerId: 1, paid: 'yes' })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/payouts/list?periodId=nov' })).statusCode).toBe(401);
  });
});
