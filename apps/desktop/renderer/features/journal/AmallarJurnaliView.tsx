import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ArrowDownToLine, Search, X } from 'lucide-react';
import { useWorkbookStore } from '../../store/workbookStore';
import { useAuthStore } from '../../store/authStore';
import { getElectronApi } from '../../store/runtimeMode';
import { ROLE_LABELS_UZ } from '../../types/sync';
import { formatDateIso, formatTicketDateTime } from '../../utils/formatters';
import { AuditActionType, readAuditLog } from './auditLog';

interface OutboxJournalEntry {
  operationId: string;
  commandType: string;
  entityType: string;
  entityId: string;
  status: string;
  createdAt: string;
  payload: Record<string, any> | null;
}

export type ActionFilterType = 'all' | AuditActionType;

export interface AuditActionItem {
  id: string;
  vaqt: string;
  formattedDate: string;
  rawTimestamp: number;
  foydalanuvchi: string;
  amal: string;
  actionType: AuditActionType;
  obyekt: string;
}

const EMPTY_PARTIES: never[] = [];
const EMPTY_TICKETS: never[] = [];
const EMPTY_MODELS: never[] = [];
const EMPTY_PERIODS: never[] = [];
const EMPTY_WORKERS: never[] = [];

function parseTimestamp(value?: string): number {
  if (!value) return 0;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? 0 : d.getTime();
}
/** `.amallar-row` height in index.css; rows with wrapped text are measured. */
const ROW_ESTIMATE = 31;
/** Short journals render every row; longer ones only the rows in view. */
const VIRTUAL_THRESHOLD = 100;

const sameAuditItem = (a: AuditActionItem, b: AuditActionItem) => a.id === b.id && a.formattedDate === b.formattedDate
  && a.foydalanuvchi === b.foydalanuvchi && a.amal === b.amal && a.actionType === b.actionType && a.obyekt === b.obyekt;

/** One journal row, redrawn only when what it shows changes. */
const AuditRow = React.memo(function AuditRow({ item, index, measureRef }: {
  item: AuditActionItem;
  index: number;
  measureRef?: (element: HTMLTableRowElement | null) => void;
}) {
  return (
    <tr className="amallar-row" data-index={measureRef ? index : undefined} ref={measureRef}>
      <td style={{ textAlign: 'left', paddingLeft: '20px', color: '#64748b', fontSize: '15px', fontWeight: 400 }}>
        {item.formattedDate}
      </td>
      <td style={{ textAlign: 'left', paddingLeft: '16px', color: '#0f172a', fontSize: '15px', fontWeight: 600 }}>
        {item.foydalanuvchi}
      </td>
      <td style={{ textAlign: 'left', paddingLeft: '16px' }}>
        <span className={`amallar-badge amallar-badge-${item.actionType}`}>
          {item.amal}
        </span>
      </td>
      <td style={{ textAlign: 'left', paddingLeft: '16px', paddingRight: '20px', color: '#334155', fontSize: '15px', fontWeight: 400 }}>
        {item.obyekt}
      </td>
    </tr>
  );
}, (previous, next) => previous.index === next.index && previous.measureRef === next.measureRef && sameAuditItem(previous.item, next.item));

