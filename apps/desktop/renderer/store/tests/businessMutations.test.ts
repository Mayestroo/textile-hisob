import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cancelPostWriteSyncs, hydratePayrollValuation, hydrateWorkbookProjection, POST_WRITE_SYNC_MAX_WAIT_MS,
  POST_WRITE_SYNC_QUIET_MS, preserveWorkbookProjectionDrafts, runReconnect, runSyncPull, schedulePostWriteSync,
  shareUnchangedProjection, stalePayrollValuation
} from '../businessMutations';
import { captureSessionIdentity } from '../sessionGuard';

describe('payroll valuation workbook hydration', () => {
  const payroll = {
    companyId: 'company-a',
    period: { periodId: 'period-a', name: 'October', startDate: '2026-10-01', endDate: null, isClosed: false, restated: false },
    workers: [{ workerId: 7, gross: 0 }],
    accountingStatus: 'INCOMPLETE' as const,
    accountingReasons: ['SYNC_FRESHNESS_UNVERIFIED'],
    syncStatus: 'UNKNOWN' as const
  };

  it('retains scoped valuation and exact incomplete/unknown statuses through workbook hydration', () => {
    const hydrated = hydrateWorkbookProjection({
      companyId: 'company-a',
      currentPeriod: { id: 'period-a', name: 'October', startDate: '2026-10-01', isClosed: false },
      periods: [],
      payrollValuation: payroll
    }, 'company-a');

    expect(hydrated.payrollValuation).toEqual(payroll);
  });

  it('treats legacy missing values and mismatched company or period as unavailable, never carrying stale data', () => {
    for (const candidate of [undefined, { ...payroll, companyId: 'company-b' }, {
      ...payroll, period: { ...payroll.period, periodId: 'period-old' }
    }]) {
      expect(hydratePayrollValuation(candidate, 'company-a', 'period-a')).toMatchObject({
        accountingStatus: 'UNAVAILABLE',
        syncStatus: 'UNKNOWN',
        accountingReasons: ['PAYROLL_VALUATION_UNAVAILABLE'],
        workers: []
      });
    }
  });

  it('downgrades previously current as-of valuation after disconnect without changing money', () => {
    const current = { ...payroll, accountingStatus: 'COMPLETE' as const, accountingReasons: [],
      syncStatus: 'CURRENT' as const, feedEvidence: { asOfCursor: '44', status: 'APPLIED_AS_OF' as const },
      workers: [{ workerId: 7, gross: 105, syncStatus: 'CURRENT', accountingStatus: 'COMPLETE', accountingReasons: [] }] };
    expect(stalePayrollValuation(current)).toMatchObject({ syncStatus: 'UNKNOWN', accountingStatus: 'INCOMPLETE',
      workers: [{ gross: 105, syncStatus: 'UNKNOWN' }], feedEvidence: { asOfCursor: '44', status: 'STALE_AS_OF' },
      accountingReasons: ['SYNC_FRESHNESS_UNVERIFIED'] });
    expect(stalePayrollValuation(payroll)).toBe(payroll);
  });
});

