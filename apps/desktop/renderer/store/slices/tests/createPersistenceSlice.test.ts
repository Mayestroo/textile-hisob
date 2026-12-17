import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPersistenceSlice } from '../createPersistenceSlice';
import { resetSessionGuardForTests } from '../../sessionGuard';

function makeSlice() {
  let state: any = {
    licenseStatus: { companyId: 'company-a', activationId: 'activation-a', machineId: 'machine-a' },
    checkLicense: vi.fn().mockResolvedValue(undefined),
    addNotification: vi.fn(),
    setLoadingMessage: vi.fn()
  };
  const set = vi.fn((next: any) => {
    state = { ...state, ...(typeof next === 'function' ? next(state) : next) };
  });
  const slice = createPersistenceSlice(set as any, (() => state) as any, {} as any);
  return { slice, set, state: () => state };
}

describe('VPS-authoritative persistence', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetSessionGuardForTests();
    vi.stubGlobal('navigator', { userAgent: 'test', onLine: true });
    vi.stubGlobal('localStorage', { getItem: vi.fn(), setItem: vi.fn() });
  });

  it('bootstraps from VPS before hydrating the company projection', async () => {
    const SyncBootstrap = vi.fn().mockResolvedValue({ success: true, result: { status: 'APPLIED' } });
    const dbRead = vi.fn().mockResolvedValue({ success: true, data: {
      companyId: 'company-a', workers: [], models: [], submittedTickets: [], printedPartyHistory: [], periods: []
    } });
    vi.stubGlobal('window', { electronAPI: {
      getRuntimeMode: vi.fn().mockResolvedValue({ success: true, mode: 'sync' }),
      SyncBootstrap,
      dbRead
    } });
    const { slice, set } = makeSlice();

    await slice.initStore();

    expect(SyncBootstrap).toHaveBeenCalledWith('company-a');
    expect(dbRead).toHaveBeenCalledWith('company-a', expect.objectContaining({ delta: true }));
    expect(SyncBootstrap.mock.invocationCallOrder[0]).toBeLessThan(dbRead.mock.invocationCallOrder[0]);
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ isServerConnected: false }));
  });

  it('does not hydrate a projection when the VPS bootstrap fails', async () => {
    const SyncBootstrap = vi.fn().mockResolvedValue({
      success: false, code: 'BOOTSTRAP_RECOVERY_REQUIRED', error: 'Local outbox needs recovery'
    });
    const dbRead = vi.fn();
    vi.stubGlobal('window', { electronAPI: {
      getRuntimeMode: vi.fn().mockResolvedValue({ success: true, mode: 'sync' }),
      SyncBootstrap,
      dbRead
    } });
    const { slice, set, state } = makeSlice();

    await slice.initStore();

    expect(dbRead).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalledWith(expect.objectContaining({ models: expect.anything() }));
    expect(state().addNotification).toHaveBeenCalledWith('error', 'BOOTSTRAP_RECOVERY_REQUIRED', 'Local outbox needs recovery');
  });

  it('rejects cross-company projection data', async () => {
    const SyncBootstrap = vi.fn().mockResolvedValue({ success: true });
    const dbRead = vi.fn().mockResolvedValue({ success: true, data: { companyId: 'company-b', models: [{ id: 'wrong' }] } });
    vi.stubGlobal('window', { electronAPI: {
      getRuntimeMode: vi.fn().mockResolvedValue({ success: true, mode: 'sync' }),
      SyncBootstrap,
      dbRead
    } });
    const { slice, set, state } = makeSlice();

    await slice.initStore();

    expect(set).not.toHaveBeenCalledWith(expect.objectContaining({ models: expect.anything() }));
    expect(state().addNotification).toHaveBeenCalledWith('error', '_PROJECTION_READ_FAILED', expect.any(String));
  });

  it('preserves payrollValuation when initStore reloads SQLite projection after background SyncReconnect', async () => {
    const valuation = {
      companyId: 'company-a',
      period: { periodId: 'period-1', periodName: 'Sentyabr', isClosed: false },
      workers: [],
      accountingStatus: 'COMPLETE',
      accountingReasons: [],
      syncStatus: 'CURRENT',
      tariffs: [{ id: 'model-1', operations: [{ name: 'Chok', rate: 1500 }] }]
    };
    const SyncBootstrap = vi.fn().mockResolvedValue({ success: true, result: { status: 'APPLIED' } });
    const SyncReconnect = vi.fn().mockResolvedValue({ success: true, result: { status: 'SYNCED' } });
    const dbRead = vi.fn().mockResolvedValue({
      success: true,
      data: {
        companyId: 'company-a',
        workers: [],
        models: [{ id: 'model-1', name: 'Model 1', operations: [{ id: 'op-1', name: 'Chok', rate: 1500 }], pattaOpsOrder: ['Chok'] }],
        submittedTickets: [],
        printedPartyHistory: [],
        periods: [{ id: 'period-1', name: 'Sentyabr', startDate: '2026-09-01', isClosed: false }],
        currentPeriod: { id: 'period-1', name: 'Sentyabr', startDate: '2026-09-01', isClosed: false },
        payrollValuation: valuation
      }
    });
    vi.stubGlobal('window', {
      electronAPI: {
        getRuntimeMode: vi.fn().mockResolvedValue({ success: true, mode: 'sync' }),
        SyncBootstrap,
        SyncReconnect,
        dbRead
      }
    });
    const { slice, state } = makeSlice();

    await slice.initStore();

    await vi.waitFor(() => expect(state().isServerConnected).toBe(true));
    expect(SyncReconnect).toHaveBeenCalledWith('company-a');
    expect(state().payrollValuation).toEqual(valuation);
  });
});
