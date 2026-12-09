import React, { useMemo } from 'react';
import { AlertTriangle, ChevronRight } from 'lucide-react';
import { formatMoney } from '../../../utils/formatters';
import type { ModelConfig, SubmittedTicketRecord } from '../../../types/workbook';
import {
  dayKey, formatDay, isCounted, num, share,
  type ArchiveDisplay, type MoneyFormatter
} from './archiveViewerShared';

interface Props {
  display: ArchiveDisplay;
  money: MoneyFormatter;
  activeModels: ModelConfig[];
  tickets: SubmittedTicketRecord[];
  startDate?: string;
  endDate?: string | null;
  onOpenWorker: (workerId: number) => void;
  onOpenModel: (modelId: string) => void;
  onOpenDay: (day: string) => void;
  onOpenPattas: (status: 'VOIDED' | 'PENDING') => void;
  onShowDebtors: () => void;
}

const TOP = 8;
const MAX_CHART_DAYS = 62;

/** Every calendar day from start to end inclusive, or [] when the range is unusable. */
function daysBetween(start: string, end: string): string[] {
  const from = new Date(`${start}T00:00:00`);
  const to = new Date(`${end}T00:00:00`);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to < from) return [];
  const days: string[] = [];
  for (const d = new Date(from); d <= to && days.length <= MAX_CHART_DAYS; d.setDate(d.getDate() + 1)) {
    days.push(dayKey(d.toISOString()));
  }
  return days.length > MAX_CHART_DAYS ? [] : days;
}

