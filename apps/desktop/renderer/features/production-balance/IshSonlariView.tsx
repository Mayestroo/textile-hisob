import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  BarChart3,
  Boxes,
  Calendar,
  Download,
  History,
  Layers,
  Plus,
  Printer,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Truck,
  X
} from 'lucide-react';
import { SYSTEM_SHEETS } from '../../constants/sheetConstants';
import { useWorkbookStore } from '../../store/workbookStore';
import { useAuthStore } from '../../store/authStore';
import { CustomSelect } from '../../components/ui/CustomSelect';
import { CustomDatePicker } from '../../components/ui/CustomDatePicker';
import {
  escapeHtml,
  formatDateUz,
  formatInt,
  formatMonthLabel,
  newOpId,
  todayIso,
  waybillCall,
  WaybillError,
  type AdjustmentKind,
  type BalanceModelRow,
  type BalanceResponse,
  type ModelLedgerResponse
} from '../waybills/waybillApi';
import { exportBalanceToExcel } from '../waybills/waybillExcel';
import '../waybills/waybills.css';

type BalanceTab = 'balance' | 'stats';
type FilterMode = 'in_stock' | 'all' | 'zero' | 'adjusted';
type SortMode = 'remaining_desc' | 'produced_desc' | 'name_asc';

const KIND_CARDS: Array<{ kind: AdjustmentKind; title: string; desc: string; signHint: string }> = [
  {
    kind: 'OPENING_BALANCE',
    title: 'Boshlang‘ich qoldiq',
    desc: 'Dasturdan oldin chiqqan yoki qolgan yuk',
    signHint: 'Ayirish uchun minus (−) yozing, qo‘shish uchun musbat'
  },
  {
    kind: 'RETURN',
    title: 'Qaytgan yuk (+)',
    desc: 'Mijozdan qaytib kelgan (qoldiqqa qo‘shiladi)',
    signHint: 'Musbat son kiriting (avtomatik qo‘shiladi)'
  },
  {
    kind: 'DEFECT_WRITEOFF',
    title: 'Brak / yaroqsiz (−)',
    desc: 'Yaroqsiz mahsulot (qoldiqdan ayriladi)',
    signHint: 'Musbat son kiriting (avtomatik ayriladi)'
  },
  {
    kind: 'ADJUST',
    title: 'Qo‘lda tuzatish (±)',
    desc: 'Inventarizatsiya / sanab chiqish tuzatmasi',
    signHint: 'Ayirish uchun minus (−) yozing, qo‘shish uchun musbat'
  }
];

const SORT_OPTIONS = [
  { value: 'remaining_desc', label: 'Qoldiq: ko‘pdan kamga' },
  { value: 'produced_desc', label: 'Tikilgan: ko‘pdan kamga' },
  { value: 'name_asc', label: 'Nomi: A → Z' }
];

