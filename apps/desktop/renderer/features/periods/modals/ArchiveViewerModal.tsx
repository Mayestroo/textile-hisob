import React, { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Download, X } from 'lucide-react';
import { displayedMoney, payrollDisplay } from '../../../engine/payrollDisplay';
import { formatMoney, formatUzbekDate } from '../../../utils/formatters';
import type { ArchivedPeriodData } from '../../../store/types';
import type { PayrollValuation, Worker } from '../../../types/workbook';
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

type Tab = 'umumiy' | 'modellar' | 'pattalar' | 'partiyalar';
const PAGE = 300;

const num = (value: unknown) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};
const formatDateTime = (value?: string | null) => {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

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
  const [tab, setTab] = useState<Tab>('umumiy');
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);
  const [limit, setLimit] = useState(PAGE);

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

  const q = query.trim().toLowerCase();
  const matches = (...values: unknown[]) => !q || values.some((value) => String(value ?? '').toLowerCase().includes(q));
  const money = (value: number, workerId?: number) => displayedMoney(value,
    workerId === undefined ? display.reportReady : display.ready && display.workerMoneyReady.has(workerId), display.incomplete);
  const switchTab = (next: Tab) => { setTab(next); setExpanded(null); setLimit(PAGE); };
  const toggle = (key: string) => setExpanded((prev) => (prev === key ? null : key));

  const report = display.masterReport;
  const workerRows = report.workers.filter((row) => matches(row.workerName, row.workerId));
  const activeModels = display.displayModels.filter((model) => {
    const totals = display.modelTotals[model.id];
    return (totals?.grandTotalQuantity || 0) > 0 || (totals?.grandTotalAmount || 0) > 0;
  }).filter((model) => matches(model.name, model.id));
  const ticketRows = tickets.filter((ticket) => matches(ticket.pattaNumber, ticket.partyNumber, ticket.size, ticket.color,
    modelName.get(String(ticket.modelId)), ...(ticket.entries || []).map((entry) => entry.workerNameSnapshot || workerName.get(Number(entry.workerId)))));
  const partyRows = parties.filter((party) => matches(party.partyNumber, party.modelName, party.color));
  const ticketsByParty = useMemo(() => {
    const counts = new Map<string, number>();
    for (const ticket of tickets) {
      if (ticket.status === 'VOIDED') continue;
      const key = ticket.partyRecordId || `${ticket.modelId}:${ticket.partyNumber}`;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    return counts;
  }, [tickets]);
  const totalPieces = activeModels.reduce((sum, model) => sum + (display.modelTotals[model.id]?.grandTotalQuantity || 0), 0);

  const tabs: Array<{ id: Tab; label: string; count: number }> = [
    { id: 'umumiy', label: 'Umumiy hisobot', count: report.workers.length },
    { id: 'modellar', label: 'Modellar', count: activeModels.length },
    { id: 'pattalar', label: 'Pattalar', count: tickets.length },
    { id: 'partiyalar', label: 'Partiyalar', count: parties.length }
  ];

  return (
    <div className="archive-viewer-overlay" onClick={(event) => { event.stopPropagation(); onClose(); }}>
      <div className="archive-viewer" role="dialog" aria-label={`${periodName} arxivi`} data-archive-viewer={periodId}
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
            <button type="button" className="period-modal-close-btn" onClick={onClose} title="Yopish" aria-label="Yopish">
              <X size={16} strokeWidth={2.2} />
            </button>
          </div>
        </header>

        <div className="archive-viewer-kpis">
          <div><span>Ishchilar</span><strong>{report.workers.length}</strong></div>
          <div><span>Jami hisoblangan</span><strong>{money(report.totalUmumiy)}</strong></div>
          <div><span>Avans</span><strong>{money(report.totalAvans)}</strong></div>
          <div><span>Jarima</span><strong>{money(report.totalJarima)}</strong></div>
          <div><span>To‘lanadigan</span><strong className="is-positive">{money(report.totalSofFoyda)}</strong></div>
          <div><span>Ish soni</span><strong>{formatMoney(totalPieces)}</strong></div>
          <div><span>Pattalar</span><strong>{tickets.filter((ticket) => ticket.status !== 'VOIDED').length}</strong></div>
        </div>
        {notice && <div role="status" className="archive-viewer-warning">{notice}</div>}

        <div className="archive-viewer-toolbar">
          <div className="archive-viewer-tabs" role="tablist">
            {tabs.map((item) => (
              <button key={item.id} type="button" role="tab" aria-selected={tab === item.id}
                className={`archive-viewer-tab ${tab === item.id ? 'active' : ''}`} onClick={() => switchTab(item.id)}>
                {item.label} <span>{item.count}</span>
              </button>
            ))}
          </div>
          <input className="period-modal-input archive-viewer-search" value={query} placeholder="Qidirish…"
            onChange={(event) => { setQuery(event.target.value); setLimit(PAGE); }} />
        </div>

        <div className="archive-viewer-body">
          {tab === 'umumiy' && (
            <table className="archive-table">
              <thead>
                <tr>
                  <th />
                  <th>№</th><th className="left">Ishchi</th><th>Ishbay</th><th>Oklad</th><th>Umumiy</th><th>Foiz 1%</th>
                  <th>Magazin</th><th>Staj</th><th>Avans</th><th>Jarima</th><th>To‘lanadigan</th>
                </tr>
              </thead>
              <tbody>
                {workerRows.map((row, index) => {
                  const key = `w:${row.workerId}`;
                  const models = display.displayModels.filter((model) => num(row.earningsByModel?.[model.id]) !== 0);
                  return (
                    <React.Fragment key={key}>
                      <tr className="clickable" onClick={() => toggle(key)}>
                        <td>{models.length > 0 && (expanded === key ? <ChevronDown size={14} /> : <ChevronRight size={14} />)}</td>
                        <td>{index + 1}</td>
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
                      </tr>
                      {expanded === key && models.length > 0 && (
                        <tr className="archive-detail-row">
                          <td colSpan={12}>
                            <table className="archive-subtable">
                              <thead><tr><th className="left">Model</th><th>Ish soni</th><th>Summa</th></tr></thead>
                              <tbody>
                                {models.map((model) => {
                                  const pieces = model.operations.reduce((sum, op) =>
                                    sum + num(display.cellQuantity(model.id, row.workerId, op.name)), 0);
                                  return (
                                    <tr key={model.id}>
                                      <td className="left">{model.name}</td>
                                      <td>{formatMoney(pieces)}</td>
                                      <td>{money(num(row.earningsByModel?.[model.id]), row.workerId)}</td>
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
              <tfoot>
                <tr>
                  <td /><td /><td className="left">Jami</td>
                  <td>{money(report.totalPieceworkGross)}</td><td>{money(report.totalOklad)}</td>
                  <td>{money(report.totalUmumiy)}</td><td>{money(report.totalFoiz)}</td>
                  <td>{money(report.totalMagazin)}</td><td>{money(report.totalStaj)}</td>
                  <td>{money(report.totalAvans)}</td><td>{money(report.totalJarima)}</td>
                  <td>{money(report.totalSofFoyda)}</td>
                </tr>
              </tfoot>
            </table>
          )}

          {tab === 'modellar' && (
            activeModels.length === 0 ? <div className="archive-empty">Bu oyda modellar bo‘yicha ish kiritilmagan.</div> : (
              <div className="archive-model-list">
                {activeModels.map((model) => {
                  const totals = display.modelTotals[model.id];
                  const key = `m:${model.id}`;
                  const modelWorkers = workers.filter((worker) => model.operations.some((op) =>
                    num(display.cellQuantity(model.id, worker.id, op.name)) > 0));
                  return (
                    <section key={key} className="archive-model">
                      <button type="button" className="archive-model-head" onClick={() => toggle(key)}>
                        {expanded === key ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                        <strong>{model.name}</strong>
                        <span>{formatMoney(totals?.grandTotalQuantity || 0)} dona · {modelWorkers.length} ishchi</span>
                        <span className="archive-model-sum">{money(totals?.grandTotalAmount || 0)}</span>
                      </button>
                      <table className="archive-table compact">
                        <thead><tr><th className="left">Operatsiya</th><th>Narxi</th><th>Jami soni</th><th>Jami summa</th></tr></thead>
                        <tbody>
                          {model.operations.map((op) => {
                            const rate = display.operationRates[model.id]?.[op.name];
                            const opTotals = totals?.operations?.[op.name];
                            return (
                              <tr key={op.id || op.name}>
                                <td className="left">{op.name}</td>
                                <td>{rate === null || rate === undefined ? 'Noma’lum' : formatMoney(rate)}</td>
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
                                <tr key={worker.id}>
                                  <td className="left sticky strong">{worker.name}</td>
                                  {model.operations.map((op) => {
                                    const qty = num(display.cellQuantity(model.id, worker.id, op.name));
                                    return <td key={op.id || op.name} className={qty ? '' : 'muted'}>{qty ? formatMoney(qty) : '·'}</td>;
                                  })}
                                  <td className="strong">{money(totals?.workerTotals?.[worker.id]?.totalEarnings || 0, worker.id)}</td>
                                </tr>
                              ))}
                            </tbody>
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
            ticketRows.length === 0 ? <div className="archive-empty">Bu oyda patta kiritilmagan.</div> : (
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
                          <tr className={`clickable ${ticket.status === 'VOIDED' ? 'voided' : ''}`} onClick={() => toggle(key)}>
                            <td>{entries.length > 0 && (expanded === key ? <ChevronDown size={14} /> : <ChevronRight size={14} />)}</td>
                            <td className="strong">{ticket.pattaNumber}</td>
                            <td>{ticket.partyNumber || '—'}</td>
                            <td className="left">{modelName.get(String(ticket.modelId)) || ticket.modelId}</td>
                            <td>{ticket.size || '—'}</td>
                            <td>{ticket.color || '—'}</td>
                            <td>{formatMoney(num(ticket.qty))}</td>
                            <td>{people}</td>
                            <td>{formatDateTime(ticket.submittedAt)}</td>
                            <td>{ticket.status === 'VOIDED' ? 'Bekor qilingan' : ticket.status === 'PENDING_SYNC' ? 'Sinxron kutilmoqda' : 'Kiritilgan'}</td>
                          </tr>
                          {expanded === key && entries.length > 0 && (
                            <tr className="archive-detail-row">
                              <td colSpan={10}>
                                <table className="archive-subtable">
                                  <thead><tr><th className="left">Operatsiya</th><th className="left">Ishchi</th><th>Soni</th></tr></thead>
                                  <tbody>
                                    {entries.map((entry, index) => (
                                      <tr key={entry.entryId || index}>
                                        <td className="left">{entry.opName}</td>
                                        <td className="left">{entry.workerNameSnapshot || workerName.get(Number(entry.workerId)) || `#${entry.workerId}`}</td>
                                        <td>{formatMoney(num(entry.qty ?? ticket.qty))}</td>
                                      </tr>
                                    ))}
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
            )
          )}

          {tab === 'partiyalar' && (
            partyRows.length === 0 ? <div className="archive-empty">Partiyalar yo‘q.</div> : (
              <table className="archive-table">
                <thead>
                  <tr>
                    <th>Partiya</th><th className="left">Model</th><th>Rang</th><th>Patta soni</th><th>Ish soni</th>
                    <th>Bu oyda topshirilgan</th><th>Pechat qilingan</th><th>Holati</th>
                  </tr>
                </thead>
                <tbody>
                  {partyRows.map((party) => {
                    const submitted = ticketsByParty.get(party.id) || ticketsByParty.get(`${party.modelId}:${party.partyNumber}`) || 0;
                    const finished = Boolean(party.endedAt) || party.isClosed;
                    return (
                      <tr key={party.id}>
                        <td className="strong">{party.partyNumber}</td>
                        <td className="left">{party.modelName || modelName.get(String(party.modelId)) || party.modelId}</td>
                        <td>{party.color || '—'}</td>
                        <td>{formatMoney(num(party.pattaCount))}</td>
                        <td>{formatMoney(num(party.totalIshSoni ?? party.ishSoni))}</td>
                        <td>{submitted}</td>
                        <td>{formatDateTime(party.printedAt)}</td>
                        <td>{finished ? 'Yakunlangan' : 'Davom etgan'}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )
          )}
        </div>
      </div>
    </div>
  );
};
