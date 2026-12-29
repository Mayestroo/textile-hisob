import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Package } from 'lucide-react';
import { useWorkbookStore } from '../../store/workbookStore';
import { CustomSelect } from '../../components/ui/CustomSelect';
import { CustomDatePicker } from '../../components/ui/CustomDatePicker';
import { CustomCombobox } from '../../components/ui/CustomCombobox';
import {
  accessoriesCall,
  AccessoriesError,
  formatQty,
  KIND_LABELS,
  newOpId,
  parseQtyInput,
  shiftIsoDate,
  todayIso,
  type AccessoryAccessUser,
  type AccessoryCatalog,
  type AccessoryItem,
  type AccessoryMovement,
  type AccessoryStats
} from './accessoriesApi';
import '../warehouse/warehouse.css';
import './accessories.css';

type TabKey = 'qoldiq' | 'harakat' | 'tarix' | 'statistika' | 'dostup';

const TABS: { key: TabKey; label: string }[] = [
  { key: 'qoldiq', label: 'Qoldiq va katalog' },
  { key: 'harakat', label: 'Kirim / Chiqim' },
  { key: 'tarix', label: 'Tarix' },
  { key: 'statistika', label: 'Statistika' },
  { key: 'dostup', label: 'Telegram dostup' }
];

const UNIT_OPTIONS = ['dona', 'metr', 'kg', 'rulon', 'quti', 'pachka', 'juft'];

function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const run = useCallback(async <T,>(work: () => Promise<T>, okNotice?: string): Promise<T | null> => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await work();
      if (okNotice) setNotice(okNotice);
      return res;
    } catch (err) {
      setError(err instanceof AccessoriesError ? err.message : 'Amal bajarilmadi.');
      return null;
    } finally {
      setBusy(false);
    }
  }, []);
  const clear = useCallback(() => { setError(''); setNotice(''); }, []);
  return { busy, error, notice, setError, setNotice, clear, run };
}

export const AccessoriesView: React.FC = () => {
  const companyId = useWorkbookStore((s) => s.licenseStatus?.companyId || '');
  const [tab, setTab] = useState<TabKey>('qoldiq');
  const [catalog, setCatalog] = useState<AccessoryCatalog>({
    items: [],
    categories: [],
    models: [],
    summary: { totalItems: 0, activeItems: 0, lowStockCount: 0 }
  });
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [selectedItemId, setSelectedItemId] = useState('');
  const [presetKind, setPresetKind] = useState<'IN' | 'OUT' | 'ADJUST'>('OUT');

  const reloadCatalog = useCallback(async () => {
    if (!companyId) return;
    try {
      const data = await accessoriesCall<AccessoryCatalog>(companyId, 'GET', '/api/accessories/catalog');
      setCatalog({
        items: data.items || [],
        categories: data.categories || [],
        models: data.models || [],
        summary: data.summary || { totalItems: 0, activeItems: 0, lowStockCount: 0 }
      });
      setLoadError('');
    } catch (err) {
      setLoadError(err instanceof AccessoriesError ? err.message : 'Aksesuarlar ma’lumotlari yuklanmadi.');
    } finally {
      setLoaded(true);
    }
  }, [companyId]);

  useEffect(() => { void reloadCatalog(); }, [reloadCatalog]);

  const jumpToMovement = useCallback((itemId: string, kind: 'IN' | 'OUT' | 'ADJUST') => {
    setSelectedItemId(itemId);
    setPresetKind(kind);
    setTab('harakat');
  }, []);

  return (
    <div className="wh-view">
      <header className="wh-header">
        <div className="wh-header-icon">
          <Package size={24} aria-hidden="true" />
        </div>
        <div>
          <h1>Aksesuarlar</h1>
          <div className="wh-subtitle">
            Kirim-chiqim nazorati, joriy qoldiq va statistika (faqat miqdor bo‘yicha)
          </div>
        </div>
      </header>

      <nav className="wh-tabs" role="tablist">
        {TABS.map((item) => (
          <button
            key={item.key}
            type="button"
            role="tab"
            aria-selected={tab === item.key}
            className={`wh-tab ${tab === item.key ? 'active' : ''}`}
            onClick={() => setTab(item.key)}
          >
            {item.label}
            {item.key === 'qoldiq' && catalog.summary.lowStockCount > 0 && (
              <span className="wh-badge acc-badge-low" style={{ marginLeft: 6 }}>
                {catalog.summary.lowStockCount}
              </span>
            )}
          </button>
        ))}
      </nav>

      <div className="wh-body">
        {!companyId && <div className="wh-alert wh-alert-error">Korxona aniqlanmadi. Litsenziyani tekshiring.</div>}
        {loadError && (
          <div className="wh-alert wh-alert-error">
            {loadError}{' '}
            <button type="button" className="wh-btn-link" onClick={() => void reloadCatalog()}>Qayta urinish</button>
          </div>
        )}
        {companyId && loaded && (
          <>
            {tab === 'qoldiq' && (
              <StockCatalogTab
                companyId={companyId}
                catalog={catalog}
                reloadCatalog={reloadCatalog}
                onQuickMove={jumpToMovement}
              />
            )}
            {tab === 'harakat' && (
              <MovementEntryTab
                companyId={companyId}
                catalog={catalog}
                initialItemId={selectedItemId}
                initialKind={presetKind}
                reloadCatalog={reloadCatalog}
              />
            )}
            {tab === 'tarix' && (
              <MovementsHistoryTab
                companyId={companyId}
                catalog={catalog}
                reloadCatalog={reloadCatalog}
              />
            )}
            {tab === 'statistika' && (
              <StatisticsTab companyId={companyId} catalog={catalog} />
            )}
            {tab === 'dostup' && (
              <TelegramAccessTab companyId={companyId} />
            )}
          </>
        )}
      </div>
    </div>
  );
};

