import { WorkbookStore } from './types';
import { hydrateWorkbookData } from './helpers/hydration';
import { useAuthStore } from './authStore';
import { captureSessionIdentity, isSessionCurrent } from './sessionGuard';
import { getElectronApi, resolveElectronRuntimeMode } from './runtimeMode';

export type WorkbookCommandType =
  | 'UpsertModel' | 'DeactivateModel'
  | 'UpsertWorker' | 'DeactivateWorker' | 'CreateWorker'
  | 'CreatePeriod' | 'UpdatePeriod' | 'ClosePeriod'
  | 'CreateParty' | 'UpdateParty' | 'CloseParty' | 'ArchivePartyHistory'
  | 'UpdateBatchSettings' | 'CompletePattaBatch' | 'CompletePartySeries' | 'UpdateTicket' | 'DeleteTicket';

export type WorkbookCommand = {
  commandType: WorkbookCommandType;
  commandId: string;
  operationId: string;
  companyId: string;
  entityId: string;
  baseRevision?: number;
  payload: Record<string, any>;
  localArchive?: unknown;
};

export type WorkbookCommandIdentity = {
  commandId: string;
  operationId: string;
};

export type WorkbookCommandResult = {
  mode: 'legacy' | 'sync';
  success: boolean;
  committed?: boolean;
  localOnly?: boolean;
  code?: string;
  error?: string;
};

type SetWorkbook = (partial: Partial<WorkbookStore>) => void;
const reconnectQueues = new Map<string, Promise<any>>();

export function localCommitSyncNotice(detail: string): string {
  return `${detail} Lokal bazaga saqlandi; VPS sinxron holati yuqoridagi indikator orqali ko‘rinadi.`;
}

function createCommandId(): string {
  const randomUUID = (globalThis.crypto as Crypto & { randomUUID?: () => string } | undefined)?.randomUUID;
  if (typeof randomUUID !== 'function') throw new Error('_COMMAND_REQUIRED: UUID generation is unavailable');
  return randomUUID.call(globalThis.crypto);
}

export function createWorkbookCommand(
  commandType: WorkbookCommandType,
  companyId: string,
  entityId: string,
  payload: Record<string, any>,
  localArchive?: unknown,
  identity?: Partial<WorkbookCommandIdentity>
): WorkbookCommand {
  return {
    commandType,
    commandId: identity?.commandId || createCommandId(),
    operationId: identity?.operationId || createCommandId(),
    companyId,
    entityId,
    payload,
    ...(localArchive === undefined ? {} : { localArchive })
  };
}

export function hydrateWorkbookProjection(data: any, companyId: string) {
  const hydrated = hydrateWorkbookData(data);
  const sourceModels = new Map<string, any>(
    (Array.isArray(data?.models) ? data.models : []).map((model: any) => [model.id, model])
  );
  return {
    workers: hydrated.workers,
    models: hydrated.models.map((model) => ({
      ...model,
      hisobQuantities: sourceModels.get(model.id)?.hisobQuantities || model.hisobQuantities
    })),
    availableSizes: hydrated.availableSizes,
    batchSettingsServerRevision: hydrated.batchSettingsServerRevision,
    batchSettingsPrintRevision: hydrated.batchSettingsPrintRevision,
    nextPartyNumber: hydrated.nextPartyNumber,
    nextPattaNumber: hydrated.nextPattaNumber,
    reusablePattaRanges: hydrated.reusablePattaRanges,
    printedPartyHistory: hydrated.printedPartyHistory,
    submittedTickets: hydrated.submittedTickets,
    currentPeriod: hydrated.currentPeriod,
    periods: hydrated.periods,
    ticketForms: hydrated.ticketForms,
    pattaBatchConfigs: hydrated.pattaBatchConfigs,
    deletedTicketIds: hydrated.deletedTicketIds,
    deletedPartyIds: hydrated.deletedPartyIds,
    deletedWorkerIds: hydrated.deletedWorkerIds,
    deletedModelIds: hydrated.deletedModelIds,
    payrollValuation: hydratePayrollValuation(data?.payrollValuation, companyId, hydrated.currentPeriod.id),
    companyId
  };
}

