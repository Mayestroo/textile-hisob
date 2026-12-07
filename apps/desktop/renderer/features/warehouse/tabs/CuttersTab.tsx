import React, { useCallback, useEffect, useState } from 'react';
import { Alerts, useAction, type WarehouseContext } from '../WarehouseView';
import { warehouseCall, warehouseMessage, type Cutter } from '../warehouseApi';

const PIN_PATTERN = /^\d{4,6}$/;

/** Cutters log in on a scanner with their own PIN; every scan is recorded under their name. */
export const CuttersTab: React.FC<{ ctx: WarehouseContext }> = ({ ctx }) => {
  const [cutters, setCutters] = useState<Cutter[]>([]);
  const [name, setName] = useState('');
  const [pin, setPin] = useState('');
  const [pinFor, setPinFor] = useState<Cutter | null>(null);
  const [newPin, setNewPin] = useState('');
  const action = useAction();

  const load = useCallback(async () => {
    const data = await warehouseCall<{ cutters: Cutter[] }>(ctx.companyId, 'GET', '/api/warehouse/cutters');
    setCutters(data.cutters);
  }, [ctx.companyId]);

  useEffect(() => { void action.run(load); }, [load]); // eslint-disable-line react-hooks/exhaustive-deps

  const create = () => action.run(async () => {
    if (!name.trim()) throw new Error(warehouseMessage('INVALID_CUTTER_NAME'));
    if (!PIN_PATTERN.test(pin)) throw new Error(warehouseMessage('INVALID_PIN'));
    await warehouseCall(ctx.companyId, 'POST', '/api/warehouse/cutters', { name: name.trim(), pin });
    setName(''); setPin('');
    await load();
  }, 'Bichuvchi qo‘shildi. PIN kodni unga ayting.');

  const changePin = () => action.run(async () => {
    if (!pinFor) return;
    if (!PIN_PATTERN.test(newPin)) throw new Error(warehouseMessage('INVALID_PIN'));
    await warehouseCall(ctx.companyId, 'POST', `/api/warehouse/cutters/${encodeURIComponent(pinFor.cutterId)}/pin`, { pin: newPin });
    setPinFor(null); setNewPin('');
  }, 'PIN almashtirildi. Eski kirishlar yopildi.');

  const deactivate = (cutter: Cutter) => {
    if (!window.confirm(`${cutter.name} o‘chirilsinmi? U endi skanerga kira olmaydi, tarixi saqlanadi.`)) return;
    void action.run(async () => {
      await warehouseCall(ctx.companyId, 'POST', `/api/warehouse/cutters/${encodeURIComponent(cutter.cutterId)}/deactivate`);
      await load();
    }, `${cutter.name} o‘chirildi.`);
  };

  return (
    <div className="wh-card">
      <Alerts error={action.error} notice={action.notice} />
      <div className="wh-row" style={{ marginBottom: 14 }}>
        <label className="wh-field" style={{ minWidth: 220 }}><span>Ism</span>
          <input className="wh-input" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} /></label>
        <label className="wh-field"><span>PIN (4–6 raqam)</span>
          <input className="wh-input" type="password" inputMode="numeric" value={pin} maxLength={6}
            onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void create(); } }} /></label>
        <button type="button" className="wh-btn wh-btn-primary" disabled={action.busy} onClick={() => void create()}>Bichuvchi qo‘shish</button>
      </div>

      {cutters.length === 0 ? <div className="wh-empty">Hali bichuvchi yo‘q.</div> : (
        <table className="wh-table">
          <thead><tr><th>Ism</th><th>Holat</th><th>Qo‘shilgan</th><th /></tr></thead>
          <tbody>
            {cutters.map((cutter) => (
              <tr key={cutter.cutterId}>
                <td><b>{cutter.name}</b></td>
                <td>{cutter.isActive ? <span className="wh-badge wh-badge-IN_STOCK">Faol</span> : <span className="wh-badge wh-badge-USED_UP">O‘chirilgan</span>}</td>
                <td className="wh-muted">{new Date(cutter.createdAt).toLocaleDateString('ru-RU')}</td>
                <td style={{ textAlign: 'right' }}>
                  {cutter.isActive && pinFor?.cutterId === cutter.cutterId ? (
                    <span className="wh-row" style={{ justifyContent: 'flex-end' }}>
                      <input className="wh-input" type="password" inputMode="numeric" placeholder="Yangi PIN" value={newPin} maxLength={6}
                        autoFocus onChange={(e) => setNewPin(e.target.value.replace(/\D/g, ''))} style={{ width: 120 }} />
                      <button type="button" className="wh-btn wh-btn-primary" disabled={action.busy} onClick={() => void changePin()}>Saqlash</button>
                      <button type="button" className="wh-btn" onClick={() => setPinFor(null)}>Bekor</button>
                    </span>
                  ) : cutter.isActive && (
                    <span className="wh-row" style={{ justifyContent: 'flex-end' }}>
                      <button type="button" className="wh-btn" onClick={() => { setPinFor(cutter); setNewPin(''); }}>PIN almashtirish</button>
                      <button type="button" className="wh-btn wh-btn-danger" onClick={() => deactivate(cutter)}>O‘chirish</button>
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
};
