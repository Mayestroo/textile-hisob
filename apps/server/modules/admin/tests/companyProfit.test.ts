import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'crypto';
import fastify from 'fastify';

const { computeProfit, createCompanyProfitService, parsePrice, parseExpenseAmount, validIsoDate } = require('../companyProfit.cjs');
const { registerAdminDashboardRoutes } = require('../adminDashboardRoutes.cjs');

const SECRET = 'test-session-secret-with-enough-entropy';
const ADMIN_ID = '274466315';
const COMPANY_ID = 'comp_novda';
const EXPENSE_ID = '00000000-0000-4000-8000-000000000901';

function worker(overrides: Record<string, unknown> = {}) {
  return { workerId: 1, oklad: 0, jarima: 0, avans: 0, magazin: 0, staj: 0, unknownQuantity: 0, models_breakdown: {}, ...overrides };
}

describe('computeProfit', () => {
  it('follows the agreed formula: revenue − piecework − oklad + jarima − expenses', () => {
    const result = computeProfit({
      payroll: {
        accountingStatus: 'COMPLETE',
        workers: [
          worker({ oklad: 1_000_000, jarima: 50_000, avans: 400_000, magazin: 30_000, staj: 20_000,
            models_breakdown: { m1: { id: 'm1', name: 'Futbolka', earnings: 2_000_000 } } }),
          worker({ workerId: 2, oklad: 200_000, models_breakdown: { m1: { id: 'm1', name: 'Futbolka', earnings: 920_000 } } })
        ]
      },
      production: [{ modelId: 'm1', modelName: 'Futbolka', partyRecordId: 'p1', partyNumber: '35', pattaCount: 50, qty: 1000 }],
      models: [{ modelId: 'm1', name: 'Futbolka', operations: [{ name: 'Tikish', rate: 2000 }, { name: 'Dazmol', rate: 920 }] }],
      modelPrices: [{ modelId: 'm1', price: '5500' }],
      expenses: [{ amount: '800000', status: 'ACTIVE' }, { amount: '999999', status: 'VOIDED' }]
    });
    expect(result.totals).toMatchObject({
      revenue: 5_500_000,
      piecework: 2_920_000,
      grossProfit: 2_580_000,
      oklad: 1_200_000,
      jarima: 50_000,
      expenses: 800_000,
      laborCost: 4_070_000,
      netProfit: 630_000,
      marginPercent: 11.5,
      qty: 1000
    });
    // AVANS, MAGAZIN and STAJ never change profit.
    expect(result.models[0]).toMatchObject({ modelId: 'm1', orderPrice: 5500, modelRate: 2920, revenue: 5_500_000,
      piecework: 2_920_000, grossProfit: 2_580_000, unitProfit: 2580, unpricedQty: 0 });
    expect(result.warnings).toEqual([]);
  });

  it('uses a party price over the model price', () => {
    const result = computeProfit({
      payroll: { accountingStatus: 'COMPLETE', workers: [] },
      production: [
        { modelId: 'm1', partyRecordId: 'p1', qty: 100, pattaCount: 5 },
        { modelId: 'm1', partyRecordId: 'p2', qty: 10, pattaCount: 1 }
      ],
      models: [{ modelId: 'm1', name: 'Futbolka', operations: [] }],
      modelPrices: [{ modelId: 'm1', price: 5500 }],
      partyPrices: [{ partyRecordId: 'p2', price: 6000 }]
    });
    expect(result.totals.revenue).toBe(100 * 5500 + 10 * 6000);
    expect(result.models[0].parties.find((party: any) => party.partyRecordId === 'p2')).toMatchObject({ partyPrice: 6000, price: 6000 });
  });

  it('reports pieces without an order price and an incomplete payroll instead of guessing', () => {
    const result = computeProfit({
      payroll: { accountingStatus: 'INCOMPLETE', accountingReasons: ['UNKNOWN_HISTORICAL_RATE'],
        workers: [worker({ unknownQuantity: 7, models_breakdown: { m2: { id: 'm2', name: 'Shim', earnings: 300 } } })] },
      production: [{ modelId: 'm2', modelName: 'Shim', partyRecordId: 'p9', qty: 20, pattaCount: 1 }],
      models: [{ modelId: 'm2', name: 'Shim', operations: [{ name: 'Tikish', rate: 15 }] }]
    });
    expect(result.totals.revenue).toBe(0);
    expect(result.totals.netProfit).toBe(-300);
    expect(result.totals.marginPercent).toBeNull();
    expect(result.models[0]).toMatchObject({ unpricedQty: 20, unitProfit: null });
    expect(result.warnings.map((warning: any) => warning.code)).toEqual(['ORDER_PRICE_MISSING', 'OPERATION_RATE_MISSING', 'PAYROLL_INCOMPLETE']);
  });

  it('keeps tiyin precision across many rows', () => {
    const production = Array.from({ length: 10 }, (_, index) => ({ modelId: 'm1', partyRecordId: `p${index}`, qty: 1, pattaCount: 1 }));
    const result = computeProfit({ payroll: { accountingStatus: 'COMPLETE', workers: [] }, production,
      models: [{ modelId: 'm1', name: 'A', operations: [] }], modelPrices: [{ modelId: 'm1', price: 0.1 }] });
    expect(result.totals.revenue).toBe(1);
  });
});