// ---------------- 1. Qoldiq va katalog ----------------

const StockCatalogTab: React.FC<{
  companyId: string;
  catalog: AccessoryCatalog;
  reloadCatalog: () => Promise<void>;
  onQuickMove: (itemId: string, kind: 'IN' | 'OUT' | 'ADJUST') => void;
}> = ({ companyId, catalog, reloadCatalog, onQuickMove }) => {
  const action = useAction();
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [onlyLow, setOnlyLow] = useState(false);

  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<AccessoryItem | null>(null);
  const [name, setName] = useState('');
  const [category, setCategory] = useState('');
  const [unit, setUnit] = useState('dona');
  const [color, setColor] = useState('');
  const [minQty, setMinQty] = useState('0');
  const [initialQty, setInitialQty] = useState('0');
  const createOpRef = useRef<string | null>(null);

  const resetForm = () => {
    setEditing(null);
    setName('');
    setCategory('');
    setUnit('dona');
    setColor('');
    setMinQty('0');
    setInitialQty('0');
    createOpRef.current = null;
  };

  const openCreate = () => {
    resetForm();
    setShowForm(true);
    action.clear();
  };

  const openEdit = (item: AccessoryItem) => {
    setEditing(item);
    setName(item.name);
    setCategory(item.category || '');
    setUnit(item.unit);
    setColor(item.color || '');
    setMinQty(String(item.minQty));
    setInitialQty('0');
    setShowForm(true);
    action.clear();
  };

  const handleSaveItem = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      action.setError('Aksesuar nomini kiriting.');
      return;
    }
    const parsedMin = minQty.trim() === '' ? '0' : parseQtyInput(minQty, true);
    if (parsedMin === null) {
      action.setError('Minimal qoldiqni to‘g‘ri kiriting (0 yoki musbat son).');
      return;
    }
    if (editing) {
      const res = await action.run(async () => {
        await accessoriesCall(companyId, 'POST', `/api/accessories/items/${encodeURIComponent(editing.itemId)}/update`, {
          name: name.trim(),
          category: category.trim() || null,
          unit: unit.trim() || 'dona',
          color: color.trim() || null,
          minQty: parsedMin
        });
        await reloadCatalog();
        return true;
      }, 'Aksesuar yangilandi.');
      if (res) { setShowForm(false); resetForm(); }
      return;
    }

    const parsedInit = initialQty.trim() === '' ? '0' : parseQtyInput(initialQty, true);
    if (parsedInit === null) {
      action.setError('Boshlang‘ich miqdorni to‘g‘ri kiriting.');
      return;
    }
    if (!createOpRef.current) createOpRef.current = newOpId();
    const res = await action.run(async () => {
      await accessoriesCall(companyId, 'POST', '/api/accessories/items', {
        opId: createOpRef.current,
        name: name.trim(),
        category: category.trim() || null,
        unit: unit.trim() || 'dona',
        color: color.trim() || null,
        minQty: parsedMin,
        initialQty: parsedInit
      });
      await reloadCatalog();
      return true;
    }, 'Yangi aksesuar qo‘shildi.');
    if (res) { setShowForm(false); resetForm(); }
  };

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return catalog.items.filter((item) => {
      if (onlyLow && !item.isLowStock) return false;
      if (categoryFilter && (item.category || '') !== categoryFilter) return false;
      if (!q) return true;
      return `${item.name} ${item.category || ''} ${item.color || ''} ${item.unit}`.toLowerCase().includes(q);
    });
  }, [catalog.items, search, categoryFilter, onlyLow]);

  return (
    <>
      <div className="wh-card">
        {action.error && <div className="wh-alert wh-alert-error" role="alert">{action.error}</div>}
        {action.notice && <div className="wh-alert wh-alert-ok">{action.notice}</div>}

        <div className="wh-total">
          <div>Faol aksesuarlar<b>{catalog.summary.activeItems} ta</b></div>
          <div>Kam qolganlar<b style={{ color: catalog.summary.lowStockCount > 0 ? '#dc2626' : undefined }}>{catalog.summary.lowStockCount} ta</b></div>
        </div>

        <div className="wh-row" style={{ marginBottom: 12 }}>
          <input
            className="wh-input"
            placeholder="Nomi, turi yoki rangi bo‘yicha qidirish"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            style={{ minWidth: 250 }}
          />
          <CustomSelect
            value={categoryFilter}
            onChange={setCategoryFilter}
            width="190px"
            options={[
              { value: '', label: 'Barcha turlar' },
              ...catalog.categories.map((c) => ({ value: c, label: c }))
            ]}
            ariaLabel="Kategoriya filtri"
          />
          <label className="wh-row" style={{ alignItems: 'center', gap: 6, cursor: 'pointer', paddingBottom: 6 }}>
            <input type="checkbox" checked={onlyLow} onChange={(e) => setOnlyLow(e.target.checked)} />
            <span style={{ fontSize: 13 }}>Faqat kam qolganlar</span>
          </label>
          <button type="button" className="wh-btn wh-btn-primary" onClick={openCreate}>+ Yangi aksesuar</button>
          <button type="button" className="wh-btn" disabled={action.busy} onClick={() => void reloadCatalog()}>Yangilash</button>
        </div>

        {showForm && (
          <form onSubmit={handleSaveItem} className="wh-card" style={{ marginBottom: 14, background: 'var(--bg-surface-subtle)' }}>
            <h2>{editing ? `Tahrirlash: ${editing.name}` : 'Yangi aksesuar qo‘shish'}</h2>
            <div className="wh-row">
              <label className="wh-field" style={{ flex: 1, minWidth: 200 }}>
                <span>Nomi *</span>
                <input className="wh-input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Masalan: Tugma 18mm" maxLength={120} />
              </label>
              <div className="wh-field" style={{ minWidth: 180 }}>
                <span>Kategoriya (turi)</span>
                <CustomCombobox
                  value={category}
                  options={catalog.categories.map((c) => ({ value: c, label: c }))}
                  onChange={setCategory}
                  placeholder="Tugma, Ip, Etiketka..."
                  maxLength={64}
                  inputStyle={{ height: 40, fontSize: 14, borderRadius: 10 }}
                  ariaLabel="Kategoriya (turi)"
                />
              </div>
              <label className="wh-field" style={{ minWidth: 120 }}>
                <span>Birlik</span>
                <CustomSelect
                  value={unit}
                  onChange={setUnit}
                  options={UNIT_OPTIONS.map((u) => ({ value: u, label: u }))}
                  ariaLabel="Birlik"
                />
              </label>
              <label className="wh-field">
                <span>Rang</span>
                <input className="wh-input" value={color} onChange={(e) => setColor(e.target.value)} placeholder="Qora, Oq..." maxLength={64} />
              </label>
              <label className="wh-field" style={{ minWidth: 120 }}>
                <span>Minimal qoldiq</span>
                <input className="wh-input" value={minQty} onChange={(e) => setMinQty(e.target.value)} inputMode="decimal" />
              </label>
              {!editing && (
                <label className="wh-field" style={{ minWidth: 130 }}>
                  <span>Boshlang‘ich qoldiq</span>
                  <input className="wh-input" value={initialQty} onChange={(e) => setInitialQty(e.target.value)} inputMode="decimal" />
                </label>
              )}
            </div>
            <div className="wh-row" style={{ marginTop: 12 }}>
              <button type="submit" className="wh-btn wh-btn-primary" disabled={action.busy}>
                {editing ? 'Saqlash' : 'Qo‘shish'}
              </button>
              <button type="button" className="wh-btn" onClick={() => { setShowForm(false); resetForm(); }}>Bekor qilish</button>
            </div>
          </form>
        )}

        {filtered.length === 0 ? (
          <div className="wh-empty">Aksesuarlar topilmadi.</div>
        ) : (
          <table className="wh-table">
            <thead>
              <tr>
                <th>Aksesuar</th>
                <th>Kategoriya</th>
                <th>Rang</th>
                <th className="wh-num">Joriy qoldiq</th>
                <th className="wh-num">Minimal</th>
                <th>Holati</th>
                <th>Tezkor amallar</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((item) => (
                <tr key={item.itemId}>
                  <td><b>{item.name}</b></td>
                  <td>{item.category || '—'}</td>
                  <td>{item.color || '—'}</td>
                  <td className="wh-num"><b>{formatQty(item.currentQty, item.unit)}</b></td>
                  <td className="wh-num">{item.minQty > 0 ? formatQty(item.minQty, item.unit) : '—'}</td>
                  <td>
                    {item.isLowStock
                      ? <span className="wh-badge acc-badge-low">Kam qoldi</span>
                      : <span className="wh-badge acc-badge-ok">Yetarli</span>}
                  </td>
                  <td>
                    <div className="wh-row" style={{ gap: 6 }}>
                      <button type="button" className="wh-btn" onClick={() => onQuickMove(item.itemId, 'IN')}>+ Kirim</button>
                      <button type="button" className="wh-btn" onClick={() => onQuickMove(item.itemId, 'OUT')}>- Chiqim</button>
                      <button type="button" className="wh-btn" onClick={() => onQuickMove(item.itemId, 'ADJUST')}>Tuzatish</button>
                      <button type="button" className="wh-btn" onClick={() => openEdit(item)}>Tahrir</button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
};

// ---------------- 2. Kirim / Chiqim ----------------

const MovementEntryTab: React.FC<{
  companyId: string;
  catalog: AccessoryCatalog;
  initialItemId: string;
  initialKind: 'IN' | 'OUT' | 'ADJUST';
  reloadCatalog: () => Promise<void>;
}> = ({ companyId, catalog, initialItemId, initialKind, reloadCatalog }) => {
  const action = useAction();
  const [kind, setKind] = useState<'IN' | 'OUT' | 'ADJUST'>(initialKind);
  const [itemId, setItemId] = useState(initialItemId || catalog.items[0]?.itemId || '');
  const [qty, setQty] = useState('');
  const [movementDate, setMovementDate] = useState(todayIso());
  const [modelId, setModelId] = useState('');
  const [note, setNote] = useState('');
  const [recent, setRecent] = useState<AccessoryMovement[]>([]);
  const opRef = useRef<string | null>(null);

  useEffect(() => {
    if (initialItemId) setItemId(initialItemId);
  }, [initialItemId]);

  useEffect(() => {
    setKind(initialKind);
  }, [initialKind]);

  useEffect(() => {
    if (!itemId && catalog.items.length > 0) setItemId(catalog.items[0].itemId);
  }, [itemId, catalog.items]);

  const loadRecent = useCallback(async () => {
    try {
      const res = await accessoriesCall<{ movements: AccessoryMovement[] }>(companyId, 'GET', '/api/accessories/movements?limit=15');
      setRecent(res.movements || []);
    } catch { /* ignore secondary list failure */ }
  }, [companyId]);

  useEffect(() => { void loadRecent(); }, [loadRecent]);

  const selectedItem = catalog.items.find((i) => i.itemId === itemId) || null;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!itemId) { action.setError('Aksesuarni tanlang.'); return; }
    const parsedQty = parseQtyInput(qty, kind === 'ADJUST');
    if (parsedQty === null) {
      action.setError(kind === 'ADJUST'
        ? 'Haqiqiy qoldiqni to‘g‘ri kiriting (0 yoki musbat son).'
        : 'Miqdorni to‘g‘ri kiriting (0 dan katta).');
      return;
    }
    if (kind === 'ADJUST' && !note.trim()) {
      action.setError('Tuzatish sababini yozing.');
      return;
    }
    if (!opRef.current) opRef.current = newOpId();

    const payload: Record<string, unknown> = {
      opId: opRef.current,
      itemId,
      kind,
      movementDate,
      modelId: modelId || null,
      note: note.trim() || null
    };
    if (kind === 'ADJUST') payload.targetQty = parsedQty;
    else payload.qty = parsedQty;

    const result = await action.run(async () => {
      const res = await accessoriesCall<{ item: AccessoryItem; movement: AccessoryMovement }>(
        companyId,
        'POST',
        '/api/accessories/movements',
        payload
      );
      await Promise.all([reloadCatalog(), loadRecent()]);
      return res;
    }, kind === 'IN'
      ? 'Kirim saqlandi.'
      : kind === 'OUT'
        ? 'Ishlatilgan chiqim saqlandi.'
        : 'Qoldiq tuzatildi.');

    if (result) {
      opRef.current = null;
      setQty('');
      setNote('');
    }
  };

  return (
    <div className="wh-grid-2">
      <form className="wh-card" onSubmit={submit}>
        <h2>Kirim / Chiqim kiritish</h2>
        {action.error && <div className="wh-alert wh-alert-error" role="alert">{action.error}</div>}
        {action.notice && <div className="wh-alert wh-alert-ok">{action.notice}</div>}

        <div className="acc-kind-group" role="tablist">
          <button
            type="button"
            className={`wh-btn ${kind === 'IN' ? 'wh-btn-primary' : ''}`}
            onClick={() => { setKind('IN'); opRef.current = null; action.clear(); }}
          >
            + Kirim
          </button>
          <button
            type="button"
            className={`wh-btn ${kind === 'OUT' ? 'wh-btn-primary' : ''}`}
            onClick={() => { setKind('OUT'); opRef.current = null; action.clear(); }}
          >
            − Ishlatildi (Chiqim)
          </button>
          <button
            type="button"
            className={`wh-btn ${kind === 'ADJUST' ? 'wh-btn-primary' : ''}`}
            onClick={() => { setKind('ADJUST'); opRef.current = null; action.clear(); }}
          >
            Qoldiq tuzatish
          </button>
        </div>

        <div className="wh-field" style={{ marginBottom: 10 }}>
          <span>Aksesuar *</span>
          <CustomSelect
            value={itemId}
            options={catalog.items.length === 0
              ? [{ value: '', label: 'Avval aksesuar qo‘shing' }]
              : catalog.items.map((item) => ({
                value: item.itemId,
                label: `${item.name}${item.color ? ` (${item.color})` : ''}`,
                sublabel: `Qoldiq: ${formatQty(item.currentQty, item.unit)}`
              }))}
            onChange={(v) => { setItemId(v); opRef.current = null; }}
            ariaLabel="Aksesuar"
          />
        </div>

        {selectedItem && (
          <div className="wh-alert wh-alert-info" style={{ marginBottom: 10 }}>
            Hozirgi qoldiq: <b>{formatQty(selectedItem.currentQty, selectedItem.unit)}</b>
            {selectedItem.minQty > 0 && ` · Minimal: ${formatQty(selectedItem.minQty, selectedItem.unit)}`}
          </div>
        )}

        <div className="wh-row" style={{ marginBottom: 10 }}>
          <label className="wh-field" style={{ flex: 1 }}>
            <span>
              {kind === 'ADJUST'
                ? `Haqiqiy yangi qoldiq (${selectedItem?.unit || 'birlik'}) *`
                : `Miqdor (${selectedItem?.unit || 'birlik'}) *`}
            </span>
            <input
              className="wh-input"
              value={qty}
              onChange={(e) => { setQty(e.target.value); opRef.current = null; }}
              inputMode="decimal"
              placeholder="Masalan: 250"
            />
          </label>
          <div className="wh-field" style={{ minWidth: 160 }}>
            <span>Sana</span>
            <CustomDatePicker value={movementDate} onChange={setMovementDate} required ariaLabel="Harakat sanasi" />
          </div>
        </div>

        <div className="wh-field" style={{ marginBottom: 10 }}>
          <span>Model (ixtiyoriy)</span>
          <CustomSelect
            value={modelId}
            options={[
              { value: '', label: 'Umumiy (modelsiz)' },
              ...catalog.models.map((m) => ({ value: m.modelId, label: m.name }))
            ]}
            onChange={setModelId}
            ariaLabel="Model"
          />
        </div>

        <div className="wh-field" style={{ marginBottom: 12 }}>
          <span>{kind === 'ADJUST' ? 'Tuzatish sababi *' : 'Izoh (ixtiyoriy)'}</span>
          <input
            className="wh-input"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={500}
            placeholder={kind === 'IN' ? 'Masalan: Bozor / Yetkazib beruvchi' : 'Masalan: 2-konveyerga berildi'}
          />
        </div>

        <button type="submit" className="wh-btn wh-btn-primary" disabled={action.busy || !itemId}>
          {action.busy ? 'Saqlanmoqda...' : 'Saqlash'}
        </button>
      </form>

      <div className="wh-card">
        <h2>Oxirgi harakatlar</h2>
        {recent.length === 0 ? <div className="wh-empty">Hali harakat yo‘q.</div> : (
          <table className="wh-table">
            <thead>
              <tr>
                <th>Sana</th>
                <th>Aksesuar</th>
                <th>Amal</th>
                <th className="wh-num">Miqdor</th>
                <th className="wh-num">Keyingi qoldiq</th>
                <th>Model / Izoh</th>
              </tr>
            </thead>
            <tbody>
              {recent.map((m) => (
                <tr key={m.movementId} className={m.isVoided ? 'acc-row-voided' : undefined}>
                  <td>{m.movementDate}</td>
                  <td><b>{m.itemName}</b>{m.itemColor ? ` (${m.itemColor})` : ''}</td>
                  <td><span className={`wh-badge acc-badge-${m.kind}`}>{KIND_LABELS[m.kind]}</span></td>
                  <td className="wh-num">
                    {m.qtyDelta > 0 ? '+' : '−'}{formatQty(m.qty, m.unit)}
                  </td>
                  <td className="wh-num">{formatQty(m.qtyAfter, m.unit)}</td>
                  <td>{[m.modelName, m.note].filter(Boolean).join(' · ') || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
};

// ---------------- 3. Tarix ----------------

const MovementsHistoryTab: React.FC<{
  companyId: string;
  catalog: AccessoryCatalog;
  reloadCatalog: () => Promise<void>;
}> = ({ companyId, catalog, reloadCatalog }) => {
  const action = useAction();
  const [movements, setMovements] = useState<AccessoryMovement[]>([]);
  const [fromDate, setFromDate] = useState(shiftIsoDate(todayIso(), -29));
  const [toDate, setToDate] = useState(todayIso());
  const [kind, setKind] = useState('');
  const [itemId, setItemId] = useState('');
  const [search, setSearch] = useState('');

  const load = useCallback(() => action.run(async () => {
    const qs = new URLSearchParams();
    if (fromDate) qs.set('fromDate', fromDate);
    if (toDate) qs.set('toDate', toDate);
    if (kind) qs.set('kind', kind);
    if (itemId) qs.set('itemId', itemId);
    if (search.trim()) qs.set('search', search.trim());
    qs.set('limit', '200');
    const res = await accessoriesCall<{ movements: AccessoryMovement[] }>(
      companyId,
      'GET',
      `/api/accessories/movements?${qs.toString()}`
    );
    setMovements(res.movements || []);
  }), [companyId, fromDate, toDate, kind, itemId, search]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { void load(); }, [load]);

  const handleVoid = async (m: AccessoryMovement) => {
    const reason = window.prompt(`"${m.itemName}" (${KIND_LABELS[m.kind]} ${formatQty(m.qty, m.unit)}) yozuvini bekor qilish sababini kiriting:`);
    if (!reason || !reason.trim()) return;
    await action.run(async () => {
      await accessoriesCall(companyId, 'POST', `/api/accessories/movements/${encodeURIComponent(m.movementId)}/void`, {
        opId: newOpId(),
        note: reason.trim()
      });
      await Promise.all([reloadCatalog(), load()]);
    }, 'Harakat bekor qilindi.');
  };

  return (
    <div className="wh-card">
      {action.error && <div className="wh-alert wh-alert-error" role="alert">{action.error}</div>}
      {action.notice && <div className="wh-alert wh-alert-ok">{action.notice}</div>}

      <div className="wh-row" style={{ marginBottom: 12 }}>
        <div className="wh-field" style={{ minWidth: 152 }}>
          <span>Dan</span>
          <CustomDatePicker value={fromDate} onChange={setFromDate} required ariaLabel="Dan" />
        </div>
        <div className="wh-field" style={{ minWidth: 152 }}>
          <span>Gacha</span>
          <CustomDatePicker value={toDate} onChange={setToDate} required ariaLabel="Gacha" />
        </div>
        <div className="wh-field" style={{ minWidth: 160 }}>
          <span>Amal turi</span>
          <CustomSelect
            value={kind}
            onChange={setKind}
            options={[
              { value: '', label: 'Hammasi' },
              { value: 'IN', label: 'Kirim' },
              { value: 'OUT', label: 'Ishlatildi' },
              { value: 'ADJUST', label: 'Tuzatish' },
              { value: 'VOID', label: 'Bekor qilingan' }
            ]}
            ariaLabel="Amal turi"
          />
        </div>
        <div className="wh-field" style={{ minWidth: 185 }}>
          <span>Aksesuar</span>
          <CustomSelect
            value={itemId}
            onChange={setItemId}
            options={[
              { value: '', label: 'Barchasi' },
              ...catalog.items.map((i) => ({ value: i.itemId, label: i.name }))
            ]}
            ariaLabel="Aksesuar filtri"
          />
        </div>
        <label className="wh-field" style={{ flex: 1, minWidth: 180 }}>
          <span>Qidirish</span>
          <input className="wh-input" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Model yoki izoh..." />
        </label>
        <button type="button" className="wh-btn" disabled={action.busy} onClick={() => void load()}>Yangilash</button>
      </div>

      {movements.length === 0 ? <div className="wh-empty">Tanlangan davrda harakatlar topilmadi.</div> : (
        <table className="wh-table">
          <thead>
            <tr>
              <th>Sana</th>
              <th>Aksesuar</th>
              <th>Amal</th>
              <th className="wh-num">O‘zgarish</th>
              <th className="wh-num">Qoldiq</th>
              <th>Model</th>
              <th>Izoh</th>
              <th>Manba</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {movements.map((m) => (
              <tr key={m.movementId} className={m.isVoided ? 'acc-row-voided' : undefined}>
                <td>{m.movementDate}</td>
                <td><b>{m.itemName}</b>{m.itemColor ? ` (${m.itemColor})` : ''}</td>
                <td><span className={`wh-badge acc-badge-${m.kind}`}>{KIND_LABELS[m.kind]}</span></td>
                <td className="wh-num">{m.qtyDelta > 0 ? '+' : '−'}{formatQty(m.qty, m.unit)}</td>
                <td className="wh-num">{formatQty(m.qtyAfter, m.unit)}</td>
                <td>{m.modelName || '—'}</td>
                <td>{m.note || '—'}</td>
                <td className="wh-muted">{m.actorType === 'TELEGRAM_ADMIN' ? `Bot (${m.actorId})` : 'Kompyuter'}</td>
                <td>
                  {m.kind !== 'VOID' && !m.isVoided && (
                    <button type="button" className="wh-btn wh-btn-danger" onClick={() => void handleVoid(m)}>
                      Bekor qilish
                    </button>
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

// ---------------- 4. Statistika ----------------

const StatisticsTab: React.FC<{
  companyId: string;
  catalog: AccessoryCatalog;
}> = ({ companyId, catalog }) => {
  const action = useAction();
  const [fromDate, setFromDate] = useState(shiftIsoDate(todayIso(), -29));
  const [toDate, setToDate] = useState(todayIso());
  const [category, setCategory] = useState('');
  const [modelId, setModelId] = useState('');
  const [stats, setStats] = useState<AccessoryStats | null>(null);

  const load = useCallback(() => action.run(async () => {
    const qs = new URLSearchParams({ fromDate, toDate });
    if (category) qs.set('category', category);
    if (modelId) qs.set('modelId', modelId);
    setStats(await accessoriesCall<AccessoryStats>(companyId, 'GET', `/api/accessories/stats?${qs.toString()}`));
  }), [companyId, fromDate, toDate, category, modelId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { void load(); }, [load]);

  const applyPreset = (days: number) => {
    const end = todayIso();
    setToDate(end);
    setFromDate(days === 0 ? `${end.slice(0, 8)}01` : shiftIsoDate(end, -(days - 1)));
  };

  return (
    <>
      <div className="wh-card">
        {action.error && <div className="wh-alert wh-alert-error" role="alert">{action.error}</div>}
        <div className="wh-row" style={{ marginBottom: 12 }}>
          <div className="wh-field" style={{ minWidth: 152 }}>
            <span>Dan</span>
            <CustomDatePicker value={fromDate} onChange={setFromDate} required ariaLabel="Dan" />
          </div>
          <div className="wh-field" style={{ minWidth: 152 }}>
            <span>Gacha</span>
            <CustomDatePicker value={toDate} onChange={setToDate} required ariaLabel="Gacha" />
          </div>
          <div className="wh-field" style={{ minWidth: 168 }}>
            <span>Kategoriya</span>
            <CustomSelect
              value={category}
              onChange={setCategory}
              options={[
                { value: '', label: 'Barchasi' },
                ...catalog.categories.map((c) => ({ value: c, label: c }))
              ]}
              ariaLabel="Kategoriya"
            />
          </div>
          <div className="wh-field" style={{ minWidth: 180 }}>
            <span>Model</span>
            <CustomSelect
              value={modelId}
              onChange={setModelId}
              options={[
                { value: '', label: 'Barchasi' },
                ...catalog.models.map((m) => ({ value: m.modelId, label: m.name }))
              ]}
              ariaLabel="Model filtri"
            />
          </div>
          <button type="button" className="wh-btn" onClick={() => applyPreset(7)}>7 kun</button>
          <button type="button" className="wh-btn" onClick={() => applyPreset(30)}>30 kun</button>
          <button type="button" className="wh-btn" onClick={() => applyPreset(0)}>Shu oy</button>
          <button type="button" className="wh-btn wh-btn-primary" disabled={action.busy} onClick={() => void load()}>Yangilash</button>
        </div>

        {stats && (
          <>
            <div className="wh-total">
              <div>Kirim amallari<b>{stats.summary.inMovements} ta</b></div>
              <div>Chiqim amallari<b>{stats.summary.outMovements} ta</b></div>
              <div>Faol turlar<b>{stats.summary.activeItems} ta</b></div>
              <div>Kam qolgan<b>{stats.summary.lowStockCount} ta</b></div>
            </div>

            {stats.byUnit.length > 0 && (
              <div className="acc-unit-pills">
                {stats.byUnit.map((u) => (
                  <div key={u.unit} className="acc-unit-pill">
                    <strong>{u.unit}</strong>
                    <div>Kirim: <b>+{formatQty(u.inQty)}</b></div>
                    <div>Ishlatildi: <b>−{formatQty(u.outQty)}</b></div>
                    <div>Joriy qoldiq: <b>{formatQty(u.currentQty)}</b></div>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>

      {stats && (
        <div className="wh-card">
          <h2>Aksesuarlar kesimida statistika</h2>
          {stats.byItem.length === 0 ? <div className="wh-empty">Ma’lumot yo‘q.</div> : (
            <table className="wh-table">
              <thead>
                <tr>
                  <th>Aksesuar</th>
                  <th>Kategoriya</th>
                  <th className="wh-num">Kirim (+)</th>
                  <th className="wh-num">Ishlatilgan (−)</th>
                  <th className="wh-num">Tuzatish</th>
                  <th className="wh-num">Joriy qoldiq</th>
                  <th className="wh-num">Harakatlar</th>
                </tr>
              </thead>
              <tbody>
                {stats.byItem.map((row) => (
                  <tr key={row.itemId}>
                    <td><b>{row.name}</b>{row.color ? ` (${row.color})` : ''}</td>
                    <td>{row.category || '—'}</td>
                    <td className="wh-num" style={{ color: '#059669' }}>+{formatQty(row.inQty, row.unit)}</td>
                    <td className="wh-num" style={{ color: '#d97706' }}>−{formatQty(row.outQty, row.unit)}</td>
                    <td className="wh-num">{row.adjustQty ? formatQty(row.adjustQty, row.unit) : '—'}</td>
                    <td className="wh-num"><b>{formatQty(row.currentQty, row.unit)}</b></td>
                    <td className="wh-num">{row.movementCount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {stats && stats.byModel.length > 0 && (
        <div className="wh-card">
          <h2>Modellar bo‘yicha ishlatilgan aksesuarlar</h2>
          <table className="wh-table">
            <thead>
              <tr>
                <th>Model</th>
                <th>Aksesuar</th>
                <th className="wh-num">Ishlatilgan miqdor</th>
                <th className="wh-num">Chiqim soni</th>
              </tr>
            </thead>
            <tbody>
              {stats.byModel.map((row) => (
                <tr key={`${row.modelId}:${row.itemId}`}>
                  <td><b>{row.modelName}</b></td>
                  <td>{row.itemName}</td>
                  <td className="wh-num"><b>{formatQty(row.outQty, row.unit)}</b></td>
                  <td className="wh-num">{row.movementCount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
};

// ---------------- 5. Telegram Dostup ----------------

const TelegramAccessTab: React.FC<{ companyId: string }> = ({ companyId }) => {
  const action = useAction();
  const [users, setUsers] = useState<AccessoryAccessUser[]>([]);
  const [telegramId, setTelegramId] = useState('');
  const [label, setLabel] = useState('');

  const load = useCallback(() => action.run(async () => {
    const res = await accessoriesCall<{ users: AccessoryAccessUser[] }>(companyId, 'GET', '/api/accessories/access');
    setUsers(res.users || []);
  }), [companyId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { void load(); }, [load]);

  const grant = async (e: React.FormEvent) => {
    e.preventDefault();
    const id = telegramId.trim();
    if (!/^\d{1,24}$/.test(id)) {
      action.setError('Telegram ID faqat raqamlardan iborat bo‘lishi kerak.');
      return;
    }
    const ok = await action.run(async () => {
      await accessoriesCall(companyId, 'POST', '/api/accessories/access', {
        telegramId: id,
        label: label.trim() || null
      });
      await load();
      return true;
    }, `Telegram ID ${id} uchun Aksesuarlar dostupi berildi.`);
    if (ok) { setTelegramId(''); setLabel(''); }
  };

  const revoke = async (user: AccessoryAccessUser) => {
    if (!window.confirm(`${user.telegramId}${user.label ? ` (${user.label})` : ''} dostupini bekor qilasizmi?`)) return;
    await action.run(async () => {
      await accessoriesCall(companyId, 'POST', `/api/accessories/access/${encodeURIComponent(user.telegramId)}/revoke`, {});
      await load();
    }, 'Dostup bekor qilindi.');
  };

  return (
    <div className="wh-card">
      <h2>Admin botda Aksesuarlar dostupi (Telegram ID)</h2>
      <p className="wh-muted" style={{ marginTop: 0, marginBottom: 12 }}>
        Bu yerga biriktirilgan Telegram ID egalari Admin Bot va WebApp’da <b>faqat Aksesuarlar</b> bo‘limini ko‘radi
        (ishchilar oyligi, pattalar va sof foyda ularga ko‘rinmaydi). Asosiy adminlar esa odatdagidek hamma bo‘limlarga kira oladi.
      </p>

      {action.error && <div className="wh-alert wh-alert-error" role="alert">{action.error}</div>}
      {action.notice && <div className="wh-alert wh-alert-ok">{action.notice}</div>}

      <form onSubmit={grant} className="wh-row" style={{ marginBottom: 16 }}>
        <label className="wh-field" style={{ minWidth: 200 }}>
          <span>Telegram ID *</span>
          <input
            className="wh-input"
            value={telegramId}
            onChange={(e) => setTelegramId(e.target.value)}
            placeholder="Masalan: 123456789"
            inputMode="numeric"
          />
        </label>
        <label className="wh-field" style={{ minWidth: 240 }}>
          <span>Ismi / Izoh</span>
          <input
            className="wh-input"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="Masalan: Ali (Omborchi)"
            maxLength={120}
          />
        </label>
        <button type="submit" className="wh-btn wh-btn-primary" disabled={action.busy}>Dostup berish</button>
      </form>

      {users.length === 0 ? (
        <div className="wh-empty">Aksesuarlar uchun alohida Telegram ID biriktirilmagan.</div>
      ) : (
        <table className="wh-table">
          <thead>
            <tr>
              <th>Telegram ID</th>
              <th>Ismi / Izoh</th>
              <th>Biriktirildi</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.telegramId}>
                <td className="wh-code">{u.telegramId}</td>
                <td>{u.label || '—'}</td>
                <td className="wh-muted">{new Date(u.assignedAt).toLocaleDateString('ru-RU')}</td>
                <td>
                  <button type="button" className="wh-btn wh-btn-danger" disabled={action.busy} onClick={() => void revoke(u)}>
                    Bekor qilish
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
};
