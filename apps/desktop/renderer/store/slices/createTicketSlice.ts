import { StateCreator } from 'zustand';
import { WorkbookStore, TicketSlice } from '../types';
import { TicketFormState, SubmittedTicketRecord } from '../../types/workbook';
import { validateTicketForSubmission } from '../../domain/ticketValidation';
import { cancelDebouncedSave, triggerDebouncedSave } from '../helpers/debounceSave';
import { formatDateIso, formatTicketTimestamp } from '../../utils/formatters';
import { getElectronApi, resolveElectronRuntimeMode } from '../runtimeMode';
import { useAuthStore } from '../authStore';
import { captureSessionIdentity, isSessionCurrent } from '../sessionGuard';
import { createWorkbookCommand, localCommitSyncNotice, reloadWorkbookProjection, schedulePostWriteSync, submitWorkbookCommand } from '../businessMutations';
import { isTicketDateWithinPeriod } from '../../domain/ticketPeriodScope';
import { appendAuditLog } from '../../features/journal/auditLog';

type MutationResult = {
  success: false;
  code: '_COMMAND_UNSUPPORTED' | '_COMMAND_REQUIRED' | string;
  error: string;
};

function makeMutationResult(code: MutationResult['code'], error: string): MutationResult {
  return { success: false, code, error };
}

function createCanonicalUuid(): string {
  const randomUUID = (globalThis.crypto as Crypto & { randomUUID?: () => string } | undefined)?.randomUUID;
  if (typeof randomUUID !== 'function') {
    throw new Error('_COMMAND_REQUIRED: UUID generation is unavailable');
  }
  return randomUUID.call(globalThis.crypto);
}

function notifyMutation(state: Pick<WorkbookStore, 'addNotification'>, result: MutationResult) {
  state.addNotification('error', result.code, result.error);
}

function scheduleTicketFormPersistence(
  get: () => WorkbookStore,
  initialLicenseStatus: WorkbookStore['licenseStatus'],
  modelId: string,
  forms: Record<string, TicketFormState>
) {
  const companyId = initialLicenseStatus?.companyId;
  if (!companyId) return;
  triggerDebouncedSave(() => {
    void (async () => {
      if (get().licenseStatus !== initialLicenseStatus) return;
      const eAPI = getElectronApi();
      const runtime = await resolveElectronRuntimeMode(eAPI);
      if (get().licenseStatus !== initialLicenseStatus) return;
      if (runtime.mode === 'sync') {
        if (!runtime.success || typeof eAPI?.TicketDraftSave !== 'function') {
          get().addNotification('error', runtime.code || '_TICKET_DRAFT_UNAVAILABLE', runtime.error || ' ticket draft storage is unavailable.');
          return;
        }
        const result = await eAPI.TicketDraftSave({ companyId, modelId, form: forms[modelId] });
        if (!result?.success) get().addNotification('error', result?.code || '_TICKET_DRAFT_SAVE_FAILED', result?.error || 'Ticket draft could not be saved to SQLite.');
        return;
      }
      await get().saveToDisk({ ticketForms: forms, companyId });
    })().catch((error) => {
      if (get().licenseStatus !== initialLicenseStatus) return;
      get().addNotification('error', 'TICKET_DRAFT_SAVE_FAILED', error instanceof Error ? error.message : 'Ticket draft could not be saved.');
    });
  }, 1200, `ticket_form:${companyId}:${modelId}`, () => get().licenseStatus === initialLicenseStatus);
}

