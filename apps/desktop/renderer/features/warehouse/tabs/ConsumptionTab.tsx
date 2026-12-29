import React, { useCallback, useEffect, useState } from 'react';
import { CustomDatePicker } from '../../../components/ui/CustomDatePicker';
import { Alerts, useAction, type WarehouseContext } from '../WarehouseView';
import { formatKg, todayIso, warehouseCall } from '../warehouseApi';

interface Consumption {
  from: string; to: string; totalKg: number;
  byModel: { modelId: string; modelName: string | null; color: string; cuttings: number; consumedKg: number }[];
  byCutter: { cutterId: string; name: string | null; cuttings: number; consumedKg: number }[];
}

function monthStart(): string {
  return `${todayIso().slice(0, 8)}01`;
}

/** Fabric used by closed cuttings (taken minus returned leftover), per model and per cutter. */
export const ConsumptionTab: React.FC<{ ctx: WarehouseContext }> = ({ ctx }) => {
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(todayIso());
  const [data, setData] = useState<Consumption | null>(null);
  const action = useAction();

  const load = useCallback(() => action.run(async () => {
    setData(await warehouseCall<Consumption>(ctx.companyId, 'GET',
      `/api/warehouse/consumption?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`));
  }), [ctx.companyId, from, to]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { void load(); }, [load]);

  return (
    <>
      <div className="wh-card">
        <div className="wh-row">
          <div className="wh-field" style={{ minWidth: 155 }}><span>Dan</span><CustomDatePicker value={from} onChange={setFrom} required ariaLabel="Dan" /></div>
          <div className="wh-field" style={{ minWidth: 155 }}><span>Gacha</span><CustomDatePicker value={to} onChange={setTo} required ariaLabel="Gacha" /></div>
          {data && <div className="wh-total" style={{ margin: 0 }}><div>Jami sarf<b>{formatKg(data.totalKg)}</b></div></div>}
        </div>
        <div className="wh-muted" style={{ fontSize: 12, marginTop: 6 }}>
          Sarf rulon bichuvdan qaytganda yoki «to‘liq ishlatildi» deyilganda hisoblanadi. Hozir bichuvda turgan rulonlar bu yerda yo‘q.
        </div>
      </div>
      <Alerts error={action.error} />
      {data && (
        <div className="wh-grid-2" style={{ gridTemplateColumns: '1fr 1fr', marginTop: 14 }}>
          <div className="wh-card">
            <h2>Model bo‘yicha</h2>
            {data.byModel.length === 0 ? <div className="wh-empty">Bu davrda sarf yo‘q.</div> : (
              <table className="wh-table">
                <thead><tr><th>Model</th><th>Rang</th><th className="wh-num">Bichishlar</th><th className="wh-num">Sarf</th></tr></thead>
                <tbody>{data.byModel.map((row) => (
                  <tr key={`${row.modelId}|${row.color}`}><td><b>{row.modelName || row.modelId}</b></td><td>{row.color}</td>
                    <td className="wh-num">{row.cuttings}</td><td className="wh-num">{formatKg(row.consumedKg)}</td></tr>
                ))}</tbody>
              </table>
            )}
          </div>
          <div className="wh-card">
            <h2>Bichuvchi bo‘yicha</h2>
            {data.byCutter.length === 0 ? <div className="wh-empty">Bu davrda sarf yo‘q.</div> : (
              <table className="wh-table">
                <thead><tr><th>Bichuvchi</th><th className="wh-num">Bichishlar</th><th className="wh-num">Sarf</th></tr></thead>
                <tbody>{data.byCutter.map((row) => (
                  <tr key={row.cutterId}><td>{row.name || '—'}</td><td className="wh-num">{row.cuttings}</td><td className="wh-num">{formatKg(row.consumedKg)}</td></tr>
                ))}</tbody>
              </table>
            )}
          </div>
        </div>
      )}
    </>
  );
};
