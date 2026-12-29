import React, { useState, useMemo, useEffect, useCallback } from 'react';
import { useWorkbookStore } from '../../../store/workbookStore';
import { X, Check, AlertCircle, Plus, Trash2, Lock } from 'lucide-react';
import { formatMoney } from '../../../engine/formulaEngine';
import { payrollDisplay } from '../../../engine/payrollDisplay';
import { SubmittedTicketRecord } from '../../../types/workbook';
import { useAuthStore } from '../../../store/authStore';
import { CustomSelect } from '../../../components/ui/CustomSelect';
import './EditSubmittedTicketModal.css';

export const EditSubmittedTicketModal: React.FC = () => {
  const modalType = useWorkbookStore((s) => s.modalState.type);
  const modalData = useWorkbookStore((s) => s.modalState.data) as SubmittedTicketRecord | undefined;
  const closeModal = useWorkbookStore((s) => s.closeModal);
  const openModal = useWorkbookStore((s) => s.openModal);
  const submittedTickets = useWorkbookStore((s) => s.submittedTickets);
  const models = useWorkbookStore((s) => s.models);
  const workers = useWorkbookStore((s) => s.workers);
  const updateSubmittedTicket = useWorkbookStore((s) => s.updateSubmittedTicket);
  const licenseStatus = useWorkbookStore((s) => s.licenseStatus);
  const currentPeriod = useWorkbookStore((s) => s.currentPeriod);
  const selectedArchiveFilename = useWorkbookStore((s) => s.selectedArchiveFilename);
  const selectedArchiveData = useWorkbookStore((s) => s.selectedArchiveData);
  const payrollValuation = useWorkbookStore((s) => s.payrollValuation);
  const payrollCompanyId = payrollValuation?.companyId;
  const authCompanyId = useAuthStore((s) => s.companyId);
  const companyId = licenseStatus?.companyId || authCompanyId || '';
  const display = useMemo(
    () => payrollDisplay(models, workers, payrollValuation, companyId, currentPeriod?.id),
    [models, workers, payrollValuation, companyId, currentPeriod?.id]
  );
  const canEditTickets = useAuthStore((s) => s.permissions.includes('edit:patta'));
  const authUserId = useAuthStore((s) => s.user?.uid || '');
  const authRole = useAuthStore((s) => s.role || '');

  const isOpen = modalType === 'edit_ticket';
  const isReadOnly = Boolean((modalData as any)?.readOnly);
  const returnToWorkerDetail = Number((modalData as any)?.returnToWorkerDetail);
  const closeTicketModal = useCallback(() => {
    if (Number.isSafeInteger(returnToWorkerDetail) && returnToWorkerDetail > 0) openModal({ type: 'worker_detail', workerId: returnToWorkerDetail, data: { focusTicketId: modalData?.id } });
    else closeModal();
  }, [returnToWorkerDetail, openModal, closeModal, modalData?.id]);

  // Find the ticket from state to ensure fresh data; in read-only view, fall back to archive or passed snapshot.
  const ticket = useMemo(() => {
    if (!isOpen || !modalData) return null;
    if (isReadOnly) {
      return submittedTickets.find((s) => s.id === modalData.id)
        || selectedArchiveData?.submittedTickets?.find((s) => s.id === modalData.id)
        || modalData;
    }
    return submittedTickets.find((s) => s.id === modalData.id) || null;
  }, [isOpen, modalData, isReadOnly, submittedTickets, selectedArchiveData]);

  const model = useMemo(() => {
    if (!ticket) return null;
    const live = models.find((m) => m.id === ticket.modelId || m.name === ticket.modelId);
    if (live) return live;
    if (!isReadOnly) return null;
    const archived = selectedArchiveData?.models?.find((m) => m.id === ticket.modelId || m.name === ticket.modelId);
    if (archived) return archived;
    const fallbackOps = Array.from(new Set((ticket.entries || []).map((entry) => entry.opName))).map((name, index) => ({
      id: `readonly-op-${index}`,
      name,
      rate: ticket.entries?.find((entry) => entry.opName === name)?.rateSnapshot ?? (null as unknown as number)
    }));
    return {
      id: ticket.modelId,
      name: ticket.modelId,
      hisobSheetName: `${ticket.modelId}-hisob`,
      title: ticket.modelId,
      party: '',
      color: '',
      size: '',
      pattaOpsOrder: fallbackOps.map((op) => op.name),
      operations: fallbackOps,
      hisobQuantities: {}
    };
  }, [ticket, models, isReadOnly, selectedArchiveData]);
  const jumpContext = (modalData as any)?.jumpContext;
  const jumpContextInvalid = Boolean(!isReadOnly && jumpContext && (
    jumpContext.companyId !== (licenseStatus?.companyId || useAuthStore.getState().companyId)
    || ((ticket as any)?.companyId && (ticket as any).companyId !== jumpContext.companyId)
    || (payrollCompanyId && jumpContext.companyId !== payrollCompanyId)
    || jumpContext.periodId !== currentPeriod.id
    || jumpContext.activationId !== (licenseStatus?.activationId || licenseStatus?.machineId || '')
    || jumpContext.authUserId !== authUserId
    || jumpContext.authRole !== authRole
    || ticket?.periodId !== currentPeriod.id
    || currentPeriod.isClosed || selectedArchiveFilename || !canEditTickets
  ));
  useEffect(() => {
    if (isOpen && jumpContext && jumpContextInvalid) closeTicketModal();
  }, [isOpen, jumpContext, jumpContextInvalid, closeTicketModal]);

  // Worker lookup map
  const workerMap = useMemo(() => {
    const map = new Map<number, string>();
    for (const w of workers) {
      map.set(w.id, w.name);
    }
    if (isReadOnly) {
      for (const w of selectedArchiveData?.workers || []) {
        if (!map.has(w.id)) map.set(w.id, w.name);
      }
      for (const entry of ticket?.entries || []) {
        if (entry.workerId && entry.workerNameSnapshot && !map.has(entry.workerId)) {
          map.set(entry.workerId, entry.workerNameSnapshot);
        }
      }
    }
    return map;
  }, [workers, isReadOnly, selectedArchiveData, ticket]);

  const periodEditClosed = Boolean(isReadOnly || currentPeriod?.isClosed || selectedArchiveFilename || (ticket?.periodId && ticket.periodId !== currentPeriod?.id));

  // Open-period work uses the current period's authoritative tariff; closed/unready views fall back to the saved ticket rate.
  const operationsList = useMemo(() => {
    if (!model) return [];

    const order = model.pattaOpsOrder && model.pattaOpsOrder.length > 0
      ? model.pattaOpsOrder
      : model.operations.map((o) => o.name);

    const openRates = !periodEditClosed && display.ready ? display.operationRates[model.id] : undefined;
    return order.map((opName) => {
      const originals = (ticket?.entries || []).filter((entry) => entry.opName === opName);
      return {
        name: opName,
        rate: openRates && Object.prototype.hasOwnProperty.call(openRates, opName)
          ? openRates[opName]
          : (originals[0]?.rateSnapshot ?? null),
        entryId: originals.length === 1 ? originals[0].entryId : undefined
      };
    });
  }, [model, ticket, periodEditClosed, display.ready, display.operationRates]);

  type AllocationDraft = { key: string; opName: string; workerId: string; qty: string; entryId?: string; rateSnapshot?: number };
  const [allocations, setAllocations] = useState<AllocationDraft[]>([]);
  const [isSaving, setIsSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Initialize form when ticket changes
  useEffect(() => {
    if (isOpen && ticket) {
      setAllocations((ticket.entries || []).map((e, index) => ({ key: e.entryId || `existing-${index}`, opName: e.opName, workerId: String(e.workerId), qty: String(e.qty ?? ticket.qty), entryId: e.entryId, rateSnapshot: e.rateSnapshot })));
      setErrorMsg(null);
      setIsSaving(false);
    }
  }, [isOpen, ticket]);

  // Keyboard shortcut: Escape to close
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isOpen && e.key === 'Escape') {
        closeTicketModal();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, closeTicketModal]);

  const ticketQty = ticket?.qty || 0;

  const allocationProgress = useMemo(() => model?.operations.map((operation) => {
    const total = allocations.filter((row) => row.opName === operation.name && row.workerId)
      .reduce((sum, row) => sum + (Number(row.qty) || 0), 0);
    return { name: operation.name, total, remaining: Math.max(0, ticketQty - total), complete: total === ticketQty };
  }) || [], [model, allocations, ticketQty]);

  if (!isOpen) return null;
  if (!ticket || !model || (!isReadOnly && (jumpContextInvalid || periodEditClosed || !canEditTickets))) return <div role="alert" className="modal-overlay phase-c-dialog" style={{ zIndex: 9999, padding: 20 }}>
    <div className="modal-card" style={{ padding: 24, maxWidth: 520 }}>
      <p>Patta tahrirlash ochilmadi: tanlangan patta topilmadi yoki kompaniya, davr, arxiv holati yoxud ruxsat o‘zgardi.</p>
      <button className="soft-btn" onClick={closeTicketModal}>Yopish</button>
    </div>
  </div>;

  const resolveRowRate = (opName: string, snapshot?: number) => {
    if (isReadOnly && snapshot !== undefined && snapshot !== null && Number.isFinite(Number(snapshot))) {
      return Number(snapshot);
    }
    const op = operationsList.find((item) => item.name === opName);
    return op?.rate ?? (snapshot !== undefined && snapshot !== null && Number.isFinite(Number(snapshot)) ? Number(snapshot) : null);
  };

  // Calculate live total sum for assigned operations
  let liveTotalAmount = 0;
  let assignedOpsCount = 0;
  let unknownRateCount = 0;

  for (const row of allocations) {
    const wId = row.workerId ? parseInt(row.workerId, 10) : null;
    if (wId && workerMap.has(wId)) {
      const rate = resolveRowRate(row.opName, row.rateSnapshot);
      if (rate !== null) liveTotalAmount += rate * (Number(row.qty) || 0);
      else unknownRateCount++;
      assignedOpsCount++;
    }
  }

  const updateAllocation = (key: string, field: 'opName' | 'workerId' | 'qty', val: string) => {
    if (isReadOnly) return;
    setAllocations((prev) => prev.map((row) => row.key === key ? { ...row, [field]: val.trim() } : row));
    if (errorMsg) setErrorMsg(null);
  };

  const handleSave = async () => {
    if (isReadOnly) return;
    setErrorMsg(null);
    const latest = useWorkbookStore.getState();
    const actor = useAuthStore.getState();
    if (periodEditClosed || !latest.submittedTickets.some((item) => item.id === ticket.id && item.periodId === ticket.periodId)
      || (jumpContext && (latest.licenseStatus?.companyId !== jumpContext.companyId
        || ((latest.submittedTickets.find((item) => item.id === ticket.id) as any)?.companyId && (latest.submittedTickets.find((item) => item.id === ticket.id) as any)?.companyId !== jumpContext.companyId)
        || (latest.payrollValuation?.companyId && latest.payrollValuation.companyId !== jumpContext.companyId)
        || latest.currentPeriod.id !== jumpContext.periodId
        || (latest.licenseStatus?.activationId || latest.licenseStatus?.machineId || '') !== jumpContext.activationId))
      || (jumpContext && (actor.user?.uid || '') !== jumpContext.authUserId)
      || (jumpContext && (actor.role || '') !== jumpContext.authRole)
      || latest.selectedArchiveFilename || latest.currentPeriod.isClosed || !actor.permissions.includes('edit:patta')) {
      setErrorMsg('Kontekst yoki tahrirlash ruxsati o‘zgardi. Patta qayta ochilib tekshirilishi kerak.');
      return;
    }
    if ((ticket.entries || []).some((entry) => !model.operations.some((op) => op.name === entry.opName))) {
      setErrorMsg('Avvalgi operatsiya modelda topilmadi; uning tarixiy narxini taxmin qilib bo’lmaydi.');
      return;
    }

    // Validate: Check if all non-empty IDs are valid workers
    const updatedEntries: Array<{ opName: string; workerId: number; qty: number; rateSnapshot?: number; entryId?: string }> = [];

    for (const row of allocations) {
      if (row.workerId !== '') {
        const wId = Number(row.workerId);
        if (!Number.isSafeInteger(wId) || wId <= 0) {
          setErrorMsg(`«${row.opName}» uchun ishchi ID raqami noto'g'ri kiritilgan: "${row.workerId}"`);
          return;
        }
        if (!workerMap.has(wId)) {
          setErrorMsg(`«${row.opName}» uchun #${wId} ID ga ega ishchi ro'yxatda topilmadi!`);
          return;
        }
        const qty = Number(row.qty);
        if (!Number.isSafeInteger(qty) || qty <= 0) { setErrorMsg('Har bir taqsimot miqdori musbat butun son bo‘lishi kerak.'); return; }
        if (!model.operations.some((operation) => operation.name === row.opName)) { setErrorMsg('Operatsiya ushbu modelga tegishli emas.'); return; }
        updatedEntries.push({
          opName: row.opName,
          workerId: wId,
          qty,
          ...(row.entryId ? { entryId: row.entryId } : {}),
          ...(row.rateSnapshot !== undefined ? { rateSnapshot: row.rateSnapshot } : {})
        });
      }
    }

    if (updatedEntries.length === 0) {
      setErrorMsg("Hech bo'lmaganda bitta operatsiyaga ishchi ID sini kiriting.");
      return;
    }
    const totals = new Map<string, number>();
    const identities = new Set<string>();
    for (const entry of updatedEntries) {
      const identity = `${entry.opName}\u0000${entry.workerId}`;
      if (identities.has(identity)) { setErrorMsg('Bir operatsiyada bir ishchini ikki marta qo‘shib bo‘lmaydi.'); return; }
      identities.add(identity);
      const total = (totals.get(entry.opName) || 0) + entry.qty;
      if (total > ticketQty) { setErrorMsg(`«${entry.opName}» jami ${total}; chiqarilgan miqdor ${ticketQty} dan oshmasligi kerak.`); return; }
      totals.set(entry.opName, total);
    }

    setIsSaving(true);
    try {
      const success = await updateSubmittedTicket(ticket.id, updatedEntries);
      if (success) {
        closeTicketModal();
      }
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div
      className="modal-overlay phase-c-dialog ticket-edit-dialog"
      onClick={closeTicketModal}
    >
      <div
        className="modal-card ticket-edit-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ticket-edit-title"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="ticket-edit-header">
          <div className="ticket-edit-heading">
            <div className="ticket-edit-title-row">
              <h2 id="ticket-edit-title" style={{ fontSize: '20px', fontWeight: 800, margin: 0, color: 'var(--text-primary)' }}>
                {isReadOnly ? `Patta #${ticket.pattaNumber}` : `Patta #${ticket.pattaNumber} ni tahrirlash`}
              </h2>
              <span style={{
                background: '#f59e0b',
                color: '#ffffff',
                padding: '2px 8px',
                borderRadius: 'var(--radius-full)',
                fontSize: '14.5px',
                fontWeight: 700
              }}>
                Partiya {ticket.partyNumber}
              </span>
              {isReadOnly && (
                <span style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '4px',
                  background: '#ede9fe',
                  color: '#6d28d9',
                  padding: '2px 8px',
                  borderRadius: 'var(--radius-full)',
                  fontSize: '13.5px',
                  fontWeight: 700
                }}>
                  <Lock size={12} />
                  Faqat ko‘rish
                </span>
              )}
            </div>
            <div style={{ fontSize: '15px', color: 'var(--text-muted)', marginTop: '4px', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <span>Model: <strong style={{ color: 'var(--text-primary)' }}>{model.name}</strong></span>
              <span>•</span>
              <span>Konveyer: <strong style={{ color: '#818cf8' }}>{ticket.konveyer ? `${ticket.konveyer}-Konveyer` : 'Noma\'lum'}</strong></span>
              <span>•</span>
              <span>Razmer: <strong>{ticket.size || '—'}</strong></span>
              <span>•</span>
              <span>Rang: <strong>{ticket.color || '—'}</strong></span>
              <span>•</span>
              <span>Ish soni: <strong style={{ color: 'var(--primary)' }}>{ticketQty.toLocaleString()} dona</strong></span>
            </div>
          </div>

          <button
            type="button"
            aria-label={isReadOnly ? "Ko'rish oynasini yopish" : "Tahrirlash oynasini yopish"}
            onClick={closeTicketModal}
            className="soft-btn"
            style={{
              padding: '6px',
              borderRadius: 'var(--radius-md)',
              border: 'none',
              background: 'transparent',
              color: 'var(--text-muted)',
              cursor: 'pointer'
            }}
          >
            <X size={20} />
          </button>
        </div>

        {/* Error notification if any */}
        {errorMsg && (
          <div role="alert" style={{
            margin: '12px 20px 0 20px',
            padding: '10px 14px',
            background: 'rgba(239, 68, 68, 0.12)',
            border: '1px solid rgba(239, 68, 68, 0.35)',
            borderRadius: 'var(--radius-md)',
            color: '#ef4444',
            fontSize: '15px',
            fontWeight: 600,
            display: 'flex',
            alignItems: 'center',
            gap: '8px'
          }}>
            <AlertCircle size={16} />
            <span>{errorMsg}</span>
          </div>
        )}

        {/* Allocation editor with a separate scroll area on narrow screens. */}
        <div className="ticket-edit-body">
          <div style={{ fontSize: '15px', color: 'var(--text-muted)', marginBottom: '10px' }}>
            {isReadOnly
              ? 'Bu patta yopilgan davrga tegishli — ma’lumotlar faqat ko‘rish uchun.'
              : <>ℹ️ Xato kiritilgan operatsiyalarda kerakli <strong>Ishchi ID raqamini</strong> o'zgartiring. Saqlanganda ish sonlari va summalar butun tizim bo'ylab avtomatik yangilanadi.</>}
          </div>

          <div className="ticket-edit-table-scroll" role="region" aria-label="Ishchi taqsimotlari" tabIndex={0}>
          <table className="ticket-edit-table">
            <colgroup>
              <col style={{ width: 48 }} /><col style={{ width: 240 }} /><col style={{ width: 120 }} />
              <col style={{ width: 100 }} /><col /><col style={{ width: 104 }} />
              <col style={{ width: 140 }} />{!isReadOnly && <col style={{ width: 56 }} />}
            </colgroup>
            <thead>
              <tr style={{ background: 'var(--bg-surface-subtle)', borderBottom: '2px solid var(--border-subtle)', height: '34px' }}>
                <th style={{ width: '45px', textAlign: 'center', color: 'var(--text-secondary)' }}>№</th>
                <th style={{ textAlign: 'left', paddingLeft: '12px', color: 'var(--text-secondary)' }}>Operatsiya nomi</th>
                <th style={{ width: '90px', textAlign: 'right', paddingRight: '12px', color: 'var(--text-secondary)' }}>Narxi</th>
                <th style={{ width: '110px', textAlign: 'center', color: 'var(--text-secondary)' }}>Ishchi ID</th>
                <th style={{ textAlign: 'left', paddingLeft: '12px', color: 'var(--text-secondary)' }}>Ishchi F.I.O</th>
                <th style={{ width: '90px', textAlign: 'center', color: 'var(--text-secondary)' }}>Dona</th>
                <th style={{ width: '115px', textAlign: 'right', paddingRight: '12px', color: 'var(--text-secondary)' }}>Summa</th>
                {!isReadOnly && <th><span className="ticket-edit-sr-only">Amallar</span></th>}
              </tr>
            </thead>
            <tbody>
              {allocations.map((row, idx) => {
                const rate = resolveRowRate(row.opName, row.rateSnapshot);
                const valStr = row.workerId || '';
                const wId = valStr ? parseInt(valStr, 10) : null;
                const hasId = valStr !== '';
                const isFound = wId ? workerMap.has(wId) : false;
                const workerName = isFound && wId ? workerMap.get(wId) : '';
                const opAmount = isFound && rate !== null ? rate * (Number(row.qty) || 0) : null;

                return (
                  <tr
                    key={row.key}
                    style={{
                      height: '38px',
                      borderBottom: '1px solid var(--border-subtle)',
                      backgroundColor: isFound ? 'rgba(59, 130, 246, 0.03)' : 'transparent'
                    }}
                  >
                    {/* № */}
                    <td style={{ textAlign: 'center', fontWeight: 700, color: 'var(--text-muted)', fontSize: '14px' }}>
                      {idx + 1}
                    </td>

                    {/* Operatsiya nomi */}
                    <td style={{ paddingLeft: '12px', fontWeight: 600, color: 'var(--text-primary)' }}>
                      {isReadOnly ? (
                        <span>{row.opName}</span>
                      ) : (
                        <CustomSelect
                          ariaLabel={`${idx + 1}-taqsimot operatsiyasi`}
                          value={row.opName}
                          size="sm"
                          options={model.operations.map((operation) => ({ value: operation.name, label: operation.name }))}
                          onChange={(val) => updateAllocation(row.key, 'opName', val)}
                        />
                      )}
                    </td>

                    {/* Dona narxi */}
                    <td style={{ textAlign: 'right', paddingRight: '12px', color: 'var(--text-muted)', fontWeight: 600, fontSize: '15px' }}>
                      {rate == null ? 'Noma’lum' : `${rate.toLocaleString()} so'm`}
                    </td>

                    {/* Worker ID input */}
                    <td style={{ padding: '4px 8px', textAlign: 'center' }}>
                      {isReadOnly ? (
                        <span style={{ fontWeight: 700, fontSize: '15px', color: 'var(--text-primary)' }}>{hasId ? valStr : '—'}</span>
                      ) : (
                        <input
                          type="number"
                          placeholder="ID"
                          aria-label={`${idx + 1}-taqsimot ishchi ID`}
                          value={valStr}
                          onChange={(e) => updateAllocation(row.key, 'workerId', e.target.value)}
                          className="soft-input"
                          style={{
                            width: '100%',
                            textAlign: 'center',
                            fontWeight: 700,
                            fontSize: '15px',
                            borderColor: hasId ? (isFound ? 'var(--primary)' : '#ef4444') : 'var(--border-subtle)',
                            backgroundColor: hasId ? (isFound ? 'var(--primary-light)' : 'rgba(239, 68, 68, 0.12)') : 'var(--bg-surface)'
                          }}
                        />
                      )}
                    </td>

                    {/* Worker Name Display */}
                    <td style={{ paddingLeft: '12px', fontWeight: 600 }}>
                      {hasId ? (
                        isFound ? (
                          <span style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '5px',
                            background: 'var(--primary-light)',
                            color: 'var(--primary)',
                            padding: '2px 8px',
                            borderRadius: 'var(--radius-full)',
                            fontSize: '15px'
                          }}>
                            <span style={{ fontWeight: 800 }}>#{wId}</span>
                            <span>{workerName}</span>
                          </span>
                        ) : (
                          <span style={{ color: '#ef4444', fontStyle: 'italic', fontSize: '14.5px' }}>
                            Ishchi topilmadi! ({valStr})
                          </span>
                        )
                      ) : (
                        <span style={{ color: 'var(--text-muted)', fontSize: '14.5px' }}>—</span>
                      )}
                    </td>

                      {/* Allocation quantity and amount must occupy separate columns. */}
                    <td className="ticket-edit-qty" style={isReadOnly ? { textAlign: 'center', fontWeight: 700 } : undefined}>
                      {isReadOnly ? (
                        <span>{row.qty || '—'}</span>
                      ) : (
                        <input type="number" min="1" max={ticketQty} value={row.qty} onChange={(e) => updateAllocation(row.key, 'qty', e.target.value)} className="soft-input" aria-label={`${row.opName} allocation quantity`} />
                      )}
                    </td>
                    <td style={{ textAlign: 'right', paddingRight: '12px', fontWeight: 700, color: opAmount !== null && opAmount > 0 ? 'var(--text-primary)' : 'var(--text-muted)' }}>
                      {opAmount === null ? '—' : formatMoney(opAmount)}
                    </td>
                    {!isReadOnly && (
                      <td><button type="button" className="ticket-edit-remove" aria-label="Taqsimotni olib tashlash" onClick={() => setAllocations((prev) => prev.filter((item) => item.key !== row.key))}><Trash2 size={16} /></button></td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
          </div>
          {!isReadOnly && (
            <div style={{ marginTop: 10 }}><button type="button" className="soft-btn" onClick={() => setAllocations((prev) => [...prev, { key: `new-${Date.now()}-${Math.random()}`, opName: model.operations[0]?.name || '', workerId: '', qty: '' }])}><Plus size={14} /> Ishchi taqsimoti qo‘shish</button></div>
          )}
          <div aria-live="polite" className="ticket-edit-progress">
            {allocationProgress.map((progress) => <div key={progress.name} className="ticket-edit-progress-row">
              <span>{progress.name}: {progress.total}/{ticketQty} · qoldi {progress.remaining}</span>
              <strong style={{ color: progress.complete ? '#15803d' : '#b45309' }}>{progress.complete ? 'Tugallangan' : 'Tugallanmagan'}</strong>
            </div>)}
          </div>
        </div>

        {/* Footer */}
        <div className="ticket-edit-footer">
          <div>
            <div style={{ fontSize: '14.5px', color: 'var(--text-muted)' }}>
              Tanlangan operatsiyalar: <strong>{assignedOpsCount} ta</strong>
            </div>
            <div style={{ fontSize: '18px', fontWeight: 800, color: 'var(--primary)' }}>
              Jami summa: {formatMoney(liveTotalAmount)} so'm{unknownRateCount > 0 ? ` (${unknownRateCount} narx noma’lum)` : ''}
            </div>
          </div>

          <div className="ticket-edit-footer-actions">
            <button
              onClick={closeTicketModal}
              disabled={isSaving}
              className="soft-btn"
              style={{
                padding: '7px 16px',
                borderRadius: 'var(--radius-md)',
                fontSize: '15px',
                fontWeight: 600,
                cursor: 'pointer'
              }}
            >
              {isReadOnly ? 'Yopish' : 'Bekor qilish'}
            </button>

            {!isReadOnly && (
              <button
                onClick={handleSave}
                disabled={isSaving}
                className="soft-btn"
                style={{
                  padding: '7px 20px',
                  borderRadius: 'var(--radius-md)',
                  fontSize: '15px',
                  fontWeight: 700,
                  backgroundColor: 'var(--primary)',
                  color: '#ffffff',
                  border: 'none',
                  cursor: isSaving ? 'wait' : 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  boxShadow: 'var(--shadow-sm)'
                }}
              >
                <Check size={16} />
                <span>{isSaving ? 'Saqlanmoqda...' : 'Saqlash va hisoblarni yangilash'}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