describe('workbook projection refresh draft preservation', () => {
  it('keeps local ticket drafts when a canonical SQLite projection reloads', () => {
    const draft = { 'model-a': { date: '2026-10-07', qty: '123', party: '17', color: '', size: '', entries: {} } };
    const refreshed = preserveWorkbookProjectionDrafts({
      models: [{ id: 'model-a', name: 'Model A' }],
      ticketForms: { 'model-a': { date: '2026-10-07', qty: '12', party: '17', color: '', size: '', entries: {} } },
      availableSizes: ['M'],
      pattaBatchConfigs: { 'model-a': { partyNumber: '17', totalIshSoni: '', sizes: {} } }
    }, {
      ticketForms: draft,
      availableSizes: ['M', 'L'],
      pattaBatchConfigs: { 'model-a': { partyNumber: '18', totalIshSoni: '', sizes: {} } }
    });

    expect(refreshed.models).toEqual([{ id: 'model-a', name: 'Model A' }]);
    expect(refreshed.ticketForms).toBe(draft);
    expect(refreshed.availableSizes).toEqual(['M']);
  });

  it('also keeps batch-setting drafts while their inputs are being saved', () => {
    const batchDrafts = { 'model-a': { partyNumber: '18', totalIshSoni: '', sizes: {} } };
    const refreshed = preserveWorkbookProjectionDrafts({
      ticketForms: {},
      availableSizes: ['M'],
      pattaBatchConfigs: { 'model-a': { partyNumber: '17', totalIshSoni: '', sizes: {} } }
    }, {
      ticketForms: {},
      availableSizes: ['M', 'L'],
      pattaBatchConfigs: batchDrafts
    }, true);

    expect(refreshed.availableSizes).toEqual(['M', 'L']);
    expect(refreshed.pattaBatchConfigs).toBe(batchDrafts);
  });

  it('serializes the lightweight background pull with full reconnects per company', async () => {
    let releasePull: (() => void) | undefined;
    const order: string[] = [];
    const eAPI = {
      SyncPull: vi.fn(async () => {
        order.push('pull-start');
        await new Promise<void>((resolve) => { releasePull = resolve; });
        order.push('pull-end');
        return { success: true };
      }),
      SyncReconnect: vi.fn(async () => {
        order.push('reconnect');
        return { success: true };
      })
    };

    const pull = runSyncPull(eAPI, 'company-pull-queue');
    const reconnect = runReconnect(eAPI, 'company-pull-queue');
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(order).toEqual(['pull-start']);
    releasePull?.();
    await Promise.all([pull, reconnect]);

    expect(order).toEqual(['pull-start', 'pull-end', 'reconnect']);
  });
});

describe('reconnect coalescing', () => {
  it('shares one waiting reconnect instead of stacking one per save', async () => {
    let release: (value: any) => void = () => {};
    const SyncReconnect = vi.fn(() => new Promise((resolve) => { release = resolve; }));
    const eAPI = { SyncReconnect };
    const first = runReconnect(eAPI, 'company_coalesce');
    // Not started yet: a second caller simply shares it.
    expect(runReconnect(eAPI, 'company_coalesce')).toBe(first);
    await vi.waitFor(() => expect(SyncReconnect).toHaveBeenCalledTimes(1));
    // While it runs, later saves queue exactly one follow-up reconnect.
    const second = runReconnect(eAPI, 'company_coalesce');
    const third = runReconnect(eAPI, 'company_coalesce');
    expect(second).toBe(third);
    release({ success: true });
    await first;
    await vi.waitFor(() => expect(SyncReconnect).toHaveBeenCalledTimes(2));
    release({ success: true });
    await second;
    expect(SyncReconnect).toHaveBeenCalledTimes(2);
  });
});

