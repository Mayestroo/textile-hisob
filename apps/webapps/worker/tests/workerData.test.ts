/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const html = readFileSync(join(__dirname, '../index.html'), 'utf8');
const script = readFileSync(join(__dirname, '../scripts/worker.js'), 'utf8');
const profile = () => ({ worker_id: 27, company_id: 'tenant-a', worker_name: 'Server Worker',
  period_name: 'Current server period', period: { periodId: 'P', isClosed: false },
  gross: 900, pieceworkGross: 800, oklad: 100, magazin: 50, avans: 70, jarima: 20, staj: 10, foiz: 8,
  net: 750, pieces: 8, accountingStatus: 'COMPLETE', models_breakdown: {
    m: { name: 'Server Model', operations: [{ name: 'Server operation', qty: 8, rate: 100, amount: 800 }] }
  } });

async function boot() {
  let currentProfile: any = profile();
  let statusCode = 200;
  const fetch = vi.fn(async (input: string, _init: any) => ({ ok: statusCode === 200, status: statusCode,
    json: async () => input.includes('/profile')
      ? { success: statusCode === 200, profile: currentProfile }
      : input.includes('/operation-details')
        ? {
          success: true,
          workerId: 27,
          periodId: 'P',
          modelId: 'm',
          modelName: 'Server Model',
          opName: 'Server operation',
          totalQty: 8,
          items: [
            { ticketId: 't1', partyNumber: '45', pattaNumber: 76, size: 'L', color: 'Qora', qty: 5, submittedAt: '2026-12-04T09:00:00Z' },
            { ticketId: 't2', partyNumber: '52<img src=x>', pattaNumber: 19, size: 'XL', color: 'QAXVA', qty: 3, submittedAt: '2026-12-04T10:00:00Z' }
          ]
        }
        : { success: true, workerId: 27, tickets: [{ model_id: 'm', model_name: 'Server Model',
          patta_number: 76, party_number: '45', qty: 100, my_qty: 8, my_operations: 'Server operation' }] }
  }));
  const context: any = { document, localStorage, URL, URLSearchParams, fetch, console: { warn: vi.fn() },
    setInterval: vi.fn(), clearInterval: vi.fn(), window: {
      location: { origin: 'https://worker.invalid', search: `?companyId=tenant-a&workerId=27&telegramId=123&expiresAt=9999999999&authToken=${'a'.repeat(64)}` },
      sessionStorage, addEventListener: vi.fn()
    } };
  vm.runInNewContext(`${script}\nthis.app = { loadWorkerData, state };`, context);
  await vi.waitFor(() => expect(context.app.state.isLoading).toBe(false));
  return { ...context.app, fetch, setProfile(value: any) { currentProfile = value; }, setStatus(value: number) { statusCode = value; } };
}