describe('profit input validation', () => {
  it('accepts non-negative prices with at most two decimals', () => {
    expect(parsePrice(5500)).toBe(5500);
    expect(parsePrice('0.29')).toBe(0.29);
    expect(parsePrice(null)).toBeNull();
    for (const bad of [-1, '1.001', '', 'abc', Infinity, 2e12, {}]) expect(() => parsePrice(bad)).toThrow('INVALID_ORDER_PRICE');
  });

  it('requires a positive expense amount and a real calendar date', () => {
    expect(parseExpenseAmount('800000')).toBe(800000);
    for (const bad of [0, -5, '', null]) expect(() => parseExpenseAmount(bad)).toThrow('INVALID_EXPENSE_AMOUNT');
    expect(validIsoDate('2026-12-05')).toBe('2026-12-05');
    expect(validIsoDate('2026-02-30')).toBeNull();
  });
});

function fakePool(handlers: Array<[RegExp, (params: any[]) => any[]]>) {
  const calls: Array<{ sql: string; params: any[] }> = [];
  return {
    calls,
    query: vi.fn(async (sql: string, params: any[] = []) => {
      calls.push({ sql, params });
      if (/FROM activation_company_admins/.test(sql)) return { rows: params[0] === ADMIN_ID ? [{ company_id: COMPANY_ID }] : [] };
      for (const [pattern, handler] of handlers) if (pattern.test(sql)) return { rows: handler(params) };
      return { rows: [] };
    })
  };
}

