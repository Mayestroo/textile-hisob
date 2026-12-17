import { WorkbookStore } from './types';
import { hydrateWorkbookData } from './helpers/hydration';
import { useAuthStore } from './authStore';
import { captureSessionIdentity, isSessionCurrent } from './sessionGuard';
import { getElectronApi, resolveElectronRuntimeMode } from './runtimeMode';
import { readWorkbookProjectionData, replaceEqualDeep, resetProjectionDeltaBase } from './projectionDelta';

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

type HydratedProjection = ReturnType<typeof hydrateWorkbookProjection>;
const lastHydratedProjections = new Map<string, { source: unknown; projection: HydratedProjection }>();

/**
 * Keeps every unchanged part of the previous projection by reference so a
 * store `set` only re-renders what actually changed. Tickets are already
 * reference-stable from the delta reader; deep-comparing them would only
 * replace those shared objects with copies.
 */
export function shareUnchangedProjection(previous: HydratedProjection | undefined, next: HydratedProjection): HydratedProjection {
  if (!previous) return next;
  const shared: Record<string, unknown> = {};
  let unchanged = true;
  for (const key of Object.keys(next) as Array<keyof HydratedProjection>) {
    const value = key === 'submittedTickets'
      ? next.submittedTickets
      : replaceEqualDeep(previous[key], next[key]);
    shared[key] = value;
    if (value !== previous[key]) unchanged = false;
  }
  return (unchanged && Object.keys(previous).length === Object.keys(next).length ? previous : shared) as HydratedProjection;
}

export function resetWorkbookProjectionCache(companyId?: string) {
  resetProjectionDeltaBase(companyId);
  if (companyId === undefined) lastHydratedProjections.clear();
  else lastHydratedProjections.delete(companyId);
}

export async function reloadWorkbookProjection(eAPI: any, companyId: string) {
  if (typeof eAPI?.dbRead !== 'function') throw Object.assign(new Error('_PROJECTION_READ_FAILED: SQLite projection bridge is unavailable'), { code: '_PROJECTION_READ_FAILED' });
  const result = await readWorkbookProjectionData(eAPI, companyId);
  if (!result?.success || !result.data) {
    throw Object.assign(new Error(result?.error || '_PROJECTION_READ_FAILED: SQLite projection could not be loaded'), {
      code: result?.code || '_PROJECTION_READ_FAILED'
    });
  }
  const previous = lastHydratedProjections.get(companyId);
  // An unchanged delta hands back the very same source object: nothing to hydrate.
  if (previous && previous.source === result.data) return previous.projection;
  const projection = shareUnchangedProjection(previous?.projection, hydrateWorkbookProjection(result.data, companyId));
  lastHydratedProjections.set(companyId, { source: result.data, projection });
  return projection;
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
    details.archivesReconciled,
    details.pulledFinal,
    details.pushed?.synced,
    details.pushed?.conflict,
    details.pushed?.deadLetter
  ];
  return changedCounts.some((count) => Number(count) > 0);
}

/**
 * Requests the post-write sync for a write that needs no projection refresh
 * afterwards. It joins the burst of writes around it (see schedulePostWriteSync).
 */
export function requestReconnect(eAPI: any, companyId: string) {
  schedulePostWriteSync(eAPI, companyId);
}

/*
 * Post-write sync coalescing.
 *
 * Every save used to start (or join) a full reconnect at once: pull, push,
 * final pull, plus one projection reload per save once it finished. An operator
 * entering pattas back to back produced a sync per patta. A write now only
 * schedules the sync; it starts after a short quiet period with no further
 * writes, or at the latest MAX_WAIT after the first write of the burst, so a
 * steady stream of saves still reaches the VPS within a couple of seconds.
 * Whichever reconnect starts first (this timer, the print flow, a manual or
 * background sync) takes over every write scheduled so far: it pushes all of
 * them, and the burst gets exactly one projection refresh afterwards.
 */
export const POST_WRITE_SYNC_QUIET_MS = 400;
export const POST_WRITE_SYNC_MAX_WAIT_MS = 2_000;

type PostWriteRefresh = {
  get: () => WorkbookStore;
  set: SetWorkbook;
  session: NonNullable<ReturnType<typeof captureSessionIdentity>>;
  initialLicenseStatus: WorkbookStore['licenseStatus'];
  preserveBatchDraft: boolean;
};

type PendingWriteSync = {
  eAPI: any;
  firstRequestedAt: number;
  timer: ReturnType<typeof setTimeout>;
  refresh?: PostWriteRefresh;
};

const pendingWriteSyncs = new Map<string, PendingWriteSync>();

function mergePostWriteRefresh(previous: PostWriteRefresh | undefined, next: PostWriteRefresh | undefined) {
  if (!next) return previous;
  // The newest write's session decides; a batch-settings draft anywhere in the
  // burst must survive the single refresh.
  return previous && previous.initialLicenseStatus === next.initialLicenseStatus
    ? { ...next, preserveBatchDraft: next.preserveBatchDraft || previous.preserveBatchDraft }
    : next;
}

