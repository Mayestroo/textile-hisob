import { describe, expect, it, vi } from 'vitest';

const { createPayoutService, parseMarkRequest } = require('../payoutService.cjs');

function fakePool({ period = true, worker = true } = {}) {
  const queries: Array<{ sql: string; params: any[] }> = [];
  const client = {
    query: vi.fn(async (sql: string, params: any[] = []) => {
      queries.push({ sql, params });
      if (sql.includes('FROM periods')) return { rows: period ? [{}] : [] };
      if (sql.includes('FROM workers')) return { rows: worker ? [{}] : [] };
      if (sql.includes('INSERT INTO worker_payouts')) {
        return { rows: [{ worker_id: params[2], amount: String(params[3]), paid_at: new Date('2026-12-07T09:00:00Z') }] };
      }
      return { rows: [] };
    }),
    release: vi.fn()
  };
  return { pool: { connect: async () => client, query: client.query }, client, queries };
}

const auth = { companyId: 'company-one', deviceId: 'device-1' };

describe('salary payout rules', () => {
  it('accepts a mark with a whole amount and an unmark without one', () => {
    expect(parseMarkRequest({ periodId: 'p1', workerId: 7, paid: true, amount: 120000 }))
      .toEqual({ periodId: 'p1', workerId: 7, paid: true, amount: 120000 });
    expect(parseMarkRequest({ periodId: 'p1', workerId: '7', paid: false, amount: 5 }))
      .toEqual({ periodId: 'p1', workerId: 7, paid: false, amount: null });
    expect(parseMarkRequest({ periodId: 'p1', workerId: 7, paid: true, amount: -5000 }).amount).toBe(-5000);
  });

  it('refuses malformed requests', () => {
    for (const bad of [
      { periodId: '', workerId: 1, paid: true, amount: 1 },
      { periodId: 'p1', workerId: 0, paid: true, amount: 1 },
      { periodId: 'p1', workerId: 1.5, paid: true, amount: 1 },
      { periodId: 'p1', workerId: 1, paid: 'yes', amount: 1 },
      { periodId: 'p1', workerId: 1, paid: true, amount: 1.5 },
      { periodId: 'p1', workerId: 1, paid: true },
      { periodId: 'p\u0000', workerId: 1, paid: true, amount: 1 },
      null
    ]) expect(() => parseMarkRequest(bad), JSON.stringify(bad)).toThrow();
  });
});

describe('salary payout service', () => {
  it('marks a payout for the device company and audits it in one transaction', async () => {
    const { pool, client, queries } = fakePool();
    const result = await createPayoutService(pool).markPayout(auth, { periodId: 'p1', workerId: 3, paid: true, amount: 90000 });
    expect(result).toEqual({ periodId: 'p1', workerId: 3, paid: true,
      payout: { workerId: 3, amount: 90000, paidAt: '2026-12-07T09:00:00.000Z' } });
    const sql = queries.map((q) => q.sql.trim().split(/\s+/).slice(0, 3).join(' '));
    expect(sql[0]).toBe('BEGIN');
    expect(sql.at(-1)).toBe('COMMIT');
    expect(queries.every((q) => q.params.length === 0 || q.params[0] === 'company-one')).toBe(true);
    expect(queries.some((q) => q.sql.includes('worker_payout_events') && q.params[4] === true)).toBe(true);
    expect(client.release).toHaveBeenCalled();
  });

  it('unmarks by deleting the row and still audits', async () => {
    const { pool, queries } = fakePool();
    const result = await createPayoutService(pool).markPayout(auth, { periodId: 'p1', workerId: 3, paid: false });
    expect(result.payout).toBeNull();
    expect(queries.some((q) => q.sql.includes('DELETE FROM worker_payouts'))).toBe(true);
    expect(queries.some((q) => q.sql.includes('worker_payout_events') && q.params[4] === false)).toBe(true);
  });

  it('rolls back for an unknown period or worker', async () => {
    for (const [options, code] of [[{ period: false }, 'PERIOD_NOT_FOUND'], [{ worker: false }, 'WORKER_NOT_FOUND']] as const) {
      const { pool, queries } = fakePool(options);
      await expect(createPayoutService(pool).markPayout(auth, { periodId: 'p1', workerId: 3, paid: true, amount: 1 }))
        .rejects.toMatchObject({ code, statusCode: 404 });
      expect(queries.at(-1)!.sql).toBe('ROLLBACK');
      expect(queries.some((q) => q.sql.includes('worker_payouts'))).toBe(false);
    }
  });

  it('lists one company period only', async () => {
    const { pool, queries } = fakePool();
    await createPayoutService(pool).listPayouts('company-one', 'p1');
    expect(queries[0].params).toEqual(['company-one', 'p1']);
    await expect(createPayoutService(pool).listPayouts('company-one', '')).rejects.toMatchObject({ code: 'INVALID_PERIOD_ID' });
  });
});