export const IshSonlariView: React.FC = () => {
  const companyId = useWorkbookStore((s) => s.licenseStatus?.companyId || '');
  const companyName = useWorkbookStore((s) => s.licenseStatus?.companyName || 'Novda');
  const setActiveSheet = useWorkbookStore((s) => s.setActiveSheet);
  const addNotification = useWorkbookStore((s) => s.addNotification);
  const canAdjust = useAuthStore((s) => s.permissions.includes('adjust:ish-sonlari') || s.role === 'admin' || s.permissions.length === 0);

  const [tab, setTab] = useState<BalanceTab>('balance');
  const [data, setData] = useState<BalanceResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [search, setSearch] = useState('');
  const [filterMode, setFilterMode] = useState<FilterMode>('in_stock');
  const [sortMode, setSortMode] = useState<SortMode>('remaining_desc');
  const [showExtraCols, setShowExtraCols] = useState(false);

  const [selectedYear, setSelectedYear] = useState<string>('');
  const [periodFrom, setPeriodFrom] = useState(() => `${todayIso().slice(0, 7)}-01`);
  const [periodTo, setPeriodTo] = useState(() => todayIso());

  const [ledgerModel, setLedgerModel] = useState<BalanceModelRow | null>(null);
  const [ledgerData, setLedgerData] = useState<ModelLedgerResponse | null>(null);
  const [ledgerLoading, setLedgerLoading] = useState(false);

  const [adjustTarget, setAdjustTarget] = useState<BalanceModelRow | null>(null);
  const [adjustKind, setAdjustKind] = useState<AdjustmentKind>('OPENING_BALANCE');
  const [adjustQty, setAdjustQty] = useState('');
  const [adjustDate, setAdjustDate] = useState(() => todayIso());
  const [adjustParty, setAdjustParty] = useState('');
  const [adjustColor, setAdjustColor] = useState('');
  const [adjustSize, setAdjustSize] = useState('');
  const [adjustReason, setAdjustReason] = useState('');
  const [adjustBusy, setAdjustBusy] = useState(false);
  const [adjustError, setAdjustError] = useState('');
  const pendingAdjustOpRef = useRef<{ fingerprint: string; opId: string } | null>(null);

  const loadBalance = useCallback(async () => {
    if (!companyId) return;
    setLoading(true);
    setError('');
    try {
      const params = new URLSearchParams();
      if (periodFrom) params.set('fromDate', periodFrom);
      if (periodTo) params.set('toDate', periodTo);
      if (selectedYear) params.set('year', selectedYear);
      const res = await waybillCall<BalanceResponse>(
        companyId,
        'GET',
        `/api/waybills/balance?${params.toString()}`
      );
      setData(res);
    } catch (err) {
      setError(err instanceof WaybillError ? err.message : 'Balans yuklanmadi.');
    } finally {
      setLoading(false);
    }
  }, [companyId, periodFrom, periodTo, selectedYear]);

  useEffect(() => {
    void loadBalance();
  }, [loadBalance]);

  const openLedger = async (model: BalanceModelRow) => {
    setLedgerModel(model);
    setLedgerData(null);
    setLedgerLoading(true);
    try {
      const res = await waybillCall<ModelLedgerResponse>(
        companyId,
        'GET',
        `/api/waybills/models/${encodeURIComponent(model.modelId)}/ledger`
      );
      setLedgerData(res);
    } catch (err) {
      addNotification('error', 'Xatolik', err instanceof WaybillError ? err.message : 'Tarix yuklanmadi.');
    } finally {
      setLedgerLoading(false);
    }
  };

  const openAdjust = (model: BalanceModelRow, kind: AdjustmentKind = 'OPENING_BALANCE') => {
    setAdjustTarget(model);
    setAdjustKind(kind);
    setAdjustQty('');
    setAdjustDate(data?.today || todayIso());
    setAdjustParty('');
    setAdjustColor('');
    setAdjustSize('');
    setAdjustReason('');
    setAdjustError('');
    pendingAdjustOpRef.current = null;
  };

  const previewDelta = useMemo(() => {
    const raw = Number(adjustQty.trim());
    if (!adjustQty.trim() || !Number.isSafeInteger(raw) || raw === 0) return null;
    if (adjustKind === 'RETURN') return raw > 0 ? raw : null;
    if (adjustKind === 'DEFECT_WRITEOFF') return raw > 0 ? -raw : null;
    return raw;
  }, [adjustQty, adjustKind]);

  const submitAdjust = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adjustTarget || adjustBusy) return;
    const rawQty = Number(adjustQty.trim());
    if (!Number.isSafeInteger(rawQty) || rawQty === 0) {
      setAdjustError('Butun va 0 dan farqli son kiriting (masalan: 500 yoki -200).');
      return;
    }
    if ((adjustKind === 'RETURN' || adjustKind === 'DEFECT_WRITEOFF') && rawQty < 0) {
      setAdjustError('«Qaytgan yuk» va «Brak» uchun musbat son kiriting (minus belgisiz).');
      return;
    }
    if (!adjustReason.trim()) {
      setAdjustError('Sababni yozish majburiy.');
      return;
    }
    const payloadCore = {
      modelId: adjustTarget.modelId,
      kind: adjustKind,
      qty: rawQty,
      effectiveDate: adjustDate,
      partyNumber: adjustParty.trim() || null,
      color: adjustColor.trim() || null,
      size: adjustSize.trim() || null,
      reason: adjustReason.trim()
    };
    const fingerprint = JSON.stringify(payloadCore);
    if (!pendingAdjustOpRef.current || pendingAdjustOpRef.current.fingerprint !== fingerprint) {
      pendingAdjustOpRef.current = { fingerprint, opId: newOpId() };
    }

    setAdjustBusy(true);
    setAdjustError('');
    try {
      await waybillCall(companyId, 'POST', '/api/waybills/adjustments', {
        opId: pendingAdjustOpRef.current.opId,
        ...payloadCore
      });
      pendingAdjustOpRef.current = null;
      addNotification('success', 'Saqlandi', `«${adjustTarget.name}» uchun tuzatish yozildi.`);
      setAdjustTarget(null);
      await loadBalance();
      if (ledgerModel && ledgerModel.modelId === adjustTarget.modelId) {
        void openLedger(adjustTarget);
      }
    } catch (err) {
      setAdjustError(err instanceof WaybillError ? err.message : 'Tuzatish saqlanmadi.');
    } finally {
      setAdjustBusy(false);
    }
  };

  const zeroCount = useMemo(
    () => (data?.models || []).filter((m) => m.remainingQty === 0).length,
    [data?.models]
  );
  const adjustedCount = useMemo(
    () => (data?.models || []).filter((m) => m.adjustmentNetQty !== 0).length,
    [data?.models]
  );

  const filteredModels = useMemo(() => {
    const list = data?.models || [];
    const q = search.toLowerCase().trim();
    const filtered = list.filter((m) => {
      if (filterMode === 'in_stock' && m.remainingQty <= 0) return false;
      if (filterMode === 'zero' && m.remainingQty !== 0) return false;
      if (filterMode === 'adjusted' && m.adjustmentNetQty === 0) return false;
      if (q && !m.name.toLowerCase().includes(q)) return false;
      return true;
    });
    return [...filtered].sort((a, b) => {
      if (sortMode === 'name_asc') return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
      if (sortMode === 'produced_desc') return b.producedQty - a.producedQty || a.name.localeCompare(b.name);
      return b.remainingQty - a.remainingQty || b.producedQty - a.producedQty || a.name.localeCompare(b.name);
    });
  }, [data?.models, search, filterMode, sortMode]);

  const maxMonthlyVal = useMemo(() => {
    const rows = data?.monthlyStats || [];
    return Math.max(1, ...rows.map((r) => Math.max(r.producedQty, r.dispatchedQty)));
  }, [data?.monthlyStats]);

  const printBalanceReport = async () => {
    if (!data) return;
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8" /><title>Jami ish sonlari</title>
      <style>
        @page { size: A4 landscape; margin: 10mm; }
        body { font-family: 'Times New Roman', serif; color: #000; font-size: 11pt; }
        h2 { margin: 0 0 4px; text-align: center; }
        .sub { text-align: center; margin-bottom: 10px; font-size: 10pt; }
        table { width: 100%; border-collapse: collapse; }
        th, td { border: 1px solid #000; padding: 4px 6px; }
        th { background: #e2e8f0; font-size: 10pt; }
        .num { text-align: right; }
        .ctr { text-align: center; }
        tfoot td { font-weight: bold; background: #ecfdf5; }
      </style></head><body>
      <h2>${escapeHtml(companyName)} — Jami ish sonlari va tayyor mahsulot qoldig‘i</h2>
      <div class="sub">Sana: ${escapeHtml(formatDateUz(data.today))} · Butun davr bo‘yicha</div>
      <table><thead><tr>
        <th>№</th><th>Model nomi</th><th>Bichilgan (info)</th><th>Jami tikilgan</th>
        <th>Tuzatish</th><th>Chiqib ketgan</th><th>Joriy qoldiq</th><th>Oxirgi yuk xati</th>
      </tr></thead><tbody>
      ${filteredModels.map((m, i) => `<tr>
        <td class="ctr">${i + 1}</td>
        <td><strong>${escapeHtml(m.name)}</strong></td>
        <td class="num">${formatInt(m.cutQty)}</td>
        <td class="num">${formatInt(m.producedQty)}</td>
        <td class="num">${m.adjustmentNetQty > 0 ? '+' : ''}${formatInt(m.adjustmentNetQty)}</td>
        <td class="num">${formatInt(m.dispatchedQty)}</td>
        <td class="num"><strong>${formatInt(m.remainingQty)}</strong></td>
        <td class="ctr">${m.lastDispatchDate ? formatDateUz(m.lastDispatchDate) : '—'}</td>
      </tr>`).join('')}
      </tbody><tfoot><tr>
        <td></td><td>Jami (${filteredModels.length} model)</td>
        <td class="num">${formatInt(filteredModels.reduce((s, r) => s + r.cutQty, 0))}</td>
        <td class="num">${formatInt(filteredModels.reduce((s, r) => s + r.producedQty, 0))}</td>
        <td class="num">${(() => {
          const adjTotal = filteredModels.reduce((s, r) => s + r.adjustmentNetQty, 0);
          return `${adjTotal > 0 ? '+' : ''}${formatInt(adjTotal)}`;
        })()}</td>
        <td class="num">${formatInt(filteredModels.reduce((s, r) => s + r.dispatchedQty, 0))}</td>
        <td class="num">${formatInt(filteredModels.reduce((s, r) => s + r.remainingQty, 0))}</td>
        <td></td>
      </tr></tfoot></table></body></html>`;
    const eAPI = (window as { electronAPI?: { printHtml?: (args: { html: string; title: string }) => Promise<unknown> } }).electronAPI;
    if (eAPI?.printHtml) {
      await eAPI.printHtml({ html, title: `Jami ish sonlari - ${data.today}` });
    } else {
      window.print();
    }
  };

  const summary = data?.summary;
  const activeKindMeta = KIND_CARDS.find((k) => k.kind === adjustKind) || KIND_CARDS[0];

  return (
    <div className="wb-page">
      <header className="wb-header">
        <div className="wb-header-left">
          <div className="wb-header-icon">
            <Boxes size={22} />
          </div>
          <div>
            <h1>Jami ish sonlari</h1>
            <div className="wb-subtitle">
              Qancha tikildi, qancha chiqib ketdi va omborda qancha tayyor yuk qoldi
            </div>
          </div>
        </div>
        <div className="wb-header-actions">
          <button
            type="button"
            className="wb-btn"
            onClick={() => void loadBalance()}
            disabled={loading}
          >
            <RefreshCw size={14} />
            <span>Yangilash</span>
          </button>
          <button
            type="button"
            className="wb-btn"
            onClick={() => void printBalanceReport()}
            disabled={!data || filteredModels.length === 0}
          >
            <Printer size={14} />
            <span>Chop etish</span>
          </button>
          <button
            type="button"
            className="wb-btn"
            onClick={() => data && exportBalanceToExcel(filteredModels, data.today)}
            disabled={!data || filteredModels.length === 0}
          >
            <Download size={14} />
            <span>Excel</span>
          </button>
          <button
            type="button"
            className="wb-btn wb-btn-primary"
            onClick={() => setActiveSheet(SYSTEM_SHEETS.YUK_XATI)}
          >
            <Truck size={14} />
            <span>Yuk xati yaratish</span>
          </button>
        </div>
      </header>

      <nav className="wb-tabs" role="tablist">
        <button
          type="button"
          className={`wb-tab ${tab === 'balance' ? 'active' : ''}`}
          onClick={() => setTab('balance')}
        >
          <Layers size={15} />
          <span>Tayyor yuk qoldig‘i</span>
        </button>
        <button
          type="button"
          className={`wb-tab ${tab === 'stats' ? 'active' : ''}`}
          onClick={() => setTab('stats')}
        >
          <BarChart3 size={15} />
          <span>Oylik va yillik statistika</span>
        </button>
      </nav>

      <div className="wb-body">
        {error && (
          <div className="wb-alert wb-alert-error">
            <AlertTriangle size={16} />
            <span>{error}</span>
          </div>
        )}

        {summary && summary.negativeModelCount > 0 && (
          <div className="wb-alert wb-alert-warn">
            <AlertTriangle size={16} />
            <span>
              Diqqat: <strong>{summary.negativeModelCount} ta</strong> modelda qoldiq manfiy. «Tuzatish» orqali boshlang‘ich qoldiqni to‘g‘rilang.
            </span>
          </div>
        )}

        {/* Crystal-clear Formula KPI Strip: Tikilgan − Chiqib ketgan ± Tuzatish = Qoldiq */}
        <div className="wb-formula-grid">
          <div className="wb-kpi-card">
            <div className="wb-kpi-icon blue">
              <Layers size={22} />
            </div>
            <div>
              <div className="wb-kpi-label">Tikilgan (jami)</div>
              <div className="wb-kpi-value" style={{ color: '#2563eb' }}>
                {formatInt(summary?.totalProducedQty)}
              </div>
              <div className="wb-kpi-sub">
                Topshirilgan pattalar (bichilgan: {formatInt(summary?.totalCutQty)})
              </div>
            </div>
          </div>

          <div className="wb-formula-op" title="Ayriladi">−</div>

          <div className="wb-kpi-card">
            <div className="wb-kpi-icon amber">
              <Truck size={22} />
            </div>
            <div>
              <div className="wb-kpi-label">Chiqib ketgan</div>
              <div className="wb-kpi-value" style={{ color: 'var(--status-warning-text)' }}>
                {formatInt(summary?.totalDispatchedQty)}
              </div>
              <div className="wb-kpi-sub">Faol yuk xatlari bo‘yicha</div>
            </div>
          </div>

          <div className="wb-formula-op" title="Tuzatish qo‘shiladi yoki ayriladi">±</div>

          <div className="wb-kpi-card">
            <div className="wb-kpi-icon purple">
              <SlidersHorizontal size={22} />
            </div>
            <div>
              <div className="wb-kpi-label">Tuzatishlar</div>
              <div className="wb-kpi-value" style={{ color: 'var(--status-purple-text)' }}>
                {(summary?.totalAdjustmentNetQty || 0) > 0 ? '+' : ''}
                {formatInt(summary?.totalAdjustmentNetQty)}
              </div>
              <div className="wb-kpi-sub">
                Qaytgan: +{formatInt(summary?.totalReturnQty)} · Brak: −{formatInt(summary?.totalDefectQty)}
              </div>
            </div>
          </div>

          <div className="wb-formula-op" title="Teng">=</div>

          <div className="wb-kpi-card" style={{ borderColor: 'rgba(16, 185, 129, 0.35)' }}>
            <div className="wb-kpi-icon emerald">
              <Boxes size={22} />
            </div>
            <div>
              <div className="wb-kpi-label">Hozir qolgan</div>
              <div className="wb-kpi-value" style={{ color: (summary?.totalRemainingQty || 0) < 0 ? 'var(--status-error)' : 'var(--status-success-text)' }}>
                {formatInt(summary?.totalRemainingQty)}
              </div>
              <div className="wb-kpi-sub">
                {summary?.inStockModelCount || 0} ta modelda yuk bor
              </div>
            </div>
          </div>
        </div>

        {tab === 'balance' ? (
          <div className="wb-card">
            <div className="wb-toolbar">
              <div className="wb-toolbar-group">
                <div className="wb-search">
                  <Search size={15} className="wb-search-icon" />
                  <input
                    type="text"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Model qidirish..."
                  />
                  {search && (
                    <button type="button" className="wb-search-clear" onClick={() => setSearch('')}>
                      <X size={13} />
                    </button>
                  )}
                </div>

                <div className="wb-pills">
                  <button
                    type="button"
                    className={`wb-pill ${filterMode === 'in_stock' ? 'active' : ''}`}
                    onClick={() => setFilterMode('in_stock')}
                  >
                    Qoldiq bor ({summary?.inStockModelCount || 0})
                  </button>
                  <button
                    type="button"
                    className={`wb-pill ${filterMode === 'all' ? 'active' : ''}`}
                    onClick={() => setFilterMode('all')}
                  >
                    Hammasi ({data?.models.length || 0})
                  </button>
                  <button
                    type="button"
                    className={`wb-pill ${filterMode === 'zero' ? 'active' : ''}`}
                    onClick={() => setFilterMode('zero')}
                  >
                    Qoldiq 0 ({zeroCount})
                  </button>
                  {adjustedCount > 0 && (
                    <button
                      type="button"
                      className={`wb-pill ${filterMode === 'adjusted' ? 'active' : ''}`}
                      onClick={() => setFilterMode('adjusted')}
                    >
                      Tuzatish bor ({adjustedCount})
                    </button>
                  )}
                </div>
              </div>

              <div className="wb-toolbar-group">
                <CustomSelect
                  value={sortMode}
                  options={SORT_OPTIONS}
                  onChange={(v) => setSortMode(v as SortMode)}
                  size="sm"
                  width="210px"
                  ariaLabel="Saralash"
                />
                <button
                  type="button"
                  className={`wb-pill ${showExtraCols ? 'active' : ''}`}
                  onClick={() => setShowExtraCols((prev) => !prev)}
                  title="Bichilgan, tuzatish, oraliq va oxirgi yuk xati ustunlarini ko‘rsatish"
                >
                  {showExtraCols ? 'Ixcham jadval' : 'Batafsil ustunlar'}
                </button>
              </div>
            </div>

            <div className="wb-table-wrap">
              <table className="wb-table">
                <thead>
                  <tr>
                    <th className="wb-center" style={{ width: 44 }}>№</th>
                    <th>Model nomi</th>
                    {showExtraCols && <th className="wb-num">Bichilgan</th>}
                    <th className="wb-num">Tikilgan</th>
                    {showExtraCols && <th className="wb-num">Tuzatish</th>}
                    <th className="wb-num">Chiqib ketgan</th>
                    <th className="wb-num" style={{ width: 140 }}>Qoldiq</th>
                    {showExtraCols && <th className="wb-num">Shu davrda (+/−)</th>}
                    <th className="wb-center" style={{ width: 170 }}>Amallar</th>
                  </tr>
                </thead>
                <tbody>
                  {loading && !data ? (
                    <tr>
                      <td colSpan={showExtraCols ? 9 : 6} className="wb-empty">Yuklanmoqda...</td>
                    </tr>
                  ) : filteredModels.length === 0 ? (
                    <tr>
                      <td colSpan={showExtraCols ? 9 : 6} className="wb-empty">Model topilmadi</td>
                    </tr>
                  ) : (
                    filteredModels.map((m, idx) => {
                      const baseQty = Math.max(1, m.producedQty + Math.max(0, m.adjustmentNetQty));
                      const pctLeft = m.remainingQty > 0 ? Math.min(100, Math.round((m.remainingQty / baseQty) * 100)) : 0;
                      return (
                        <tr key={m.modelId} className="clickable" onClick={() => void openLedger(m)}>
                          <td className="wb-center wb-muted">{idx + 1}</td>
                          <td>
                            <strong>{m.name}</strong>
                            <div className="wb-model-sub">
                              {!showExtraCols && m.cutQty > 0 && <span>Bichilgan: {formatInt(m.cutQty)}</span>}
                              {!showExtraCols && m.adjustmentNetQty !== 0 && (
                                <span style={{ color: '#7c3aed', fontWeight: 600 }}>
                                  Tuzatish: {m.adjustmentNetQty > 0 ? '+' : ''}{formatInt(m.adjustmentNetQty)}
                                </span>
                              )}
                              {m.lastDispatchDate && (
                                <span>Oxirgi yuk xati: {formatDateUz(m.lastDispatchDate)}</span>
                              )}
                            </div>
                          </td>
                          {showExtraCols && (
                            <td className="wb-num wb-muted">{formatInt(m.cutQty)}</td>
                          )}
                          <td className="wb-num" style={{ color: m.producedQty > 0 ? '#1d4ed8' : 'var(--text-muted)', fontWeight: 700 }}>
                            {formatInt(m.producedQty)}
                          </td>
                          {showExtraCols && (
                            <td className="wb-num" style={{ color: m.adjustmentNetQty === 0 ? 'var(--text-muted)' : '#7c3aed', fontWeight: 600 }}>
                              {m.adjustmentNetQty > 0 ? '+' : ''}{formatInt(m.adjustmentNetQty)}
                            </td>
                          )}
                          <td className="wb-num" style={{ color: m.dispatchedQty > 0 ? '#b45309' : 'var(--text-muted)', fontWeight: 600 }}>
                            {formatInt(m.dispatchedQty)}
                          </td>
                          <td className="wb-num">
                            <div className="wb-stock-cell">
                              <span
                                style={{
                                  fontWeight: 800,
                                  fontSize: 15,
                                  color: m.remainingQty < 0 ? '#dc2626' : m.remainingQty > 0 ? '#047857' : 'var(--text-muted)'
                                }}
                              >
                                {formatInt(m.remainingQty)}
                              </span>
                              {m.producedQty > 0 && (
                                <div className="wb-stock-bar" title={`${pctLeft}% qolgan`}>
                                  <div
                                    className="wb-stock-bar-fill"
                                    style={{
                                      width: `${pctLeft}%`,
                                      background: m.remainingQty < 0 ? '#dc2626' : undefined
                                    }}
                                  />
                                </div>
                              )}
                            </div>
                          </td>
                          {showExtraCols && (
                            <td className="wb-num wb-muted" style={{ fontSize: 12.5 }}>
                              {m.periodProducedQty > 0 || m.periodDispatchedQty > 0 ? (
                                <>
                                  <span style={{ color: '#2563eb' }}>+{formatInt(m.periodProducedQty)}</span>
                                  {' / '}
                                  <span style={{ color: '#b45309' }}>−{formatInt(m.periodDispatchedQty)}</span>
                                </>
                              ) : '—'}
                            </td>
                          )}
                          <td className="wb-center" onClick={(e) => e.stopPropagation()}>
                            <div className="wb-inline-actions">
                              <button
                                type="button"
                                className="wb-btn wb-btn-sm"
                                onClick={() => void openLedger(m)}
                                title="Qachon tikilgan va chiqib ketgan — to‘liq tarix"
                              >
                                <History size={13} />
                                <span>Tarix</span>
                              </button>
                              {canAdjust && (
                                <button
                                  type="button"
                                  className="wb-btn wb-btn-sm"
                                  onClick={() => openAdjust(m, 'OPENING_BALANCE')}
                                  title="Qaytgan yuk, brak yoki boshlang‘ich qoldiq kiritish"
                                >
                                  <Plus size={13} />
                                  <span>Tuzatish</span>
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
                {data && filteredModels.length > 0 && (
                  <tfoot>
                    <tr>
                      <td className="wb-center">—</td>
                      <td>Jami ({filteredModels.length} ta model)</td>
                      {showExtraCols && (
                        <td className="wb-num">{formatInt(filteredModels.reduce((s, r) => s + r.cutQty, 0))}</td>
                      )}
                      <td className="wb-num">{formatInt(filteredModels.reduce((s, r) => s + r.producedQty, 0))}</td>
                      {showExtraCols && (
                        <td className="wb-num">
                          {(() => {
                            const total = filteredModels.reduce((s, r) => s + r.adjustmentNetQty, 0);
                            return `${total > 0 ? '+' : ''}${formatInt(total)}`;
                          })()}
                        </td>
                      )}
                      <td className="wb-num">{formatInt(filteredModels.reduce((s, r) => s + r.dispatchedQty, 0))}</td>
                      <td className="wb-num">{formatInt(filteredModels.reduce((s, r) => s + r.remainingQty, 0))}</td>
                      {showExtraCols && (
                        <td className="wb-num">
                          +{formatInt(filteredModels.reduce((s, r) => s + r.periodProducedQty, 0))} / −{formatInt(filteredModels.reduce((s, r) => s + r.periodDispatchedQty, 0))}
                        </td>
                      )}
                      <td />
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>

            {/* Subtle period info link at bottom instead of confusing top filter bar */}
            {summary && (
              <div className="wb-period-strip" style={{ marginTop: 12, marginBottom: 0 }}>
                <div className="wb-toolbar-group" style={{ fontSize: 13 }}>
                  <Calendar size={14} color="var(--primary)" />
                  <span>
                    Tanlangan oraliq ({formatDateUz(periodFrom)} — {formatDateUz(periodTo)}):
                    {' '}Tikildi <strong style={{ color: '#2563eb' }}>+{formatInt(summary.periodProducedQty)}</strong>
                    {' · '}Chiqdi <strong style={{ color: '#b45309' }}>−{formatInt(summary.periodDispatchedQty)}</strong>
                    {' · '}Tuzatish <strong>{summary.periodAdjustQty > 0 ? '+' : ''}{formatInt(summary.periodAdjustQty)}</strong>
                  </span>
                </div>
                <button
                  type="button"
                  className="wb-btn wb-btn-sm"
                  onClick={() => setTab('stats')}
                >
                  <span>Statistika</span>
                  <ArrowRight size={13} />
                </button>
              </div>
            )}
          </div>
        ) : (
          /* Monthly & Yearly Statistics */
          <>
            <div className="wb-card">
              <div className="wb-period-strip" style={{ marginBottom: 0 }}>
                <div className="wb-toolbar-group">
                  <Calendar size={15} color="var(--primary)" />
                  <strong>Oraliq tekshiruvi:</strong>
                  <CustomDatePicker
                    value={periodFrom}
                    onChange={setPeriodFrom}
                    size="sm"
                    style={{ width: 152 }}
                    ariaLabel="Boshlanish sanasi"
                    required
                  />
                  <span>—</span>
                  <CustomDatePicker
                    value={periodTo}
                    onChange={setPeriodTo}
                    size="sm"
                    style={{ width: 152 }}
                    ariaLabel="Tugash sanasi"
                    required
                  />
                </div>
                <div className="wb-toolbar-group" style={{ fontSize: 13.5 }}>
                  <span>Tikildi: <strong style={{ color: '#2563eb' }}>+{formatInt(summary?.periodProducedQty)}</strong></span>
                  <span>·</span>
                  <span>Chiqdi: <strong style={{ color: '#b45309' }}>−{formatInt(summary?.periodDispatchedQty)}</strong></span>
                  <span>·</span>
                  <span>Tuzatish: <strong>{(summary?.periodAdjustQty || 0) > 0 ? '+' : ''}{formatInt(summary?.periodAdjustQty)}</strong></span>
                </div>
              </div>
            </div>

            <div className="wb-card">
              <div className="wb-card-header">
                <h2>Yillik statistika</h2>
                <span className="wb-muted" style={{ fontSize: 12.5 }}>Barcha yillar kesimida jamlanma</span>
              </div>
              <div className="wb-table-wrap">
                <table className="wb-table">
                  <thead>
                    <tr>
                      <th>Yil</th>
                      <th className="wb-num">Tikilgan</th>
                      <th className="wb-num">Chiqib ketgan</th>
                      <th className="wb-num">Tuzatish</th>
                      <th className="wb-num">Sof o‘zgarish</th>
                      <th className="wb-num">Yil oxiri qoldiq</th>
                      <th className="wb-center">Yuk xatlari</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(data?.yearlyStats || []).length === 0 ? (
                      <tr><td colSpan={7} className="wb-empty">Hali statistik ma’lumot yo‘q</td></tr>
                    ) : (
                      (data?.yearlyStats || []).map((y) => (
                        <tr key={y.year}>
                          <td><strong>{y.year}-yil</strong></td>
                          <td className="wb-num" style={{ color: '#1d4ed8', fontWeight: 600 }}>{formatInt(y.producedQty)}</td>
                          <td className="wb-num" style={{ color: '#b45309', fontWeight: 600 }}>{formatInt(y.dispatchedQty)}</td>
                          <td className="wb-num">{y.adjustNetQty > 0 ? '+' : ''}{formatInt(y.adjustNetQty)}</td>
                          <td className="wb-num" style={{ fontWeight: 700, color: y.netChange >= 0 ? '#047857' : '#dc2626' }}>
                            {y.netChange > 0 ? '+' : ''}{formatInt(y.netChange)}
                          </td>
                          <td className="wb-num" style={{ fontWeight: 800 }}>{formatInt(y.closingBalance)}</td>
                          <td className="wb-center">{y.waybillCount} ta</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="wb-card">
              <div className="wb-card-header">
                <h2>Oylik statistika</h2>
                <div className="wb-pills">
                  <button
                    type="button"
                    className={`wb-pill ${selectedYear === '' ? 'active' : ''}`}
                    onClick={() => setSelectedYear('')}
                  >
                    Barcha yillar
                  </button>
                  {(data?.availableYears || []).map((yr) => (
                    <button
                      key={yr}
                      type="button"
                      className={`wb-pill ${selectedYear === String(yr) ? 'active' : ''}`}
                      onClick={() => setSelectedYear(String(yr))}
                    >
                      {yr}
                    </button>
                  ))}
                </div>
              </div>
              <div className="wb-table-wrap">
                <table className="wb-table">
                  <thead>
                    <tr>
                      <th>Oy</th>
                      <th className="wb-num">Tikilgan</th>
                      <th className="wb-num">Chiqib ketgan</th>
                      <th style={{ minWidth: 160 }}>Taqqoslash</th>
                      <th className="wb-num">Tuzatish</th>
                      <th className="wb-num">Sof o‘zgarish</th>
                      <th className="wb-num">Oy oxiri qoldiq</th>
                      <th className="wb-center">Yuk xatlari</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(data?.monthlyStats || []).length === 0 ? (
                      <tr><td colSpan={8} className="wb-empty">Tanlangan yil uchun ma’lumot yo‘q</td></tr>
                    ) : (
                      (data?.monthlyStats || []).map((r) => (
                        <tr key={r.month}>
                          <td><strong>{formatMonthLabel(r.month)}</strong></td>
                          <td className="wb-num" style={{ color: '#1d4ed8', fontWeight: 600 }}>{formatInt(r.producedQty)}</td>
                          <td className="wb-num" style={{ color: '#b45309', fontWeight: 600 }}>{formatInt(r.dispatchedQty)}</td>
                          <td>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                              <div className="wb-bar-track">
                                <div
                                  className="wb-bar-fill-blue"
                                  style={{ width: `${Math.round((r.producedQty / maxMonthlyVal) * 100)}%` }}
                                />
                              </div>
                              <div className="wb-bar-track">
                                <div
                                  className="wb-bar-fill-green"
                                  style={{ width: `${Math.round((r.dispatchedQty / maxMonthlyVal) * 100)}%`, background: '#d97706' }}
                                />
                              </div>
                            </div>
                          </td>
                          <td className="wb-num">{r.adjustNetQty > 0 ? '+' : ''}{formatInt(r.adjustNetQty)}</td>
                          <td className="wb-num" style={{ fontWeight: 700, color: r.netChange >= 0 ? '#047857' : '#dc2626' }}>
                            {r.netChange > 0 ? '+' : ''}{formatInt(r.netChange)}
                          </td>
                          <td className="wb-num" style={{ fontWeight: 800 }}>{formatInt(r.closingBalance)}</td>
                          <td className="wb-center">{r.waybillCount} ta</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </>
        )}
      </div>

      {/* Model Drill-Down Ledger Drawer */}
      {ledgerModel && (
        <div className="wb-drawer-backdrop" onClick={() => setLedgerModel(null)}>
          <div className="wb-drawer" onClick={(e) => e.stopPropagation()}>
            <div className="wb-modal-header">
              <div>
                <h3>{ledgerModel.name} — Harakat daftari</h3>
                <div className="wb-subtitle">
                  Tikilgan: {formatInt(ledgerData?.model.producedQty ?? ledgerModel.producedQty)} ·
                  Chiqgan: {formatInt(ledgerData?.model.dispatchedQty ?? ledgerModel.dispatchedQty)} ·
                  Qoldiq: <strong style={{ color: '#047857' }}>{formatInt(ledgerData?.model.remainingQty ?? ledgerModel.remainingQty)} dona</strong>
                </div>
              </div>
              <button type="button" className="wb-btn wb-btn-sm" onClick={() => setLedgerModel(null)}>
                <X size={15} />
              </button>
            </div>
            <div className="wb-modal-body">
              {ledgerLoading ? (
                <div className="wb-empty">Tarix yuklanmoqda...</div>
              ) : (ledgerData?.ledger || []).length === 0 ? (
                <div className="wb-empty">Bu model bo‘yicha hali harakat yo‘q.</div>
              ) : (
                <div className="wb-table-wrap">
                  <table className="wb-table">
                    <thead>
                      <tr>
                        <th>Sana</th>
                        <th>Tur</th>
                        <th>Hujjat</th>
                        <th>Tafsilot</th>
                        <th className="wb-num">O‘zgarish</th>
                        <th className="wb-num">Qoldiq</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(ledgerData?.ledger || []).map((row) => (
                        <tr key={row.entryId} style={{ opacity: row.isVoided ? 0.6 : 1 }}>
                          <td style={{ whiteSpace: 'nowrap' }}>{formatDateUz(row.date)}</td>
                          <td>
                            {row.source === 'PRODUCTION' && <span className="wb-badge wb-badge-INFO">Tikildi</span>}
                            {row.source === 'ADJUSTMENT' && <span className="wb-badge wb-badge-PENDING">Tuzatish</span>}
                            {row.source === 'WAYBILL' && !row.isVoided && <span className="wb-badge wb-badge-PRINTED">Yuk xati</span>}
                            {row.source === 'WAYBILL' && row.isVoided && <span className="wb-badge wb-badge-VOIDED">Bekor</span>}
                          </td>
                          <td className="wb-mono" style={{ fontSize: 12.5 }}>{row.reference}</td>
                          <td style={{ fontSize: 12.5 }}>{row.detail}</td>
                          <td
                            className="wb-num"
                            style={{
                              fontWeight: 700,
                              color: row.isVoided ? '#94a3b8' : row.qtyDelta >= 0 ? '#047857' : '#b45309',
                              textDecoration: row.isVoided ? 'line-through' : 'none'
                            }}
                          >
                            {row.isVoided
                              ? formatInt(row.originalQty || 0)
                              : `${row.qtyDelta > 0 ? '+' : ''}${formatInt(row.qtyDelta)}`}
                          </td>
                          <td className="wb-num" style={{ fontWeight: 700 }}>{formatInt(row.balanceAfter)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
            <div className="wb-modal-footer">
              {canAdjust && (
                <button
                  type="button"
                  className="wb-btn"
                  onClick={() => openAdjust(ledgerModel, 'OPENING_BALANCE')}
                >
                  <Plus size={14} />
                  <span>Tuzatish qo‘shish</span>
                </button>
              )}
              <button type="button" className="wb-btn wb-btn-primary" onClick={() => setLedgerModel(null)}>
                Yopish
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Visual Adjustment / Opening Balance Modal */}
      {adjustTarget && (
        <div className="wb-modal-backdrop" onClick={() => !adjustBusy && setAdjustTarget(null)}>
          <div className="wb-modal" onClick={(e) => e.stopPropagation()}>
            <form onSubmit={(e) => void submitAdjust(e)}>
              <div className="wb-modal-header">
                <div>
                  <h3>Qoldiqni tuzatish — {adjustTarget.name}</h3>
                  <div className="wb-subtitle">Barcha tuzatishlar tarixda sababi bilan saqlanadi</div>
                </div>
                <button
                  type="button"
                  className="wb-btn wb-btn-sm"
                  onClick={() => setAdjustTarget(null)}
                  disabled={adjustBusy}
                >
                  <X size={15} />
                </button>
              </div>
              <div className="wb-modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                {adjustError && (
                  <div className="wb-alert wb-alert-error" style={{ marginBottom: 0 }}>
                    <AlertTriangle size={15} />
                    <span>{adjustError}</span>
                  </div>
                )}

                <div className="wb-field">
                  <label>Nima qilmoqchisiz?</label>
                  <div className="wb-kind-grid">
                    {KIND_CARDS.map((card) => (
                      <button
                        key={card.kind}
                        type="button"
                        className={`wb-kind-card ${adjustKind === card.kind ? 'active' : ''}`}
                        onClick={() => setAdjustKind(card.kind)}
                      >
                        <strong>{card.title}</strong>
                        <span>{card.desc}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="wb-meta-grid-2">
                  <div className="wb-field">
                    <label>Sana <span className="wb-req">*</span></label>
                    <CustomDatePicker
                      value={adjustDate}
                      onChange={setAdjustDate}
                      required
                      ariaLabel="Tuzatish sanasi"
                    />
                  </div>
                  <div className="wb-field">
                    <label>Miqdor (dona) <span className="wb-req">*</span></label>
                    <input
                      type="number"
                      min={adjustKind === 'RETURN' || adjustKind === 'DEFECT_WRITEOFF' ? 1 : undefined}
                      step="1"
                      className="wb-input"
                      value={adjustQty}
                      onChange={(e) => setAdjustQty(e.target.value)}
                      placeholder={adjustKind === 'OPENING_BALANCE' ? '-1500 yoki 500' : '100'}
                      required
                    />
                  </div>
                </div>
                <div className="wb-muted" style={{ fontSize: 12, marginTop: -6 }}>
                  {activeKindMeta.signHint}
                </div>

                <div className="wb-preview-equation">
                  <span>
                    Hozirgi qoldiq: <strong>{formatInt(adjustTarget.remainingQty)}</strong>
                  </span>
                  {previewDelta !== null && (
                    <>
                      <span style={{ color: previewDelta > 0 ? '#047857' : '#dc2626', fontWeight: 800 }}>
                        {previewDelta > 0 ? '+' : ''}{formatInt(previewDelta)}
                      </span>
                      <span>
                        → Yangi qoldiq:{' '}
                        <strong style={{ color: adjustTarget.remainingQty + previewDelta < 0 ? '#dc2626' : '#047857', fontSize: 15 }}>
                          {formatInt(adjustTarget.remainingQty + previewDelta)} dona
                        </strong>
                      </span>
                    </>
                  )}
                </div>

                <div className="wb-field">
                  <label>Sabab / Izoh <span className="wb-req">*</span></label>
                  <textarea
                    className="wb-textarea"
                    style={{ minHeight: 58 }}
                    value={adjustReason}
                    onChange={(e) => setAdjustReason(e.target.value)}
                    placeholder="Masalan: Dastur ishga tushguncha chiqib ketgan yuklar"
                    required
                  />
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr) minmax(0,1fr)', gap: 8 }}>
                  <div className="wb-field">
                    <label>Partiya</label>
                    <input className="wb-input" placeholder="ixtiyoriy" value={adjustParty} onChange={(e) => setAdjustParty(e.target.value)} />
                  </div>
                  <div className="wb-field">
                    <label>Rang</label>
                    <input className="wb-input" placeholder="ixtiyoriy" value={adjustColor} onChange={(e) => setAdjustColor(e.target.value)} />
                  </div>
                  <div className="wb-field">
                    <label>Razmer</label>
                    <input className="wb-input" placeholder="ixtiyoriy" value={adjustSize} onChange={(e) => setAdjustSize(e.target.value)} />
                  </div>
                </div>
              </div>
              <div className="wb-modal-footer">
                <button
                  type="button"
                  className="wb-btn"
                  onClick={() => setAdjustTarget(null)}
                  disabled={adjustBusy}
                >
                  Bekor qilish
                </button>
                <button type="submit" className="wb-btn wb-btn-primary" disabled={adjustBusy}>
                  {adjustBusy ? 'Saqlanmoqda...' : 'Saqlash'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