export function schedulePostWriteSync(eAPI: any, companyId: string, refresh?: PostWriteRefresh) {
  if (typeof eAPI?.SyncReconnect !== 'function') return;
  const now = Date.now();
  const pending = pendingWriteSyncs.get(companyId);
  if (pending) clearTimeout(pending.timer);
  const firstRequestedAt = pending?.firstRequestedAt ?? now;
  const delay = Math.max(0, Math.min(POST_WRITE_SYNC_QUIET_MS, firstRequestedAt + POST_WRITE_SYNC_MAX_WAIT_MS - now));
  pendingWriteSyncs.set(companyId, {
    eAPI,
    firstRequestedAt,
    refresh: mergePostWriteRefresh(pending?.refresh, refresh),
    timer: setTimeout(() => flushPostWriteSync(companyId), delay)
  });
}

/** Starts the scheduled post-write sync now instead of after the quiet period. */
export function flushPostWriteSync(companyId: string): Promise<any> | undefined {
  const pending = pendingWriteSyncs.get(companyId);
  if (!pending) return undefined;
  const run = runReconnect(pending.eAPI, companyId);
  void run.catch(() => {
    // Offline  writes remain durable in SQLite/outbox; never fall back to legacy storage.
  });
  return run;
}

export function cancelPostWriteSyncs() {
  for (const pending of pendingWriteSyncs.values()) clearTimeout(pending.timer);
  pendingWriteSyncs.clear();
}

function takePendingWriteSync(companyId: string): PendingWriteSync | undefined {
  const pending = pendingWriteSyncs.get(companyId);
  if (!pending) return undefined;
  clearTimeout(pending.timer);
  pendingWriteSyncs.delete(companyId);
  return pending;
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
const waitingReconnects = new Map<string, { run: Promise<any>; options: ReconnectOptions }>();

export type ReconnectOptions = {
  /**
   * Re-inspect CONFLICT/DEAD_LETTER rows with the server now. Without it the
   * main process inspects them only when the failed set changed or its
   * interval elapsed (see electron/sync/failedOperationInspection.cjs).
   */
  inspectFailed?: boolean;
};

export function runReconnect(eAPI: any, companyId: string, options: ReconnectOptions = {}): Promise<any> {
  if (typeof eAPI?.SyncReconnect !== 'function') return Promise.resolve({ success: false, code: '_SYNC_UNAVAILABLE' });
  const waiting = waitingReconnects.get(companyId);
  if (waiting) {
    // A run that has not started yet still reads its options when it starts.
    if (options.inspectFailed) waiting.options.inspectFailed = true;
    return waiting.run;
  }
  const runOptions: ReconnectOptions = { ...options };
  const run = enqueueCompanySync(companyId, async () => {
    if (waitingReconnects.get(companyId)?.run === run) waitingReconnects.delete(companyId);
    // Everything written before this point is pushed by this run, so it takes
    // over the scheduled post-write sync and its single refresh.
    const absorbed = takePendingWriteSync(companyId);
    const result = await (runOptions.inspectFailed
      ? eAPI.SyncReconnect(companyId, { inspectFailed: true })
      : eAPI.SyncReconnect(companyId));
    if (absorbed?.refresh) void applyPostWriteRefresh(eAPI, companyId, absorbed.refresh, result);
    return result;
  });
  waitingReconnects.set(companyId, { run, options: runOptions });
  void run.finally(() => {
    if (waitingReconnects.get(companyId)?.run === run) waitingReconnects.delete(companyId);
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

async function applyPostWriteRefresh(eAPI: any, companyId: string, refresh: PostWriteRefresh, syncResult: any) {
  const { get, set, session, initialLicenseStatus, preserveBatchDraft } = refresh;
  try {
    if (!syncResult?.success || !isCompanySessionCurrent(get, session, companyId, initialLicenseStatus)) return;
    // The write already reloaded the projection; a reconnect that changed
    // nothing needs no second read and redraw.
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
  } catch {
    // Offline  writes remain durable in SQLite/outbox; never fall back to legacy storage.
  }
}

/** Schedules the coalesced post-write sync with a projection refresh for this session. */
export function schedulePostWriteRefresh(
  eAPI: any,
  companyId: string,
  get: () => WorkbookStore,
  set: SetWorkbook,
  preserveBatchDraft = false
) {
  const session = captureSessionIdentity(companyId);
  if (!session) {
    schedulePostWriteSync(eAPI, companyId);
    return;
  }
  schedulePostWriteSync(eAPI, companyId, {
    get, set, session, initialLicenseStatus: get().licenseStatus, preserveBatchDraft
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
  const scheduleReconnect = () => schedulePostWriteSync(eAPI, command.companyId, {
    get,
    set,
    session,
    initialLicenseStatus,
    preserveBatchDraft: command.commandType === 'UpdateBatchSettings'
  });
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