describe('worker server data rendering', () => {
  beforeEach(() => {
    document.documentElement.innerHTML = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '');
    localStorage.clear();
    sessionStorage.clear();
  });

  it('loads worker.js after every element it binds listeners to (operation detail modal included)', () => {
    const scriptAt = html.indexOf('/worker-app-assets/worker.js');
    expect(scriptAt).toBeGreaterThan(-1);
    for (const id of ['opDetailModal', 'opDetailCloseBtn', 'opDetailFilterInput', 'modelsBreakdownList', 'opsFullList']) {
      expect(html.indexOf(`id="${id}"`), id).toBeGreaterThan(-1);
      expect(html.indexOf(`id="${id}"`), id).toBeLessThan(scriptAt);
    }
  });

  it('renders server identity, payroll, operations, issued quantity and personal work without demo replacements', async () => {
    const app = await boot();
    expect(document.getElementById('workerNameHeader')!.textContent).toBe('Server Worker');
    for (const [id, value] of [['okladAmount', '100'], ['magazinAmount', '50'], ['stajAmount', '10'], ['foizAmount', '8']]) {
      expect(document.getElementById(id)!.textContent, id).toBe(value);
    }
    expect(document.getElementById('netPayAmount')!.textContent).toContain('750');
    expect(document.getElementById('modelsBreakdownList')!.textContent).toContain('Server operation');
    expect(document.getElementById('ticketsList')!.textContent).toContain('Server Model');
    expect(document.getElementById('ticketsList')!.textContent).toContain('Bajargan ishim: 8 dona');
    expect(document.getElementById('workerDataStatus')!.textContent).toContain('Serverdan yangilandi');
    for (const [url, init] of app.fetch.mock.calls as any) {
      const request = new URL(url);
      expect(request.searchParams.get('companyId')).toBe('tenant-a');
      expect(request.searchParams.get('workerId')).toBe('27');
      expect(init.headers['x-worker-auth-token']).toBe('a'.repeat(64));
      expect(init.cache).toBe('no-store');
    }
    app.setProfile({ ...profile(), net: 321 });
    await app.loadWorkerData({ silent: true });
    expect(document.getElementById('netPayAmount')!.textContent).toContain('321');
  });

  it.each([401, 403, 503])('clears old finances on automatic refresh failure %s, then recovers', async (status) => {
    const app = await boot();
    app.setStatus(status);
    await app.loadWorkerData({ silent: true });
    expect(document.getElementById('netPayAmount')!.textContent).toBe('—');
    expect(document.getElementById('workerDataStatus')!.textContent).toContain('Bot orqali qayta kiring');
    expect(app.state.submittedTickets).toHaveLength(0);
    app.setStatus(200);
    await app.loadWorkerData();
    expect(document.getElementById('netPayAmount')!.textContent).toContain('750');
  });

  it('does not turn a missing server amount into zero or display another worker', async () => {
    const app = await boot();
    app.setProfile({ ...profile(), net: undefined });
    await app.loadWorkerData();
    expect(document.getElementById('netPayAmount')!.textContent).toBe('—');
    app.setProfile({ ...profile(), worker_id: 28 });
    await app.loadWorkerData();
    expect(document.getElementById('workerNameHeader')!.textContent).toBe('—');
  });

  it('distinguishes real zero pay from unavailable payroll', async () => {
    const app = await boot();
    app.setProfile({ ...profile(), net: 0 });
    await app.loadWorkerData();
    expect(document.getElementById('netPayAmount')!.textContent).toContain('0');
    app.setProfile({ ...profile(), accountingStatus: 'UNAVAILABLE', period: null, net: 0 });
    await app.loadWorkerData();
    expect(document.getElementById('netPayAmount')!.textContent).toBe('—');
    expect(document.getElementById('netPaySubtitle')!.textContent).toContain('oylik hisoblanmagan');
  });

  it('opens party, patta, size and color breakdown when an operation is clicked', async () => {
    const app = await boot();
    const row = document.querySelector('#modelsBreakdownList .op-item-row') as HTMLElement;
    expect(row).not.toBeNull();
    row.click();

    await vi.waitFor(() => expect(document.getElementById('opDetailBody')!.textContent).toContain('Patta #76'));
    const modal = document.getElementById('opDetailModal') as HTMLElement;
    expect(modal.hidden).toBe(false);
    expect(document.getElementById('opDetailTitle')!.textContent).toBe('Server operation');
    expect(document.getElementById('opDetailSubtitle')!.textContent).toBe('Server Model');
    expect(document.getElementById('opDetailBody')!.textContent).toContain('Partiya: 45');
    expect(document.getElementById('opDetailBody')!.textContent).toContain('Razmer: L');
    expect(document.getElementById('opDetailBody')!.textContent).toContain('Rang: Qora');
    expect(document.getElementById('opDetailBody')!.textContent).toContain('QAXVA');
    expect(document.getElementById('opDetailBody')!.querySelector('img')).toBeNull();

    const detailCall = app.fetch.mock.calls.find(([url]: [string]) => url.includes('/api/worker/operation-details'));
    expect(detailCall).toBeTruthy();
    const requestUrl = new URL(detailCall![0]);
    expect(requestUrl.searchParams.get('modelId')).toBe('m');
    expect(requestUrl.searchParams.get('opName')).toBe('Server operation');
    expect(requestUrl.searchParams.get('periodId')).toBe('P');

    const filterInput = document.getElementById('opDetailFilterInput') as HTMLInputElement;
    filterInput.value = 'QAXVA';
    filterInput.dispatchEvent(new Event('input'));
    expect(document.getElementById('opDetailBody')!.textContent).not.toContain('Patta #76');
    expect(document.getElementById('opDetailBody')!.textContent).toContain('Patta #19');

    document.getElementById('opDetailCloseBtn')!.click();
    expect(modal.hidden).toBe(true);
  });

  it('shows Pattalar tab, allows switching to previous months, and renders visual Statistics', async () => {
    const periods = [
      { periodId: 'dec', name: '2026 — Dekabr', startDate: '2026-12-01', endDate: null, isClosed: false, isCurrent: true },
      { periodId: 'nov', name: '2026 — Noyabr', startDate: '2026-11-01', endDate: '2026-11-30', isClosed: true, isCurrent: false }
    ];
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/api/worker/profile') {
        const pid = url.searchParams.get('periodId') || 'dec';
        const isNov = pid === 'nov';
        return {
          ok: true, status: 200, json: async () => ({
            success: true,
            profile: {
              ...profile(),
              period_name: isNov ? '2026 — Noyabr' : '2026 — Dekabr',
              period: { periodId: pid, isClosed: isNov },
              net: isNov ? 500000 : 750000,
              pieceworkGross: isNov ? 520000 : 800000,
              pieces: isNov ? 25 : 40
            }
          })
        };
      }
      if (url.pathname === '/api/worker/periods') {
        return { ok: true, status: 200, json: async () => ({ success: true, workerId: 27, periods }) };
      }
      if (url.pathname === '/api/worker/pattalar') {
        const scope = url.searchParams.get('periodId');
        return {
          ok: true, status: 200, json: async () => ({
            success: true, workerId: 27, periodId: scope || 'dec', periodName: scope === 'all' ? 'Barcha oylar' : '2026 — Dekabr',
            isAllPeriods: scope === 'all', total: 1, offset: 0, limit: 200, hasMore: false,
            summary: { ticketCount: 1, totalMyQty: 12, knownAmount: 24000, unknownRateCount: 0 },
            pattalar: [{
              ticketId: 't-101', modelId: 'm1', modelName: 'Premium Polo', periodId: 'dec', periodName: '2026 — Dekabr',
              periodClosed: false, partyNumber: '77', pattaNumber: 9, size: 'M', color: 'Ko‘k', konveyer: '3',
              ticketQty: 30, status: 'CONFIRMED', isClosed: false, submittedAt: '2026-12-10T10:00:00Z',
              myQty: 12, knownAmount: 24000, unknownRateCount: 0, myAmount: 24000,
              operations: [{ opName: 'Yoqa tikish', qty: 12, rate: 2000, amount: 24000, brak: null }]
            }]
          })
        };
      }
      if (url.pathname === '/api/worker/statistics') {
        return {
          ok: true, status: 200, json: async () => ({
            success: true, workerId: 27, selectedPeriodId: 'dec',
            months: [
              {
                periodId: 'dec', name: '2026 — Dekabr', startDate: '2026-12-01', endDate: null, isClosed: false,
                accountingStatus: 'COMPLETE', pieceworkGross: 800000, oklad: 0, gross: 800000, net: 750000,
                pieces: 40, modelCount: 1, operationCount: 1, ticketCount: 5, unknownEntryCount: 0,
                models: [{
                  modelId: 'm1', name: 'Premium Polo', pieces: 40, earnings: 800000, unknownCount: 0,
                  operations: [{ name: 'Yoqa tikish', qty: 40, rate: 20000, amount: 800000, ticketCount: 5 }]
                }]
              },
              {
                periodId: 'nov', name: '2026 — Noyabr', startDate: '2026-11-01', endDate: '2026-11-30', isClosed: true,
                accountingStatus: 'COMPLETE', pieceworkGross: 520000, oklad: 0, gross: 520000, net: 500000,
                pieces: 25, modelCount: 1, operationCount: 1, ticketCount: 3, unknownEntryCount: 0,
                models: [{
                  modelId: 'm1', name: 'Premium Polo', pieces: 25, earnings: 520000, unknownCount: 0,
                  operations: [{ name: 'Yoqa tikish', qty: 25, rate: 20800, amount: 520000, ticketCount: 3 }]
                }]
              }
            ],
            totals: { monthCount: 2, totalPieces: 65, totalPiecework: 1320000, totalGross: 1320000, totalNet: 1250000, totalTickets: 8, uniqueModels: 1 }
          })
        };
      }
      return { ok: true, status: 200, json: async () => ({ success: true, workerId: 27, items: [] }) };
    });

    const context: any = {
      document, localStorage, URL, URLSearchParams, fetch, console: { warn: vi.fn() },
      setInterval: vi.fn(), clearInterval: vi.fn(),
      window: {
        location: { origin: 'https://worker.invalid', search: `?companyId=tenant-a&workerId=27&telegramId=123&expiresAt=9999999999&authToken=${'a'.repeat(64)}` },
        sessionStorage, addEventListener: vi.fn(), scrollTo: vi.fn()
      }
    };
    vm.runInNewContext(`${script}\nthis.app = { loadWorkerData, state, switchTab: window.switchTab };`, context);
    await vi.waitFor(() => expect(context.app.state.isLoading).toBe(false));

    // Pattalar nav button is visible (not display: none !important)
    const ticketsNav = document.getElementById('botNavTickets')!;
    expect(ticketsNav.getAttribute('style') || '').not.toContain('display: none');
    context.app.switchTab('tickets');
    expect(document.getElementById('tabContentHome')!.style.display).toBe('none');
    expect(document.getElementById('tabContentTickets')!.style.display).toBe('block');
    expect(document.getElementById('ticketsList')!.textContent).toContain('Premium Polo');
    expect(document.getElementById('ticketsList')!.textContent).toContain('Partiya: 77');
    expect(document.getElementById('ticketsList')!.textContent).toContain('Konveyer: 3');
    expect(document.getElementById('ticketsList')!.textContent).toContain('Yoqa tikish');
    expect(document.getElementById('pattaSumQty')!.textContent).toContain('12');

    // Period picker opens and switches to previous closed month (November)
    document.getElementById('periodPillBtn')!.click();
    const pickerModal = document.getElementById('periodPickerModal')!;
    expect(pickerModal.hidden).toBe(false);
    const novBtn = pickerModal.querySelector('[data-period-id="nov"]') as HTMLButtonElement;
    expect(novBtn).not.toBeNull();
    novBtn.click();
    await vi.waitFor(() => expect(context.app.state.selectedPeriodId).toBe('nov'));
    await vi.waitFor(() => expect(context.app.state.isLoading).toBe(false));
    expect(document.getElementById('closedPeriodBanner')!.hidden).toBe(false);
    expect(document.getElementById('netPayAmount')!.textContent).toContain('500');

    // Statistics tab renders KPI grid, monthly chart bars, and model/operation breakdown
    context.app.switchTab('stats');
    expect(document.getElementById('tabContentStats')!.style.display).toBe('block');
    expect(document.getElementById('statsContent')!.textContent).toContain('Premium Polo');
    expect(document.getElementById('statsContent')!.textContent).toContain('Yoqa tikish');
    expect(document.getElementById('statsContent')!.textContent).toContain('520');
    document.getElementById('statsModeAll')!.click();
    expect(document.getElementById('statsContent')!.textContent).toContain('OYLAR BO‘YICHA BATAFSIL');
    expect(document.getElementById('statsContent')!.textContent).toContain('2026 — Dekabr');
    expect(document.getElementById('statsContent')!.textContent).toContain('2026 — Noyabr');
  });

  it('keeps loaded Pattalar visible when a refresh fails transiently and updates when it recovers', async () => {
    let pattalarStatus = 200;
    let pattaQty = 12;
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/api/worker/profile') {
        return { ok: true, status: 200, json: async () => ({ success: true, profile: profile() }) };
      }
      if (url.pathname === '/api/worker/periods') {
        return {
          ok: true, status: 200, json: async () => ({
            success: true, workerId: 27,
            periods: [{ periodId: 'P', name: 'Current', startDate: '2026-12-01', endDate: null, isClosed: false, isCurrent: true }]
          })
        };
      }
      if (url.pathname === '/api/worker/pattalar') {
        if (pattalarStatus !== 200) {
          return { ok: false, status: pattalarStatus, json: async () => ({ success: false, error: { code: 'TEMP_UNAVAILABLE' } }) };
        }
        return {
          ok: true, status: 200, json: async () => ({
            success: true, workerId: 27, periodId: 'P', periodName: 'Current',
            isAllPeriods: false, total: 1, offset: 0, limit: 200, hasMore: false,
            summary: { ticketCount: 1, totalMyQty: pattaQty, knownAmount: pattaQty * 1000, unknownRateCount: 0 },
            pattalar: [{
              ticketId: 't-keep', modelId: 'm1', modelName: 'Keep Model', periodId: 'P', periodName: 'Current',
              periodClosed: false, partyNumber: '88', pattaNumber: 3, size: 'L', color: 'Qora', konveyer: '',
              ticketQty: 20, status: 'CONFIRMED', isClosed: false, submittedAt: '2026-12-10T10:00:00Z',
              myQty: pattaQty, knownAmount: pattaQty * 1000, unknownRateCount: 0, myAmount: pattaQty * 1000,
              operations: [{ opName: 'Chok', qty: pattaQty, rate: 1000, amount: pattaQty * 1000, brak: null }]
            }]
          })
        };
      }
      return { ok: true, status: 200, json: async () => ({ success: true, workerId: 27, months: [], totals: {} }) };
    });

    const context: any = {
      document, localStorage, URL, URLSearchParams, fetch, console: { warn: vi.fn() },
      setInterval: vi.fn(), clearInterval: vi.fn(),
      window: {
        location: { origin: 'https://worker.invalid', search: `?companyId=tenant-a&workerId=27&telegramId=123&expiresAt=9999999999&authToken=${'a'.repeat(64)}` },
        sessionStorage, addEventListener: vi.fn(), scrollTo: vi.fn()
      }
    };
    vm.runInNewContext(`${script}\nthis.app = { loadWorkerData, state, switchTab: window.switchTab };`, context);
    await vi.waitFor(() => expect(context.app.state.isLoading).toBe(false));
    context.app.switchTab('tickets');
    expect(document.getElementById('ticketsList')!.textContent).toContain('Keep Model');
    expect(document.getElementById('pattaSumQty')!.textContent).toContain('12');

    // Transient 503 during silent auto-refresh must NOT clear loaded pattalar
    pattalarStatus = 503;
    await context.app.loadWorkerData({ silent: true });
    expect(context.app.state.pattalar).toHaveLength(1);
    expect(document.getElementById('ticketsList')!.textContent).toContain('Keep Model');
    expect(document.getElementById('pattaSumQty')!.textContent).toContain('12');

    // Manual refresh failure (502) also preserves existing data
    pattalarStatus = 502;
    await context.app.loadWorkerData();
    expect(context.app.state.pattalar).toHaveLength(1);
    expect(document.getElementById('ticketsList')!.textContent).toContain('Keep Model');

    // Recovery updates data cleanly
    pattalarStatus = 200;
    pattaQty = 18;
    await context.app.loadWorkerData();
    expect(document.getElementById('pattaSumQty')!.textContent).toContain('18');
    expect(document.getElementById('ticketsList')!.textContent).toContain('18 dona');
  });

  it('renders payout badge, daily summary card, and toggles Davomat only when enabled', async () => {
    let attendanceEnabled = false;
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/api/worker/profile') {
        return {
          ok: true, status: 200, json: async () => ({
            success: true,
            profile: { ...profile(), payout: { paid: true, amount: 750, paidAt: '2026-12-05T10:00:00Z' } }
          })
        };
      }
      if (url.pathname === '/api/worker/daily-summary') {
        return {
          ok: true, status: 200, json: async () => ({
            success: true, workerId: 27, timezone: 'Asia/Tashkent',
            today: { date: '2026-12-28', label: '28.12', pieces: 14, ticketCount: 2, knownAmount: 28000, unknownCount: 0 },
            yesterday: { date: '2026-12-27', label: '27.12', pieces: 10, ticketCount: 1, knownAmount: 20000, unknownCount: 0 },
            thisWeek: { startDate: '2026-12-22', endDate: '2026-12-28', pieces: 60, ticketCount: 8, knownAmount: 120000, unknownCount: 0 },
            days: [{ date: '2026-12-28', label: '28.12', pieces: 14, ticketCount: 2, knownAmount: 28000, unknownCount: 0 }]
          })
        };
      }
      if (url.pathname === '/api/worker/attendance') {
        return {
          ok: true, status: 200, json: async () => attendanceEnabled
            ? {
              success: true, workerId: 27, enabled: true, month: '2026-12',
              summary: { confirmedDays: 2, presentDays: 2, partialDays: 0, excusedAbsentDays: 0, unexcusedAbsentDays: 0, nightShiftDays: 1, totalHoursWorked: 16 },
              days: [{ date: '2026-12-28', confirmed: true, status: 'PRESENT', present: true, hoursWorked: 8, absenceReason: null, nightShift: true, note: null }]
            }
            : { success: true, workerId: 27, enabled: false, month: '2026-12', summary: null, days: [] }
        };
      }
      if (url.pathname === '/api/worker/periods') return { ok: true, status: 200, json: async () => ({ success: true, workerId: 27, periods: [] }) };
      if (url.pathname === '/api/worker/pattalar') return { ok: true, status: 200, json: async () => ({ success: true, workerId: 27, total: 0, pattalar: [] }) };
      return { ok: true, status: 200, json: async () => ({ success: true, workerId: 27, months: [], totals: {} }) };
    });

    const context: any = {
      document, localStorage, URL, URLSearchParams, fetch, console: { warn: vi.fn() },
      setInterval: vi.fn(), clearInterval: vi.fn(),
      window: {
        location: { origin: 'https://worker.invalid', search: `?companyId=tenant-a&workerId=27&telegramId=123&expiresAt=9999999999&authToken=${'a'.repeat(64)}` },
        sessionStorage, addEventListener: vi.fn(), scrollTo: vi.fn()
      }
    };
    vm.runInNewContext(`${script}\nthis.app = { loadWorkerData, state, switchTab: window.switchTab };`, context);
    await vi.waitFor(() => expect(context.app.state.isLoading).toBe(false));

    expect(document.getElementById('heroPayoutBadge')!.textContent).toContain('To‘langan');
    expect(document.getElementById('dailySummaryCard')!.hidden).toBe(false);
    expect(document.getElementById('dailySummaryGrid')!.textContent).toContain('14');
    expect(document.getElementById('botNavAttendance')!.hidden).toBe(true);
    expect(document.getElementById('davomatShortcutCard')!.hidden).toBe(true);

    // Enable Davomat -> tab and shortcut appear automatically
    attendanceEnabled = true;
    await context.app.loadWorkerData();
    expect(document.getElementById('botNavAttendance')!.hidden).toBe(false);
    expect(document.getElementById('davomatShortcutCard')!.hidden).toBe(false);
    context.app.switchTab('attendance');
    expect(document.getElementById('attendanceContent')!.textContent).toContain('Kelgan kunlar');
    expect(document.getElementById('attendanceContent')!.textContent).toContain('Kechki smena');
  });
});
