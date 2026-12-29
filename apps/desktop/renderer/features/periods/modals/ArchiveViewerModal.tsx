import React, { useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Download, X } from 'lucide-react';
import { displayedMoney, payrollDisplay } from '../../../engine/payrollDisplay';
import { formatMoney, formatUzbekDate } from '../../../utils/formatters';
import { CustomSelect } from '../../../components/ui/CustomSelect';
import type { ArchivedPeriodData } from '../../../store/types';
import type { PayrollValuation, Worker } from '../../../types/workbook';
import { ArchiveOverview } from './ArchiveOverview';
import { ArchiveWorkerPanel } from './ArchiveWorkerPanel';
import {
  dayKey, formatDateTime, formatDay, isCounted, num, ticketStatusLabel,
  type ArchiveReportRow
} from './archiveViewerShared';
import './archiveViewer.css';

/**
 * A closed month as it stood when it was closed: its payroll, model sheets,
 * submitted pattas and parties, read from the period archive. Read-only: it
 * never touches the workbook store, so the open month is not affected.
 */
interface ArchiveViewerProps {
  archive: ArchivedPeriodData;
  valuation: PayrollValuation;
  companyId: string | undefined;
  periodName: string;
  onClose: () => void;
  onDownloadExcel: () => void;
}

type Tab = 'xulosa' | 'umumiy' | 'modellar' | 'pattalar' | 'partiyalar';
type SortKey = 'workerName' | 'pieceworkGross' | 'oklad' | 'umumiy' | 'foiz' | 'magazin' | 'staj' | 'avans' | 'jarima' | 'sofFoyda';
type StatusFilter = 'ALL' | 'COUNTED' | 'VOIDED' | 'PENDING';
const PAGE = 300;

const WORKER_COLUMNS: Array<{ key: SortKey; label: string }> = [
  { key: 'pieceworkGross', label: 'Ishbay' }, { key: 'oklad', label: 'Oklad' }, { key: 'umumiy', label: 'Umumiy' },
  { key: 'foiz', label: 'Foiz 1%' }, { key: 'magazin', label: 'Magazin' }, { key: 'staj', label: 'Staj' },
  { key: 'avans', label: 'Avans' }, { key: 'jarima', label: 'Jarima' }, { key: 'sofFoyda', label: 'To‘lanadigan' }
];

const isPending = (status: unknown) => status === 'PENDING_SYNC' || status === 'PENDING_DELETE' || status === 'CONFLICT';

/**
 * Who the month pays. With a period valuation that is its workers (named as in
 * the archive roster); without one, the archive roster as it was at close.
 */
function archiveRoster(archive: ArchivedPeriodData, valuation: PayrollValuation, valued: boolean): Worker[] {
  const roster: Worker[] = Array.isArray(archive.workers) ? archive.workers : [];
  if (!valued) return roster;
  const byId = new Map(roster.map((worker) => [Number(worker.id), worker]));
  return (valuation.workers || []).map((row) => {
    const id = Number(row.workerId);
    return byId.get(id) || { id, name: String(row.name || `Ishchi #${id}`), staj: num(row.staj) };
  });
}

