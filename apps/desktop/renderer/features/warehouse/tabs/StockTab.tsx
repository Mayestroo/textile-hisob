import React, { useCallback, useEffect, useState } from 'react';
import { Alerts, useAction, type WarehouseContext } from '../WarehouseView';
import { formatKg, warehouseCall, type StockRow } from '../warehouseApi';

interface StockData {
  rows: StockRow[];
  totals: { rollsInStock: number; kgInStock: number; rollsInCutting: number; kgInCutting: number };
}

/** Fabric in the warehouse and on cutting tables, per model, color and fabric type. */
export const StockTab: React.FC<{ ctx: WarehouseContext }> = ({ ctx }) => {
  const [data, setData] = useState<StockData | null>(null);
  const [filter, setFilter] = useState('');
  const action = useAction();

  const load = useCallback(() => action.run(async () => {
    setData(await warehouseCall<StockData>(ctx.companyId, 'GET', '/api/warehouse/stock'));
  }), [ctx.companyId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { void load(); }, [load]);

  const needle = filter.trim().toLowerCase();
  const rows = (data?.rows || []).filter((row) => !needle
    || `${row.modelName} ${row.color} ${row.fabricTypeName}`.toLowerCase().includes(needle));

  return (
    <div className="wh-card">
      <Alerts error={action.error} />
      {data && (
        <div className="wh-total">
          <div>Omborda<b>{data.totals.rollsInStock} rulon · {formatKg(data.totals.kgInStock)}</b></div>
          <div>Bichuvda<b>{data.totals.rollsInCutting} rulon · {formatKg(data.totals.kgInCutting)}</b></div>
        </div>
      )}
      <div className="wh-row" style={{ marginBottom: 10 }}>
        <input className="wh-input" placeholder="Model, rang yoki mato bo‘yicha qidirish" value={filter}
          onChange={(e) => setFilter(e.target.value)} style={{ minWidth: 280 }} />
        <button type="button" className="wh-btn" disabled={action.busy} onClick={() => void load()}>Yangilash</button>
      </div>
      {data && rows.length === 0 ? <div className="wh-empty">Omborda mato yo‘q.</div> : (
        <table className="wh-table">
          <thead><tr>
            <th>Model</th><th>Rang</th><th>Mato</th>
            <th className="wh-num">Omborda, rulon</th><th className="wh-num">Omborda, kg</th>
            <th className="wh-num">Bichuvda, rulon</th><th className="wh-num">Bichuvda, kg</th>
          </tr></thead>
          <tbody>
            {rows.map((row) => (
              <tr key={`${row.modelId}|${row.color}|${row.fabricTypeId}`}>
                <td><b>{row.modelName}</b></td><td>{row.color}</td><td>{row.fabricTypeName}</td>
                <td className="wh-num">{row.rollsInStock}</td><td className="wh-num">{formatKg(row.kgInStock)}</td>
                <td className="wh-num">{row.rollsInCutting || '—'}</td><td className="wh-num">{row.rollsInCutting ? formatKg(row.kgInCutting) : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
};
