'use strict';

const { loadPayroll } = require('../workers/payrollValuation.cjs');
const { activationError } = require('../activation/activationRequests.cjs');
const { assertCompanyAccess, resolveAdminAccess } = require('./adminAccess.cjs');

// Net profit ("Sof foyda") for one accounting period:
//   Revenue      = Σ confirmed patta pieces × order price (party price, else model price)
//   Piecework    = Σ resolved piecework pay, exactly as payroll values it
//   Gross profit = Revenue − Piecework
//   Net profit   = Gross profit − OKLAD + JARIMA − expenses ("Chiqim")
// AVANS, MAGAZIN and STAJ only move money between the company and a worker, so they
// do not change profit. Pieces without an order price add no revenue and are reported.

const COMPANY_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_MONEY = 1e12;

const toNumber = (value) => {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? number : 0;
};
// Money is kept to tiyin so sums of many rows do not drift.
const roundMoney = (value) => Math.round(toNumber(value) * 100) / 100;
const hasTwoDecimals = (value) => Math.abs(Math.round(value * 100) - value * 100) < 1e-6;

function validateCompanyId(companyId) {
  const value = String(companyId || '').trim();
  if (!COMPANY_ID_PATTERN.test(value)) throw activationError('INVALID_COMPANY_ID', 400);
  return value;
}

function validateEntityId(value, code) {
  const id = String(value ?? '').trim();
  if (!id || id.length > 128 || /[\u0000-\u001f\u007f]/.test(id)) throw activationError(code, 400);
  return id;
}

function optionalPeriodId(value) {
  if (value === undefined || value === null || value === '') return null;
  return validateEntityId(value, 'INVALID_PERIOD_ID');
}

// A price is a non-negative amount with at most two decimals; null removes it.
function parsePrice(value, { allowNull = true } = {}) {
  if (value === null && allowNull) return null;
  if (!['number', 'string'].includes(typeof value) || (typeof value === 'string' && !value.trim())) {
    throw activationError('INVALID_ORDER_PRICE', 400);
  }
  const price = Number(value);
  if (!Number.isFinite(price) || price < 0 || price > MAX_MONEY || !hasTwoDecimals(price)) {
    throw activationError('INVALID_ORDER_PRICE', 400);
  }
  return price;
}

function parseExpenseAmount(value) {
  if (!['number', 'string'].includes(typeof value) || (typeof value === 'string' && !value.trim())) {
    throw activationError('INVALID_EXPENSE_AMOUNT', 400);
  }
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_MONEY || !hasTwoDecimals(amount)) {
    throw activationError('INVALID_EXPENSE_AMOUNT', 400);
  }
  return amount;
}

