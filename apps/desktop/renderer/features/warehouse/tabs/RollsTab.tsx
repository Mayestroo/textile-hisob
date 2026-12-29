import React, { useCallback, useEffect, useState } from 'react';
import { CustomSelect } from '../../../components/ui/CustomSelect';
import { Alerts, useAction, type WarehouseContext } from '../WarehouseView';
import {
  formatKg, MOVEMENT_LABELS, newOpId, parseKgInput, rollPath, STATUS_LABELS, warehouseCall, warehouseMessage,
  type Roll, type RollMovement, type RollStatus
} from '../warehouseApi';
import { printRollLabel } from '../labelPrinter';

type Mode = 'none' | 'adjust' | 'model' | 'void';

/** All rolls with filters; a selected roll shows its full history and warehouse corrections. */
export const RollsTab: React.FC<{ ctx: WarehouseContext }> = ({ ctx }) => {
  const { companyId, catalog } = ctx;
  const [status, setStatus] = useState<RollStatus | ''>('IN_STOCK');
  const [modelId, setModelId] = useState('');
  const [rolls, setRolls] = useState<Roll[]>([]);
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<{ roll: Roll; movements: RollMovement[] } | null>(null);
  const listAction = useAction();

  const load = useCallback(() => listAction.run(async () => {
    const query = new URLSearchParams();
    if (status) query.set('status', status);
    if (modelId) query.set('modelId', modelId);
    const data = await warehouseCall<{ rolls: Roll[] }>(companyId, 'GET', `/api/warehouse/rolls${query.toString() ? `?${query}` : ''}`);
    setRolls(data.rolls);
  }), [companyId, status, modelId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { void load(); }, [load]);

  const open = (code: string) => listAction.run(async () => {
    setSelected(await warehouseCall(companyId, 'GET', rollPath(code)));
  });

  const findByCode = () => {
    const code = search.trim();
    if (code) void open(code);
  };

  return (
    <div className="wh-grid-2" style={{ gridTemplateColumns: '1fr minmax(320px, 420px)' }}>
      <div className="wh-card">
        <Alerts error={listAction.error} />
        <div className="wh-row" style={{ marginBottom: 10 }}>
          <div className="wh-field" style={{ minWidth: 165 }}><span>Holat</span>
            <CustomSelect
              value={status}
              onChange={(v) => setStatus(v as RollStatus | '')}
              options={[
                { value: '', label: 'Hammasi' },
                ...(Object.keys(STATUS_LABELS) as RollStatus[]).map((key) => ({ value: key, label: STATUS_LABELS[key] }))
              ]}
              ariaLabel="Rulon holati"
            /></div>
          <div className="wh-field" style={{ minWidth: 205 }}><span>Model</span>
            <CustomSelect
              value={modelId}
              onChange={setModelId}
              options={[
                { value: '', label: 'Hammasi' },
                ...catalog.models.map((m) => ({ value: m.modelId, label: m.name }))
              ]}
              ariaLabel="Model filtri"
            /></div>
          <label className="wh-field"><span>Kod bo‘yicha topish</span>
            <input className="wh-input" placeholder="R-000123" value={search} onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); findByCode(); } }} /></label>
          <button type="button" className="wh-btn" onClick={findByCode}>Topish</button>
        </div>
        {rolls.length === 0 ? <div className="wh-empty">Rulon topilmadi.</div> : (
          <table className="wh-table">
            <thead><tr><th>Kod</th><th>Model</th><th>Rang</th><th>Mato</th><th className="wh-num">Og‘irlik</th><th>Holat</th></tr></thead>
            <tbody>
              {rolls.map((roll) => (
                <tr key={roll.rollId} className={`clickable ${selected?.roll.rollId === roll.rollId ? 'selected' : ''}`} onClick={() => void open(roll.code)}>
                  <td className="wh-code">{roll.code}</td>
                  <td>{roll.modelName}</td>
                  <td>{roll.color}</td>
                  <td>{roll.fabricTypeName}</td>
                  <td className="wh-num">{formatKg(roll.status === 'IN_CUTTING' ? roll.takenKg : roll.currentKg)}</td>
                  <td>
                    <span className={`wh-badge wh-badge-${roll.status}`}>{STATUS_LABELS[roll.status]}</span>
                    {roll.takenBy && <span className="wh-muted"> · {roll.takenBy.name}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {rolls.length >= 500 && <div className="wh-muted" style={{ marginTop: 8 }}>Oxirgi 500 ta rulon ko‘rsatildi — filtrdan foydalaning.</div>}
      </div>

      {selected
        ? <RollDetails ctx={ctx} roll={selected.roll} movements={selected.movements}
            onChanged={async (code) => { await open(code); await load(); }} />
        : <div className="wh-card wh-muted">Tarixini ko‘rish uchun rulonni tanlang.</div>}
    </div>
  );
};

const RollDetails: React.FC<{
  ctx: WarehouseContext; roll: Roll; movements: RollMovement[]; onChanged: (code: string) => Promise<void>;
}> = ({ ctx, roll, movements, onChanged }) => {
  const [mode, setMode] = useState<Mode>('none');
  const [kg, setKg] = useState('');
  const [newModelId, setNewModelId] = useState('');
  const [newColor, setNewColor] = useState('');
  const [note, setNote] = useState('');
  const action = useAction();

  useEffect(() => { setMode('none'); setKg(''); setNote(''); setNewModelId(''); setNewColor(''); }, [roll.rollId]);

  const submit = () => action.run(async () => {
    if (!note.trim()) throw new Error(warehouseMessage('NOTE_REQUIRED'));
    if (mode === 'adjust') {
      const weight = parseKgInput(kg);
      if (!weight) throw new Error(warehouseMessage('INVALID_KG'));
      await warehouseCall(ctx.companyId, 'POST', rollPath(roll.code, 'adjust'), { opId: newOpId(), kg: weight, note: note.trim() });
    } else if (mode === 'model') {
      if (!newModelId) throw new Error('Yangi modelni tanlang.');
      await warehouseCall(ctx.companyId, 'POST', rollPath(roll.code, 'change-model'),
        { opId: newOpId(), modelId: newModelId, color: newColor.trim() || null, note: note.trim() });
    } else if (mode === 'void') {
      await warehouseCall(ctx.companyId, 'POST', rollPath(roll.code, 'void'), { opId: newOpId(), note: note.trim() });
    }
    setMode('none');
    await onChanged(roll.code);
  }, 'Saqlandi');

  const reprint = () => action.run(() => printRollLabel(roll), 'Stiker chop etishga yuborildi');
  const inStock = roll.status === 'IN_STOCK';

  return (
    <div className="wh-card">
      <div className="wh-row" style={{ justifyContent: 'space-between' }}>
        <span className="wh-code" style={{ fontSize: 20 }}>{roll.code}</span>
        <span className={`wh-badge wh-badge-${roll.status}`}>{STATUS_LABELS[roll.status]}</span>
      </div>
      <div style={{ fontSize: 18, fontWeight: 800, margin: '8px 0 2px' }}>{roll.modelName}</div>
      <div className="wh-muted">{roll.color} · {roll.fabricTypeName}</div>
      <div className="wh-total" style={{ marginTop: 10 }}>
        <div>Kirimda<b>{formatKg(roll.initialKg)}</b></div>
        <div>{roll.status === 'IN_CUTTING' ? 'Bichuvga olingan' : 'Hozir'}<b>{formatKg(roll.status === 'IN_CUTTING' ? roll.takenKg : roll.currentKg)}</b></div>
      </div>
      {roll.takenBy && <div className="wh-alert wh-alert-info">Bichuvda: {roll.takenBy.name} · {new Date(roll.takenAt || '').toLocaleString('ru-RU')}</div>}
      <Alerts error={action.error} notice={action.notice} />

      <div className="wh-row" style={{ marginBottom: 10 }}>
        <button type="button" className="wh-btn" disabled={action.busy || roll.status === 'VOIDED' || roll.status === 'USED_UP'} onClick={() => void reprint()}>Stikerni qayta chiqarish</button>
        <button type="button" className="wh-btn" disabled={!inStock} onClick={() => setMode('adjust')}>Qayta tortish</button>
        <button type="button" className="wh-btn" disabled={!inStock} onClick={() => setMode('model')}>Modelni o‘zgartirish</button>
        <button type="button" className="wh-btn wh-btn-danger" disabled={!inStock} onClick={() => setMode('void')}>Bekor qilish</button>
      </div>

      {mode !== 'none' && (
        <div style={{ display: 'grid', gap: 8, padding: 10, border: '1px solid var(--border-subtle)', borderRadius: 8, marginBottom: 12 }}>
          {mode === 'adjust' && (
            <label className="wh-field"><span>Yangi og‘irlik (kg)</span>
              <input className="wh-input" inputMode="decimal" value={kg} onChange={(e) => setKg(e.target.value)} autoFocus /></label>
          )}
          {mode === 'model' && (
            <>
              <div className="wh-field"><span>Yangi model</span>
                <CustomSelect
                  value={newModelId}
                  onChange={setNewModelId}
                  options={[
                    { value: '', label: '— tanlang —' },
                    ...ctx.catalog.models.map((m) => ({ value: m.modelId, label: m.name }))
                  ]}
                  ariaLabel="Yangi model"
                /></div>
              <label className="wh-field"><span>Rang (bo‘sh qoldirsangiz o‘zgarmaydi)</span>
                <input className="wh-input" value={newColor} maxLength={64} placeholder={roll.color} onChange={(e) => setNewColor(e.target.value)} /></label>
            </>
          )}
          {mode === 'void' && (
            <div className="wh-alert wh-alert-error" style={{ margin: 0 }}>Rulon xato kiritilgan bo‘lsa bekor qilinadi. Bichuvda ishlatilgan rulonni bekor qilib bo‘lmaydi.</div>
          )}
          <label className="wh-field"><span>Sabab</span>
            <input className="wh-input" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} /></label>
          <div className="wh-row">
            <button type="button" className="wh-btn wh-btn-primary" disabled={action.busy} onClick={() => void submit()}>Saqlash</button>
            <button type="button" className="wh-btn" onClick={() => setMode('none')}>Bekor</button>
          </div>
        </div>
      )}

      <h2 style={{ fontSize: 14 }}>Tarix</h2>
      <table className="wh-table">
        <thead><tr><th>Vaqt</th><th>Amal</th><th className="wh-num">Kg</th><th>Kim</th></tr></thead>
        <tbody>
          {movements.map((mv, index) => (
            <tr key={index}>
              <td className="wh-muted" style={{ whiteSpace: 'nowrap' }}>{new Date(mv.createdAt).toLocaleString('ru-RU')}</td>
              <td>
                {MOVEMENT_LABELS[mv.kind] || mv.kind}
                {mv.consumedKg !== null && <div className="wh-muted">sarf: {formatKg(mv.consumedKg)}</div>}
                {mv.kind === 'MODEL_CHANGED' && <div className="wh-muted">→ {mv.modelName}, {mv.color}</div>}
                {mv.note && <div className="wh-muted">{mv.note}</div>}
              </td>
              <td className="wh-num">{mv.kgDelta > 0 ? '+' : ''}{formatKg(mv.kgDelta)}</td>
              <td>{mv.by.type === 'CUTTER' ? mv.by.name : 'Ombor'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};