export const AmallarJurnaliView: React.FC = () => {
  const printedPartyHistory = useWorkbookStore((s) => s.printedPartyHistory) || EMPTY_PARTIES;
  const submittedTickets = useWorkbookStore((s) => s.submittedTickets) || EMPTY_TICKETS;
  const models = useWorkbookStore((s) => s.models) || EMPTY_MODELS;
  const periods = useWorkbookStore((s) => s.periods) || EMPTY_PERIODS;
  const workers = useWorkbookStore((s) => s.workers) || EMPTY_WORKERS;
  const companyId = useWorkbookStore((s) => s.licenseStatus?.companyId);
  const authUser = useAuthStore((s) => s.user);
  const authRole = useAuthStore((s) => s.role);

  const [searchQuery, setSearchQuery] = useState('');
  // Filtering runs behind the keystroke, never inside it.
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const [activeFilter, setActiveFilter] = useState<ActionFilterType>('all');
  const [outboxEntries, setOutboxEntries] = useState<OutboxJournalEntry[]>([]);

  const defaultUserName = authUser?.displayName || (authRole ? ROLE_LABELS_UZ[authRole] : null) || 'Administrator';

  // Build lookup maps for readable object names
  const modelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of models) map.set(m.id, m.name);
    return map;
  }, [models]);
  const workerMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const w of workers) map.set(String(w.id), w.name);
    return map;
  }, [workers]);
  const ticketMap = useMemo(() => {
    const map = new Map<string, (typeof submittedTickets)[number]>();
    for (const t of submittedTickets) if (t?.id) map.set(t.id, t);
    return map;
  }, [submittedTickets]);
  const partyMap = useMemo(() => {
    const map = new Map<string, (typeof printedPartyHistory)[number]>();
    for (const p of printedPartyHistory) if (p?.id) map.set(p.id, p);
    return map;
  }, [printedPartyHistory]);
  const periodMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of periods) if (p?.id) map.set(p.id, p.name || p.id);
    return map;
  }, [periods]);

  // Load real command history from local SQLite outbox (includes past edits, deletes, deleted pattas)
  useEffect(() => {
    const api = getElectronApi() as any;
    if (!companyId || typeof api?.AuditJournalRead !== 'function') {
      setOutboxEntries([]);
      return;
    }
    let cancelled = false;
    void api.AuditJournalRead(companyId, { limit: 500 })
      .then((result: any) => {
        if (cancelled) return;
        setOutboxEntries(result?.success && Array.isArray(result.entries) ? result.entries : []);
      })
      .catch(() => {
        if (!cancelled) setOutboxEntries([]);
      });
    return () => { cancelled = true; };
  }, [companyId, printedPartyHistory, submittedTickets, models, periods, workers]);

  // Read recorded actions from localStorage (e.g., ticket edits, deletions, worker/model/period changes)
  const storedActions = useMemo(
    () => readAuditLog(),
    [printedPartyHistory, submittedTickets, models, periods, workers]
  );

  // Aggregate all actions (stored local actions take precedence over outbox/derived records with the same id)
  const allActions = useMemo(() => {
    const list: AuditActionItem[] = [];
    const seenIds = new Set<string>();

    const formatTicketLabel = (ticketId: string, payload?: Record<string, any> | null) => {
      const t = ticketMap.get(ticketId);
      const modelId = t?.modelId || payload?.modelId || '';
      const mName = modelMap.get(modelId) || modelId || 'Model';
      const partyNumber = t?.partyNumber ?? payload?.partyNumber;
      const pattaNumber = t?.pattaNumber ?? payload?.pattaNumber;
      const qty = t?.qty ?? payload?.qty;
      if (partyNumber !== undefined || pattaNumber !== undefined) {
        const partyPart = partyNumber ? `Partiya ${partyNumber} · ` : '';
        const qtyPart = qty ? ` (${qty} dona)` : '';
        return `${mName} · ${partyPart}Patta №${pattaNumber ?? '—'}${qtyPart}`;
      }
      return `Patta (${ticketId.slice(0, 8)})`;
    };

    // 1. Stored custom/audit actions (contain real actor name and exact mutation time)
    storedActions.forEach((a, index) => {
      const id = a.id || `stored_${index}`;
      if (seenIds.has(id)) return;
      seenIds.add(id);
      list.push({
        // A stable fallback key: a random one remounted every stored row on
        // each workbook change.
        id,
        vaqt: a.vaqt || '',
        formattedDate: a.vaqt ? formatTicketDateTime(a.vaqt) : '—',
        rawTimestamp: parseTimestamp(a.vaqt),
        foydalanuvchi: a.foydalanuvchi || defaultUserName,
        amal: a.amal || 'Amal bajarildi',
        actionType: a.actionType || 'edit',
        obyekt: a.obyekt || '—'
      });
    });

    // 2. Local SQLite outbox commands (real history of edits, deletes, deleted pattas, adjustments)
    for (const entry of outboxEntries) {
      const p = entry.payload || {};
      let id = `outbox_${entry.operationId}`;
      let amal = '';
      let actionType: AuditActionType = 'edit';
      let obyekt = entry.entityId || '—';

      switch (entry.commandType) {
        case 'DeleteTicket':
          id = `ticket_delete_${entry.entityId}`;
          amal = "Kiritilgan patta o'chirildi";
          actionType = 'delete';
          obyekt = formatTicketLabel(entry.entityId, p);
          break;
        case 'UpdateTicket':
          amal = 'Tahrirlandi';
          actionType = 'edit';
          obyekt = formatTicketLabel(entry.entityId, p);
          break;
        case 'SubmitTicket':
          id = `ticket_submit_${entry.entityId}`;
          amal = 'Patta kiritildi';
          actionType = 'create';
          obyekt = formatTicketLabel(entry.entityId, p);
          break;
        case 'DeactivateWorker': {
          const wName = p.name || workerMap.get(String(entry.entityId)) || `Ishchi #${entry.entityId}`;
          amal = "O'chirildi";
          actionType = 'delete';
          obyekt = `Ishchi: ${wName}`;
          break;
        }
        case 'UpsertWorker': {
          const wName = p.name || workerMap.get(String(entry.entityId)) || `Ishchi #${entry.entityId}`;
          const adjTypes = Array.isArray(p.balanceAdjustments) && p.balanceAdjustments.length > 0
            ? ` (${p.balanceAdjustments.map((a: any) => a?.type).filter(Boolean).join(', ')})`
            : '';
          amal = 'Tahrirlandi';
          actionType = 'edit';
          obyekt = `Ishchi: ${wName}${adjTypes}`;
          break;
        }
        case 'CreateWorker':
          amal = "Ishchi qo'shildi";
          actionType = 'create';
          obyekt = p.name || `Ishchi #${entry.entityId}`;
          break;
        case 'DeactivateModel':
          amal = "O'chirildi";
          actionType = 'delete';
          obyekt = `Model: ${modelMap.get(entry.entityId) || entry.entityId}`;
          break;
        case 'UpsertModel':
          amal = 'Tahrirlandi';
          actionType = 'edit';
          obyekt = `Model: ${p.name || modelMap.get(entry.entityId) || entry.entityId}`;
          break;
        case 'ArchivePartyHistory': {
          const ids = Array.isArray(p.partyRecordIds) ? p.partyRecordIds : [entry.entityId];
          const names = ids.map((pid: string) => {
            const rec = partyMap.get(pid);
            return rec ? `${rec.modelName || modelMap.get(rec.modelId) || ''} · Partiya ${rec.partyNumber}`.replace(/^ · /, '') : pid;
          });
          if (ids.length === 1) id = `party_delete_${ids[0]}`;
          amal = "O'chirildi";
          actionType = 'delete';
          obyekt = names.join(', ');
          break;
        }
        case 'RecordProductionAdjustment':
        case 'ReverseProductionAdjustment': {
          const mName = modelMap.get(p.modelId) || p.modelId || 'Model';
          const wName = workerMap.get(String(p.workerId)) || `#${p.workerId || '—'}`;
          const delta = p.deltaQty !== undefined ? ` (${p.deltaQty > 0 ? '+' : ''}${p.deltaQty})` : '';
          amal = 'Tahrirlandi';
          actionType = 'edit';
          obyekt = `Hisob: ${mName} · ${wName} · ${p.opName || ''}${delta}`;
          break;
        }
        case 'CreatePeriod':
          id = `period_create_${entry.entityId}`;
          amal = 'Yangi oy ochildi';
          actionType = 'create';
          obyekt = p.name || periodMap.get(entry.entityId) || entry.entityId;
          break;
        case 'UpdatePeriod':
          amal = 'Tahrirlandi';
          actionType = 'edit';
          obyekt = `Oy: ${p.name || periodMap.get(entry.entityId) || entry.entityId}`;
          break;
        case 'ClosePeriod':
          id = `period_close_${entry.entityId}`;
          amal = 'Oy yopildi';
          actionType = 'edit';
          obyekt = periodMap.get(entry.entityId) || p.name || entry.entityId;
          break;
        case 'CompletePartySeries':
        case 'CloseParty':
          amal = 'Partiya yakunlandi';
          actionType = 'edit';
          obyekt = partyMap.get(entry.entityId)
            ? `Partiya ${partyMap.get(entry.entityId)!.partyNumber}`
            : (entry.entityId || 'Partiyalar');
          break;
        case 'CompletePattaBatch':
          // Printed batches are already represented per party below with exact printedAt & model name.
          continue;
        default:
          continue;
      }

      if (seenIds.has(id)) continue;
      seenIds.add(id);
      const formattedDate = entry.createdAt ? formatTicketDateTime(entry.createdAt) : '—';
      list.push({
        id,
        vaqt: entry.createdAt || '',
        formattedDate: formattedDate !== '—' ? formattedDate : '—',
        rawTimestamp: parseTimestamp(entry.createdAt),
        foydalanuvchi: defaultUserName,
        amal,
        actionType,
        obyekt
      });
    }

    // 3. Printed & finished parties (Chop etish / Yakunlash)
    for (const p of printedPartyHistory) {
      const mName = p.modelName || modelMap.get(p.modelId) || p.modelId || 'Model';
      const partyNum = p.partyNumber || '';
      const printedAt = p.printedAt || '';
      const printId = `party_print_${p.id || partyNum}_${printedAt}`;
      if (!seenIds.has(printId)) {
        seenIds.add(printId);
        const formattedDate = formatTicketDateTime(printedAt);
        list.push({
          id: printId,
          vaqt: printedAt,
          formattedDate: formattedDate !== '—' ? formattedDate : '—',
          rawTimestamp: parseTimestamp(printedAt),
          foydalanuvchi: defaultUserName,
          amal: 'Partiya chop etildi',
          actionType: 'print',
          obyekt: `${mName} · Partiya ${partyNum}`
        });
      }

      if (p.endedAt) {
        const endId = `party_end_${p.id || partyNum}`;
        if (!seenIds.has(endId)) {
          seenIds.add(endId);
          const formattedDate = formatTicketDateTime(p.endedAt);
          list.push({
            id: endId,
            vaqt: p.endedAt,
            formattedDate: formattedDate !== '—' ? formattedDate : '—',
            rawTimestamp: parseTimestamp(p.endedAt),
            foydalanuvchi: defaultUserName,
            amal: 'Partiya yakunlandi',
            actionType: 'edit',
            obyekt: `${mName} · Partiya ${partyNum}`
          });
        }
      }
    }

    // 4. Submitted / voided tickets (Patta kiritish / Kiritilgan patta o'chirildi)
    for (const t of submittedTickets) {
      if (!t?.id) continue;
      const mName = modelMap.get(t.modelId) || t.modelId || 'Model';
      const qtyPart = t.qty ? ` (${t.qty} dona)` : '';
      const partyPart = t.partyNumber ? `Partiya ${t.partyNumber} · ` : '';
      const obyekt = `${mName} · ${partyPart}Patta №${t.pattaNumber}${qtyPart}`;
      const isVoided = t.status === 'VOIDED' || t.status === 'PENDING_DELETE';
      const ticketAuditId = isVoided ? `ticket_delete_${t.id}` : `ticket_submit_${t.id}`;
      if (seenIds.has(ticketAuditId)) continue;
      seenIds.add(ticketAuditId);
      const ts = t.submittedAt || '';
      const formattedDate = ts ? formatTicketDateTime(ts) : '—';
      list.push({
        id: ticketAuditId,
        vaqt: ts,
        formattedDate: formattedDate !== '—' ? formattedDate : '—',
        rawTimestamp: parseTimestamp(ts),
        foydalanuvchi: defaultUserName,
        amal: isVoided ? "Kiritilgan patta o'chirildi" : 'Patta kiritildi',
        actionType: isVoided ? 'delete' : 'create',
        obyekt
      });
    }

    // 5. Closed periods (Oy yopildi)
    for (const period of periods) {
      if (!period?.isClosed || !period.closedAt) continue;
      const periodId = `period_close_${period.id}`;
      if (seenIds.has(periodId)) continue;
      seenIds.add(periodId);
      const formattedDate = formatTicketDateTime(period.closedAt);
      list.push({
        id: periodId,
        vaqt: period.closedAt,
        formattedDate: formattedDate !== '—' ? formattedDate : '—',
        rawTimestamp: parseTimestamp(period.closedAt),
        foydalanuvchi: defaultUserName,
        amal: 'Oy yopildi',
        actionType: 'edit',
        obyekt: period.name || period.id
      });
    }

    // Sort newest first
    return list.sort((a, b) => b.rawTimestamp - a.rawTimestamp);
  }, [printedPartyHistory, submittedTickets, periods, modelMap, workerMap, ticketMap, partyMap, periodMap, defaultUserName, storedActions, outboxEntries]);

  // Filter actions by category and search
  const filteredActions = useMemo(() => {
    return allActions.filter((item) => {
      // Filter category
      if (activeFilter !== 'all' && item.actionType !== activeFilter) {
        return false;
      }

      // Search query
      if (deferredSearchQuery.trim()) {
        const q = deferredSearchQuery.toLowerCase().trim();
        const matchesUser = item.foydalanuvchi.toLowerCase().includes(q);
        const matchesObject = item.obyekt.toLowerCase().includes(q);
        const matchesAction = item.amal.toLowerCase().includes(q);
        const matchesDate = item.formattedDate.toLowerCase().includes(q);
        return matchesUser || matchesObject || matchesAction || matchesDate;
      }

      return true;
    });
  }, [allActions, activeFilter, deferredSearchQuery]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const useVirtualRows = filteredActions.length > VIRTUAL_THRESHOLD;
  const rowVirtualizer = useVirtualizer({
    count: filteredActions.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_ESTIMATE,
    // Without layout (tests, hidden tab) a row measures 0; keep the estimate.
    measureElement: (element) => element.getBoundingClientRect().height || ROW_ESTIMATE,
    getItemKey: (index) => filteredActions[index].id,
    overscan: 12,
    enabled: useVirtualRows
  });
  const measureRow = useCallback((element: HTMLTableRowElement | null) => rowVirtualizer.measureElement(element),
    [rowVirtualizer]);

  // Export to Excel CSV
  const handleExportExcel = () => {
    const headers = ['Vaqt', 'Foydalanuvchi', 'Amal', 'Obyekt'];
    const rows = filteredActions.map((item) => [
      `"${item.formattedDate.replace(/"/g, '""')}"`,
      `"${item.foydalanuvchi.replace(/"/g, '""')}"`,
      `"${item.amal.replace(/"/g, '""')}"`,
      `"${item.obyekt.replace(/"/g, '""')}"`
    ]);

    const csvContent = '\uFEFF' + [headers.join(','), ...rows.map((r) => r.join(',')), ''].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    link.setAttribute('download', `Amallar_jurnali_${formatDateIso()}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  return (
    <div className="amallar-view-container">
      {/* 1. Header */}
      <div className="amallar-header">
        <div>
          <h1 className="amallar-title">Amallar jurnali</h1>
          <p className="amallar-subtitle">Kim, qachon nimani qilgan</p>
        </div>

        {/* Excel export button */}
        <button type="button" className="amallar-export-btn" onClick={handleExportExcel}>
          <ArrowDownToLine size={15} strokeWidth={2.2} />
          <span>Excel</span>
        </button>
      </div>

      {/* 2. Toolbar */}
      <div className="amallar-toolbar">
        {/* Search input */}
        <div className="amallar-search-box">
          <Search size={16} className="amallar-search-icon" />
          <input
            type="text"
            className="amallar-search-input"
            placeholder="Foydalanuvchi yoki obyekt"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
          {searchQuery && (
            <button
              type="button"
              className="amallar-search-clear"
              onClick={() => setSearchQuery('')}
              title="Tozalash"
            >
              <X size={15} />
            </button>
          )}
        </div>

        {/* Filter Pills */}
        <div className="amallar-filter-pills">
          <button
            type="button"
            className={`amallar-pill-btn ${activeFilter === 'all' ? 'active' : ''}`}
            onClick={() => setActiveFilter('all')}
          >
            Hammasi
          </button>
          <button
            type="button"
            className={`amallar-pill-btn ${activeFilter === 'print' ? 'active' : ''}`}
            onClick={() => setActiveFilter('print')}
          >
            Chop etish
          </button>
          <button
            type="button"
            className={`amallar-pill-btn ${activeFilter === 'edit' ? 'active' : ''}`}
            onClick={() => setActiveFilter('edit')}
          >
            Tahrirlash
          </button>
          <button
            type="button"
            className={`amallar-pill-btn ${activeFilter === 'delete' ? 'active' : ''}`}
            onClick={() => setActiveFilter('delete')}
          >
            O'chirish
          </button>
          <button
            type="button"
            className={`amallar-pill-btn ${activeFilter === 'create' ? 'active' : ''}`}
            onClick={() => setActiveFilter('create')}
          >
            Kiritish
          </button>
        </div>
      </div>

      {/* 3. Table Card */}
      <div className="amallar-table-card">
        <div className="amallar-table-scroll" ref={scrollRef}>
          <table className="amallar-table">
            <colgroup>
              <col style={{ width: '23%' }} />
              <col style={{ width: '21%' }} />
              <col style={{ width: '21%' }} />
              <col style={{ width: '35%' }} />
            </colgroup>
            <thead>
              <tr>
                <th style={{ textAlign: 'left', paddingLeft: '20px' }}>VAQT</th>
                <th style={{ textAlign: 'left', paddingLeft: '16px' }}>FOYDALANUVCHI</th>
                <th style={{ textAlign: 'left', paddingLeft: '16px' }}>AMAL</th>
                <th style={{ textAlign: 'left', paddingLeft: '16px', paddingRight: '20px' }}>OBYEKT</th>
              </tr>
            </thead>
            <tbody>
              {filteredActions.length > 0 ? (
                useVirtualRows ? (() => {
                  // Spacer rows stand in for the rows not rendered.
                  const items = rowVirtualizer.getVirtualItems();
                  const top = items.length > 0 ? items[0].start : 0;
                  const bottom = items.length > 0 ? rowVirtualizer.getTotalSize() - items[items.length - 1].end : 0;
                  return (
                    <>
                      {top > 0 && <tr aria-hidden="true" style={{ height: `${top}px` }}><td colSpan={4} style={{ padding: 0, border: 'none' }} /></tr>}
                      {items.map((virtualRow) => (
                        <AuditRow key={virtualRow.key} item={filteredActions[virtualRow.index]} index={virtualRow.index} measureRef={measureRow} />
                      ))}
                      {bottom > 0 && <tr aria-hidden="true" style={{ height: `${bottom}px` }}><td colSpan={4} style={{ padding: 0, border: 'none' }} /></tr>}
                    </>
                  );
                })() : (
                  filteredActions.map((item, index) => <AuditRow key={item.id} item={item} index={index} />)
                )
              ) : (
                <tr>
                  <td colSpan={4} className="amallar-empty-state">
                    Hozircha amallar jurnali bo'sh yoki qidiruv bo'yicha ma'lumot topilmadi.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* 4. Footer Note */}
      <div className="amallar-footer-note">
        Amallar lokal SQLite bazasi va qurilma jurnalidan olinadi (Partiya chop etildi, Patta kiritildi, Tahrirlandi, O'chirildi, Kiritilgan patta o'chirildi, Oy yopildi).
      </div>
    </div>
  );
};