describe('post-write sync coalescing', () => {
  afterEach(() => {
    cancelPostWriteSyncs();
    vi.useRealTimers();
  });

  const flushMicrotasks = async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); };

  it('turns a burst of saves into one reconnect after the quiet period', async () => {
    vi.useFakeTimers();
    const SyncReconnect = vi.fn(async () => ({ success: true }));
    const eAPI = { SyncReconnect };
    for (let i = 0; i < 5; i += 1) {
      schedulePostWriteSync(eAPI, 'company_burst');
      vi.advanceTimersByTime(POST_WRITE_SYNC_QUIET_MS - 50);
    }
    expect(SyncReconnect).not.toHaveBeenCalled();
    vi.advanceTimersByTime(POST_WRITE_SYNC_QUIET_MS);
    await flushMicrotasks();
    expect(SyncReconnect).toHaveBeenCalledTimes(1);
    expect(SyncReconnect).toHaveBeenCalledWith('company_burst');
  });

  it('does not let a steady stream of saves postpone the sync past the max wait', async () => {
    vi.useFakeTimers();
    const SyncReconnect = vi.fn(async () => ({ success: true }));
    const eAPI = { SyncReconnect };
    const step = POST_WRITE_SYNC_QUIET_MS / 2;
    for (let elapsed = 0; elapsed < POST_WRITE_SYNC_MAX_WAIT_MS; elapsed += step) {
      schedulePostWriteSync(eAPI, 'company_stream');
      vi.advanceTimersByTime(step);
    }
    await flushMicrotasks();
    expect(SyncReconnect).toHaveBeenCalledTimes(1);
  });

  it('lets an explicit reconnect take over the scheduled one and refresh the burst once', async () => {
    vi.useFakeTimers();
    const SyncReconnect = vi.fn(async () => ({ success: true, result: { pushed: { synced: 3 } } }));
    const dbRead = vi.fn(async () => ({ success: true, data: { companyId: 'company_takeover', submittedTickets: [] } }));
    const eAPI = { SyncReconnect, dbRead };
    const session = captureSessionIdentity('company_takeover')!;
    const licenseStatus = { companyId: 'company_takeover' } as any;
    const state: any = { licenseStatus, ticketForms: {}, availableSizes: [], pattaBatchConfigs: {}, isServerConnected: false };
    const set = vi.fn((partial: any) => Object.assign(state, partial));
    const refresh = { get: () => state, set, session, initialLicenseStatus: licenseStatus, preserveBatchDraft: false };
    schedulePostWriteSync(eAPI, 'company_takeover', refresh);
    schedulePostWriteSync(eAPI, 'company_takeover', refresh);
    schedulePostWriteSync(eAPI, 'company_takeover', refresh);

    await runReconnect(eAPI, 'company_takeover');
    vi.advanceTimersByTime(POST_WRITE_SYNC_MAX_WAIT_MS * 2);
    vi.useRealTimers();
    await vi.waitFor(() => expect(set).toHaveBeenCalled());

    expect(SyncReconnect).toHaveBeenCalledTimes(1);
    expect(dbRead).toHaveBeenCalledTimes(1);
    expect(state.isServerConnected).toBe(true);
  });

  it('passes a forced failed-row inspection to a reconnect that has not started yet', async () => {
    let release: (value: any) => void = () => {};
    const SyncReconnect = vi.fn((..._args: any[]) => new Promise((resolve) => { release = resolve; }));
    const eAPI = { SyncReconnect };
    const running = runReconnect(eAPI, 'company_inspect');
    await vi.waitFor(() => expect(SyncReconnect).toHaveBeenCalledTimes(1));
    const queued = runReconnect(eAPI, 'company_inspect');
    expect(runReconnect(eAPI, 'company_inspect', { inspectFailed: true })).toBe(queued);
    release({ success: true });
    await running;
    await vi.waitFor(() => expect(SyncReconnect).toHaveBeenCalledTimes(2));
    expect(SyncReconnect.mock.calls[0]).toEqual(['company_inspect']);
    expect(SyncReconnect.mock.calls[1]).toEqual(['company_inspect', { inspectFailed: true }]);
    release({ success: true });
    await queued;
  });
});

describe('projection structural sharing', () => {
  it('keeps unchanged sections by reference and returns the previous projection when equal', () => {
    const previous = hydrateWorkbookProjection({ companyId: 'company-a', workers: [{ id: 1, name: 'A' }],
      submittedTickets: [], periods: [] }, 'company-a');
    const same = hydrateWorkbookProjection({ companyId: 'company-a', workers: [{ id: 1, name: 'A' }],
      submittedTickets: previous.submittedTickets, periods: [] }, 'company-a');
    expect(shareUnchangedProjection(previous, same)).toBe(previous);

    const changed = shareUnchangedProjection(previous, hydrateWorkbookProjection({ companyId: 'company-a',
      workers: [{ id: 1, name: 'A' }], submittedTickets: previous.submittedTickets, periods: [], nextPattaNumber: 99 }, 'company-a'));
    expect(changed).not.toBe(previous);
    expect(changed.workers).toBe(previous.workers);
    expect(changed.nextPattaNumber).toBe(99);
  });
});