describe('company profit service', () => {
  const expenseInput = { companyId: COMPANY_ID, expenseId: EXPENSE_ID, periodId: 'period-dec', expenseDate: '2026-12-05', amount: 800000, description: 'Ijara' };

  it('refuses expenses in a closed period', async () => {
    const pool = fakePool([[/FROM periods WHERE company_id = \$1 AND id = \$2/, () => [{ id: 'period-dec', is_closed: 1 }]]]);
    const service = createCompanyProfitService({ pool });
    await expect(service.addExpense(ADMIN_ID, expenseInput)).rejects.toMatchObject({ code: 'PERIOD_CLOSED', statusCode: 409 });
    expect(pool.calls.some((call) => /INSERT INTO company_expenses/.test(call.sql))).toBe(false);
  });

  it('treats a retried expense id as the same expense and rejects a different reuse', async () => {
    const stored = { expense_id: EXPENSE_ID, period_id: 'period-dec', expense_date: '2026-12-05', amount: '800000.00',
      description: 'Ijara', status: 'ACTIVE', created_by: ADMIN_ID, created_at: '2026-12-05T10:00:00Z', voided_at: null };
    const pool = fakePool([
      [/FROM periods WHERE company_id = \$1 AND id = \$2/, () => [{ id: 'period-dec', is_closed: 0 }]],
      [/INSERT INTO company_expenses/, () => []],
      [/FROM company_expenses WHERE company_id = \$1 AND expense_id = \$2/, () => [stored]]
    ]);
    const service = createCompanyProfitService({ pool });
    await expect(service.addExpense(ADMIN_ID, expenseInput)).resolves.toMatchObject({ expense: { expenseId: EXPENSE_ID, amount: 800000 } });
    await expect(service.addExpense(ADMIN_ID, { ...expenseInput, amount: 900000 })).rejects.toMatchObject({ code: 'EXPENSE_ID_CONFLICT' });
  });

  it('only lets an admin of the company change prices', async () => {
    const pool = fakePool([[/SELECT 1 FROM models/, () => [{ '?column?': 1 }]]]);
    const service = createCompanyProfitService({ pool });
    await expect(service.setModelOrderPrice('999', { companyId: COMPANY_ID, modelId: 'm1', price: 5500 }))
      .rejects.toMatchObject({ code: 'ADMIN_TELEGRAM_ID_NOT_AUTHORIZED' });
    await expect(service.setModelOrderPrice(ADMIN_ID, { companyId: COMPANY_ID, modelId: 'm1', price: 5500 }))
      .resolves.toEqual({ orderPrice: { modelId: 'm1', price: 5500 } });
    const upsert = pool.calls.find((call) => /INSERT INTO model_order_prices/.test(call.sql));
    expect(upsert?.params).toEqual([COMPANY_ID, 'm1', 5500, ADMIN_ID]);
  });
});

function createSession(sub = ADMIN_ID) {
  const now = Math.floor(Date.now() / 1000);
  const claims = { exp: now + 900, iat: now, nonce: '0123456789abcdefghijklmn', sub };
  const encoded = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  return `${encoded}.${createHmac('sha256', SECRET).update(encoded, 'ascii').digest('base64url')}`;
}

