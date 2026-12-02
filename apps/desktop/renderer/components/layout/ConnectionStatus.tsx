import React, { useEffect, useRef, useState } from 'react';
import { useOnline } from '../../hooks/useOnline';
import { useSyncStore } from '../../store/syncStore';
import { useAuthStore } from '../../store/authStore';
import { useWorkbookStore } from '../../store/workbookStore';
import { isValidCompanyId } from '../../store/helpers/hydration';
import { getElectronApi, resolveElectronRuntimeMode, ElectronRuntimeModeResult } from '../../store/runtimeMode';
import { captureSessionIdentity, isSessionCurrent } from '../../store/sessionGuard';
import { preserveWorkbookProjectionDrafts, reloadWorkbookProjection, runReconnect, runSyncPull, stalePayrollValuation } from '../../store/businessMutations';
import { Wifi, WifiOff, RefreshCw, AlertTriangle } from 'lucide-react';

export const BACKGROUND_CHANGE_POLL_INTERVAL_MS = 2_000;

export function resolveManualSyncCompany(authCompanyId: unknown, licenseCompanyId: unknown): string | undefined {
  if (!isValidCompanyId(licenseCompanyId)) return undefined;
  if (authCompanyId !== null && authCompanyId !== undefined && authCompanyId !== licenseCompanyId) return undefined;
  return licenseCompanyId;
}

export function allowsManualSync(runtime: ElectronRuntimeModeResult): boolean {
  return runtime.success && runtime.mode === 'sync';
}

export function isEditableInputTarget(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const element = target as { tagName?: unknown; isContentEditable?: unknown };
  const tagName = typeof element.tagName === 'string' ? element.tagName.toUpperCase() : '';
  return ['INPUT', 'TEXTAREA', 'SELECT'].includes(tagName) || element.isContentEditable === true;
}

export const TYPING_IDLE_BEFORE_RELOAD_MS = 1_500;

/**
 * A full projection reload reads ~6 MB from SQLite and redraws the workbook;
 * mid-typing it makes keystrokes stutter. While the operator is typing the
 * reload waits (the projection stays dirty) and runs at the next poll after
 * a short pause. Local and server checks still guard every submission.
 */
export function shouldDeferProjectionReload(lastKeyAt: number, now: number): boolean {
  return lastKeyAt > 0 && now - lastKeyAt < TYPING_IDLE_BEFORE_RELOAD_MS;
}