export function hydratePayrollValuation(value: any, companyId: string, periodId: string) {
  if (!value || value.companyId !== companyId || value.period?.periodId !== periodId) {
    return {
      companyId,
      period: null,
      workers: [],
      accountingStatus: 'UNAVAILABLE' as const,
      accountingReasons: ['PAYROLL_VALUATION_UNAVAILABLE'],
      syncStatus: 'UNKNOWN' as const
    };
  }
  return value;
}

export async function reloadWorkbookProjection(eAPI: any, companyId: string) {
  if (typeof eAPI?.dbRead !== 'function') throw Object.assign(new Error('_PROJECTION_READ_FAILED: SQLite projection bridge is unavailable'), { code: '_PROJECTION_READ_FAILED' });
  const result = await eAPI.dbRead(companyId);
  if (!result?.success || !result.data) {
    throw Object.assign(new Error(result?.error || '_PROJECTION_READ_FAILED: SQLite projection could not be loaded'), {
      code: result?.code || '_PROJECTION_READ_FAILED'
    });
  }
  return hydrateWorkbookProjection(result.data, companyId);
}

export function reconnectRequiresProjectionReload(result: any): boolean {
  const details = result?.result;
  if (!details) return true;
  const changedCounts = [
    details.recoveredCount,
    details.pulledInitial,
    details.supersededBatchSettingsCount,
    details.recoveredVoidedPattaDuplicateCount,
    details.recoveredPeriodScopeMismatchCount,
    details.recoveredCapturedTicketCount,
    details.recoveredNeverAcceptedDeleteCount,
    details.reconciledCount,
    details.pulledFinal,
    details.pushed?.synced,
    details.pushed?.conflict,
    details.pushed?.deadLetter
  ];
  return changedCounts.some((count) => Number(count) > 0);
}

export function requestReconnect(eAPI: any, companyId: string) {
  void runReconnect(eAPI, companyId).catch(() => {
    // Offline  writes remain durable in SQLite/outbox; never fall back to legacy storage.
  });
}

function enqueueCompanySync(companyId: string, operation: () => Promise<any>): Promise<any> {
  const previous = reconnectQueues.get(companyId) || Promise.resolve();
  const next = previous.catch(() => {}).then(operation);
  reconnectQueues.set(companyId, next);
  void next.finally(() => {
    if (reconnectQueues.get(companyId) === next) reconnectQueues.delete(companyId);
  }).catch(() => {});
  return next;
}

// A reconnect that is queued but not started yet will push everything written
// before it starts, so later callers share it instead of queueing one each.
// Without this, every batch-form save stacked another full push/pull.
const waitingReconnects = new Map<string, Promise<any>>();

export function runReconnect(eAPI: any, companyId: string): Promise<any> {
  if (typeof eAPI?.SyncReconnect !== 'function') return Promise.resolve({ success: false, code: '_SYNC_UNAVAILABLE' });
  const waiting = waitingReconnects.get(companyId);
  if (waiting) return waiting;
  const run = enqueueCompanySync(companyId, () => {
    if (waitingReconnects.get(companyId) === run) waitingReconnects.delete(companyId);
    return eAPI.SyncReconnect(companyId);
  });
  waitingReconnects.set(companyId, run);
  void run.finally(() => {
    if (waitingReconnects.get(companyId) === run) waitingReconnects.delete(companyId);
  }).catch(() => {});
  return run;
}

export function runSyncPull(eAPI: any, companyId: string): Promise<any> {
  if (typeof eAPI?.SyncPull !== 'function') return Promise.resolve({ success: false, code: '_SYNC_PULL_UNAVAILABLE' });
  return enqueueCompanySync(companyId, () => eAPI.SyncPull(companyId));
}