describe('profit routes', () => {
  let app: ReturnType<typeof fastify> | undefined;
  afterEach(async () => { if (app) await app.close(); app = undefined; });

  function start() {
    const profit = {
      profitSummary: vi.fn().mockResolvedValue({ profit: { companyId: COMPANY_ID } }),
      listOrderPrices: vi.fn().mockResolvedValue({ orderPrices: { models: [], parties: [] } }),
      setModelOrderPrice: vi.fn().mockResolvedValue({ orderPrice: { modelId: 'm1', price: 5500 } }),
      setPartyOrderPrice: vi.fn().mockResolvedValue({ orderPrice: { partyRecordId: 'p1', price: 6000 } }),
      addExpense: vi.fn().mockResolvedValue({ expense: { expenseId: EXPENSE_ID } }),
      voidExpense: vi.fn().mockResolvedValue({ expense: { expenseId: EXPENSE_ID, status: 'VOIDED' } })
    };
    app = fastify();
    registerAdminDashboardRoutes(app, {
      dashboard: {},
      profit,
      pool: { query: async (_sql: string, params: string[]) => ({ rows: params[0] === ADMIN_ID ? [{ company_id: COMPANY_ID }] : [] }) },
      sessionSecret: SECRET,
      adminApiToken: 'internal-admin-service-token',
      adminBotInternalUrl: 'http://novda-admin-bot:8080',
      adminWebAppPath: __dirname
    });
    return profit;
  }

  it('serves the summary only within the admin company scope', async () => {
    const profit = start();
    const headers = { authorization: `Bearer ${createSession()}` };
    const ok = await app!.inject({ method: 'GET', url: `/api/admin/webapp/profit?companyId=${COMPANY_ID}&periodId=period-dec`, headers });
    expect(ok.statusCode).toBe(200);
    expect(profit.profitSummary).toHaveBeenCalledWith(expect.objectContaining({ companyId: COMPANY_ID, periodId: 'period-dec' }));
    const foreign = await app!.inject({ method: 'GET', url: '/api/admin/webapp/profit?companyId=other_company', headers });
    expect(foreign.statusCode).toBe(403);
    const anonymous = await app!.inject({ method: 'GET', url: `/api/admin/webapp/profit?companyId=${COMPANY_ID}` });
    expect(anonymous.statusCode).toBe(401);
  });

  it('passes the session actor to price and expense changes', async () => {
    const profit = start();
    const headers = { authorization: `Bearer ${createSession()}` };
    expect((await app!.inject({ method: 'PUT', url: `/api/admin/webapp/companies/${COMPANY_ID}/models/m1/order-price`, headers, payload: { price: 5500 } })).statusCode).toBe(200);
    expect(profit.setModelOrderPrice).toHaveBeenCalledWith(ADMIN_ID, { companyId: COMPANY_ID, modelId: 'm1', price: 5500 });
    expect((await app!.inject({ method: 'PUT', url: `/api/admin/webapp/companies/${COMPANY_ID}/parties/p1/order-price`, headers, payload: { price: null } })).statusCode).toBe(200);
    expect(profit.setPartyOrderPrice).toHaveBeenCalledWith(ADMIN_ID, { companyId: COMPANY_ID, partyRecordId: 'p1', price: null });
    expect((await app!.inject({ method: 'POST', url: `/api/admin/webapp/companies/${COMPANY_ID}/expenses`, headers,
      payload: { expenseId: EXPENSE_ID, companyId: 'other_company', amount: 1 } })).statusCode).toBe(200);
    expect(profit.addExpense).toHaveBeenCalledWith(ADMIN_ID, expect.objectContaining({ companyId: COMPANY_ID, expenseId: EXPENSE_ID }));
    expect((await app!.inject({ method: 'DELETE', url: `/api/admin/webapp/companies/${COMPANY_ID}/expenses/${EXPENSE_ID}`, headers })).statusCode).toBe(200);
    expect(profit.voidExpense).toHaveBeenCalledWith(ADMIN_ID, { companyId: COMPANY_ID, expenseId: EXPENSE_ID });
    const foreign = await app!.inject({ method: 'PUT', url: '/api/admin/webapp/companies/other_company/models/m1/order-price', headers, payload: { price: 1 } });
    expect(foreign.statusCode).toBe(403);
  });

  it('resolves model_id_aliases in profitSummary production query', async () => {
    const pool = fakePool([
      [/FROM periods/, () => [{ id: 'period-dec', name: 'Dekabr', start_date: '2026-12-01', end_date: null, is_closed: 0 }]],
      [/FROM workers WHERE/, () => [{ worker_id: 1, worker_name: 'A', staj: 0 }]],
      [/FROM ticket_entries e/, () => [{ worker_id: 1, model_id: 'canon-m1', model_name: 'Canon', op_name: 'Sew', qty: '10', rate: '100', period_id: 'period-dec' }]],
      [/operations_json AS operations/, () => [{ id: 'canon-m1', operations: [{ name: 'Sew', rate: 100 }] }]],
      [/WITH scoped_tickets AS/, () => [{ model_id: 'canon-m1', model_name: 'Canon', party_record_id: 'p1', party_number: '1', patta_count: 1, qty: '10' }]],
      [/SELECT id, name, operations_json FROM models/, () => [{ id: 'canon-m1', name: 'Canon', operations_json: [{ name: 'Sew', rate: 100 }] }]],
      [/FROM model_order_prices/, () => [{ model_id: 'canon-m1', price: '250' }]]
    ]);
    const service = createCompanyProfitService({ pool });
    const res = await service.profitSummary({ companyId: COMPANY_ID, periodId: 'period-dec' });
    const prodCall = pool.calls.find((c) => /WITH scoped_tickets AS/.test(c.sql));
    expect(prodCall?.sql).toContain('LEFT JOIN model_id_aliases a');
    expect(res.profit.totals.piecework).toBe(1000);
    expect(res.profit.totals.revenue).toBe(2500);
  });
});
