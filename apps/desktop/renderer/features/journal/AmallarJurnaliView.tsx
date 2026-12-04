import React, { useCallback, useDeferredValue, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { ArrowDownToLine, Search, X } from 'lucide-react';
import { useWorkbookStore } from '../../store/workbookStore';
import { useAuthStore } from '../../store/authStore';
import { ROLE_LABELS_UZ } from '../../types/sync';
import { formatDateIso, formatTicketDateTime } from '../../utils/formatters';

export type ActionFilterType = 'all' | 'print' | 'edit' | 'delete';

export interface AuditActionItem {
  id: string;
  vaqt: string;
  formattedDate: string;
  rawTimestamp: number;
  foydalanuvchi: string;
  amal: string;
  actionType: 'print' | 'edit' | 'delete';
  obyekt: string;
}

const EMPTY_PARTIES: never[] = [];
const EMPTY_MODELS: never[] = [];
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
  const models = useWorkbookStore((s) => s.models) || EMPTY_MODELS;
  const authUser = useAuthStore((s) => s.user);
  const authRole = useAuthStore((s) => s.role);

  const [searchQuery, setSearchQuery] = useState('');
  // Filtering runs behind the keystroke, never inside it.
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const [activeFilter, setActiveFilter] = useState<ActionFilterType>('all');

  const defaultUserName = authUser?.displayName || (authRole ? ROLE_LABELS_UZ[authRole] : null) || 'Administrator';

  // Build model name lookup map
  const modelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of models) {
      map.set(m.id, m.name);
    }
    return map;
  }, [models]);

  // Read recorded actions from localStorage (e.g., ticket edits, deletions, custom actions)
  const storedActions = useMemo(() => {
    try {
      const raw = localStorage.getItem('hisob:audit-log');
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
      return [];
    } catch {
      return [];
    }
  }, []);

  // Aggregate all actions
  const allActions = useMemo(() => {
    const list: AuditActionItem[] = [];

    // 1. Printed parties (Chop etish amallari)
    for (const p of printedPartyHistory) {
      const mName = p.modelName || modelMap.get(p.modelId) || p.modelId || 'Model';
      const partyNum = p.partyNumber || '';
      const printedAt = p.printedAt || '';
      const formattedDate = formatTicketDateTime(printedAt);

      // Parse timestamp for sorting
      let timestamp = 0;
      if (printedAt) {
        const d = new Date(printedAt);
        timestamp = isNaN(d.getTime()) ? 0 : d.getTime();
      }

      list.push({
        id: `party_print_${p.id || partyNum}_${printedAt}`,
        vaqt: printedAt,
        formattedDate: formattedDate !== '—' ? formattedDate : '—',
        rawTimestamp: timestamp,
        foydalanuvchi: defaultUserName,
        amal: 'Partiya chop etildi',
        actionType: 'print',
        obyekt: `${mName} · Partiya ${partyNum}`
      });
    }

    // 2. Stored custom/audit actions
    storedActions.forEach((a, index) => {
      let timestamp = 0;
      if (a.vaqt) {
        const d = new Date(a.vaqt);
        timestamp = isNaN(d.getTime()) ? 0 : d.getTime();
      }
      list.push({
        // A stable fallback key: a random one remounted every stored row on
        // each workbook change.
        id: a.id || `stored_${index}`,
        vaqt: a.vaqt || '',
        formattedDate: a.vaqt ? formatTicketDateTime(a.vaqt) : '—',
        rawTimestamp: timestamp,
        foydalanuvchi: a.foydalanuvchi || defaultUserName,
        amal: a.amal || 'Amal bajarildi',
        actionType: a.actionType || 'edit',
        obyekt: a.obyekt || '—'
      });
    });

    // Sort newest first
    return list.sort((a, b) => b.rawTimestamp - a.rawTimestamp);
  }, [printedPartyHistory, modelMap, defaultUserName, storedActions]);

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
        Vaqtlar partiyalar chop etilgan sanadan olingan, foydalanuvchi nomi taxminiy.
      </div>
    </div>
  );
};