export function stalePayrollValuation<T extends WorkbookStore['payrollValuation']>(valuation: T): T {
  if (valuation.syncStatus !== 'CURRENT') return valuation;
  const reason = 'SYNC_FRESHNESS_UNVERIFIED';
  return { ...valuation, syncStatus: 'UNKNOWN', accountingStatus: 'INCOMPLETE',
    accountingReasons: [...new Set([...(valuation.accountingReasons || []), reason])],
    feedEvidence: valuation.feedEvidence ? { ...valuation.feedEvidence, status: 'STALE_AS_OF' } : null,
    workers: valuation.workers.map(worker => ({ ...worker, syncStatus: 'UNKNOWN', accountingStatus: 'INCOMPLETE',
      accountingReasons: [...new Set([...(worker.accountingReasons || []), reason])] })) } as T;
}

function isCompanySessionCurrent(get: () => WorkbookStore, session: ReturnType<typeof captureSessionIdentity>, companyId: string, initialLicenseStatus: WorkbookStore['licenseStatus']) {
  const licenseCompanyId = get().licenseStatus?.companyId;
  const authCompanyId = useAuthStore.getState().companyId;
  return get().licenseStatus === initialLicenseStatus
    && isSessionCurrent(session, licenseCompanyId || authCompanyId)
    && (!licenseCompanyId || licenseCompanyId === companyId)
    && (!authCompanyId || authCompanyId === companyId);
}

export function preserveBatchSettingsDraft(projection: any, current: Pick<WorkbookStore, 'availableSizes' | 'pattaBatchConfigs'>) {
  return {
    ...projection,
    availableSizes: current.availableSizes,
    pattaBatchConfigs: current.pattaBatchConfigs
  };
}

export function preserveWorkbookProjectionDrafts(
  projection: any,
  current: Pick<WorkbookStore, 'ticketForms' | 'availableSizes' | 'pattaBatchConfigs'>,
  preserveBatchSettings = false
) {
  return {
    ...projection,
    // Ticket forms are device-local drafts and can be newer than their debounced SQLite save.
    ticketForms: current.ticketForms,
    ...(preserveBatchSettings ? {
      availableSizes: current.availableSizes,
      pattaBatchConfigs: current.pattaBatchConfigs
    } : {})
  };
}

export function hasFocusedEditableControl(): boolean {
  if (typeof document === 'undefined') return false;
  const active = document.activeElement as HTMLElement | null;
  if (!active) return false;
  return ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName) || active.isContentEditable === true;
}

function refreshAfterReconnect(
  eAPI: any,
  companyId: string,
  get: () => WorkbookStore,
  set: SetWorkbook,
  session: ReturnType<typeof captureSessionIdentity>,
  initialLicenseStatus: WorkbookStore['licenseStatus'],
  preserveBatchDraft = false
) {
  if (typeof eAPI?.SyncReconnect !== 'function') return;
  void runReconnect(eAPI, companyId).then(async (syncResult: any) => {
    if (!syncResult?.success || !isCompanySessionCurrent(get, session, companyId, initialLicenseStatus)) return;
    // The write already reloaded the projection; a reconnect that changed
    // nothing needs no second 6 MB read and redraw.
    if (!reconnectRequiresProjectionReload(syncResult) && !syncResult.result?.proofChanged) {
      if (!get().isServerConnected) set({ isServerConnected: true } as Partial<WorkbookStore>);
      return;
    }
    const refreshed = await reloadWorkbookProjection(eAPI, companyId);
    if (!isCompanySessionCurrent(get, session, companyId, initialLicenseStatus)) return;
    const safeProjection = preserveWorkbookProjectionDrafts(
      refreshed,
      get(),
      preserveBatchDraft || hasFocusedEditableControl()
    );
    set({ ...safeProjection, isServerConnected: true } as Partial<WorkbookStore>);
  }).catch(() => {
    // Offline  writes remain durable in SQLite/outbox; never fall back to legacy storage.
  });
}