export const ArchiveViewerModal: React.FC<ArchiveViewerProps> = ({
  archive, valuation, companyId, periodName, onClose, onDownloadExcel
}) => {
  const [tab, setTab] = useState<Tab>('xulosa');
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);
  const [limit, setLimit] = useState(PAGE);
  const [selectedWorker, setSelectedWorker] = useState<number | null>(null);
  const [sort, setSort] = useState<{ key: SortKey; dir: 'asc' | 'desc' } | null>(null);
  const [debtorsOnly, setDebtorsOnly] = useState(false);
  const [modelFilter, setModelFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('ALL');
  const [dayFilter, setDayFilter] = useState('');

  const periodId = valuation.period?.periodId || archive.period?.id || '';
  // Without a period valuation, the archived quantities and rates still give the month's figures.
  const valued = Boolean(companyId) && valuation.companyId === companyId && valuation.period?.periodId === periodId
    && valuation.accountingStatus !== 'UNAVAILABLE' && Array.isArray(valuation.workers);
  const workers = useMemo(() => archiveRoster(archive, valuation, valued), [archive, valuation, valued]);
  const display = useMemo(() => payrollDisplay(archive.models || [], workers, valuation, valued ? companyId : undefined, periodId),
    [archive.models, workers, valuation, valued, companyId, periodId]);
  const notice = valued ? display.label
    : 'Server hisobi topilmadi — summalar arxivdagi miqdor va narxlar bo‘yicha taxminiy';
  const workerName = useMemo(() => new Map(workers.map((worker) => [Number(worker.id), worker.name])), [workers]);
  const modelName = useMemo(() => new Map(display.displayModels.map((model) => [String(model.id), model.name])), [display]);
  const tickets = useMemo(() => [...(archive.submittedTickets || [])]
    .sort((a, b) => num(a.pattaNumber) - num(b.pattaNumber)), [archive.submittedTickets]);
  const parties = useMemo(() => [...(archive.printedPartyHistory || [])]
    .filter((party) => !party.isArchived)
    .sort((a, b) => String(b.printedAt || '').localeCompare(String(a.printedAt || ''))), [archive.printedPartyHistory]);

  // Escape closes the worker panel first, then the viewer.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      if (selectedWorker !== null) setSelectedWorker(null);
      else onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [selectedWorker, onClose]);

  const q = query.trim().toLowerCase();
  const matches = (...values: unknown[]) => !q || values.some((value) => String(value ?? '').toLowerCase().includes(q));
  const money = (value: number, workerId?: number) => displayedMoney(value,
    workerId === undefined ? display.reportReady : display.ready && display.workerMoneyReady.has(workerId), display.incomplete);
  const switchTab = (next: Tab) => { setTab(next); setExpanded(null); setLimit(PAGE); };
  const toggle = (key: string) => setExpanded((prev) => (prev === key ? null : key));

  const report = display.masterReport;
  const workerRows = (() => {
    const rows = report.workers.filter((row) => (!debtorsOnly || row.sofFoyda < 0) && matches(row.workerName, row.workerId));
    if (!sort) return rows;
    const dir = sort.dir === 'asc' ? 1 : -1;
    return [...rows].sort((a, b) => (sort.key === 'workerName'
      ? String(a.workerName).localeCompare(String(b.workerName), 'uz')
      : num(a[sort.key]) - num(b[sort.key])) * dir);
  })();
  const activeModels = display.displayModels.filter((model) => {
    const totals = display.modelTotals[model.id];
    return (totals?.grandTotalQuantity || 0) > 0 || (totals?.grandTotalAmount || 0) > 0;
  });
  const visibleModels = activeModels.filter((model) => matches(model.name, model.id));
  const ticketModels = useMemo(() => [...new Set(tickets.map((ticket) => String(ticket.modelId)))], [tickets]);
  const ticketRows = tickets.filter((ticket) => {
    if (modelFilter && String(ticket.modelId) !== modelFilter) return false;
    if (dayFilter && dayKey(ticket.submittedAt) !== dayFilter) return false;
    if (statusFilter === 'COUNTED' && !isCounted(ticket)) return false;
    if (statusFilter === 'VOIDED' && ticket.status !== 'VOIDED') return false;
    if (statusFilter === 'PENDING' && !isPending(ticket.status)) return false;
    return matches(ticket.pattaNumber, ticket.partyNumber, ticket.size, ticket.color, modelName.get(String(ticket.modelId)),
      ...(ticket.entries || []).map((entry) => entry.workerNameSnapshot || workerName.get(Number(entry.workerId))));
  });
  const ticketRowsPieces = ticketRows.filter(isCounted).reduce((sum, ticket) => sum + num(ticket.qty), 0);
  const partyRows = parties.filter((party) => matches(party.partyNumber, party.modelName, party.color));
  const ticketsByParty = useMemo(() => {
    const groups = new Map<string, typeof tickets>();
    for (const ticket of tickets) {
      if (!isCounted(ticket)) continue;
      const key = ticket.partyRecordId || `${ticket.modelId}:${ticket.partyNumber}`;
      groups.set(key, [...(groups.get(key) || []), ticket]);
    }
    return groups;
  }, [tickets]);
  const countedTickets = tickets.filter(isCounted).length;
  const totalPieces = activeModels.reduce((sum, model) => sum + (display.modelTotals[model.id]?.grandTotalQuantity || 0), 0);
  const totalDeductions = report.totalFoiz + report.totalMagazin + report.totalStaj + report.totalAvans + report.totalJarima;
  const selectedRow: ArchiveReportRow | undefined = selectedWorker === null ? undefined
    : report.workers.find((row) => row.workerId === selectedWorker);

  const tabs: Array<{ id: Tab; label: string; count?: number }> = [
    { id: 'xulosa', label: 'Xulosa' },
    { id: 'umumiy', label: 'Umumiy hisobot', count: report.workers.length },
    { id: 'modellar', label: 'Modellar', count: activeModels.length },
    { id: 'pattalar', label: 'Pattalar', count: tickets.length },
    { id: 'partiyalar', label: 'Partiyalar', count: parties.length }
  ];

  const sortBy = (key: SortKey) => setSort((prev) => {
    if (!prev || prev.key !== key) return { key, dir: key === 'workerName' ? 'asc' : 'desc' };
    if (prev.dir === (key === 'workerName' ? 'asc' : 'desc')) return { key, dir: key === 'workerName' ? 'desc' : 'asc' };
    return null;
  });
  const sortHeader = (key: SortKey, label: string, className = '') => {
    const active = sort?.key === key;
    return (
      <th className={className} aria-sort={active ? (sort!.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
        <button type="button" className={`archive-sort ${active ? 'active' : ''}`} onClick={() => sortBy(key)} title="Saralash">
          {label}
          {active && (sort!.dir === 'asc' ? <ArrowUp size={12} /> : <ArrowDown size={12} />)}
        </button>
      </th>
    );
  };

  const openModel = (modelId: string) => { setQuery(''); switchTab('modellar'); setExpanded(`m:${modelId}`); };
  const openDay = (day: string) => {
    setQuery(''); setModelFilter(''); setStatusFilter('ALL'); setDayFilter(day); switchTab('pattalar');
  };
  const openPattas = (status: 'VOIDED' | 'PENDING') => {
    setQuery(''); setModelFilter(''); setDayFilter(''); setStatusFilter(status); switchTab('pattalar');
  };
  const showDebtors = () => { setQuery(''); setDebtorsOnly(true); setSort({ key: 'sofFoyda', dir: 'asc' }); switchTab('umumiy'); };

  return (
    <div className="archive-viewer-overlay" onClick={(event) => { event.stopPropagation(); onClose(); }}>
      <div className="archive-viewer" role="dialog" aria-modal="true" aria-label={`${periodName} arxivi`} data-archive-viewer={periodId}
        onClick={(event) => event.stopPropagation()}>
        <header className="archive-viewer-head">
          <div>
            <div className="archive-viewer-title">
              {periodName}
              <span className="archive-viewer-badge">YOPILGAN · FAQAT KO‘RISH</span>
            </div>
            <div className="archive-viewer-sub">
              Davr: {formatUzbekDate(archive.period?.startDate)} — {formatUzbekDate(archive.period?.endDate) || '—'}
              {' · '}Yopilgan: {formatDateTime(archive.period?.closedAt || archive.archivedAt)}
            </div>
          </div>
          <div className="archive-viewer-actions">
            <button type="button" className="period-btn-primary archive-viewer-btn" onClick={onDownloadExcel}>
              <Download size={14} /> <span>Excel yuklash</span>
            </button>
            <button type="button" className="period-modal-close-btn" onClick={onClose} title="Yopish (Esc)" aria-label="Yopish">
              <X size={16} strokeWidth={2.2} />
            </button>
          </div>
        </header>

        <div className="archive-viewer-kpis">
          <div><span>Ishchilar</span><strong>{report.workers.length}</strong>
            <small>{report.workers.filter((row) => row.sofFoyda < 0).length > 0
              ? `${report.workers.filter((row) => row.sofFoyda < 0).length} nafari qarzdor` : 'qarzdor yo‘q'}</small></div>
          <div><span>Jami hisoblangan</span><strong>{money(report.totalUmumiy)}</strong>
            <small>Ishbay {money(report.totalPieceworkGross)}</small></div>
          <div><span>Ushlanmalar</span><strong>{money(totalDeductions)}</strong>
            <small>Avans {money(report.totalAvans)} · Jarima {money(report.totalJarima)}</small></div>
          <div className="accent"><span>To‘lanadigan</span><strong className="is-positive">{money(report.totalSofFoyda)}</strong>
            <small>o‘rtacha {money(report.workers.length ? report.totalSofFoyda / report.workers.length : 0)}</small></div>
          <div><span>Ish soni</span><strong>{formatMoney(totalPieces)}</strong>
            <small>{activeModels.length} ta modelda</small></div>
          <div><span>Pattalar</span><strong>{countedTickets}</strong>
            <small>{tickets.length - countedTickets > 0 ? `${tickets.length - countedTickets} tasi bekor qilingan` : `${parties.length} ta partiya`}</small></div>
        </div>
        {notice && <div role="status" className="archive-viewer-warning">{notice}</div>}

        <div className="archive-viewer-toolbar">
          <div className="archive-viewer-tabs" role="tablist">
            {tabs.map((item) => (
              <button key={item.id} type="button" role="tab" aria-selected={tab === item.id}
                className={`archive-viewer-tab ${tab === item.id ? 'active' : ''}`} onClick={() => switchTab(item.id)}>
                {item.label} {item.count !== undefined && <span>{item.count}</span>}
              </button>
            ))}
          </div>
          {tab !== 'xulosa' && (
            <div className="archive-search-wrap">
              <input className="period-modal-input archive-viewer-search" value={query} placeholder="Qidirish…" aria-label="Qidirish"
                onChange={(event) => { setQuery(event.target.value); setLimit(PAGE); }} />
              {query && <button type="button" className="archive-search-clear" onClick={() => setQuery('')} aria-label="Qidiruvni tozalash"><X size={14} /></button>}
            </div>
          )}
        </div>

        <div className="archive-viewer-main">
          <div className="archive-viewer-body">
            {tab === 'xulosa' && (
              <ArchiveOverview display={display} money={money} activeModels={activeModels} tickets={tickets}
                startDate={archive.period?.startDate} endDate={archive.period?.endDate}
                onOpenWorker={setSelectedWorker} onOpenModel={openModel} onOpenDay={openDay}
                onOpenPattas={openPattas} onShowDebtors={showDebtors} />
            )}

            {tab === 'umumiy' && (
              <>
                <div className="archive-filters">
                  <button type="button" aria-pressed={debtorsOnly} className={`archive-chip toggle ${debtorsOnly ? 'on' : ''}`}
                    onClick={() => setDebtorsOnly((on) => !on)}>
                    Faqat qarzdorlar
                  </button>
                  <span className="archive-filters-hint">Ishchi qatorini bosing — to‘liq tafsilot o‘ng tomonda ochiladi</span>
                </div>
                {workerRows.length === 0 ? <div className="archive-empty">Mos ishchi topilmadi.</div> : (
                  <table className="archive-table">
                    <thead>
                      <tr>
                        <th>№</th>
                        {sortHeader('workerName', 'Ishchi', 'left')}
                        {WORKER_COLUMNS.map((column) => <React.Fragment key={column.key}>{sortHeader(column.key, column.label)}</React.Fragment>)}
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {workerRows.map((row, index) => (
                        <tr key={row.workerId} className={`clickable ${selectedWorker === row.workerId ? 'selected' : ''}`}
                          onClick={() => setSelectedWorker(row.workerId)}>
                          <td className="muted-num">{index + 1}</td>
                          <td className="left strong">{row.workerName}</td>
                          <td>{money(row.pieceworkGross, row.workerId)}</td>
                          <td>{money(row.oklad, row.workerId)}</td>
                          <td className="strong">{money(row.umumiy, row.workerId)}</td>
                          <td>{money(row.foiz, row.workerId)}</td>
                          <td>{money(row.magazin, row.workerId)}</td>
                          <td>{money(row.staj, row.workerId)}</td>
                          <td>{money(row.avans, row.workerId)}</td>
                          <td>{money(row.jarima, row.workerId)}</td>
                          <td className={`strong ${row.sofFoyda < 0 ? 'is-negative' : 'is-positive'}`}>{money(row.sofFoyda, row.workerId)}</td>
                          <td className="archive-row-go"><ChevronRight size={14} /></td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot>
                      <tr>
                        <td /><td className="left">Jami</td>
                        <td>{money(report.totalPieceworkGross)}</td><td>{money(report.totalOklad)}</td>
                        <td>{money(report.totalUmumiy)}</td><td>{money(report.totalFoiz)}</td>
                        <td>{money(report.totalMagazin)}</td><td>{money(report.totalStaj)}</td>
                        <td>{money(report.totalAvans)}</td><td>{money(report.totalJarima)}</td>
                        <td>{money(report.totalSofFoyda)}</td><td />
                      </tr>
                    </tfoot>
                  </table>
                )}
              </>
            )}

            {tab === 'modellar' && (
              visibleModels.length === 0 ? <div className="archive-empty">Bu oyda modellar bo‘yicha ish kiritilmagan.</div> : (
                <div className="archive-model-list">
                  {visibleModels.map((model) => {
                    const totals = display.modelTotals[model.id];
                    const key = `m:${model.id}`;
                    const modelWorkers = workers.filter((worker) => model.operations.some((op) =>
                      num(display.cellQuantity(model.id, worker.id, op.name)) > 0));
                    const modelTickets = tickets.filter((ticket) => isCounted(ticket) && String(ticket.modelId) === String(model.id)).length;
                    return (
                      <section key={key} className="archive-model">
                        <button type="button" className="archive-model-head" onClick={() => toggle(key)} aria-expanded={expanded === key}>
                          {expanded === key ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                          <strong>{model.name}</strong>
                          <span>{formatMoney(totals?.grandTotalQuantity || 0)} dona · {modelWorkers.length} ishchi · {modelTickets} patta</span>
                          <span className="archive-model-hint">{expanded === key ? 'Ishchilar jadvalini yopish' : 'Ishchilar bo‘yicha ko‘rish'}</span>
                          <span className="archive-model-sum">{money(totals?.grandTotalAmount || 0)}</span>
                        </button>
                        <table className="archive-table compact">
                          <thead><tr><th className="left">Operatsiya</th><th>Narxi</th><th>Ishchilar</th><th>Jami soni</th><th>Jami summa</th></tr></thead>
                          <tbody>
                            {model.operations.map((op) => {
                              const rate = display.operationRates[model.id]?.[op.name];
                              const opTotals = totals?.operations?.[op.name];
                              const people = modelWorkers.filter((worker) => num(display.cellQuantity(model.id, worker.id, op.name)) > 0).length;
                              return (
                                <tr key={op.id || op.name}>
                                  <td className="left">{op.name}</td>
                                  <td>{rate === null || rate === undefined ? <span className="archive-unknown">Noma’lum</span> : formatMoney(rate)}</td>
                                  <td>{people}</td>
                                  <td>{formatMoney(opTotals?.totalQuantity || 0)}</td>
                                  <td>{money(opTotals?.totalAmount || 0)}</td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                        {expanded === key && (
                          <div className="archive-matrix-wrap">
                            <table className="archive-table compact matrix">
                              <thead>
                                <tr>
                                  <th className="left sticky">Ishchi</th>
                                  {model.operations.map((op) => <th key={op.id || op.name}>{op.name}</th>)}
                                  <th>Summa</th>
                                </tr>
                              </thead>
                              <tbody>
                                {modelWorkers.map((worker) => (
                                  <tr key={worker.id} className="clickable" onClick={() => setSelectedWorker(Number(worker.id))} title="Ishchi tafsilotlari">
                                    <td className="left sticky strong">{worker.name}</td>
                                    {model.operations.map((op) => {
                                      const qty = num(display.cellQuantity(model.id, worker.id, op.name));
                                      return <td key={op.id || op.name} className={qty ? '' : 'muted'}>{qty ? formatMoney(qty) : '·'}</td>;
                                    })}
                                    <td className="strong">{money(totals?.workerTotals?.[worker.id]?.totalEarnings || 0, worker.id)}</td>
                                  </tr>
                                ))}
                              </tbody>
                              <tfoot>
                                <tr>
                                  <td className="left sticky">Jami</td>
                                  {model.operations.map((op) => (
                                    <td key={op.id || op.name}>{formatMoney(totals?.operations?.[op.name]?.totalQuantity || 0)}</td>
                                  ))}
                                  <td>{money(totals?.grandTotalAmount || 0)}</td>
                                </tr>
                              </tfoot>
                            </table>
                          </div>
                        )}
                      </section>
                    );
                  })}
                </div>
              )
            )}

            {tab === 'pattalar' && (
              <>
                <div className="archive-filters">
                  <CustomSelect
                    value={modelFilter}
                    ariaLabel="Model bo‘yicha"
                    width="210px"
                    options={[
                      { value: '', label: 'Barcha modellar' },
                      ...ticketModels.map((id) => ({ value: id, label: modelName.get(id) || id }))
                    ]}
                    onChange={(val) => { setModelFilter(val); setLimit(PAGE); }}
                  />
                  <CustomSelect
                    value={statusFilter}
                    ariaLabel="Holati bo‘yicha"
                    width="190px"
                    options={[
                      { value: 'ALL', label: 'Barcha holatlar' },
                      { value: 'COUNTED', label: 'Hisobga olingan' },
                      { value: 'VOIDED', label: 'Bekor qilingan' },
                      { value: 'PENDING', label: 'Sinxronlanmagan' }
                    ]}
                    onChange={(val) => { setStatusFilter(val as StatusFilter); setLimit(PAGE); }}
                  />
                  {dayFilter && (
                    <button type="button" className="archive-chip" onClick={() => setDayFilter('')} title="Sana filtrini olib tashlash">
                      Sana: {formatDay(dayFilter)} <X size={13} />
                    </button>
                  )}
                  <span className="archive-filters-hint">{ticketRows.length} ta patta · {formatMoney(ticketRowsPieces)} dona</span>
                </div>
                {ticketRows.length === 0 ? <div className="archive-empty">Mos patta topilmadi.</div> : (
                  <>
                    <table className="archive-table">
                      <thead>
                        <tr>
                          <th /><th>Patta №</th><th>Partiya</th><th className="left">Model</th><th>Razmer</th><th>Rang</th>
                          <th>Soni</th><th>Ishchilar</th><th>Kiritilgan</th><th>Holati</th>
                        </tr>
                      </thead>
                      <tbody>
                        {ticketRows.slice(0, limit).map((ticket) => {
                          const key = `t:${ticket.id}`;
                          const entries = ticket.entries || [];
                          const people = new Set(entries.map((entry) => entry.workerId)).size;
                          return (
                            <React.Fragment key={key}>
                              <tr className={`clickable ${ticket.status === 'VOIDED' ? 'voided' : ''}`} onClick={() => toggle(key)}
                                aria-expanded={expanded === key}>
                                <td>{entries.length > 0 && (expanded === key ? <ChevronDown size={14} /> : <ChevronRight size={14} />)}</td>
                                <td className="strong">{ticket.pattaNumber}</td>
                                <td>{ticket.partyNumber || '—'}</td>
                                <td className="left">{modelName.get(String(ticket.modelId)) || ticket.modelId}</td>
                                <td>{ticket.size || '—'}</td>
                                <td>{ticket.color || '—'}</td>
                                <td>{formatMoney(num(ticket.qty))}</td>
                                <td>{people}</td>
                                <td>{formatDateTime(ticket.submittedAt)}</td>
                                <td><span className={`archive-status s-${String(ticket.status || 'CONFIRMED').toLowerCase()}`}>{ticketStatusLabel(ticket.status)}</span></td>
                              </tr>
                              {expanded === key && entries.length > 0 && (
                                <tr className="archive-detail-row">
                                  <td colSpan={10}>
                                    <table className="archive-subtable">
                                      <thead><tr><th className="left">Operatsiya</th><th className="left">Ishchi</th><th>Soni</th><th>Narxi</th><th>Summa</th></tr></thead>
                                      <tbody>
                                        {entries.map((entry, index) => {
                                          const qty = num(entry.qty ?? ticket.qty);
                                          const rate = entry.rateSnapshot ?? display.operationRates[String(ticket.modelId)]?.[entry.opName];
                                          const id = Number(entry.workerId);
                                          return (
                                            <tr key={entry.entryId || index}>
                                              <td className="left">{entry.opName}</td>
                                              <td className="left">
                                                <button type="button" className="archive-link" onClick={() => setSelectedWorker(id)}>
                                                  {entry.workerNameSnapshot || workerName.get(id) || `#${entry.workerId}`}
                                                </button>
                                              </td>
                                              <td>{formatMoney(qty)}</td>
                                              <td>{rate == null ? '—' : formatMoney(num(rate))}</td>
                                              <td>{rate == null ? '—' : formatMoney(qty * num(rate))}</td>
                                            </tr>
                                          );
                                        })}
                                      </tbody>
                                    </table>
                                  </td>
                                </tr>
                              )}
                            </React.Fragment>
                          );
                        })}
                      </tbody>
                    </table>
                    {ticketRows.length > limit && (
                      <button type="button" className="period-btn-secondary archive-more" onClick={() => setLimit((n) => n + PAGE)}>
                        Yana ko‘rsatish ({ticketRows.length - limit} ta qoldi)
                      </button>
                    )}
                  </>
                )}
              </>
            )}

            {tab === 'partiyalar' && (
              partyRows.length === 0 ? <div className="archive-empty">Partiyalar yo‘q.</div> : (
                <table className="archive-table">
                  <thead>
                    <tr>
                      <th /><th>Partiya</th><th className="left">Model</th><th>Rang</th><th>Patta soni</th><th>Ish soni</th>
                      <th>Bu oyda topshirilgan</th><th>Pechat qilingan</th><th>Holati</th>
                    </tr>
                  </thead>
                  <tbody>
                    {partyRows.map((party) => {
                      const submitted = ticketsByParty.get(party.id) || ticketsByParty.get(`${party.modelId}:${party.partyNumber}`) || [];
                      const finished = Boolean(party.endedAt) || party.isClosed;
                      const key = `p:${party.id}`;
                      const total = num(party.pattaCount);
                      const sizes = Object.entries(party.sizes || {}).filter(([, count]) => num(count) > 0);
                      const orderedSizes = party.sizeOrder?.length
                        ? party.sizeOrder.map((size) => [size, party.sizes?.[size]] as const).filter(([, count]) => num(count) > 0)
                        : sizes;
                      const canExpand = submitted.length > 0 || orderedSizes.length > 0;
                      return (
                        <React.Fragment key={party.id}>
                          <tr className={canExpand ? 'clickable' : ''} onClick={() => canExpand && toggle(key)} aria-expanded={canExpand ? expanded === key : undefined}>
                            <td>{canExpand && (expanded === key ? <ChevronDown size={14} /> : <ChevronRight size={14} />)}</td>
                            <td className="strong">{party.partyNumber}</td>
                            <td className="left">{party.modelName || modelName.get(String(party.modelId)) || party.modelId}</td>
                            <td>{party.color || '—'}</td>
                            <td>{formatMoney(total)}</td>
                            <td>{formatMoney(num(party.totalIshSoni ?? party.ishSoni))}</td>
                            <td>
                              <span className="archive-progress" title={total ? `${submitted.length} / ${total}` : undefined}>
                                <span className="archive-progress-bar"><span style={{ width: `${total ? Math.min(100, (submitted.length / total) * 100) : 0}%` }} /></span>
                                {submitted.length}{total ? ` / ${total}` : ''}
                              </span>
                            </td>
                            <td>{formatDateTime(party.printedAt)}</td>
                            <td><span className={`archive-status ${finished ? 's-done' : 's-open'}`}>{finished ? 'Yakunlangan' : 'Davom etgan'}</span></td>
                          </tr>
                          {expanded === key && (
                            <tr className="archive-detail-row">
                              <td colSpan={9}>
                                {orderedSizes.length > 0 && (
                                  <div className="archive-sizes">
                                    <span>Razmerlar:</span>
                                    {orderedSizes.map(([size, count]) => <span key={size} className="archive-chip static">{size}: {count}</span>)}
                                  </div>
                                )}
                                {submitted.length > 0 ? (
                                  <table className="archive-subtable">
                                    <thead><tr><th>Patta №</th><th>Razmer</th><th>Soni</th><th>Ishchilar</th><th>Kiritilgan</th></tr></thead>
                                    <tbody>
                                      {submitted.map((ticket) => (
                                        <tr key={ticket.id}>
                                          <td className="strong">{ticket.pattaNumber}</td>
                                          <td>{ticket.size || '—'}</td>
                                          <td>{formatMoney(num(ticket.qty))}</td>
                                          <td>{new Set((ticket.entries || []).map((entry) => entry.workerId)).size}</td>
                                          <td>{formatDateTime(ticket.submittedAt)}</td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                ) : <div className="archive-panel-empty">Bu oyda bu partiyadan patta topshirilmagan.</div>}
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              )
            )}
          </div>

          {selectedRow && (
            <ArchiveWorkerPanel row={selectedRow} display={display} money={money} tickets={tickets}
              modelName={modelName} onClose={() => setSelectedWorker(null)} />
          )}
        </div>
      </div>
    </div>
  );
};
