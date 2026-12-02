import { create } from 'zustand';
import { PattaBatchSlice, WorkbookStore } from './types';
import { createUiSlice } from './slices/createUiSlice';
import { createLicenseSlice } from './slices/createLicenseSlice';
import { createWorkerSlice } from './slices/createWorkerSlice';
import { createPeriodSlice } from './slices/createPeriodSlice';
import { createModelSlice } from './slices/createModelSlice';
import { createPattaBatchSlice } from './slices/createPattaBatchSlice';
import { createPattaSequenceSlice } from './slices/createPattaSequenceSlice';
import { createTicketSlice } from './slices/createTicketSlice';
import { createPersistenceSlice } from './slices/createPersistenceSlice';
import { getElectronApi, resolveElectronRuntimeMode } from './runtimeMode';
import { cancelDebouncedSave, triggerDebouncedSave } from './helpers/debounceSave';
import { DEFAULT_BATCH_SIZES } from '../constants/batchConstants';
import { buildBatchSettingsPayload, buildBatchPrintMutation, buildPartySummary } from './pattaBatch';
import { createWorkbookCommand, localCommitSyncNotice, reloadWorkbookProjection, runReconnect, submitWorkbookCommand } from './businessMutations';
import { normalizePattaSizeCounts } from '../domain/pattaQuantity';

const PRINT_SYNC_WAIT_MS = 4000;
import { formatDateIso } from '../utils/formatters';