export function shouldRunBackgroundSync(online: boolean, hasCompany: boolean, documentVisible: boolean): boolean {
  return online && hasCompany && documentVisible;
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

export const PATTA_RANGE_CONFLICT_NOTICE = 'Bu pechatdagi patta raqamlari boshqa kompyuterda allaqachon berilgan. '
  + 'Partiya serverda saqlanmadi: chiqqan qog‘ozlarni ishlatmang, sinxronlangandan keyin qayta pechat qiling.';

/** A print the server refused because another PC issued the same patta numbers first. */
export function isPattaRangeConflict(operation: any): boolean {
  const reason = String(operation?.last_error || operation?.error_message || '');
  return operation?.command_type === 'CompletePattaBatch' && reason.includes('PATTA_RANGE_CONFLICT');
}

export function summarizeFailedOutboxOperations(operations: unknown): string[] {
  if (!Array.isArray(operations)) return [];
  return operations.slice(0, 5).map((operation: any) => {
    const command = typeof operation?.command_type === 'string' ? operation.command_type : 'Buyruq';
    if (isPattaRangeConflict(operation)) return `Patta pechati: ${PATTA_RANGE_CONFLICT_NOTICE}`;
    const reason = operation?.last_error || operation?.error_message || operation?.status || 'SYNC_FAILED';
    return `${command}: ${String(reason).replace(/[\r\n]+/g, ' ').slice(0, 180)}`;
  });
}

export function summarizeReconnectFailure(result: any, pendingCount = 0): string | undefined {
  if (result?.success !== true) {
    const message = typeof result?.error === 'string'
      ? result.error
      : typeof result?.error?.message === 'string'
        ? result.error.message
        : result?.code;
    return `Sinxronlash bajarilmadi${message ? `: ${message}` : '.'}`;
  }

  const push = result?.result?.pushed;
  if (!push || typeof push !== 'object') {
    return pendingCount > 0
      ? `${pendingCount} ta navbatdagi buyruq bor, lekin sinxronlash natijasida yuborish holati qaytmadi.`
      : undefined;
  }

  const count = (value: unknown) => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : 0;
  const transientErrors = count(push.transientErrors);
  if (transientErrors) {
    return `VPSga yuborishda vaqtinchalik xato (${transientErrors} ta buyruq): ${push.error || 'tarmoq so‘rovi bajarilmadi'}`;
  }

  const reauth = count(push.operatorReauthRequired);
  if (reauth) return `${reauth} ta buyruq uchun operator seansini qayta tasdiqlash kerak.`;

  const blocked = count(push.blockedCount);
  if (blocked) return `${blocked} ta buyruq oldingi sinxronlanmagan buyruqqa bog‘liq bo‘lgani uchun to‘xtab turibdi.`;

  const attempted = count(push.attempted);
  const accounted = count(push.synced) + count(push.conflict) + count(push.deadLetter) + reauth;
  if (attempted > accounted) {
    return `${attempted - accounted} ta yuborilgan buyruq uchun serverdan natija olinmadi.`;
  }

  if (pendingCount > 0 && attempted === 0) {
    return `${pendingCount} ta buyruq lokal navbatda bor, ammo yuborish uchun outbox’dan olinmadi.`;
  }

  return undefined;
}

export const ConnectionStatus: React.FC<{ style?: React.CSSProperties }> = ({ style }) => {
  const online = useOnline();
  const status = useSyncStore((s) => s.status);
  const errorMessage = useSyncStore((s) => s.errorMessage);
  const pendingChanges = useSyncStore((s) => s.pendingChanges);
  const failedChanges = useSyncStore((s) => s.failedChanges);
  const setPending = useSyncStore((s) => s.setPending);
  const setFailed = useSyncStore((s) => s.setFailed);
  const setStatus = useSyncStore((s) => s.setStatus);
  const isServerConnected = useWorkbookStore((s) => s.isServerConnected);
  const syncing = status === 'syncing';
  const [failedOperationDetails, setFailedOperationDetails] = useState<string[]>([]);
  const authCompanyId = useAuthStore((s) => s.companyId);
  const licenseCompanyId = useWorkbookStore((s) => s.licenseStatus?.companyId);
  const activeCompanyId = resolveManualSyncCompany(authCompanyId, licenseCompanyId);
  const syncContextError = !isValidCompanyId(licenseCompanyId)
    ? 'Sinxronizatsiya bloklandi: faol litsenziya korxonasi aniqlanmadi.'
    : authCompanyId && authCompanyId !== licenseCompanyId
    ? 'Sinxronizatsiya bloklandi: autentifikatsiya va litsenziya korxonalari mos emas.'
    : null;
  const syncInFlight = useRef(false);
  const pullInFlight = useRef(false);
  const projectionDirty = useRef(false);
  const pullContinuationTimer = useRef<number | undefined>(undefined);
  const notifiedPattaConflicts = useRef(new Set<string>());
  const lastKeyAt = useRef(0);
  useEffect(() => {
    const onKey = () => { lastKeyAt.current = Date.now(); };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
  const markDisconnected = () => {
    const state = useWorkbookStore.getState();
    if (!state.isServerConnected && state.payrollValuation.syncStatus !== 'CURRENT') return;
    useWorkbookStore.setState({ isServerConnected: false,
      payrollValuation: stalePayrollValuation(state.payrollValuation) });
  };
  const markPayrollStale = () => {
    const valuation = useWorkbookStore.getState().payrollValuation;
    const stale = stalePayrollValuation(valuation);
    if (stale !== valuation) useWorkbookStore.setState({ payrollValuation: stale });
  };

  const refreshPendingCount = async () => {
    const eAPI = getElectronApi();
    if (!activeCompanyId || typeof eAPI?.OutboxPending !== 'function') {
      setPending(0);
      setFailed(0);
      setFailedOperationDetails([]);
      return;
    }
    try {
      if (typeof eAPI.OutboxDiagnostics === 'function') {
        const result = await eAPI.OutboxDiagnostics(activeCompanyId);
        if (!result?.success) return;
        const diagnostics = result.diagnostics || {};
        setPending(Number(diagnostics.pendingCount || 0) + Number(diagnostics.sendingCount || 0));
        setFailed(Number(diagnostics.conflictCount || 0) + Number(diagnostics.deadLetterCount || 0));
        setFailedOperationDetails([
          ...summarizeFailedOutboxOperations(diagnostics.failedOperations),
          ...summarizeFailedOutboxOperations(diagnostics.pendingErrors)
        ].slice(0, 5));
        // Paper with these numbers is already printed: tell the operator once.
        for (const operation of Array.isArray(diagnostics.failedOperations) ? diagnostics.failedOperations : []) {
          const key = String(operation?.operation_id || '');
          if (!key || !isPattaRangeConflict(operation) || notifiedPattaConflicts.current.has(key)) continue;
          notifiedPattaConflicts.current.add(key);
          useWorkbookStore.getState().addNotification('error', 'Patta raqamlari band', PATTA_RANGE_CONFLICT_NOTICE);
        }
        return;
      }
      const result = await eAPI.OutboxPending({ companyId: activeCompanyId, limit: 1000 });
      if (result?.success) setPending(Array.isArray(result.pending) ? result.pending.length : 0);
    } catch {
      // Keep the last known local outbox count if the IPC read is temporarily unavailable.
    }
  };

  const synchronize = async (manual: boolean) => {
    if (!online || !isValidCompanyId(activeCompanyId) || syncInFlight.current || manual && syncing) return;
    syncInFlight.current = true;
    const initialLicenseStatus = useWorkbookStore.getState().licenseStatus;
    const initialPeriodId = useWorkbookStore.getState().currentPeriod.id;
    const session = captureSessionIdentity(activeCompanyId);
    const isCurrent = () => useWorkbookStore.getState().licenseStatus === initialLicenseStatus
      && useWorkbookStore.getState().currentPeriod.id === initialPeriodId
      && isSessionCurrent(session, useWorkbookStore.getState().licenseStatus?.companyId || useAuthStore.getState().companyId)
      && useWorkbookStore.getState().licenseStatus?.companyId === activeCompanyId
      && (!useAuthStore.getState().companyId || useAuthStore.getState().companyId === activeCompanyId);
    try {
      const eAPI = getElectronApi();
      const runtime = await resolveElectronRuntimeMode(eAPI);
      if (!allowsManualSync(runtime) || !isCurrent() || typeof eAPI?.SyncReconnect !== 'function') return;
      if (manual) setStatus('syncing');
       const result = await runReconnect(eAPI, activeCompanyId);
        if (!isCurrent()) return;
        if (result?.success) {
          try {
            if (!reconnectRequiresProjectionReload(result)) {
              if (result.result?.proofChanged && typeof eAPI.PayrollRead === 'function') {
                const payroll = await eAPI.PayrollRead(activeCompanyId, initialPeriodId);
                if (!isCurrent()) return;
                if (payroll?.success && payroll.companyId === activeCompanyId && payroll.periodId === initialPeriodId
                  && payroll.payrollValuation?.period?.periodId === initialPeriodId)
                  useWorkbookStore.setState({ payrollValuation: payroll.payrollValuation });
                else markDisconnected();
              }
              if (!useWorkbookStore.getState().isServerConnected) {
                useWorkbookStore.setState({ isServerConnected: true });
              }
            } else if (shouldDeferProjectionReload(lastKeyAt.current, Date.now())) {
              // The operator is typing: the next pull poll reloads after a pause.
              projectionDirty.current = true;
            } else {
              const refreshed = await reloadWorkbookProjection(eAPI, activeCompanyId);
              if (!isCurrent()) return;
              const safeProjection = preserveWorkbookProjectionDrafts(
                refreshed,
                useWorkbookStore.getState(),
                isEditableInputTarget(document.activeElement)
              );
              const { companyId: _projectionCompanyId, ...workbookProjection } = safeProjection;
              useWorkbookStore.setState({ ...workbookProjection, isServerConnected: true });
              projectionDirty.current = false;
            }
          } catch {
             if (isCurrent()) markDisconnected();
          }
       } else {
          markDisconnected();
       }
       await refreshPendingCount();
      const failures = useSyncStore.getState().failedChanges;
      const pending = useSyncStore.getState().pendingChanges;
      const reconnectFailure = summarizeReconnectFailure(result, pending);
      const error = failures > 0
        ? `${failures} ta outbox buyrug'i serverda rad etilgan yoki conflict bo'lgan.`
        : reconnectFailure;
      setStatus(result?.success && failures === 0 && !reconnectFailure ? 'synced' : 'error', error);
    } catch (error) {
       if (isCurrent()) markDisconnected();
      setStatus('error', error instanceof Error ? error.message : 'VPS sync failed');
    } finally {
      syncInFlight.current = false;
    }
  };

  const pullRemoteChanges = async () => {
    if (!online || !isValidCompanyId(activeCompanyId) || syncInFlight.current || pullInFlight.current) return;
    pullInFlight.current = true;
    const initialLicenseStatus = useWorkbookStore.getState().licenseStatus;
    const initialPeriodId = useWorkbookStore.getState().currentPeriod.id;
    const session = captureSessionIdentity(activeCompanyId);
    const isCurrent = () => useWorkbookStore.getState().licenseStatus === initialLicenseStatus
      && useWorkbookStore.getState().currentPeriod.id === initialPeriodId
      && isSessionCurrent(session, useWorkbookStore.getState().licenseStatus?.companyId || useAuthStore.getState().companyId)
      && useWorkbookStore.getState().licenseStatus?.companyId === activeCompanyId
      && (!useAuthStore.getState().companyId || useAuthStore.getState().companyId === activeCompanyId);
    try {
      const eAPI = getElectronApi();
      const runtime = await resolveElectronRuntimeMode(eAPI);
      if (!allowsManualSync(runtime) || !isCurrent() || typeof eAPI?.SyncPull !== 'function') return;

      const response = await runSyncPull(eAPI, activeCompanyId);
      if (!isCurrent()) return;
      if (response?.success !== true || response.result?.success !== true) {
        markDisconnected();
        return;
      }

      const result = response.result;
      const pulledCount = Number(result.pulledCount ?? result.applied?.appliedCount ?? 0);
      const nextPattaNumber = Number(result.nextPattaNumber ?? result.pull?.nextPattaNumber);
      if (pulledCount > 0
        || (Number.isSafeInteger(nextPattaNumber) && nextPattaNumber !== useWorkbookStore.getState().nextPattaNumber)) {
        projectionDirty.current = true;
      }
      if (result.hasMore === true) {
        markPayrollStale();
        if (!useWorkbookStore.getState().isServerConnected) {
          useWorkbookStore.setState({ isServerConnected: true });
        }
        if (pullContinuationTimer.current === undefined) {
          pullContinuationTimer.current = window.setTimeout(() => {
            pullContinuationTimer.current = undefined;
            void pullRemoteChanges();
          }, 150);
        }
        return;
      }
      if (!projectionDirty.current) {
        if (result.proofChanged && typeof eAPI.PayrollRead === 'function') {
          const payroll = await eAPI.PayrollRead(activeCompanyId, initialPeriodId);
          if (!isCurrent()) return;
          if (payroll?.success && payroll.companyId === activeCompanyId && payroll.periodId === initialPeriodId
            && payroll.payrollValuation?.period?.periodId === initialPeriodId)
            useWorkbookStore.setState({ payrollValuation: payroll.payrollValuation });
          else markDisconnected();
        }
        if (!useWorkbookStore.getState().isServerConnected) {
          useWorkbookStore.setState({ isServerConnected: true });
        }
        return;
      }
      if (shouldDeferProjectionReload(lastKeyAt.current, Date.now())) {
        if (!useWorkbookStore.getState().isServerConnected) useWorkbookStore.setState({ isServerConnected: true });
        return;
      }

      const refreshed = await reloadWorkbookProjection(eAPI, activeCompanyId);
      if (!isCurrent()) return;
      const safeProjection = preserveWorkbookProjectionDrafts(
        refreshed,
        useWorkbookStore.getState(),
        isEditableInputTarget(document.activeElement)
      );
      const { companyId: _projectionCompanyId, ...workbookProjection } = safeProjection;
      useWorkbookStore.setState({ ...workbookProjection, isServerConnected: true });
      projectionDirty.current = false;
    } catch {
      if (isCurrent()) markDisconnected();
    } finally {
      pullInFlight.current = false;
    }
  };

  const handleManualSync = () => synchronize(true);

  useEffect(() => { if (!online && activeCompanyId) markDisconnected(); }, [online, activeCompanyId]);

  useEffect(() => {
    void refreshPendingCount();
    const interval = setInterval(() => void refreshPendingCount(), 3000);
    return () => clearInterval(interval);
  }, [activeCompanyId]);

  // Writes request reconnect after committing. Only retry outstanding local work here;
  // input focus/blur and scrolling are not evidence of a business mutation.
  useEffect(() => {
    const syncWhileVisible = () => {
      if (!shouldRunBackgroundSync(online, Boolean(activeCompanyId), document.visibilityState === 'visible')) return;
      const { pendingChanges, failedChanges } = useSyncStore.getState();
      // Failed rows can still need receipt recovery or queued cancellation delivery.
      if (pendingChanges === 0 && failedChanges === 0) return;
      void synchronize(false);
    };
    const timer = setInterval(syncWhileVisible, 15_000);
    return () => {
      clearInterval(timer);
    };
  }, [activeCompanyId, online]);

  // Pull-only polling keeps other PCs' committed changes visible within two
  // seconds without dispatching local outbox work on every poll.
  useEffect(() => {
    projectionDirty.current = false;
    const pullWhileVisible = () => {
      if (!shouldRunBackgroundSync(online, Boolean(activeCompanyId), document.visibilityState === 'visible')) return;
      void pullRemoteChanges();
    };
    const timer = setInterval(pullWhileVisible, BACKGROUND_CHANGE_POLL_INTERVAL_MS);
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') pullWhileVisible();
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    pullWhileVisible();
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (pullContinuationTimer.current !== undefined) {
        window.clearTimeout(pullContinuationTimer.current);
        pullContinuationTimer.current = undefined;
      }
    };
  }, [activeCompanyId, online]);

  const hasSyncFailures = failedChanges > 0;
  const hasSyncError = hasSyncFailures || status === 'error';
  const hasPendingChanges = pendingChanges > 0;
  const statusColor = !online || hasSyncError
    ? '#fca5a5'
    : hasPendingChanges || !isServerConnected
      ? '#fde047'
      : '#6ee7b7';
  const statusBackground = !online || hasSyncError
    ? 'rgba(239, 68, 68, 0.15)'
    : hasPendingChanges || !isServerConnected
      ? 'rgba(245, 158, 11, 0.15)'
      : 'rgba(16, 185, 129, 0.15)';
  const statusBorder = !online || hasSyncError
    ? 'rgba(239, 68, 68, 0.35)'
    : hasPendingChanges || !isServerConnected
      ? 'rgba(251, 191, 36, 0.35)'
      : 'rgba(52, 211, 153, 0.35)';
  const statusTitle = syncContextError || (!online
    ? 'Tarmoq uzilgan: o‘zgarishlar lokal navbatda saqlanadi.'
    : hasSyncFailures
      ? `${failedChanges} ta buyruq conflict yoki rad javobi olgan.${failedOperationDetails.length ? `\n${failedOperationDetails.join('\n')}` : ' Outbox tafsilotlarini tekshiring.'}`
      : status === 'error'
        ? `${errorMessage || 'Sinxronlash xatosi aniqlandi.'}${failedOperationDetails.length ? `\n${failedOperationDetails.join('\n')}` : ''}`
        : hasPendingChanges
          ? `${pendingChanges} ta o‘zgarish VPSga yuborish navbatida. Qayta sinxronlash uchun bosing.${failedOperationDetails.length ? `\n${failedOperationDetails.join('\n')}` : ''}`
          : isServerConnected
            ? 'Oxirgi tekshiruvda VPS bilan sync xatosiz yakunlandi.'
            : 'Internet bor, lekin VPS bilan sync hali tasdiqlanmagan. Qayta sinxronlash uchun bosing.');

  return (
    <div
      onClick={handleManualSync}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        padding: '4px 10px',
        borderRadius: 'var(--radius-full)',
        fontSize: '14.5px',
        fontWeight: 600,
         backgroundColor: statusBackground,
         color: statusColor,
         border: `1px solid ${statusBorder}`,
        backdropFilter: 'blur(8px)',
        transition: 'all 0.2s',
        userSelect: 'none',
        cursor: online && activeCompanyId ? 'pointer' : 'default',
        ...style
      }}
       title={syncing ? 'VPS bilan sinxronlanmoqda…' : statusTitle}
    >
      {syncing
        ? <RefreshCw size={13} className="spin-animation" color={statusColor} />
        : !online
          ? <WifiOff size={13} color={statusColor} />
          : hasSyncError
            ? <AlertTriangle size={13} color={statusColor} />
            : <Wifi size={13} color={statusColor} />}
      <span>{syncing ? 'Sinxron...' : !online ? 'Oflayn' : hasSyncError ? 'Sync xatosi' : hasPendingChanges ? 'Navbatda' : isServerConnected ? 'Sinxron' : 'VPS?'}</span>
      {pendingChanges > 0 && (
        <span style={{ marginLeft: '2px', background: '#d97706', color: '#fff', borderRadius: '10px', padding: '1px 5px', fontSize: '13px', fontWeight: 700 }}>
          {pendingChanges}
        </span>
      )}
      {failedChanges > 0 && (
        <span style={{ marginLeft: '2px', background: '#dc2626', color: '#fff', borderRadius: '10px', padding: '1px 5px', fontSize: '13px', fontWeight: 700 }}>
          !{failedChanges}
        </span>
      )}
    </div>
  );
};
