import React, { useMemo } from 'react';
import { X } from 'lucide-react';
import { formatMoney } from '../../../utils/formatters';
import type { SubmittedTicketRecord } from '../../../types/workbook';
import {
  formatDateTime, isCounted, num,
  type ArchiveDisplay, type ArchiveReportRow, type MoneyFormatter
} from './archiveViewerShared';

interface Props {
  row: ArchiveReportRow;
  display: ArchiveDisplay;
  money: MoneyFormatter;
  tickets: SubmittedTicketRecord[];
  modelName: Map<string, string>;
  onClose: () => void;
}

/**
 * Everything the closed month says about one worker: how the pay was built,
 * what was done per model and operation, and which pattas carry that work.
 */
export const ArchiveWorkerPanel: React.FC<Props> = ({ row, display, money, tickets, modelName, onClose }) => {
  const id = row.workerId;
  const pay = (value: number) => money(value, id);

  const models = useMemo(() => display.displayModels.map((model) => {
    const ops = model.operations.map((op) => {
      const qty = num(display.cellQuantity(model.id, id, op.name));
      const amount = display.cellAmount(model.id, id, op.name);
      return { name: op.name, key: op.id || op.name, qty, amount, rate: display.operationRates[model.id]?.[op.name] };
    }).filter((op) => op.qty !== 0 || num(op.amount) !== 0);
    const earnings = num(row.earningsByModel?.[model.id]);
    return { id: model.id, name: model.name, ops, earnings, pieces: ops.reduce((sum, op) => sum + op.qty, 0) };
  }).filter((model) => model.ops.length > 0 || model.earnings !== 0), [display, id, row.earningsByModel]);

  const entries = useMemo(() => tickets.flatMap((ticket) => (ticket.entries || [])
    .filter((entry) => Number(entry.workerId) === id)
    .map((entry, index) => ({ ticket, entry, key: `${ticket.id}:${entry.entryId || index}` }))), [tickets, id]);
  const countedEntries = entries.filter(({ ticket }) => isCounted(ticket));
  const pattaCount = new Set(countedEntries.map(({ ticket }) => ticket.id)).size;
  const totalPieces = models.reduce((sum, model) => sum + model.pieces, 0);

  const deductions = [
    { label: 'Foiz 1%', value: row.foiz },
    { label: 'Magazin', value: row.magazin },
    { label: 'Staj', value: row.staj },
    { label: 'Avans', value: row.avans },
    { label: 'Jarima', value: row.jarima }
  ];
  const totalDeductions = deductions.reduce((sum, item) => sum + num(item.value), 0);

  return (
    <aside className="archive-panel" role="complementary" aria-label={`${row.workerName} tafsilotlari`}>
      <header className="archive-panel-head">
        <div>
          <div className="archive-panel-title">{row.workerName}</div>
          <div className="archive-panel-sub">ID: {id} · {formatMoney(totalPieces)} dona · {pattaCount} ta patta</div>
        </div>
        <button type="button" className="period-modal-close-btn" onClick={onClose} title="Panelni yopish" aria-label="Panelni yopish">
          <X size={16} strokeWidth={2.2} />
        </button>
      </header>

      <div className="archive-panel-body">
        <section className="archive-panel-net">
          <span>To‘lanadigan</span>
          <strong className={row.sofFoyda < 0 ? 'is-negative' : 'is-positive'}>{pay(row.sofFoyda)}</strong>
          {row.sofFoyda < 0 && <em>Ishchi korxonadan qarzdor bo‘lib qolgan</em>}
        </section>

        <section>
          <h4>Hisob-kitob</h4>
          <dl className="archive-ledger">
            <div><dt>Ishbay</dt><dd>{pay(row.pieceworkGross)}</dd></div>
            <div><dt>Oklad</dt><dd>{pay(row.oklad)}</dd></div>
            <div className="sum"><dt>Jami hisoblangan</dt><dd>{pay(row.umumiy)}</dd></div>
            {deductions.map((item) => (
              <div key={item.label} className={num(item.value) ? 'minus' : 'minus zero'}>
                <dt>− {item.label}</dt><dd>{pay(item.value)}</dd>
              </div>
            ))}
            <div className="sum"><dt>Jami ushlanma</dt><dd>{pay(totalDeductions)}</dd></div>
            <div className="total"><dt>To‘lanadigan</dt><dd>{pay(row.sofFoyda)}</dd></div>
          </dl>
        </section>

        <section>
          <h4>Modellar va operatsiyalar</h4>
          {models.length === 0 ? <div className="archive-panel-empty">Bu oyda ishbay ish yo‘q.</div> : models.map((model) => (
            <div key={model.id} className="archive-panel-model">
              <div className="archive-panel-model-head">
                <strong>{model.name}</strong>
                <span>{formatMoney(model.pieces)} dona</span>
                <span className="sum">{pay(model.earnings)}</span>
              </div>
              <table className="archive-subtable wide">
                <thead><tr><th className="left">Operatsiya</th><th>Narxi</th><th>Soni</th><th>Summa</th></tr></thead>
                <tbody>
                  {model.ops.map((op) => (
                    <tr key={op.key}>
                      <td className="left">{op.name}</td>
                      <td>{op.rate === null || op.rate === undefined ? 'Noma’lum' : formatMoney(op.rate)}</td>
                      <td>{formatMoney(op.qty)}</td>
                      <td>{op.amount === null ? 'Noma’lum' : pay(num(op.amount))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
        </section>

        <section>
          <h4>Pattalardagi ishlari <span className="archive-panel-count">{entries.length}</span></h4>
          {entries.length === 0 ? <div className="archive-panel-empty">Pattalarda bu ishchi qayd etilmagan.</div> : (
            <table className="archive-subtable wide">
              <thead><tr><th>Patta №</th><th className="left">Model</th><th className="left">Operatsiya</th><th>Soni</th><th>Sana</th></tr></thead>
              <tbody>
                {entries.map(({ ticket, entry, key }) => (
                  <tr key={key} className={isCounted(ticket) ? '' : 'voided'} title={isCounted(ticket) ? undefined : 'Bekor qilingan patta'}>
                    <td className="strong">{ticket.pattaNumber}</td>
                    <td className="left">{modelName.get(String(ticket.modelId)) || ticket.modelId}</td>
                    <td className="left">{entry.opName}</td>
                    <td>{formatMoney(num(entry.qty ?? ticket.qty))}</td>
                    <td>{formatDateTime(ticket.submittedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      </div>
    </aside>
  );
};