export const useWorkbookStore = create<WorkbookStore>((...args) => {
  const [set, get] = args;
  const slices = {
    ...createUiSlice(...args),
    ...createLicenseSlice(...args),
    ...createWorkerSlice(...args),
    ...createPeriodSlice(...args),
    ...createModelSlice(...args),
    ...createPattaBatchSlice(...args),
    ...createPattaSequenceSlice(...args),
    ...createTicketSlice(...args),
    ...createPersistenceSlice(...args)
  } as Omit<WorkbookStore, 'batchPrintCompleted'> & Pick<PattaBatchSlice, 'batchPrintCompleted'>;

  const getContext = async () => {
    const state = get();
    const runtime = await resolveElectronRuntimeMode(getElectronApi());
    if (runtime.mode === 'legacy') return null;
    if (!runtime.success) {
      state.addNotification('error', runtime.code || '_RUNTIME_NOT_READY', runtime.error || ' runtime readiness failed.');
      return { companyId: '', licenseStatus: state.licenseStatus, success: false as const };
    }
    const companyId = state.licenseStatus?.companyId;
    if (!companyId) {
      state.addNotification('error', '_RUNTIME_NOT_READY', 'A company binding is required for  party and batch changes.');
      return { companyId: '', licenseStatus: state.licenseStatus, success: false as const };
    }
    return { companyId, licenseStatus: state.licenseStatus, success: true as const };
  };

  const submit = async (context: { companyId: string; licenseStatus: WorkbookStore['licenseStatus']; success: true }, commandType: any, entityId: string, payload: Record<string, any>) => {
    const result = await submitWorkbookCommand(
      createWorkbookCommand(commandType, context.companyId, entityId, payload),
      get,
      set
    );
    if (!result.success) slices.addNotification('error', result.code || '_COMMAND_REJECTED', result.error || ' party or batch command was rejected.');
    return result.success;
  };

  const batchTimerKey = (companyId: string) => `_batch_settings_${companyId}`;
  const scheduleBatchSettings = (context: { companyId: string; licenseStatus: WorkbookStore['licenseStatus']; success: true }) => {
    triggerDebouncedSave(() => {
      const current = get();
      if (current.licenseStatus !== context.licenseStatus) return;
      const command = createWorkbookCommand(
        'UpdateBatchSettings',
        context.companyId,
        context.companyId,
        buildBatchSettingsPayload(current)
      );
      void submitWorkbookCommand(command, get, set).then((result) => {
        if (!result.success && get().licenseStatus === context.licenseStatus) {
          get().addNotification('error', result.code || '_BATCH_SETTINGS_FAILED', result.error || 'Batch settings were not saved.');
        }
      }).catch((error) => {
        if (get().licenseStatus === context.licenseStatus) get().addNotification('error', '_BATCH_SETTINGS_FAILED', error instanceof Error ? error.message : 'Batch settings were not saved.');
      });
    }, 1200, batchTimerKey(context.companyId), () => get().licenseStatus === context.licenseStatus);
  };

  return {
    ...slices,
    addCustomSize: async (modelId: string, sizeName?: string) => {
      if (sizeName === undefined) return slices.addCustomSize(modelId);
      const context = await getContext();
      if (!context) return slices.addCustomSize(modelId, sizeName);
      if (!context.success) return;
      const clean = sizeName.trim().toUpperCase();
      const config = get().pattaBatchConfigs[modelId];
      const current = config?.sizeNames ?? [...new Set([...(get().availableSizes || DEFAULT_BATCH_SIZES), ...Object.keys(config?.sizes || {})])];
      if (!clean) return;
      if (current.some((size) => size.toLowerCase() === clean.toLowerCase())) {
        get().addNotification('warning', 'Mavjud razmer', `«${clean}» razmeri allaqachon mavjud.`);
        return;
      }
      set({ pattaBatchConfigs: { ...get().pattaBatchConfigs, [modelId]: { ...config, partyNumber: config?.partyNumber || '', totalIshSoni: config?.totalIshSoni || '', sizes: config?.sizes || {}, sizeNames: [...current, clean] } } });
      scheduleBatchSettings(context);
    },
    deleteCustomSize: async (modelId: string, sizeName?: string) => {
      if (sizeName === undefined) return slices.deleteCustomSize(modelId);
      const context = await getContext();
      if (!context) return slices.deleteCustomSize(modelId, sizeName);
      if (!context.success) return;
      const clean = sizeName.trim().toUpperCase();
      const config = get().pattaBatchConfigs[modelId];
      if (Number(config?.sizes?.[sizeName] || 0) > 0) { get().addNotification('warning', 'Razmerda son bor', 'Avval ushbu razmerdagi pattalar sonini nolga tushiring.'); return; }
      const names = config?.sizeNames ?? [...new Set([...(get().availableSizes || DEFAULT_BATCH_SIZES), ...Object.keys(config?.sizes || {})])];
      const sizes = Object.fromEntries(Object.entries(config?.sizes || {}).filter(([size]) => size.toUpperCase() !== clean));
      const pattaBatchConfigs = { ...get().pattaBatchConfigs, [modelId]: { ...config, partyNumber: config?.partyNumber || '', totalIshSoni: config?.totalIshSoni || '', sizes, sizeNames: names.filter((size) => size.toUpperCase() !== clean) } };
      set({ pattaBatchConfigs });
      scheduleBatchSettings(context);
    },
    incrementPartyNumber: async (modelId: string, printedPartyStr: string) => {
      const context = await getContext();
      if (!context) return slices.incrementPartyNumber(modelId, printedPartyStr);
      if (!context.success) return;
      const state = get();
      const nextPartyNumber = (Number.parseInt(printedPartyStr, 10) || 1) + 1;
      const configs: Record<string, any> = {};
      for (const model of state.models) {
        const current = state.pattaBatchConfigs[model.id];
        const target = model.id === modelId;
        const sizes: Record<string, string> = {};
        const ownedNames = current?.sizeNames ?? [...new Set([...(state.availableSizes || DEFAULT_BATCH_SIZES), ...Object.keys(current?.sizes || {})])];
        for (const size of ownedNames) sizes[size] = target ? '' : current?.sizes?.[size] || '';
        configs[model.id] = {
          partyNumber: target ? '' : (current?.isCustomParty ? current.partyNumber : ''),
          isCustomParty: target ? false : Boolean(current?.isCustomParty),
          totalIshSoni: target ? '' : current?.totalIshSoni || '',
          color: target ? '' : (current?.color || ''),
          sizes,
          sizeNames: current?.sizeNames,
          scaleType: current?.scaleType,
          isConfigured: current?.isConfigured,
          customSizes: current?.customSizes
        };
      }
      set({ nextPartyNumber, pattaBatchConfigs: configs });
      scheduleBatchSettings(context);
    },
    updatePattaBatchConfig: async (modelId: string, updates: any) => {
      const current = get();
      if (!current.models.some((model) => model.id === modelId)) {
        current.addNotification('error', 'MODEL_NOT_FOUND', `Model "${modelId}" was not found.`);
        return;
      }
      const existing = current.pattaBatchConfigs[modelId] || {
        partyNumber: '',
        isCustomParty: false,
        totalIshSoni: '',
        color: '',
        sizes: {}
      };
      // Apply each keystroke synchronously. Runtime readiness is asynchronous;
      // waiting for it before updating the controlled input lets older values win.
      set({
        pattaBatchConfigs: {
          ...current.pattaBatchConfigs,
          [modelId]: { ...existing, ...updates }
        }
      });
      const context = await getContext();
      if (!context) return slices.updatePattaBatchConfig(modelId, updates);
      if (!context.success) return;
      if (get().licenseStatus !== context.licenseStatus) return;
      scheduleBatchSettings(context);
    },
    updatePattaBatchSize: async (modelId: string, size: string, count: string) => {
      const sizeKey = size.trim().toUpperCase();
      // Keep the controlled input responsive while the sync context is being
      // resolved. Multiple keystrokes can otherwise complete out of order and
      // overwrite newer values with an older snapshot.
      const immediateState = get();
      const immediateModel = immediateState.models.find((item) => item.id === modelId);
      if (immediateModel) {
        const current = immediateState.pattaBatchConfigs[modelId] || { partyNumber: '', totalIshSoni: '', color: '', sizes: {} };
        set({
          pattaBatchConfigs: {
            ...immediateState.pattaBatchConfigs,
            [modelId]: { ...current, sizes: { ...(current.sizes || {}), [sizeKey]: count } }
          }
        });
      }
      const context = await getContext();
      if (!context) return slices.updatePattaBatchSize(modelId, sizeKey, count);
      if (!context.success) return;
      scheduleBatchSettings(context);
    },
    addPrintedPartyRecord: async (item: Parameters<WorkbookStore['addPrintedPartyRecord']>[0]) => {
      const context = await getContext();
      if (!context) return slices.addPrintedPartyRecord(item);
      if (!context.success) return;
      const state = get();
      const party = buildPartySummary(state, item);
      const existing = state.printedPartyHistory.some((row) => row.id === party.id);
      const commandType = existing ? 'UpdateParty' : 'CreateParty';
      const payload = {
        partyRecordId: party.id,
        partyNumber: party.partyNumber,
        physicalPartyNumber: party.partyNumber,
        modelId: party.modelId,
        modelName: party.modelName,
        color: party.color,
        pattaCount: party.pattaCount,
        cumulativePattaCount: party.cumulativePattaCount,
        ishSoniPerPatta: party.ishSoniPerPatta || 0,
        totalIshSoni: party.totalIshSoni || party.ishSoni,
        ishSoni: party.ishSoni,
        cumulativeIshSoni: party.cumulativeIshSoni,
        sizes: {},
        printedAt: party.printedAt
      };
      const success = await submit(context, commandType, party.id, payload);
      if (success) get().addNotification('info', 'Sinxronlash navbatda', localCommitSyncNotice(`Partiya ${party.partyNumber} saqlandi.`));
    },
    batchPrintCompleted: async (printedItems: Parameters<WorkbookStore['batchPrintCompleted']>[0]) => {
      const context = await getContext();
      if (!context) {
        // The legacy-only path uses this builder solely for its local sequence;
        // it never sends a CAS revision or a canonical print command.
        const mutation = buildBatchPrintMutation({ ...get(), batchSettingsPrintRevision: get().batchSettingsServerRevision }, printedItems);
        await slices.batchPrintCompleted(printedItems);
        set({ nextPattaNumber: mutation.nextPattaNumber });
        return true;
      }
      if (!context.success) return false;
      cancelDebouncedSave(batchTimerKey(context.companyId));
      try {
        let state = get();
        if (!Number.isSafeInteger(state.batchSettingsPrintRevision) || state.batchSettingsPrintRevision === null || state.batchSettingsPrintRevision < 0) {
          // Recover only the missing CAS authority from the canonical SQLite
          // projection. Keep the user's current batch draft untouched; a read
          // must never replace in-progress inputs with persisted settings.
          const projection = await reloadWorkbookProjection(getElectronApi(), context.companyId);
          const printRevision = projection.batchSettingsPrintRevision;
          const serverRevision = projection.batchSettingsServerRevision;
          if (!Number.isSafeInteger(printRevision) || printRevision === null || printRevision < 0
            || !Number.isSafeInteger(serverRevision) || serverRevision === null || serverRevision < 0) {
            throw new Error('REVISION_CONFLICT: canonical batch settings revision is unavailable');
          }
          set({ batchSettingsPrintRevision: printRevision, batchSettingsServerRevision: serverRevision });
          state = get();
        }
        const mutation = buildBatchPrintMutation(state, printedItems);
        const parties = mutation.parties.map((party) => {
          const normalizedSizes = normalizePattaSizeCounts(party.sizes);
          if (normalizedSizes.pattaCount !== party.pattaCount) {
            throw new Error('INVALID_PATTA_SIZE_TOTAL');
          }
          return { ...party, sizes: normalizedSizes.sizes };
        });
        const success = await submit(context, 'CompletePattaBatch', mutation.batchId, {
          batchId: mutation.batchId,
          batchSettingsBaseRevision: mutation.batchSettingsBaseRevision,
          parties,
          availableSizes: mutation.settings.availableSizes,
          configs: mutation.settings.configs
        });
        if (success) {
          set({ nextPartyNumber: mutation.nextPartyNumber, nextPattaNumber: mutation.nextPattaNumber, deletedPartyIds: mutation.deletedPartyIds });
          get().addNotification('info', 'Sinxronlash navbatda', localCommitSyncNotice(`${mutation.parties.length} ta partiya saqlandi.`));
        }
        return success;
      } catch (error) {
        get().addNotification('error', '_BATCH_INVALID', error instanceof Error ? error.message : 'Patta batch was invalid.');
        return false;
      }
    },
    refreshPattaIssuance: async () => {
      // Before numbers are shown for printing, send queued work and pull other
      // devices' issuances so two PCs do not preview the same patta numbers.
      // Offline printing still works; the server then refuses a collision.
      const context = await getContext();
      if (!context?.success) return;
      const eAPI = getElectronApi();
      // Wait a few seconds at most: a slow VPS or a long queue must not freeze
      // the Print button. The server still refuses any number taken meanwhile.
      try {
        await Promise.race([
          runReconnect(eAPI, context.companyId),
          new Promise((resolve) => setTimeout(resolve, PRINT_SYNC_WAIT_MS))
        ]);
      } catch { /* offline: local authority */ }
      try {
        const projection = await reloadWorkbookProjection(eAPI, context.companyId);
        if (get().licenseStatus?.companyId !== context.companyId) return;
        set({
          nextPattaNumber: projection.nextPattaNumber,
          nextPartyNumber: projection.nextPartyNumber,
          reusablePattaRanges: projection.reusablePattaRanges,
          printedPartyHistory: projection.printedPartyHistory,
          submittedTickets: projection.submittedTickets,
          // The pull may carry another PC's batch-settings change; the print
          // must use the revision SQLite now holds or it fails REVISION_CONFLICT.
          batchSettingsServerRevision: projection.batchSettingsServerRevision,
          batchSettingsPrintRevision: projection.batchSettingsPrintRevision
        });
      } catch { /* keep the current projection */ }
    },
    deletePrintedPartyRecord: async (id: string) => {
      const context = await getContext();
      if (!context) return slices.deletePrintedPartyRecord(id);
      if (!context.success) return;
      const success = await submit(context, 'ArchivePartyHistory', context.companyId, { partyRecordIds: [id] });
      if (success) get().addNotification('info', "Partiya arxivlandi", 'Partiya tarixdan yashirildi; kanonik yozuv saqlanib qoldi.');
    },
    clearPrintedPartyHistory: async () => {
      const context = await getContext();
      if (!context) return slices.clearPrintedPartyHistory();
      if (!context.success) return;
      const ids = get().printedPartyHistory.map((party) => party.id);
      if (!ids.length) return;
      const confirmed = await get().confirmAction({
        title: "Chop etish tarixini arxivlash",
        message: 'Barcha ko‘rinadigan partiya yozuvlarini arxivlab yashirmoqchimisiz? Kanonik ma’lumotlar saqlanadi.',
        confirmText: 'Ha, arxivlansin',
        isDanger: true
      });
      if (!confirmed) return;
      const success = await submit(context, 'ArchivePartyHistory', context.companyId, { partyRecordIds: ids });
      if (success) get().addNotification('info', 'Sinxronlash navbatda', localCommitSyncNotice('Partiya tarixi arxivlash uchun belgilandi.'));
    },
    confirmPartyActualQuantities: async (partyRecordId: string) => {
      const context = await getContext();
      if (!context) return slices.confirmPartyActualQuantities(partyRecordId);
      if (!context.success) return;
      const state = get();
      const party = state.printedPartyHistory.find((row) => row.id === partyRecordId);
      if (!party) {
        get().addNotification('error', 'PARTY_NOT_FOUND', `Party "${partyRecordId}" was not found.`);
        return;
      }
      const related = state.submittedTickets.filter((ticket) => ticket.modelId === party.modelId && String(ticket.partyNumber) === String(party.partyNumber));
      if (!related.length) {
        get().addNotification('warning', "Pattalar yo'q", 'Ushbu partiya uchun hali birorta ham patta kiritilmagan.');
        return;
      }
      const total = related.reduce((sum, ticket) => sum + Number(ticket.qty || 0), 0);
      const perPatta = party.pattaCount > 0 ? Math.round(total / party.pattaCount) : total;
      const success = await submit(context, 'UpdateParty', party.id, {
        partyRecordId: party.id,
        partyNumber: party.partyNumber,
        physicalPartyNumber: party.partyNumber,
        modelId: party.modelId,
        modelName: party.modelName,
        color: party.color,
        pattaCount: party.pattaCount,
        cumulativePattaCount: party.cumulativePattaCount,
        ishSoniPerPatta: perPatta,
        totalIshSoni: total,
        ishSoni: total,
        cumulativeIshSoni: party.cumulativeIshSoni,
        sizes: party.sizes || {},
        printedAt: party.printedAt
      });
      if (success) get().addNotification('info', 'Sinxronlash navbatda', localCommitSyncNotice(`Partiya ${party.partyNumber} ish soni yangilandi.`));
    },
    completePartySeries: async () => {
      const context = await getContext();
      if (!context) {
        await slices.completePartySeries();
        set({ nextPattaNumber: 1 });
        return;
      }
      if (!context.success) return;
      const periodId = get().periods.find((period) => !period.isClosed)?.id;
      if (!periodId) {
        get().addNotification('error', 'PERIOD_NOT_FOUND', 'Ochiq davr topilmadi; partiya seriyasini yakunlab bo‘lmadi.');
        return;
      }
      const success = await submit(context, 'CompletePartySeries', periodId, { periodId, endDate: formatDateIso() });
      if (success) {
        set({ nextPattaNumber: 1 });
        get().addNotification('info', 'Sinxronlash navbatda', localCommitSyncNotice('Faol partiya va pattalar yakunlandi.'));
      }
    }
  } as WorkbookStore;
});

// Re-export constants and types for complete backward compatibility
export { DEFAULT_BATCH_SIZES } from '../constants/batchConstants';
export type { WorkbookStore, ActiveCellInfo, ModalState } from './types';
export default useWorkbookStore;
