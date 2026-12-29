import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Printer, Plus } from 'lucide-react';
import { CustomSelect } from '../../../components/ui/CustomSelect';
import { CustomDatePicker } from '../../../components/ui/CustomDatePicker';
import { CustomCombobox } from '../../../components/ui/CustomCombobox';
import { Alerts, useAction, type WarehouseContext } from '../WarehouseView';
import {
  formatKg, newOpId, parseKgInput, STATUS_LABELS, todayIso, warehouseCall, WarehouseError, warehouseMessage,
  type Receipt, type Roll
} from '../warehouseApi';
import { useScale } from '../scale/useScale';
import { ScalePanel } from '../scale/ScalePanel';
import { gramsToKgText } from '../scale/scaleParser';
import { listPrinters, loadLabelSettings, printRollLabel, saveLabelSettings, type LabelPrinterSettings, type PrinterInfo } from '../labelPrinter';

/**
 * Kirim: open a receipt, then weigh rolls one after another. Model, color and fabric
 * type stay selected between rolls, so a stack of the same fabric is only weight + Enter.
 */
export const ReceivingTab: React.FC<{ ctx: WarehouseContext }> = ({ ctx }) => {
  const { companyId, catalog } = ctx;
  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const [receiptId, setReceiptId] = useState('');
  const [rolls, setRolls] = useState<Roll[]>([]);
  const [showNewReceipt, setShowNewReceipt] = useState(false);
  const [receiptDate, setReceiptDate] = useState(todayIso());
  const [supplier, setSupplier] = useState('');
  const [receiptNote, setReceiptNote] = useState('');

  const [modelId, setModelId] = useState('');
  const [color, setColor] = useState('');
  const [fabricTypeId, setFabricTypeId] = useState('');
  const [newFabricType, setNewFabricType] = useState('');
  const [kg, setKg] = useState('');
  const [lastRoll, setLastRoll] = useState<Roll | null>(null);
  const pending = useRef<{ key: string; opId: string } | null>(null);
  const kgRef = useRef<HTMLInputElement>(null);

  const [label, setLabel] = useState<LabelPrinterSettings>(() => loadLabelSettings());
  const [printers, setPrinters] = useState<PrinterInfo[]>([]);
  const [showPrinter, setShowPrinter] = useState(false);
  const action = useAction();
  // A settled scale weight fills the field; the person still confirms with Enter.
  const scale = useScale((grams) => {
    setKg(gramsToKgText(grams));
    kgRef.current?.focus();
  });

  const loadReceipts = useCallback(async () => {
    const data = await warehouseCall<{ receipts: Receipt[] }>(companyId, 'GET', '/api/warehouse/receipts');
    setReceipts(data.receipts);
    setReceiptId((current) => current || data.receipts[0]?.receiptId || '');
    if (!data.receipts.length) setShowNewReceipt(true);
  }, [companyId]);

  const loadRolls = useCallback(async (id: string) => {
    if (!id) { setRolls([]); return; }
    const data = await warehouseCall<{ rolls: Roll[] }>(companyId, 'GET', `/api/warehouse/rolls?receiptId=${encodeURIComponent(id)}`);
    setRolls(data.rolls);
  }, [companyId]);

  useEffect(() => { void action.run(loadReceipts); }, [loadReceipts]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void action.run(() => loadRolls(receiptId)); }, [receiptId, loadRolls]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void listPrinters().then(setPrinters); }, []);

  const colors = useMemo(() => [...new Set(rolls.map((roll) => roll.color))].sort(), [rolls]);
  const receipt = receipts.find((item) => item.receiptId === receiptId) || null;
  const receiptTotals = useMemo(() => {
    const live = rolls.filter((roll) => roll.status !== 'VOIDED');
    return { count: live.length, kg: live.reduce((sum, roll) => sum + Math.round(roll.initialKg * 1000), 0) / 1000 };
  }, [rolls]);

  const createReceipt = () => action.run(async () => {
    const data = await warehouseCall<{ receipt: Receipt }>(companyId, 'POST', '/api/warehouse/receipts', {
      receiptId: newOpId(), receiptDate, supplier: supplier.trim() || null, note: receiptNote.trim() || null
    });
    setSupplier(''); setReceiptNote(''); setShowNewReceipt(false);
    await loadReceipts();
    setReceiptId(data.receipt.receiptId);
  }, 'Yangi kirim ochildi. Endi rulonlarni torting.');

  const addFabricType = () => action.run(async () => {
    const name = newFabricType.trim();
    if (!name) throw new Error(warehouseMessage('INVALID_FABRIC_TYPE_NAME'));
    const data = await warehouseCall<{ fabricType: { fabricTypeId: string } }>(companyId, 'POST', '/api/warehouse/fabric-types', { name });
    await ctx.reloadCatalog();
    setFabricTypeId(data.fabricType.fabricTypeId);
    setNewFabricType('');
  });

  const printLabel = async (roll: Roll) => {
    try {
      await printRollLabel(roll, label);
    } catch (cause) {
      action.setError(cause instanceof Error ? `${roll.code} saqlandi, lekin ${cause.message}` : 'Stiker chiqmadi');
    }
  };

  const saveRoll = () => action.run(async () => {
    if (!receiptId) throw new Error('Avval kirimni tanlang yoki oching.');
    if (!modelId) throw new Error('Modelni tanlang.');
    if (!color.trim()) throw new Error(warehouseMessage('INVALID_COLOR'));
    if (!fabricTypeId) throw new Error('Mato turini tanlang.');
    const weight = parseKgInput(kg);
    if (!weight) throw new Error(warehouseMessage('INVALID_KG'));
    const body = { receiptId, modelId, color: color.trim(), fabricTypeId, kg: weight };
    // A retry after a lost connection reuses the op id, so the roll is never registered twice.
    const key = JSON.stringify(body);
    if (!pending.current || pending.current.key !== key) pending.current = { key, opId: newOpId() };
    let data: { roll: Roll; replay: boolean };
    try {
      data = await warehouseCall(companyId, 'POST', '/api/warehouse/rolls', { ...body, opId: pending.current.opId });
    } catch (error) {
      if (!(error instanceof WarehouseError && error.transient)) pending.current = null;
      throw error;
    }
    pending.current = null;
    scale.markSaved();
    setLastRoll(data.roll);
    setRolls((current) => [data.roll, ...current.filter((roll) => roll.rollId !== data.roll.rollId)]);
    setKg('');
    setTimeout(() => kgRef.current?.focus(), 0);
    void loadReceipts().catch(() => {}); // refresh roll count and kg in the receipt list
    if (label.autoPrint) await printLabel(data.roll);
    return data.roll;
  }, (roll) => (roll ? `${roll.code} saqlandi · ${formatKg(roll.currentKg)}` : ''));

  const updateLabel = (patch: Partial<LabelPrinterSettings>) => {
    const next = { ...label, ...patch };
    setLabel(next);
    saveLabelSettings(next);
  };

  return (
    <div className="wh-grid-2">
      <div>
        <div className="wh-card">
          <div className="wh-row" style={{ justifyContent: 'space-between', marginBottom: 10 }}>
            <h2 style={{ margin: 0 }}>Kirimlar</h2>
            <button type="button" className="wh-btn" onClick={() => setShowNewReceipt((v) => !v)}><Plus size={14} /> Yangi kirim</button>
          </div>
          {showNewReceipt && (
            <div style={{ display: 'grid', gap: 8, marginBottom: 12 }}>
              <div className="wh-field"><span>Sana</span>
                <CustomDatePicker value={receiptDate} onChange={setReceiptDate} required ariaLabel="Kirim sanasi" /></div>
              <label className="wh-field"><span>Kimdan (ta’minotchi)</span>
                <input className="wh-input" value={supplier} maxLength={200} onChange={(e) => setSupplier(e.target.value)} /></label>
              <label className="wh-field"><span>Izoh</span>
                <input className="wh-input" value={receiptNote} maxLength={500} onChange={(e) => setReceiptNote(e.target.value)} /></label>
              <button type="button" className="wh-btn wh-btn-primary" disabled={action.busy} onClick={() => void createReceipt()}>Kirimni ochish</button>
            </div>
          )}
          {receipts.map((item) => (
            <button key={item.receiptId} type="button" className={`wh-receipt-item ${item.receiptId === receiptId ? 'active' : ''}`}
              onClick={() => { setReceiptId(item.receiptId); setLastRoll(null); }}>
              <b>{item.receiptDate}</b> {item.supplier ? `· ${item.supplier}` : ''}
              <div className="wh-muted" style={{ fontSize: 12 }}>{item.rollCount ?? 0} rulon · {formatKg(item.totalKg ?? 0)}</div>
            </button>
          ))}
          {!receipts.length && !showNewReceipt && <div className="wh-empty">Hali kirim yo‘q.</div>}
        </div>

        <div className="wh-card">
          <div className="wh-row" style={{ justifyContent: 'space-between' }}>
            <h2 style={{ margin: 0 }}><Printer size={15} /> Stiker printeri</h2>
            <button type="button" className="wh-btn-link" onClick={() => setShowPrinter((v) => !v)}>{showPrinter ? 'Yopish' : 'Sozlash'}</button>
          </div>
          <div className="wh-muted" style={{ fontSize: 13, marginTop: 6 }}>
            {label.deviceName ? `${label.deviceName} · ${label.widthMm}×${label.heightMm} mm` : 'Tanlanmagan — har safar chop etish oynasi chiqadi'}
          </div>
          {showPrinter && (
            <div style={{ display: 'grid', gap: 8, marginTop: 10 }}>
              <div className="wh-field"><span>Printer</span>
                <CustomSelect
                  value={label.deviceName}
                  onChange={(v) => updateLabel({ deviceName: v })}
                  options={[
                    { value: '', label: '— chop etish oynasi orqali —' },
                    ...printers.map((p) => ({ value: p.name, label: `${p.displayName}${p.isDefault ? ' (asosiy)' : ''}` }))
                  ]}
                  ariaLabel="Stiker printeri"
                /></div>
              <div className="wh-row">
                <label className="wh-field" style={{ minWidth: 90 }}><span>Eni, mm</span>
                  <input className="wh-input" type="number" min={20} max={150} value={label.widthMm}
                    onChange={(e) => updateLabel({ widthMm: Number(e.target.value) || label.widthMm })} /></label>
                <label className="wh-field" style={{ minWidth: 90 }}><span>Bo‘yi, mm</span>
                  <input className="wh-input" type="number" min={15} max={150} value={label.heightMm}
                    onChange={(e) => updateLabel({ heightMm: Number(e.target.value) || label.heightMm })} /></label>
              </div>
              <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 14 }}>
                <input type="checkbox" checked={label.autoPrint} onChange={(e) => updateLabel({ autoPrint: e.target.checked })} />
                Saqlaganda stikerni avtomatik chop etish
              </label>
              {lastRoll && <button type="button" className="wh-btn" onClick={() => void printLabel(lastRoll)}>Sinov: oxirgi stikerni chop etish</button>}
            </div>
          )}
        </div>
      </div>

      <div>
        <div className="wh-card">
          <h2>{receipt ? `Rulon tortish — kirim ${receipt.receiptDate}${receipt.supplier ? ` · ${receipt.supplier}` : ''}` : 'Rulon tortish'}</h2>
          <Alerts error={action.error} notice={action.notice} />
          <div className="wh-row">
            <div className="wh-field" style={{ minWidth: 210 }}><span>Model</span>
              <CustomSelect
                value={modelId}
                onChange={setModelId}
                options={[
                  { value: '', label: '— tanlang —' },
                  ...catalog.models.map((m) => ({ value: m.modelId, label: m.name }))
                ]}
                ariaLabel="Model"
              /></div>
            <div className="wh-field" style={{ minWidth: 170 }}><span>Rang</span>
              <CustomCombobox
                value={color}
                options={colors.map((c) => ({ value: c, label: c }))}
                onChange={setColor}
                maxLength={64}
                inputStyle={{ height: 40, fontSize: 14, borderRadius: 10 }}
                ariaLabel="Rang"
              /></div>
            <div className="wh-field" style={{ minWidth: 190 }}><span>Mato turi</span>
              <CustomSelect
                value={fabricTypeId}
                onChange={setFabricTypeId}
                options={[
                  { value: '', label: '— tanlang —' },
                  ...catalog.fabricTypes.map((t) => ({ value: t.fabricTypeId, label: t.name }))
                ]}
                ariaLabel="Mato turi"
              /></div>
            <div className="wh-row" style={{ gap: 6 }}>
              <label className="wh-field" style={{ minWidth: 150 }}><span>Yangi mato turi</span>
                <input className="wh-input" value={newFabricType} maxLength={120} placeholder="masalan Kulirka"
                  onChange={(e) => setNewFabricType(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void addFabricType(); } }} /></label>
              <button type="button" className="wh-btn" disabled={action.busy || !newFabricType.trim()} onClick={() => void addFabricType()}>Qo‘shish</button>
            </div>
          </div>

          <div className="wh-row" style={{ marginTop: 14 }}>
            <label className="wh-field"><span>Og‘irlik (kg)</span>
              <input ref={kgRef} className="wh-input wh-kg-input" inputMode="decimal" value={kg} placeholder="0.00" autoFocus
                onChange={(e) => setKg(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void saveRoll(); } }} /></label>
            <button type="button" className="wh-btn wh-btn-primary wh-btn-big" disabled={action.busy || !receiptId} onClick={() => void saveRoll()}>
              {label.autoPrint ? 'Saqlash va stiker' : 'Saqlash'}
            </button>
          </div>
          <ScalePanel scale={scale} />

          {lastRoll && (
            <div className="wh-last-roll">
              <span className="wh-code">{lastRoll.code}</span>
              <span><b>{lastRoll.modelName}</b> · {lastRoll.color} · {lastRoll.fabricTypeName}</span>
              <span className="wh-num" style={{ fontSize: 18, fontWeight: 800 }}>{formatKg(lastRoll.currentKg)}</span>
              <button type="button" className="wh-btn" style={{ marginLeft: 'auto' }} onClick={() => void printLabel(lastRoll)}>Stikerni qayta chiqarish</button>
            </div>
          )}
        </div>

        <div className="wh-card">
          <div className="wh-total">
            <div>Rulonlar<b>{receiptTotals.count}</b></div>
            <div>Jami og‘irlik<b>{formatKg(receiptTotals.kg)}</b></div>
          </div>
          {rolls.length === 0 ? <div className="wh-empty">Bu kirimda hali rulon yo‘q.</div> : (
            <table className="wh-table">
              <thead><tr><th>Kod</th><th>Model</th><th>Rang</th><th>Mato</th><th className="wh-num">Kirim</th><th className="wh-num">Hozir</th><th>Holat</th><th /></tr></thead>
              <tbody>
                {rolls.map((roll) => (
                  <tr key={roll.rollId}>
                    <td className="wh-code">{roll.code}</td>
                    <td>{roll.modelName}</td>
                    <td>{roll.color}</td>
                    <td>{roll.fabricTypeName}</td>
                    <td className="wh-num">{formatKg(roll.initialKg)}</td>
                    <td className="wh-num">{formatKg(roll.currentKg)}</td>
                    <td><span className={`wh-badge wh-badge-${roll.status}`}>{STATUS_LABELS[roll.status]}</span></td>
                    <td><button type="button" className="wh-btn-link" disabled={roll.status === 'VOIDED'} onClick={() => void printLabel(roll)}>Stiker</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
};

