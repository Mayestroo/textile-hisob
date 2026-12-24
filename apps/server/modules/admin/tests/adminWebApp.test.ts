import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import vm from 'node:vm';

const directory = path.join(__dirname, '..', '..', '..', '..', 'webapps', 'admin');
const html = fs.readFileSync(path.join(directory, 'index.html'), 'utf8');
const javascript = fs.readFileSync(path.join(directory, 'scripts', 'admin.js'), 'utf8');
const css = `${fs.readFileSync(path.join(directory, 'styles', 'admin.css'), 'utf8')}\n${fs.readFileSync(path.join(directory, 'styles', 'company-admin.css'), 'utf8')}`;

describe('company admin WebApp security and usability', () => {
  it('contains company workflows and no retired superadmin console', () => {
    for (const id of ['companyAdminApp', 'companyPeriodSelect', 'companyWorkers', 'companyParties', 'companyOperations', 'companyWorkerTickets', 'companyPicker']) {
      expect(html).toContain(`id="${id}"`);
    }
    for (const tab of ['home', 'workers', 'parties', 'settings']) expect(html).toContain(`data-co-tab="${tab}"`);
    expect(html).not.toContain('id="adminApp"');
    expect(html).not.toContain('id="activationForm"');
    expect(javascript).not.toContain('submitActivationAction');
    expect(javascript).not.toContain('/admins/${encodeURIComponent(telegramId)}');
  });

  it('uses verified Telegram sessions, company selection and isolated financial intents', () => {
    expect(javascript).toContain('telegram.initData');
    expect(javascript).toContain("const API = '/api/admin/webapp'");
    expect(javascript).toContain("credentials: 'same-origin'");
    expect(javascript).not.toMatch(/initDataUnsafe/i);
    expect(javascript).toContain('openAdminCompany(state.access.companyIds[0])');
    expect(javascript).toContain('else await showCompanyPicker()');
    expect(javascript).toContain('companyPanel.companyId !== companyId');
    expect(javascript).toContain('NovdaFinancialIntent.create(window.localStorage, navigator.locks)');
    expect(javascript).toContain("financialScope(companyPanel.companyId, 'company-advance')");
    expect(javascript).toContain('hisob.company.worker-filter.v1:');
    expect(javascript).not.toMatch(/sessionStorage\.(?:setItem|getItem)\(['"](?:session|token|auth)/i);
    expect(html).toContain('<script src="/admin-app/financial-intent.js" defer></script>');
  });

  it('contains no secrets, direct database clients, unsafe HTML injection, or dynamic code', () => {
    expect(`${html}\n${javascript}\n${css}`).not.toMatch(/firebaseio|firebasedatabase|BOT_TOKEN|NOVDA_ADMIN_API_TOKEN|ED25519_PRIVATE_KEY/i);
    expect(javascript).not.toMatch(/\.innerHTML\s*=|\beval\s*\(|new Function\s*\(/i);
    expect(html).toContain('https://telegram.org/js/telegram-web-app.js');
  });

  it('offers the net profit section with order prices and idempotent expenses', () => {
    expect(html).toContain('data-co-tab="profit"');
    expect(html).toContain('data-co-screen="profit"');
    for (const id of ['companyProfitNet', 'companyProfitRevenue', 'companyProfitPiecework', 'companyProfitOklad', 'companyProfitExpenses',
      'companyProfitModels', 'companyExpenses', 'companyPriceSheet', 'companyExpenseSheet']) expect(html).toContain(`id="${id}"`);
    expect(javascript).toContain('${API}/profit');
    expect(javascript).toContain('/order-price');
    expect(javascript).toContain('companyPanel.expenseDraftId = crypto.randomUUID()');
    expect(css).toContain('repeat(5, 1fr)');
  });

  it('supports mobile screens and accessible feedback', () => {
    expect(css).toContain('@media (max-width: 820px)');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toContain(':focus-visible');
    expect(html).toContain('aria-live="polite"');
    expect(css).toContain('.co-bottom-nav');
  });

  it('aligns home, party, period, and model statistics with desktop calculations', () => {
    const homeFn = javascript.slice(javascript.indexOf('  function renderCompanyHome('), javascript.indexOf('  function modelsMissingRates('));
    const partyFn = javascript.slice(javascript.indexOf('  function getPartiesTicketMetrics('), javascript.indexOf('  function groupPartiesList('));
    const statsFns = javascript.slice(javascript.indexOf('  function isTicketInSelectedPeriod('), javascript.indexOf('  function getCompanyModelsSummary('));

    const texts: Record<string, string> = {};
    const panel: any = {
      companyId: 'comp',
      periodId: 'P1',
      periods: [{ periodId: 'P1', name: 'Dekabr', startDate: '2026-12-01', endDate: '2026-12-31', isClosed: false }],
      workers: [
        { workerId: 1, status: 'ACTIVE' },
        { workerId: 2, status: 'ACTIVE' },
        { workerId: 3, status: 'INACTIVE' }
      ],
      payroll: [
        {
          workerId: 1, net: 1000, gross: 1100, avans: 0, jarima: 0, staj: 0, pieces: 300,
          models_breakdown: { m1: { id: 'm1', name: 'Model 1', earnings: 45000 } }
        },
        {
          workerId: 2, net: 500, gross: 600, avans: 0, jarima: 0, staj: 0, pieces: 150,
          models_breakdown: { m1: { id: 'm1', name: 'Model 1', earnings: 15000 } }
        }
      ],
      models: [{ modelId: 'm1', name: 'Model 1', operations: [{ name: 'Sew', rate: 600 }, { name: 'Pack', rate: 100 }] }],
      parties: [],
      tickets: [
        { ticketId: 't-other', modelId: 'm1', periodId: 'P-OLD', effectiveAt: '2026-12-10T10:00:00Z', ticketQty: 50 }
      ],
      workSummary: {
        companyId: 'comp',
        periodId: 'P1',
        period: { pattaCount: 2, qty: 100 },
        parties: [{ partyRecordId: 'p1', pattaCount: 1, qty: 80 }],
        models: [{ modelId: 'm1', pattaCount: 2, qty: 100, operations: [{ name: 'Sew', qty: 100, amount: 0, unpricedQty: 100 }] }]
      }
    };

    const context: Record<string, any> = {
      companyPanel: panel,
      selectedPeriod: () => panel.periods.find((p: any) => p.periodId === panel.periodId),
      number: (v: number) => String(Math.round(Number(v) || 0)),
      coMoney: (v: number) => `${v}`,
      setText: (id: string, val: string) => { texts[id] = val; },
      byId: () => null,
      payrollWarning: () => '',
      modelsMissingRates: () => []
    };
    const api = vm.runInNewContext(
      `${statsFns}\n${homeFn}\n${partyFn}\n({ renderCompanyHome, getPartiesTicketMetrics, isTicketInSelectedPeriod, getModelMonthStats })`,
      context
    );

    api.renderCompanyHome({ period: panel.periods[0], workers: panel.payroll });
    expect(texts.companyWorkerCount).toBe('2 ta ishchi · 100 dona ish');

    expect(api.isTicketInSelectedPeriod({ periodId: 'P-OLD', effectiveAt: '2026-12-10T10:00:00Z' })).toBe(false);
    expect(api.isTicketInSelectedPeriod({ periodId: 'P1', effectiveAt: '2026-11-01T10:00:00Z' })).toBe(true);

    const modelStats = api.getModelMonthStats(panel.models[0]);
    expect(modelStats.piecesSewn).toBe(100);
    expect(modelStats.totalAmount).toBe(60000);
    expect(modelStats.modelPrice).toBe(700);
    expect(modelStats.tavofut).toBe(10000);

    const partyMetrics = api.getPartiesTicketMetrics([
      { partyRecordId: 'p1', pattaCount: 2, ishSoni: 100, totalIshSoni: 140 },
      { partyRecordId: 'p-closed-zero', pattaCount: 3, ishSoni: 90, totalIshSoni: 120 }
    ]);
    expect(partyMetrics).toEqual({ totalPatta: 5, totalWork: 260, enteredPatta: 1, enteredWork: 80 });
  });

  it('offers the accessories section with quantity tracking and role-scoped navigation', () => {
    expect(html).toContain('data-co-tab="accessories"');
    expect(html).toContain('data-co-screen="accessories"');
    for (const id of ['accSubTabs', 'accItemsList', 'accMoveSubmit', 'accHistoryList', 'accStatsItems', 'accAccessList', 'companyAccItemSheet']) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(javascript).toContain('isAccessoriesOnly');
    expect(javascript).toContain('${API}/accessories/catalog');
    expect(javascript).toContain('/accessories/access');
    expect(css).toContain('has-6-tabs');
  });

  it('provides superadmin-gated device activation management without exposing retired routes', () => {
    expect(html).toContain('data-co-screen="activations"');
    for (const id of [
      'companyActivationsBtn', 'companyActivationsRefresh',
      'companyPendingDevices', 'companyApprovedDevices',
      'companyDeviceRejectSheet', 'companyDeviceRejectReason'
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(javascript).toContain('state.access?.activationAdmin');
    expect(javascript).toContain('${API}/device-activations');
    expect(css).toContain('.dev-card');
  });
});