export const createTicketSlice: StateCreator<WorkbookStore, [], [], TicketSlice> = (set, get) => {
  // One submission per model at a time. The form stays on screen until the
  // command commits and the projection reloads (seconds on a large company);
  // a correction typed in that window must not become a second ticket for the
  // same patta, so a different payload is refused instead of submitted.
  const inFlightSubmissions = new Map<string, { fingerprint: string; submission: Promise<boolean> }>();
  const setSubmitting = (modelId: string, submitting: boolean) => {
    const current = get().submittingTicketModelIds || {};
    if (Boolean(current[modelId]) === submitting) return;
    const next = { ...current };
    if (submitting) next[modelId] = true;
    else delete next[modelId];
    set({ submittingTicketModelIds: next });
  };

  return ({
  ticketForms: {},
  submittedTickets: [],
  submittingTicketModelIds: {},

  updateTicketField: (modelId: string, field: keyof TicketFormState, value: any) => {
    const state = get();
    const initialLicenseStatus = state.licenseStatus;
    const currentForm = state.ticketForms[modelId] || {
      date: '',
      party: '',
      color: '',
      size: '',
      qty: '',
      entries: {}
    };
    const updatedForms = {
      ...state.ticketForms,
      [modelId]: {
        ...currentForm,
        [field]: value
      }
    };
    set({ ticketForms: updatedForms });
    scheduleTicketFormPersistence(get, initialLicenseStatus, modelId, updatedForms);
  },

  setTicketWorker: (modelId: string, opName: string, workerId: string | number) => {
    const state = get();
    const initialLicenseStatus = state.licenseStatus;
    const currentForm = state.ticketForms[modelId] || {
      date: '',
      party: '',
      color: '',
      size: '',
      qty: '',
      entries: {}
    };
    const updatedEntries = {
      ...(currentForm.entries || {}),
      [opName]: workerId
    };
    const updatedForms = {
      ...state.ticketForms,
      [modelId]: {
        ...currentForm,
        entries: updatedEntries
      }
    };
    set({ ticketForms: updatedForms });
    scheduleTicketFormPersistence(get, initialLicenseStatus, modelId, updatedForms);
  },

  clearTicketForm: (modelId: string) => {
    const state = get();
    const initialLicenseStatus = state.licenseStatus;
    const currentForm = state.ticketForms[modelId];
    if (!currentForm) return;
    const updatedForms = {
      ...state.ticketForms,
      [modelId]: {
        ...currentForm,
        konveyer: currentForm.konveyer || '',
        party: currentForm.party || '',
        patta: currentForm.patta || '',
        qty: '',
        entries: {}
      }
    };
    set({ ticketForms: updatedForms });
    scheduleTicketFormPersistence(get, initialLicenseStatus, modelId, updatedForms);
  },

  jonatish: (modelId: string): Promise<boolean> => {
    const state = get();
    const model = state.models.find((m) => m.id === modelId || m.name === modelId);
    if (!model) {
      state.addNotification('error', 'Xatolik', `Model topilmadi: ${modelId}`);
      return Promise.resolve(false);
    }

    const form = state.ticketForms[model.id] || state.ticketForms[model.name];
    if (!form) {
      state.addNotification('error', 'Xatolik', 'Patta formasi topilmadi');
      return Promise.resolve(false);
    }

    const defaultStrictValidation = state.licenseStatus?.requireTicketValidation !== false;
    const strictParty = form.strictParty ?? defaultStrictValidation;
    const strictPatta = form.strictPatta ?? defaultStrictValidation;
    const validation = validateTicketForSubmission(
      form,
      model,
      state.workers,
      state.printedPartyHistory,
      state.submittedTickets,
      { strictParty, strictPatta }
    );

    if (!validation.isValid) {
      state.addNotification(
        validation.errorType || 'error',
        validation.title || 'Xatolik',
        validation.message || 'Xatolik yuz berdi'
      );
      return Promise.resolve(false);
    }

    const filledEntries = validation.filledEntries!;
    const actualPattaNum = validation.actualPattaNum!;
    const qty = Number(form.qty);
    const currentPartyStr = String(form.party || '').trim() || (strictParty ? '1' : "No'malum Partiya");
    const currentPattaNum = actualPattaNum;

    // Apply additions to hisobQuantities
    const updatedHisobQuantities = { ...(model.hisobQuantities || {}) };

    for (const entry of filledEntries) {
      const currentWorkerOps = { ...(updatedHisobQuantities[entry.workerId] || {}) };
      const currentQty = currentWorkerOps[entry.opName] || 0;
      currentWorkerOps[entry.opName] = currentQty + (entry.qty ?? qty);
      updatedHisobQuantities[entry.workerId] = currentWorkerOps;
    }

    const updatedModels = state.models.map((m) => {
      if (m.id === modelId) {
        return {
          ...m,
          hisobQuantities: updatedHisobQuantities
        };
      }
      return m;
    });

    const submittedRecord: SubmittedTicketRecord = {
      id: `sub_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`,
      modelId,
      partyNumber: currentPartyStr,
      partyRecordId: validation.partyOwner?.id ?? null,
      isClosed: false,
      konveyer: form.konveyer || '',
      pattaNumber: actualPattaNum,
      size: form.size || '',
      color: form.color || '',
      qty,
      entries: filledEntries,
      submittedAt: formatTicketTimestamp(new Date())
    };
    const updatedSubmittedTickets = [...(state.submittedTickets || []), submittedRecord];

    // Check if current party reached its max printed pattas
    const matchingPrintedParty = (state.printedPartyHistory || []).find(
      (h) => !h.isClosed && h.modelId === modelId && String(h.partyNumber) === currentPartyStr
    ) || validation.partyOwner;
    const maxPattasInParty = matchingPrintedParty ? matchingPrintedParty.pattaCount : 0;

    let nextPartyStr = currentPartyStr;
    let nextPattaNum = (actualPattaNum || currentPattaNum) + 1;

    if (maxPattasInParty > 0 && currentPattaNum >= maxPattasInParty) {
      // Find subsequent printed parties for this model if any
      const modelPrintedParties = (state.printedPartyHistory || [])
        .filter((h) => h.modelId === modelId)
        .map((h) => parseInt(h.partyNumber, 10))
        .filter((num) => !isNaN(num))
        .sort((a, b) => a - b);

      const currentPartyInt = parseInt(currentPartyStr, 10);
      const nextPrinted = modelPrintedParties.find((p) => p > currentPartyInt);

      if (nextPrinted !== undefined) {
        nextPartyStr = String(nextPrinted);
      } else if (!isNaN(currentPartyInt)) {
        nextPartyStr = String(currentPartyInt + 1);
      }
      nextPattaNum = 1;
    }

    const updatedForms = {
      ...state.ticketForms,
      [modelId]: {
        ...form,
        konveyer: form.konveyer || '',
        party: strictParty ? nextPartyStr : (form.party || ''),
        patta: strictPatta ? String(nextPattaNum) : '',
        qty: '',
        entries: {}
      }
    };

    const companyId = state.licenseStatus?.companyId;
    const initialLicenseStatus = state.licenseStatus;
    const partyRecordId = validation.partyOwner?.id ?? null;
    const effectiveDate = formatDateIso();
    const activePeriod = state.periods?.find((period) => !period.isClosed)
      || (state.currentPeriod?.id !== 'period_default' && !state.currentPeriod?.isClosed ? state.currentPeriod : null);
    const isPrintedPattaCarryForward = Boolean(validation.partyOwner?.id);
    if (activePeriod && !isPrintedPattaCarryForward && !isTicketDateWithinPeriod(effectiveDate, activePeriod)) {
      const rejected = makeMutationResult(
        'PERIOD_SCOPE_MISMATCH',
        `Ticket sanasi (${effectiveDate}) ochiq davr (${activePeriod.startDate}${activePeriod.endDate ? ` — ${activePeriod.endDate}` : ' dan boshlab'}) oralig‘ida bo‘lishi kerak.`
      );
      notifyMutation(state, rejected);
      return Promise.resolve(false);
    }
    const fingerprint = JSON.stringify({
      companyId,
      modelId: model.id,
      partyNumber: currentPartyStr,
      partyRecordId,
      pattaNumber: actualPattaNum,
      strictParty,
      strictPatta,
      qty,
      entries: filledEntries
        .map(({ opName, workerId, rateSnapshot, qty: allocationQty }) => ({ opName, workerId, rateSnapshot, qty: allocationQty }))
        .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
      effectiveDate
    });
    const inFlight = inFlightSubmissions.get(model.id);
    if (inFlight) {
      if (inFlight.fingerprint === fingerprint) return inFlight.submission;
      state.addNotification(
        'warning',
        'Patta saqlanmoqda',
        'Oldingi patta hali saqlanmoqda. Saqlangach xato bo‘lsa, uni «Tahrirlash» orqali tuzating — qayta jo‘natmang.'
      );
      return Promise.resolve(false);
    }

    const submission = (async (): Promise<boolean> => {
      const eAPI = getElectronApi();
      const runtime = await resolveElectronRuntimeMode(eAPI);
      if (runtime.mode === 'sync') {
        if (!runtime.success) {
          const rejected = makeMutationResult(
            runtime.code || '_RUNTIME_NOT_READY',
            runtime.error || ' runtime readiness failed'
          );
          notifyMutation(state, rejected);
          return false;
        }

        if (!companyId || (strictParty && !partyRecordId) || typeof eAPI?.SubmitTicketCommand !== 'function') {
          const rejected = makeMutationResult(
            '_COMMAND_REQUIRED',
            strictParty
              ? 'Strict-mode  ticket submission requires an active company, printed party, and command bridge.'
              : 'Free-mode  ticket submission requires an active company and command bridge.'
          );
          notifyMutation(state, rejected);
          return false;
        }

        const session = captureSessionIdentity(companyId);
      const isCurrentSession = () => {
          const licenseCompanyId = get().licenseStatus?.companyId;
          const authCompanyId = useAuthStore.getState().companyId;
          return isSessionCurrent(session, licenseCompanyId || authCompanyId)
            && get().licenseStatus === initialLicenseStatus
            && (!licenseCompanyId || licenseCompanyId === companyId)
            && (!authCompanyId || authCompanyId === companyId);
        };
        const rejectStaleSession = () => {
          const rejected = makeMutationResult(
            '_SESSION_CHANGED',
            'The active company changed while the  ticket command was in flight.'
          );
          notifyMutation(state, rejected);
          return false;
      };

      if (runtime.mode === 'sync') cancelDebouncedSave(`ticket_form:${companyId}:${model.id}`);

      if (!isCurrentSession()) return rejectStaleSession();

        const syncTicketId = createCanonicalUuid();
        let commandResult: any;
        try {
          commandResult = await eAPI.SubmitTicketCommand({
            commandId: createCanonicalUuid(),
            operationId: createCanonicalUuid(),
            ticketId: syncTicketId,
            companyId,
            modelId: model.id,
            periodId: activePeriod?.id,
            partyNumber: currentPartyStr,
            partyRecordId,
            pattaNumber: actualPattaNum,
            strictParty,
            strictPatta,
            allocationVersion: 1,
            qty,
            size: form.size || '',
            color: form.color || '',
            konveyer: form.konveyer || '',
            entries: filledEntries,
            effectiveDate,
            submittedAt: new Date().toISOString(),
            // Corrects a never-accepted ticket held for allocation review.
            ...(validation.replacesTicket?.id ? { replacesTicketId: validation.replacesTicket.id } : {})
          });
        } catch (error) {
          const rejected = makeMutationResult(
            '_COMMAND_REQUIRED',
            error instanceof Error ? error.message : ' ticket command failed'
          );
          notifyMutation(state, rejected);
          return false;
        }

        if (!isCurrentSession()) return rejectStaleSession();

        if (!commandResult?.success) {
          const rejected = makeMutationResult(
            commandResult?.code || '_COMMAND_REQUIRED',
            commandResult?.error || ' ticket command was rejected'
          );
          notifyMutation(state, rejected);
          return false;
        }

        // The ticket is committed: advance the form now so the operator sees
        // the save immediately instead of the submitted values during reload.
        set({ ticketForms: updatedForms });
        if (typeof eAPI.TicketDraftSave === 'function') {
          void eAPI.TicketDraftSave({ companyId, modelId: model.id, form: updatedForms[model.id] }).catch(() => {});
        }

        let projection: any;
        try {
          projection = await reloadWorkbookProjection(eAPI, companyId);
        } catch (error) {
          const rejected = makeMutationResult(
            error && typeof error === 'object' && 'code' in error
              ? String((error as { code?: string }).code || '_PROJECTION_READ_FAILED')
              : '_PROJECTION_READ_FAILED',
            error instanceof Error ? error.message : ' SQLite projection could not be reloaded'
          );
          notifyMutation(state, rejected);
          return false;
        }

        if (!isCurrentSession()) return rejectStaleSession();
        // Keep the already-advanced form; the projection's stored draft may be older.
        set({ ...projection, ticketForms: get().ticketForms });
        // Back-to-back pattas share one VPS sync and one refresh afterwards.
        if (session) schedulePostWriteSync(eAPI, companyId, { get, set, session, initialLicenseStatus, preserveBatchDraft: false });
        else schedulePostWriteSync(eAPI, companyId);
        appendAuditLog({
          id: `ticket_submit_${syncTicketId}`,
          amal: 'Patta kiritildi',
          actionType: 'create',
          obyekt: `${model.name} · Partiya ${currentPartyStr} · Patta №${actualPattaNum} (${qty} dona)`
        });
        state.addNotification(
          'info',
          'Sinxronlash navbatda',
          localCommitSyncNotice('Patta lokal bazaga yozildi; VPS tasdig‘i kutilmoqda.')
        );
        return true;
      }

      if (get().licenseStatus !== initialLicenseStatus) {
        state.addNotification('error', '_SESSION_CHANGED', 'The active company changed while the ticket was in flight.');
        return false;
      }

      set({
        models: updatedModels,
        ticketForms: updatedForms,
        submittedTickets: updatedSubmittedTickets
      });

      // Save to disk & database + update Excel
      if (!(await get().saveToDisk(
        {
          models: updatedModels,
          ticketForms: updatedForms,
          submittedTickets: updatedSubmittedTickets,
          companyId: initialLicenseStatus?.companyId
        },
        { forceBackup: true }
      )) || get().licenseStatus !== initialLicenseStatus) return false;

      // Log transaction to audit file
      try {
        await fetch('/api/log-transaction', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ modelId, qty, entries: filledEntries })
        }).catch((e) => {
          console.warn('Audit transaction log failed:', e);
        });
      } catch (e) {
        console.warn('Audit transaction log failed:', e);
      }

      appendAuditLog({
        id: `ticket_submit_${submittedRecord.id}`,
        amal: 'Patta kiritildi',
        actionType: 'create',
        obyekt: `${model.name} · Partiya ${currentPartyStr} · Patta №${actualPattaNum} (${qty} dona)`
      });
      state.addNotification(
        'success',
        'Muvaffaqiyatli saqlandi',
        "Ma'lumotlar hisob-kitobga va diskdagi bazaga doimiy saqlandi!"
      );
      return true;
    })();

    inFlightSubmissions.set(model.id, { fingerprint, submission });
    setSubmitting(model.id, true);
    const release = () => {
      if (inFlightSubmissions.get(model.id)?.submission !== submission) return;
      inFlightSubmissions.delete(model.id);
      setSubmitting(model.id, false);
    };
    void submission.then(release, release);
    return submission;
  },

  deleteSubmittedTicket: async (ticketId: string) => {
    const state = get();
    const initialLicenseStatus = state.licenseStatus;
    const runtime = await resolveElectronRuntimeMode(getElectronApi());
    if (get().licenseStatus !== initialLicenseStatus) {
      state.addNotification('error', '_SESSION_CHANGED', 'The active company changed while the ticket mutation was in flight.');
      return false;
    }
    if (runtime.mode === 'sync') {
      if (!runtime.success) {
        const rejected = makeMutationResult(runtime.code || '_RUNTIME_NOT_READY', runtime.error || 'Runtime readiness failed');
        notifyMutation(state, rejected);
        return false;
      }
      const companyId = initialLicenseStatus?.companyId;
      if (!companyId) {
        notifyMutation(state, makeMutationResult('_COMMAND_REQUIRED', 'An active company is required to delete a ticket.'));
        return false;
      }
      const ticket = (state.submittedTickets || []).find((item) => item.id === ticketId);
      if (!ticket) return false;
      const result = await submitWorkbookCommand(
        createWorkbookCommand('DeleteTicket', companyId, ticketId, { ticketId }),
        get,
        set
      );
      if (!result.success) {
        notifyMutation(state, makeMutationResult(result.code || '_COMMAND_REQUIRED', result.error || 'Ticket deletion was rejected'));
        return false;
      }
      const modelName = state.models.find((m) => m.id === ticket.modelId)?.name || ticket.modelId;
      appendAuditLog({
        id: `ticket_delete_${ticket.id}`,
        amal: "Kiritilgan patta o'chirildi",
        actionType: 'delete',
        obyekt: `${modelName} · Partiya ${ticket.partyNumber} · Patta №${ticket.pattaNumber} (${ticket.qty} dona)`
      });
      if (result.localOnly) {
        get().addNotification('success', 'Patta lokalda o\'chirildi', `Partiya ${ticket.partyNumber}, Patta ${ticket.pattaNumber} serverda yaratilmagan rad etilgan yozuv edi.`);
      } else {
        get().addNotification('info', 'O\'chirish navbatda', localCommitSyncNotice(`Partiya ${ticket.partyNumber}, Patta ${ticket.pattaNumber}ni hisobdan qaytarish so‘rovi yuborishga tayyor.`));
      }
      return true;
    }
    const ticket = (state.submittedTickets || []).find((s) => s.id === ticketId);
    if (!ticket) return;

    // Revert quantities in model
    const model = state.models.find((m) => m.id === ticket.modelId);
    let updatedModels = state.models;

    if (model && ticket.entries && ticket.entries.length > 0) {
      const updatedHisobQuantities = { ...(model.hisobQuantities || {}) };
      for (const entry of ticket.entries) {
        if (updatedHisobQuantities[entry.workerId]) {
          const currentOps = { ...updatedHisobQuantities[entry.workerId] };
          if (currentOps[entry.opName] !== undefined) {
            currentOps[entry.opName] = Math.max(0, currentOps[entry.opName] - (entry.qty ?? ticket.qty));
            updatedHisobQuantities[entry.workerId] = currentOps;
          }
        }
      }

      updatedModels = state.models.map((m) => {
        if (m.id === ticket.modelId) {
          return {
            ...m,
            hisobQuantities: updatedHisobQuantities
          };
        }
        return m;
      });
    }

    const updatedSubmittedTickets = (state.submittedTickets || []).filter((s) => s.id !== ticketId);
    const updatedDeletedTicketIds = Array.from(new Set([...(state.deletedTicketIds || []), ticketId]));

    set({
      models: updatedModels,
      submittedTickets: updatedSubmittedTickets,
      deletedTicketIds: updatedDeletedTicketIds
    });

    if (!(await get().saveToDisk({
      models: updatedModels,
      submittedTickets: updatedSubmittedTickets,
      deletedTicketIds: updatedDeletedTicketIds,
      companyId: initialLicenseStatus?.companyId || undefined
    })) || get().licenseStatus !== initialLicenseStatus) return false;

    appendAuditLog({
      id: `ticket_delete_${ticket.id}`,
      amal: "Kiritilgan patta o'chirildi",
      actionType: 'delete',
      obyekt: `${model?.name || ticket.modelId} · Partiya ${ticket.partyNumber} · Patta №${ticket.pattaNumber} (${ticket.qty} dona)`
    });
    state.addNotification(
      'success',
      'Patta bekor qilindi',
      `Partiya ${ticket.partyNumber}, Patta ${ticket.pattaNumber} (${ticket.qty} dona) hisobdan qaytarildi va o'chirildi.`
    );
  },

  updateSubmittedTicket: async (
    ticketId: string,
    updatedEntries: Array<{ opName: string; workerId: number; rateSnapshot?: number; entryId?: string; qty?: number }>
  ): Promise<boolean> => {
    const state = get();
    const initialLicenseStatus = state.licenseStatus;
    const runtime = await resolveElectronRuntimeMode(getElectronApi());
    if (get().licenseStatus !== initialLicenseStatus) {
      state.addNotification('error', '_SESSION_CHANGED', 'The active company changed while the ticket mutation was in flight.');
      return false;
    }
    const ticket = (state.submittedTickets || []).find((s) => s.id === ticketId);
    if (!ticket) {
      state.addNotification('error', 'Xatolik', 'Tahrirlanayotgan patta topilmadi');
      return false;
    }

    const model = state.models.find((m) => m.id === ticket.modelId);
    if (!model) {
      state.addNotification('error', 'Xatolik', `Model topilmadi: ${ticket.modelId}`);
      return false;
    }

    // Build worker lookup map
    const workerMap = new Map<number, string>();
    for (const w of state.workers) {
      workerMap.set(w.id, w.name);
    }

    // Validate entries: filter valid worker IDs that exist in workers
    const validEntries: Array<{
      opName: string;
      workerId: number;
      workerNameSnapshot: string;
      rateSnapshot?: number;
      entryId?: string;
      qty: number;
    }> = [];
    const inputCountsByOperation = new Map<string, number>();
    for (const entry of updatedEntries) {
      inputCountsByOperation.set(entry.opName, (inputCountsByOperation.get(entry.opName) || 0) + 1);
    }

    for (const e of updatedEntries) {
      if (typeof e.workerId === 'number' && Number.isSafeInteger(e.workerId) && e.workerId > 0) {
        if (!workerMap.has(e.workerId)) {
          state.addNotification('error', 'Ishchi topilmadi', `Bazada #${e.workerId} ID ga ega ishchi mavjud emas!`);
          return false;
        }
        const op = model.operations.find((o) => o.name === e.opName);
        if (!op) {
          state.addNotification('error', "Noto'g'ri operatsiya", `«${e.opName}» ushbu model operatsiyalari ro'yxatida yo'q.`);
          return false;
        }
        const originals = (ticket.entries || []).filter((old) => old.opName === e.opName);
        const original = e.entryId
          ? originals.find((old) => old.entryId === e.entryId)
          : originals.length === 1 && inputCountsByOperation.get(e.opName) === 1 ? originals[0] : undefined;
        if ((!e.entryId && originals.length > 1) || (e.entryId && !original) || (original && validEntries.some((item) => item.entryId === original.entryId && item.opName === e.opName))) {
          state.addNotification('error', 'Operatsiya noaniq', `«${e.opName}» uchun avvalgi ishni aniqlab bo'lmadi.`);
          return false;
        }
        validEntries.push({
          opName: e.opName,
          ...(original?.entryId ? { entryId: original.entryId } : {}),
          workerId: e.workerId,
          workerNameSnapshot: workerMap.get(e.workerId) || `#${e.workerId}`,
          ...(original?.rateSnapshot !== undefined && original.rateSnapshot !== null ? { rateSnapshot: original.rateSnapshot } : {}),
          qty: e.qty ?? original?.qty ?? ticket.qty
        });
      }
    }

    if (validEntries.length === 0) {
      state.addNotification('warning', 'Ishchilar kiritilmadi', "Hech bo'lmaganda bitta operatsiyaga ishchi ID sini kiriting.");
      return false;
    }

    const totals = new Map<string, number>();
    const assignments = new Set<string>();
    for (const entry of validEntries) {
      if (!Number.isSafeInteger(entry.qty) || entry.qty <= 0) {
        state.addNotification('error', 'Noto‘g‘ri miqdor', 'Har bir ishchi taqsimoti musbat butun son bo‘lishi kerak.');
        return false;
      }
      const identity = `${entry.opName}\u0000${entry.workerId}`;
      if (assignments.has(identity)) {
        state.addNotification('error', 'Takroriy taqsimot', 'Bir operatsiyada bir ishchi faqat bir marta kiritilishi mumkin.');
        return false;
      }
      assignments.add(identity);
      const total = (totals.get(entry.opName) || 0) + entry.qty;
      if (total > ticket.qty) {
        state.addNotification('error', 'Miqdor oshib ketdi', `Operatsiya taqsimoti patta miqdoridan (${ticket.qty}) oshmasligi kerak.`);
        return false;
      }
      totals.set(entry.opName, total);
    }

    if (runtime.mode === 'sync') {
      if (!runtime.success) {
        notifyMutation(state, makeMutationResult(runtime.code || '_RUNTIME_NOT_READY', runtime.error || 'Runtime readiness failed'));
        return false;
      }
      const companyId = initialLicenseStatus?.companyId;
      if (!companyId) {
        notifyMutation(state, makeMutationResult('_COMMAND_REQUIRED', 'An active company is required to edit a ticket.'));
        return false;
      }
      // A server ACK/change-feed update can advance SQLite after the renderer
      // ticket object was loaded. Read the authoritative local projection just
      // before capturing the optimistic-concurrency revision.
      let currentTicket = ticket;
      try {
        const projection = await reloadWorkbookProjection(getElectronApi(), companyId);
        const refreshed = projection.submittedTickets.find((item: SubmittedTicketRecord) => item.id === ticketId);
        if (refreshed) currentTicket = refreshed;
      } catch (error) {
        notifyMutation(state, makeMutationResult('_PROJECTION_READ_FAILED',
          error instanceof Error ? error.message : 'Ticket revision could not be refreshed'));
        return false;
      }
      const command = createWorkbookCommand('UpdateTicket', companyId, ticketId, {
        ticketId,
        entries: validEntries
      }, {
        entries: (ticket.entries || []).map((entry) => ({ ...entry }))
      });
      if (Number.isSafeInteger(currentTicket.serverRevision) && currentTicket.serverRevision! >= 0) {
        command.baseRevision = currentTicket.serverRevision;
      }
      const result = await submitWorkbookCommand(command, get, set);
      if (!result.success) {
        notifyMutation(state, makeMutationResult(result.code || '_COMMAND_REQUIRED', result.error || 'Ticket edit was rejected'));
        return false;
      }
      appendAuditLog({
        amal: 'Tahrirlandi',
        actionType: 'edit',
        obyekt: `${model.name} · Partiya ${ticket.partyNumber} · Patta №${ticket.pattaNumber} (${ticket.qty} dona)`
      });
      get().addNotification('info', 'Sinxronlash navbatda', localCommitSyncNotice(`Partiya ${ticket.partyNumber}, Patta #${ticket.pattaNumber} operatsiyalari yangilandi.`));
      return true;
    }

    // Adjust hisobQuantities:
    // Step 1: Revert old entries of this ticket
    const updatedHisobQuantities = { ...(model.hisobQuantities || {}) };
    for (const oldEntry of ticket.entries || []) {
      if (updatedHisobQuantities[oldEntry.workerId]) {
        const currentOps = { ...updatedHisobQuantities[oldEntry.workerId] };
        if (currentOps[oldEntry.opName] !== undefined) {
      currentOps[oldEntry.opName] = Math.max(0, currentOps[oldEntry.opName] - (oldEntry.qty ?? ticket.qty));
          if (currentOps[oldEntry.opName] === 0) {
            delete currentOps[oldEntry.opName];
          }
          if (Object.keys(currentOps).length === 0) {
            delete updatedHisobQuantities[oldEntry.workerId];
          } else {
            updatedHisobQuantities[oldEntry.workerId] = currentOps;
          }
        }
      }
    }

    // Step 2: Add new entries of this ticket
    for (const newEntry of validEntries) {
      const currentOps = { ...(updatedHisobQuantities[newEntry.workerId] || {}) };
      const curQty = currentOps[newEntry.opName] || 0;
      currentOps[newEntry.opName] = curQty + newEntry.qty;
      updatedHisobQuantities[newEntry.workerId] = currentOps;
    }

    const updatedModels = state.models.map((m) => {
      if (m.id === ticket.modelId) {
        return {
          ...m,
          hisobQuantities: updatedHisobQuantities
        };
      }
      return m;
    });

    const updatedSubmittedTickets = (state.submittedTickets || []).map((s) => {
      if (s.id === ticketId) {
        return {
          ...s,
          entries: validEntries
        };
      }
      return s;
    });

    set({
      models: updatedModels,
      submittedTickets: updatedSubmittedTickets
    });

    if (!(await get().saveToDisk({
      models: updatedModels,
      submittedTickets: updatedSubmittedTickets,
      companyId: initialLicenseStatus?.companyId || undefined
    })) || get().licenseStatus !== initialLicenseStatus) return false;

    appendAuditLog({
      amal: 'Tahrirlandi',
      actionType: 'edit',
      obyekt: `${model.name} · Partiya ${ticket.partyNumber} · Patta №${ticket.pattaNumber} (${ticket.qty} dona)`
    });
    state.addNotification(
      'success',
      'Patta yangilandi',
      `Partiya ${ticket.partyNumber}, Patta #${ticket.pattaNumber} (${ticket.qty} dona) operatsiyalari va hisob-kitob summalari muvaffaqiyatli yangilandi!`
    );
    return true;
  }
  });
};