/** The month at a glance: where the money went, who and what earned it, and how the pattas came in. */
export const ArchiveOverview: React.FC<Props> = ({
  display, money, activeModels, tickets, startDate, endDate,
  onOpenWorker, onOpenModel, onOpenDay, onOpenPattas, onShowDebtors
}) => {
  const report = display.masterReport;

  const ledger = [
    { label: 'Ishbay', value: report.totalPieceworkGross, kind: 'plus' },
    { label: 'Oklad', value: report.totalOklad, kind: 'plus' },
    { label: 'Foiz 1%', value: report.totalFoiz, kind: 'minus' },
    { label: 'Magazin', value: report.totalMagazin, kind: 'minus' },
    { label: 'Staj', value: report.totalStaj, kind: 'minus' },
    { label: 'Avans', value: report.totalAvans, kind: 'minus' },
    { label: 'Jarima', value: report.totalJarima, kind: 'minus' }
  ];
  const ledgerMax = Math.max(report.totalUmumiy, ...ledger.map((item) => num(item.value)));
  const totalDeductions = ledger.filter((item) => item.kind === 'minus').reduce((sum, item) => sum + num(item.value), 0);

  const models = activeModels.map((model) => ({
    id: model.id, name: model.name,
    pieces: display.modelTotals[model.id]?.grandTotalQuantity || 0,
    amount: display.modelTotals[model.id]?.grandTotalAmount || 0
  })).sort((a, b) => b.amount - a.amount || b.pieces - a.pieces);
  const modelsAmount = models.reduce((sum, model) => sum + model.amount, 0);
  const modelMax = Math.max(0, ...models.map((model) => model.amount));

  const topWorkers = [...report.workers].sort((a, b) => b.umumiy - a.umumiy).slice(0, TOP);
  const workerMax = Math.max(0, ...topWorkers.map((row) => row.umumiy));
  const debtors = report.workers.filter((row) => row.sofFoyda < 0);
  const average = report.workers.length ? report.totalSofFoyda / report.workers.length : 0;

  const counted = useMemo(() => tickets.filter(isCounted), [tickets]);
  const voided = tickets.length - counted.length;
  const pending = tickets.filter((ticket) => ticket.status === 'PENDING_SYNC' || ticket.status === 'PENDING_DELETE' || ticket.status === 'CONFLICT').length;
  const unknownRates = activeModels.reduce((sum, model) => sum + model.operations
    .filter((op) => display.operationRates[model.id]?.[op.name] == null).length, 0);

  const daily = useMemo(() => {
    const counts = new Map<string, { pattas: number; pieces: number }>();
    for (const ticket of counted) {
      const key = dayKey(ticket.submittedAt);
      if (!key) continue;
      const day = counts.get(key) || { pattas: 0, pieces: 0 };
      day.pattas += 1;
      day.pieces += num(ticket.qty);
      counts.set(key, day);
    }
    const seen = [...counts.keys()].sort();
    const start = startDate || seen[0];
    const end = endDate || seen[seen.length - 1];
    let days = start && end ? daysBetween(start.slice(0, 10), end.slice(0, 10)) : [];
    if (days.length === 0 || seen.some((key) => !days.includes(key))) days = [...new Set([...days, ...seen])].sort();
    return days.map((key) => ({ key, ...(counts.get(key) || { pattas: 0, pieces: 0 }) }));
  }, [counted, startDate, endDate]);
  const dayMax = Math.max(0, ...daily.map((day) => day.pattas));
  const workDays = daily.filter((day) => day.pattas > 0);
  const busiest = workDays.reduce<typeof workDays[number] | null>((best, day) => (!best || day.pattas > best.pattas ? day : best), null);

  const alerts: Array<{ text: string; action?: () => void }> = [];
  if (debtors.length) alerts.push({ text: `${debtors.length} nafar ishchining to‘lanadigan summasi manfiy (qarzdor)`, action: onShowDebtors });
  if (voided) alerts.push({ text: `${voided} ta patta bekor qilingan`, action: () => onOpenPattas('VOIDED') });
  if (pending) alerts.push({ text: `${pending} ta patta oy yopilganda sinxronlanmagan edi`, action: () => onOpenPattas('PENDING') });
  if (unknownRates) alerts.push({ text: `${unknownRates} ta operatsiya narxi noma’lum` });

  return (
    <div className="archive-overview">
      <section className="archive-card">
        <h3>Hisob tarkibi</h3>
        <div className="archive-ledger-chart">
          {ledger.slice(0, 2).map((item) => (
            <LedgerBar key={item.label} label={item.label} value={money(item.value)} width={share(item.value, ledgerMax)} kind="plus" />
          ))}
          <LedgerBar label="Jami hisoblangan" value={money(report.totalUmumiy)} width={share(report.totalUmumiy, ledgerMax)} kind="sum" />
          {ledger.slice(2).map((item) => (
            <LedgerBar key={item.label} label={`− ${item.label}`} value={money(item.value)} width={share(item.value, ledgerMax)} kind="minus" />
          ))}
          <LedgerBar label="Jami ushlanma" value={money(totalDeductions)} width={share(totalDeductions, ledgerMax)} kind="minus-sum" />
          <LedgerBar label="To‘lanadigan" value={money(report.totalSofFoyda)} width={share(report.totalSofFoyda, ledgerMax)} kind="total" />
        </div>
        <div className="archive-card-foot">
          O‘rtacha bir ishchiga: <strong>{money(average)}</strong>
        </div>
      </section>

      <section className="archive-card">
        <h3>Diqqat talab qiladi</h3>
        {alerts.length === 0 ? (
          <div className="archive-ok">Hammasi joyida: qarzdor ishchi, bekor qilingan yoki sinxronlanmagan patta yo‘q.</div>
        ) : (
          <ul className="archive-alerts">
            {alerts.map((alert) => (
              <li key={alert.text}>
                {alert.action ? (
                  <button type="button" onClick={alert.action}>
                    <AlertTriangle size={15} aria-hidden /> <span>{alert.text}</span> <ChevronRight size={15} aria-hidden />
                  </button>
                ) : (
                  <div><AlertTriangle size={15} aria-hidden /> <span>{alert.text}</span></div>
                )}
              </li>
            ))}
          </ul>
        )}
        <dl className="archive-facts">
          <div><dt>Ish kunlari</dt><dd>{workDays.length}</dd></div>
          <div><dt>Kuniga o‘rtacha patta</dt><dd>{workDays.length ? formatMoney(Math.round(counted.length / workDays.length)) : '—'}</dd></div>
          <div><dt>Eng faol kun</dt><dd>{busiest ? `${formatDay(busiest.key)} · ${busiest.pattas} ta` : '—'}</dd></div>
          <div><dt>Faol modellar</dt><dd>{models.length}</dd></div>
        </dl>
      </section>

      <section className="archive-card">
        <h3>Modellar bo‘yicha</h3>
        {models.length === 0 ? <div className="archive-panel-empty">Modellar bo‘yicha ish kiritilmagan.</div> : (
          <ul className="archive-rank">
            {models.map((model) => (
              <li key={model.id}>
                <button type="button" onClick={() => onOpenModel(model.id)} title={`${model.name}: ${formatMoney(model.pieces)} dona`}>
                  <span className="name">{model.name}</span>
                  <span className="meta">{formatMoney(model.pieces)} dona{modelsAmount > 0 ? ` · ${Math.round((model.amount / modelsAmount) * 100)}%` : ''}</span>
                  <span className="value">{money(model.amount)}</span>
                  <span className="track"><span className="fill" style={{ width: `${share(model.amount, modelMax)}%` }} /></span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="archive-card">
        <h3>Eng ko‘p ishlaganlar</h3>
        {topWorkers.length === 0 ? <div className="archive-panel-empty">Ishchilar yo‘q.</div> : (
          <ul className="archive-rank">
            {topWorkers.map((row, index) => (
              <li key={row.workerId}>
                <button type="button" onClick={() => onOpenWorker(row.workerId)} title="Batafsil ko‘rish">
                  <span className="name"><em>{index + 1}.</em> {row.workerName}</span>
                  <span className="meta">To‘lanadigan: {money(row.sofFoyda, row.workerId)}</span>
                  <span className="value">{money(row.umumiy, row.workerId)}</span>
                  <span className="track"><span className="fill" style={{ width: `${share(row.umumiy, workerMax)}%` }} /></span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="archive-card wide">
        <h3>Kunlik topshirilgan pattalar</h3>
        {workDays.length === 0 ? <div className="archive-panel-empty">Bu oyda patta topshirilmagan.</div> : (
          <>
            <div className="archive-days" role="list" aria-label="Kunlar bo‘yicha pattalar">
              {daily.map((day) => {
                const date = new Date(`${day.key}T00:00:00`);
                const weekend = date.getDay() === 0;
                return (
                  <button key={day.key} type="button" role="listitem" className={`archive-day ${weekend ? 'weekend' : ''}`}
                    disabled={day.pattas === 0} onClick={() => onOpenDay(day.key)}
                    title={`${formatDay(day.key)}: ${day.pattas} ta patta, ${formatMoney(day.pieces)} dona`}
                    aria-label={`${formatDay(day.key)}: ${day.pattas} ta patta`}>
                    <span className="archive-day-value">{day.pattas > 0 && day.pattas === dayMax ? day.pattas : ''}</span>
                    <span className="archive-day-bar"><span style={{ height: `${share(day.pattas, dayMax)}%` }} /></span>
                    <span className="archive-day-label">{day.key.slice(8)}</span>
                  </button>
                );
              })}
            </div>
            <div className="archive-card-foot">Ustunni bosing — o‘sha kunning pattalari ochiladi. Yakshanba kunlari och rangda.</div>
          </>
        )}
      </section>
    </div>
  );
};

const LedgerBar: React.FC<{ label: string; value: string; width: number; kind: string }> = ({ label, value, width, kind }) => (
  <div className={`archive-ledger-row ${kind}`}>
    <span className="label">{label}</span>
    <span className="track"><span className="fill" style={{ width: `${width}%` }} /></span>
    <span className="value">{value}</span>
  </div>
);