export async function submitWorkbookCommand(
  command: WorkbookCommand,
  get: () => WorkbookStore,
  set: SetWorkbook
): Promise<WorkbookCommandResult> {
  const eAPI = getElectronApi();
  const runtime = await resolveElectronRuntimeMode(eAPI);
  if (runtime.mode === 'legacy') return { mode: 'legacy', success: true };
  if (!runtime.success) return { mode: 'sync', success: false, code: runtime.code || '_RUNTIME_NOT_READY', error: runtime.error || ' runtime readiness failed' };

  const state = get();
  const initialLicenseStatus = state.licenseStatus;
  const initialPeriodId = state.currentPeriod?.id;
  const licenseCompanyId = state.licenseStatus?.companyId;
  const authCompanyId = useAuthStore.getState().companyId;
  if (!command.companyId || (licenseCompanyId && licenseCompanyId !== command.companyId) || (authCompanyId && authCompanyId !== command.companyId)) {
    return { mode: 'sync', success: false, code: 'CROSS_COMPANY_REJECTED', error: 'Command company does not match the active company session' };
  }
  const session = captureSessionIdentity(command.companyId);
  if (!session) return { mode: 'sync', success: false, code: '_SESSION_UNAVAILABLE', error: 'The active  company session is unavailable' };
  if (typeof eAPI?.WorkbookCommand !== 'function') {
    return { mode: 'sync', success: false, code: '_COMMAND_REQUIRED', error: ' workbook command bridge is unavailable' };
  }

  const isCurrent = () => isCompanySessionCurrent(get, session, command.companyId, initialLicenseStatus);
  if (!isCurrent()) return { mode: 'sync', success: false, code: '_SESSION_CHANGED', error: 'The active company changed before the command started' };

  let commandResult: any;
  try {
    commandResult = await eAPI.WorkbookCommand(command);
  } catch (error) {
    return { mode: 'sync', success: false, code: 'WORKBOOK_COMMAND_FAILED', error: error instanceof Error ? error.message : ' workbook command failed' };
  }
  if (!commandResult?.success) {
    return {
      mode: 'sync',
      success: false,
      code: commandResult?.code || 'WORKBOOK_COMMAND_FAILED',
      error: commandResult?.error || ' workbook command was rejected'
    };
  }
  if (!isCurrent()) return { mode: 'sync', success: false, committed: true, code: '_SESSION_CHANGED', error: 'The command committed, but the active company changed before projection reload' };

  const applyProjection = async (): Promise<boolean> => {
    try {
      const projection = await reloadWorkbookProjection(eAPI, command.companyId);
      if (isCurrent() && (get().currentPeriod?.id === initialPeriodId ||
        ['CreatePeriod', 'UpdatePeriod', 'ClosePeriod'].includes(command.commandType))) {
        const safeProjection = preserveWorkbookProjectionDrafts(
          projection,
          get(),
          command.commandType === 'UpdateBatchSettings' || hasFocusedEditableControl()
        );
        set(safeProjection as Partial<WorkbookStore>);
        return true;
      }
    } catch {
      // The command and outbox row are already committed. Reconnect/hydration can retry later.
      if (isCurrent()) set({ payrollValuation: { companyId: command.companyId, period: null, workers: [],
        accountingStatus: 'UNAVAILABLE', accountingReasons: ['PAYROLL_VALUATION_UNAVAILABLE'], syncStatus: 'UNKNOWN' } });
    }
    return false;
  };
  const scheduleReconnect = () => refreshAfterReconnect(
    eAPI,
    command.companyId,
    get,
    set,
    session,
    initialLicenseStatus,
    command.commandType === 'UpdateBatchSettings'
  );
  if (command.commandType === 'CompletePattaBatch') {
    // The issued numbers are committed in SQLite and already on the sheets
    // being printed, so the print dialog must not wait for a full workbook
    // reload (~6 MB). The reload still runs, before the post-sync one.
    void applyProjection().finally(scheduleReconnect);
    return { mode: 'sync', success: true, committed: true, localOnly: commandResult.result?.localOnly === true };
  }
  const projectionLoaded = await applyProjection();
  scheduleReconnect();
  return {
    mode: 'sync',
    success: true,
    committed: true,
    localOnly: commandResult.result?.localOnly === true,
    ...(projectionLoaded ? {} : { code: '_PROJECTION_RELOAD_PENDING', error: ' command is committed; projection reload will retry during reconnect' })
  };
}