function validIsoDate(value) {
  const text = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const date = new Date(`${text}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === text ? text : null;
}

function modelRateTotal(operations) {
  return (Array.isArray(operations) ? operations : []).reduce((sum, operation) => sum + toNumber(operation?.rate), 0);
}

/**
 * Pure profit reducer. Inputs are plain rows so it is testable without a database.
 * @param {object} input
 * @param {object} input.payroll     loadPayroll result (all workers of the period)
 * @param {Array}  input.production  rows { modelId, modelName, partyRecordId, partyNumber, pattaCount, qty }
 * @param {Array}  input.models      rows { modelId, name, operations }
 * @param {Array}  input.modelPrices rows { modelId, price }
 * @param {Array}  input.partyPrices rows { partyRecordId, price }
 * @param {Array}  input.expenses    rows { amount, status }
 */
function computeProfit({ payroll, production = [], models = [], modelPrices = [], partyPrices = [], expenses = [] }) {
  const modelPrice = new Map(modelPrices.map((row) => [String(row.modelId), toNumber(row.price)]));
  const partyPrice = new Map(partyPrices.map((row) => [String(row.partyRecordId), toNumber(row.price)]));
  const modelInfo = new Map(models.map((row) => [String(row.modelId), row]));
  const byModel = new Map();
  const modelRow = (modelId, fallbackName) => {
    const key = String(modelId);
    if (!byModel.has(key)) {
      const info = modelInfo.get(key);
      byModel.set(key, {
        modelId: key,
        name: info?.name || fallbackName || key,
        orderPrice: modelPrice.has(key) ? modelPrice.get(key) : null,
        modelRate: roundMoney(modelRateTotal(info?.operations)),
        pattaCount: 0, qty: 0, pricedQty: 0, unpricedQty: 0,
        revenue: 0, piecework: 0, grossProfit: 0, unitProfit: null,
        parties: []
      });
    }
    return byModel.get(key);
  };

  for (const row of production) {
    const model = modelRow(row.modelId, row.modelName);
    const qty = toNumber(row.qty);
    const partyKey = row.partyRecordId == null ? null : String(row.partyRecordId);
    const override = partyKey !== null && partyPrice.has(partyKey) ? partyPrice.get(partyKey) : null;
    const price = override ?? model.orderPrice;
    model.pattaCount += toNumber(row.pattaCount);
    model.qty += qty;
    if (price === null) model.unpricedQty += qty;
    else { model.pricedQty += qty; model.revenue += qty * price; }
    model.parties.push({
      partyRecordId: partyKey,
      partyNumber: row.partyNumber ?? null,
      qty,
      partyPrice: override,
      price,
      revenue: price === null ? 0 : roundMoney(qty * price)
    });
  }

  const workers = Array.isArray(payroll?.workers) ? payroll.workers : [];
  let oklad = 0;
  let jarima = 0;
  let foiz = 0;
  let unknownRateQty = 0;
  for (const worker of workers) {
    oklad += toNumber(worker.oklad);
    jarima += toNumber(worker.jarima);
    foiz += toNumber(worker.foiz);
    unknownRateQty += toNumber(worker.unknownQuantity);
    for (const breakdown of Object.values(worker.models_breakdown || {})) {
      modelRow(breakdown.id, breakdown.name).piecework += toNumber(breakdown.earnings);
    }
  }

  let revenue = 0;
  let piecework = 0;
  const missingPrices = [];
  for (const model of byModel.values()) {
    model.revenue = roundMoney(model.revenue);
    model.piecework = roundMoney(model.piecework);
    model.grossProfit = roundMoney(model.revenue - model.piecework);
    // Per-piece profit is only meaningful when every piece has a price.
    model.unitProfit = model.qty > 0 && model.unpricedQty === 0 ? roundMoney(model.grossProfit / model.qty) : null;
    revenue += model.revenue;
    piecework += model.piecework;
    if (model.unpricedQty > 0) missingPrices.push({ modelId: model.modelId, name: model.name, qty: model.unpricedQty });
  }

  const expenseTotal = expenses.filter((row) => row.status !== 'VOIDED').reduce((sum, row) => sum + toNumber(row.amount), 0);
  revenue = roundMoney(revenue);
  piecework = roundMoney(piecework);
  oklad = roundMoney(oklad);
  jarima = roundMoney(jarima);
  foiz = roundMoney(foiz);
  const grossProfit = roundMoney(revenue - piecework);
  const netProfit = roundMoney(grossProfit - oklad + jarima + foiz - expenseTotal);

  const warnings = [];
  if (missingPrices.length) warnings.push({ code: 'ORDER_PRICE_MISSING', models: missingPrices });
  if (unknownRateQty > 0) warnings.push({ code: 'OPERATION_RATE_MISSING', qty: unknownRateQty });
  if (payroll?.accountingStatus && payroll.accountingStatus !== 'COMPLETE') {
    warnings.push({ code: 'PAYROLL_INCOMPLETE', reasons: payroll.accountingReasons || [] });
  }

  return {
    totals: {
      revenue,
      piecework,
      grossProfit,
      oklad,
      jarima,
      foiz,
      expenses: roundMoney(expenseTotal),
      laborCost: roundMoney(piecework + oklad - jarima - foiz),
      netProfit,
      marginPercent: revenue > 0 ? Math.round((netProfit / revenue) * 1000) / 10 : null,
      qty: [...byModel.values()].reduce((sum, model) => sum + model.qty, 0)
    },
    models: [...byModel.values()]
      .filter((model) => model.qty > 0 || model.piecework !== 0)
      .sort((a, b) => b.revenue - a.revenue || b.qty - a.qty || a.name.localeCompare(b.name)),
    warnings
  };
}

function mapExpense(row) {
  return {
    expenseId: row.expense_id,
    periodId: row.period_id,
    expenseDate: row.expense_date instanceof Date ? row.expense_date.toISOString().slice(0, 10) : String(row.expense_date).slice(0, 10),
    amount: toNumber(row.amount),
    description: row.description,
    status: row.status,
    createdBy: row.created_by,
    createdAt: row.created_at,
    voidedAt: row.voided_at || null
  };
}

function createCompanyProfitService({ pool } = {}) {
  if (!pool || typeof pool.query !== 'function') throw new TypeError('POSTGRES_POOL_REQUIRED');

  async function actorForCompany(telegramId, companyId) {
    const access = await resolveAdminAccess(pool, telegramId);
    assertCompanyAccess(access, companyId);
    return access.telegramId;
  }

  async function profitSummary(filters = {}) {
    const companyId = validateCompanyId(filters.companyId);
    const payroll = await loadPayroll(pool, companyId, optionalPeriodId(filters.periodId), null, { includeInactiveWorkers: true });
    const period = payroll.period;
    if (!period) return { profit: { companyId, period: null, totals: null, models: [], expenses: [], warnings: [{ code: 'PERIOD_MISSING' }] } };

    const [production, models, modelPrices, partyPrices, expenses] = await Promise.all([
      // Same scope as payroll: confirmed pattas attributed to this period, one ticket per patta.
      pool.query(`
        WITH scoped_tickets AS (
          SELECT COALESCE(a.canonical_model_id, t.model_id) AS canonical_model_id,
                 t.company_id, t.party_record_id, t.party_number, t.qty
          FROM tickets t
          LEFT JOIN model_id_aliases a ON a.company_id = t.company_id AND a.legacy_model_id = t.model_id
          WHERE t.company_id = $1 AND t.status = 'CONFIRMED' AND t.period_id = $2
        )
        SELECT t.canonical_model_id AS model_id,
               COALESCE(m.name, MAX(p.model_name), t.canonical_model_id) AS model_name,
               t.party_record_id, MAX(COALESCE(NULLIF(p.physical_party_number, ''), p.party_number, t.party_number)) AS party_number,
               COUNT(*)::int AS patta_count, COALESCE(SUM(t.qty), 0)::TEXT AS qty
        FROM scoped_tickets t
        LEFT JOIN models m ON m.company_id = t.company_id AND m.id = t.canonical_model_id
        LEFT JOIN parties p ON p.company_id = t.company_id AND p.id = t.party_record_id
        GROUP BY t.canonical_model_id, m.name, t.party_record_id
      `, [companyId, period.periodId]),
      pool.query('SELECT id, name, operations_json FROM models WHERE company_id = $1', [companyId]),
      pool.query('SELECT model_id, price::TEXT AS price FROM model_order_prices WHERE company_id = $1', [companyId]),
      pool.query('SELECT party_record_id, price::TEXT AS price FROM party_order_prices WHERE company_id = $1', [companyId]),
      pool.query(`SELECT expense_id, period_id, expense_date::TEXT AS expense_date, amount::TEXT AS amount, description, status,
          created_by, created_at, voided_at
        FROM company_expenses WHERE company_id = $1 AND period_id = $2
        ORDER BY expense_date DESC, created_at DESC`, [companyId, period.periodId])
    ]);

    const expenseRows = expenses.rows.map(mapExpense);
    const result = computeProfit({
      payroll,
      production: production.rows.map((row) => ({
        modelId: row.model_id, modelName: row.model_name, partyRecordId: row.party_record_id,
        partyNumber: row.party_number, pattaCount: row.patta_count, qty: row.qty
      })),
      models: models.rows.map((row) => ({ modelId: row.id, name: row.name, operations: row.operations_json })),
      modelPrices: modelPrices.rows.map((row) => ({ modelId: row.model_id, price: row.price })),
      partyPrices: partyPrices.rows.map((row) => ({ partyRecordId: row.party_record_id, price: row.price })),
      expenses: expenseRows
    });
    return { profit: { companyId, period, ...result, expenses: expenseRows.filter((row) => row.status === 'ACTIVE') } };
  }

  async function listOrderPrices(filters = {}) {
    const companyId = validateCompanyId(filters.companyId);
    const [models, parties] = await Promise.all([
      pool.query('SELECT model_id, price::TEXT AS price, updated_at FROM model_order_prices WHERE company_id = $1 ORDER BY model_id', [companyId]),
      pool.query('SELECT party_record_id, price::TEXT AS price, updated_at FROM party_order_prices WHERE company_id = $1 ORDER BY party_record_id', [companyId])
    ]);
    return {
      orderPrices: {
        models: models.rows.map((row) => ({ modelId: row.model_id, price: toNumber(row.price), updatedAt: row.updated_at })),
        parties: parties.rows.map((row) => ({ partyRecordId: row.party_record_id, price: toNumber(row.price), updatedAt: row.updated_at }))
      }
    };
  }

  async function setModelOrderPrice(telegramId, input = {}) {
    const companyId = validateCompanyId(input.companyId);
    const actor = await actorForCompany(telegramId, companyId);
    const modelId = validateEntityId(input.modelId, 'INVALID_MODEL_ID');
    const price = parsePrice(input.price);
    const model = await pool.query('SELECT 1 FROM models WHERE company_id = $1 AND id = $2', [companyId, modelId]);
    if (!model.rows.length) throw activationError('MODEL_NOT_FOUND', 404);
    if (price === null) {
      await pool.query('DELETE FROM model_order_prices WHERE company_id = $1 AND model_id = $2', [companyId, modelId]);
    } else {
      await pool.query(`INSERT INTO model_order_prices (company_id, model_id, price, updated_by, updated_at)
        VALUES ($1, $2, $3, $4, NOW())
        ON CONFLICT (company_id, model_id) DO UPDATE SET price = EXCLUDED.price, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [companyId, modelId, price, actor]);
    }
    return { orderPrice: { modelId, price } };
  }

  async function setPartyOrderPrice(telegramId, input = {}) {
    const companyId = validateCompanyId(input.companyId);
    const actor = await actorForCompany(telegramId, companyId);
    const partyRecordId = validateEntityId(input.partyRecordId, 'INVALID_PARTY_ID');
    const price = parsePrice(input.price);
    const party = await pool.query('SELECT 1 FROM parties WHERE company_id = $1 AND id = $2', [companyId, partyRecordId]);
    if (!party.rows.length) throw activationError('PARTY_NOT_FOUND', 404);
    if (price === null) {
      await pool.query('DELETE FROM party_order_prices WHERE company_id = $1 AND party_record_id = $2', [companyId, partyRecordId]);
    } else {
      await pool.query(`INSERT INTO party_order_prices (company_id, party_record_id, price, updated_by, updated_at)
        VALUES ($1, $2, $3, $4, NOW())
        ON CONFLICT (company_id, party_record_id) DO UPDATE SET price = EXCLUDED.price, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [companyId, partyRecordId, price, actor]);
    }
    return { orderPrice: { partyRecordId, price } };
  }

  async function openPeriodRow(companyId, periodId) {
    const result = await pool.query('SELECT id, is_closed FROM periods WHERE company_id = $1 AND id = $2', [companyId, periodId]);
    const period = result.rows[0];
    if (!period) throw activationError('PERIOD_NOT_FOUND', 404);
    if (Number(period.is_closed)) throw activationError('PERIOD_CLOSED', 409);
    return period;
  }

  async function addExpense(telegramId, input = {}) {
    const companyId = validateCompanyId(input.companyId);
    const actor = await actorForCompany(telegramId, companyId);
    const expenseId = String(input.expenseId || '').trim().toLowerCase();
    if (!UUID_PATTERN.test(expenseId)) throw activationError('INVALID_EXPENSE_ID', 400);
    const periodId = validateEntityId(input.periodId, 'INVALID_PERIOD_ID');
    const expenseDate = validIsoDate(input.expenseDate);
    if (!expenseDate) throw activationError('INVALID_EXPENSE_DATE', 400);
    const amount = parseExpenseAmount(input.amount);
    const description = String(input.description ?? '').trim();
    if (!description || description.length > 500 || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(description)) {
      throw activationError('INVALID_EXPENSE_DESCRIPTION', 400);
    }
    await openPeriodRow(companyId, periodId);
    // The client-generated id makes a retried submission idempotent instead of a duplicate.
    const inserted = await pool.query(`INSERT INTO company_expenses
        (expense_id, company_id, period_id, expense_date, amount, description, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (company_id, expense_id) DO NOTHING
      RETURNING expense_id, period_id, expense_date::TEXT AS expense_date, amount::TEXT AS amount, description, status,
        created_by, created_at, voided_at`, [expenseId, companyId, periodId, expenseDate, amount, description, actor]);
    if (inserted.rows.length) return { expense: mapExpense(inserted.rows[0]) };
    const existing = await pool.query(`SELECT expense_id, period_id, expense_date::TEXT AS expense_date, amount::TEXT AS amount,
        description, status, created_by, created_at, voided_at
      FROM company_expenses WHERE company_id = $1 AND expense_id = $2`, [companyId, expenseId]);
    const row = existing.rows[0] && mapExpense(existing.rows[0]);
    if (!row || row.periodId !== periodId || row.expenseDate !== expenseDate || row.amount !== amount || row.description !== description) {
      throw activationError('EXPENSE_ID_CONFLICT', 409);
    }
    return { expense: row };
  }

  async function voidExpense(telegramId, input = {}) {
    const companyId = validateCompanyId(input.companyId);
    const actor = await actorForCompany(telegramId, companyId);
    const expenseId = String(input.expenseId || '').trim().toLowerCase();
    if (!UUID_PATTERN.test(expenseId)) throw activationError('EXPENSE_NOT_FOUND', 404);
    const current = await pool.query('SELECT period_id, status FROM company_expenses WHERE company_id = $1 AND expense_id = $2',
      [companyId, expenseId]);
    const expense = current.rows[0];
    if (!expense) throw activationError('EXPENSE_NOT_FOUND', 404);
    await openPeriodRow(companyId, expense.period_id);
    const result = await pool.query(`UPDATE company_expenses SET status = 'VOIDED', voided_by = $3, voided_at = NOW()
      WHERE company_id = $1 AND expense_id = $2 AND status = 'ACTIVE'
      RETURNING expense_id, period_id, expense_date::TEXT AS expense_date, amount::TEXT AS amount, description, status,
        created_by, created_at, voided_at`, [companyId, expenseId, actor]);
    if (result.rows.length) return { expense: mapExpense(result.rows[0]) };
    // Already voided: repeating the request is harmless.
    const again = await pool.query(`SELECT expense_id, period_id, expense_date::TEXT AS expense_date, amount::TEXT AS amount,
        description, status, created_by, created_at, voided_at
      FROM company_expenses WHERE company_id = $1 AND expense_id = $2`, [companyId, expenseId]);
    return { expense: mapExpense(again.rows[0]) };
  }

  return { profitSummary, listOrderPrices, setModelOrderPrice, setPartyOrderPrice, addExpense, voidExpense };
}

module.exports = { computeProfit, createCompanyProfitService, parsePrice, parseExpenseAmount, validIsoDate };
