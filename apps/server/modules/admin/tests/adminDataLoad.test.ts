import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

// Execute the shipped loader, not a reimplementation of its concurrency policy.
const source = fs.readFileSync(path.resolve(__dirname, '../../../../webapps/admin/scripts/admin.js'), 'utf8');
const loader = source.slice(source.indexOf('  async function loadCompanyAdminData('), source.indexOf('  function renderCompanyHome('));
describe('admin asynchronous period ownership', () => {
  it('does not let a late old-period load overwrite the newer selected period', async () => {
    const reads: Array<(value: any) => void> = [];
    const rendered: string[] = [];
    const panel: any = { companyId: 'a', periodId: 'P' };
    const context = { companyPanel: panel, state: { sessionToken: 'token', sessionActorId: '123' }, API: '/api',
      payrollQuery: () => ({ periodId: panel.periodId }), withQuery: (route: string, query: any) => `${route}|${query.periodId}`,
      request: (path: string) => (path.includes('/work-summary')
        ? Promise.resolve({ summary: { companyId: 'a', periodId: path.split('|')[1], period: { pattaCount: 0, qty: 0 }, parties: [], models: [] } })
        : new Promise(resolve => reads.push(resolve))),
      loadCompanyCollection: async () => [],
      renderCompanyHome: (payroll: any) => rendered.push(payroll.period.periodId),
      renderCompanyWorkers() {}, renderCompanyParties() {}, renderCompanyModels() {}, coToast() {} };
    const load = vm.runInNewContext(`${loader}\nloadCompanyAdminData`, context);
    const old = load();
    panel.periodId = 'Q';
    const current = load();
    reads[1]({ payroll: { period: { periodId: 'Q' }, workers: [{ workerId: 1, net: 25 }] } });
    await current;
    reads[0]({ payroll: { period: { periodId: 'P' }, workers: [{ workerId: 1, net: 999 }] } });
    await old;
    expect(rendered).toEqual(['Q']);
    expect(panel.payroll[0].net).toBe(25);
    expect(panel.workSummary.periodId).toBe('Q');
  });

  it('renders the home screen before ticket entries finish loading', async () => {
    let releaseTickets: (rows: any[]) => void = () => {};
    const events: string[] = [];
    const panel: any = { companyId: 'a', periodId: 'P' };
    const context = { companyPanel: panel, state: { sessionToken: 'token', sessionActorId: '123' }, API: '/api',
      payrollQuery: () => ({ periodId: panel.periodId }), withQuery: (route: string) => route,
      request: async () => ({ payroll: { workers: [] } }),
      loadCompanyCollection: (route: string, _company: string, _key: string, filters: any) => {
        if (route.endsWith('/tickets')) { events.push(`tickets:${filters.periodId}`); return new Promise(resolve => { releaseTickets = resolve; }); }
        return Promise.resolve([]);
      },
      renderCompanyHome: () => events.push(`home:${panel.ticketsLoading}`),
      renderCompanyWorkers() {}, renderCompanyParties: () => events.push(`parties:${panel.tickets.length}`),
      renderCompanyModels() {}, coToast() {}, errorText: String };
    const load = vm.runInNewContext(`${loader}\nloadCompanyAdminData`, context);
    const done = load();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(events).toEqual(['tickets:P', 'home:true', 'parties:0']);
    releaseTickets([{ ticketId: 't1' }]);
    await done;
    expect(events.slice(3)).toEqual(['parties:1']);
    expect(panel.ticketsLoading).toBe(false);
  });
});
