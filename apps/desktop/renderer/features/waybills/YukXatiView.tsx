import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Boxes,
  ChevronDown,
  ChevronRight,
  Eye,
  FileText,
  Plus,
  Printer,
  RefreshCw,
  Search,
  Trash2,
  Truck,
  Users,
  X
} from 'lucide-react';
import { SYSTEM_SHEETS } from '../../constants/sheetConstants';
import { useWorkbookStore } from '../../store/workbookStore';
import {
  formatDateTimeUz,
  formatDateUz,
  formatInt,
  formatMoney,
  formatUzPlate,
  newOpId,
  PRINT_STATUS_LABELS,
  splitUzPlate,
  todayIso,
  waybillCall,
  WaybillError,
  type BalanceModelRow,
  type BalanceResponse,
  type ModelDetailsResponse,
  type WaybillListResponse,
  type WaybillRecipient,
  type WaybillRecord
} from './waybillApi';
import { WaybillPrintModal } from './WaybillPrintModal';
import { WaybillDetailModal } from './WaybillDetailModal';
import './waybills.css';

type TabKey = 'create' | 'history' | 'recipients';

interface DraftLine {
  lineId: string;
  partyRecordId: string;
  partyNumber: string;
  color: string;
  size: string;
  qty: string;
  packCount: string;
  unitPrice: string;
  note: string;
}

function makeDraftLine(seed?: Partial<DraftLine>): DraftLine {
  return {
    lineId: crypto.randomUUID(),
    partyRecordId: '',
    partyNumber: '',
    color: '',
    size: '',
    qty: '',
    packCount: '',
    unitPrice: '',
    note: '',
    ...seed
  };
}

const PREF_KEY = 'novda:waybill-defaults';

function loadPrefs(): { senderCompany?: string; senderPerson?: string } {
  try {
    return JSON.parse(localStorage.getItem(PREF_KEY) || '{}') || {};
  } catch {
    return {};
  }
}

function savePrefs(prefs: { senderCompany: string; senderPerson: string }) {
  try {
    localStorage.setItem(PREF_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota errors
  }
}

export const YukXatiView: React.FC = () => {
  const companyId = useWorkbookStore((s) => s.licenseStatus?.companyId || '');
  const companyName = useWorkbookStore((s) => s.licenseStatus?.companyName || '');
  const setActiveSheet = useWorkbookStore((s) => s.setActiveSheet);
  const addNotification = useWorkbookStore((s) => s.addNotification);

  const [tab, setTab] = useState<TabKey>('create');

  // Shared server data
  const [balance, setBalance] = useState<BalanceResponse | null>(null);
  const [balanceLoading, setBalanceLoading] = useState(true);
  const [balanceError, setBalanceError] = useState('');
  const [recipients, setRecipients] = useState<WaybillRecipient[]>([]);

  // Composer state (Hybrid: simple model line OR expanded party/color/size rows)
  const [modelSearch, setModelSearch] = useState('');
  const [modelFilter, setModelFilter] = useState<'all' | 'in_stock' | 'selected'>('in_stock');
  const [selectedLines, setSelectedLines] = useState<Record<string, DraftLine[]>>({});
  const [expandedDetailIds, setExpandedDetailIds] = useState<Set<string>>(() => new Set());
  const [modelDetailsCache, setModelDetailsCache] = useState<Record<string, ModelDetailsResponse>>({});

  // Document header fields (Kimdan, Kimga, Sana, Yuboruvchi, Qabul qiluvchi, Mashina nomeri)
  const [dispatchDate, setDispatchDate] = useState(() => todayIso());
  const [senderCompany, setSenderCompany] = useState(() => loadPrefs().senderCompany || companyName || '');
  const [recipientId, setRecipientId] = useState('');
  const [recipientName, setRecipientName] = useState('');
  const [recipientPhone, setRecipientPhone] = useState('');
  const [senderPerson, setSenderPerson] = useState(() => loadPrefs().senderPerson || '');
  const [receiverPerson, setReceiverPerson] = useState('');
  const [vehicleNumber, setVehicleNumber] = useState('');
  const [driverName, setDriverName] = useState('');
  const [note, setNote] = useState('');
  const [showPrices, setShowPrices] = useState(false);
  const [submitBusy, setSubmitBusy] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const pendingWaybillOpRef = useRef<{ fingerprint: string; opId: string } | null>(null);

  // History state
  const [historyData, setHistoryData] = useState<WaybillListResponse | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historySearch, setHistorySearch] = useState('');
  const [historyStatus, setHistoryStatus] = useState('');
  const [historyPrintStatus, setHistoryPrintStatus] = useState('');
  const [historyFrom, setHistoryFrom] = useState('');
  const [historyTo, setHistoryTo] = useState('');

  // Recipient form state
  const [recName, setRecName] = useState('');
  const [recPhone, setRecPhone] = useState('');
  const [recPerson, setRecPerson] = useState('');
  const [recVehicle, setRecVehicle] = useState('');
  const [recAddress, setRecAddress] = useState('');
  const [recBusy, setRecBusy] = useState(false);

  // Modals
  const [detailWaybill, setDetailWaybill] = useState<WaybillRecord | null>(null);
  const [printTarget, setPrintTarget] = useState<{ waybill: WaybillRecord; isReprint: boolean; isDraft?: boolean } | null>(null);
  const pendingDraftItemsRef = useRef<Array<Record<string, unknown>>>([]);

  useEffect(() => {
    if (!senderCompany && companyName) setSenderCompany(companyName);
  }, [companyName, senderCompany]);

  const loadBalance = useCallback(async () => {
    if (!companyId) return;
    setBalanceLoading(true);
    setBalanceError('');
    try {
      const res = await waybillCall<BalanceResponse>(companyId, 'GET', '/api/waybills/balance');
      setBalance(res);
      if (res.today) setDispatchDate((prev) => prev || res.today);
    } catch (err) {
      setBalanceError(err instanceof WaybillError ? err.message : 'Modellar va qoldiqlar yuklanmadi.');
    } finally {
      setBalanceLoading(false);
    }
  }, [companyId]);

  const loadRecipients = useCallback(async () => {
    if (!companyId) return;
    try {
      const res = await waybillCall<{ recipients: WaybillRecipient[] }>(companyId, 'GET', '/api/waybills/recipients');
      setRecipients(res.recipients || []);
    } catch {
      // non-fatal
    }
  }, [companyId]);

  const loadHistory = useCallback(async () => {
    if (!companyId) return;
    setHistoryLoading(true);
    try {
      const params = new URLSearchParams();
      if (historySearch.trim()) params.set('search', historySearch.trim());
      if (historyStatus) params.set('status', historyStatus);
      if (historyPrintStatus) params.set('printStatus', historyPrintStatus);
      if (historyFrom) params.set('fromDate', historyFrom);
      if (historyTo) params.set('toDate', historyTo);
      const res = await waybillCall<WaybillListResponse>(
        companyId,
        'GET',
        `/api/waybills/list?${params.toString()}`
      );
      setHistoryData(res);
    } catch (err) {
      addNotification('error', 'Xatolik', err instanceof WaybillError ? err.message : 'Tarix yuklanmadi.');
    } finally {
      setHistoryLoading(false);
    }
  }, [companyId, historySearch, historyStatus, historyPrintStatus, historyFrom, historyTo, addNotification]);

  useEffect(() => {
    void loadBalance();
    void loadRecipients();
  }, [loadBalance, loadRecipients]);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  const loadModelDetails = async (modelId: string) => {
    if (modelDetailsCache[modelId]) return;
    try {
      const res = await waybillCall<ModelDetailsResponse>(
        companyId,
        'GET',
        `/api/waybills/models/${encodeURIComponent(modelId)}/details`
      );
      setModelDetailsCache((prev) => ({ ...prev, [modelId]: res }));
    } catch {
      // allow free-text entry even if details fail
    }
  };

  const toggleModel = (model: BalanceModelRow) => {
    setSelectedLines((prev) => {
      if (prev[model.modelId]) {
        const next = { ...prev };
        delete next[model.modelId];
        return next;
      }
      return {
        ...prev,
        [model.modelId]: [makeDraftLine({ color: model.defaultColor || '' })]
      };
    });
  };

  const toggleDetailExpand = (model: BalanceModelRow) => {
    // Ensure model is selected before expanding details
    if (!selectedLines[model.modelId]) {
      setSelectedLines((prev) => ({
        ...prev,
        [model.modelId]: [makeDraftLine({ color: model.defaultColor || '' })]
      }));
    }
    setExpandedDetailIds((prev) => {
      const next = new Set(prev);
      if (next.has(model.modelId)) next.delete(model.modelId);
      else {
        next.add(model.modelId);
        void loadModelDetails(model.modelId);
      }
      return next;
    });
  };

  const updateLine = (modelId: string, lineId: string, patch: Partial<DraftLine>) => {
    setSelectedLines((prev) => ({
      ...prev,
      [modelId]: (prev[modelId] || []).map((l) => (l.lineId === lineId ? { ...l, ...patch } : l))
    }));
  };

  const addSubLine = (model: BalanceModelRow) => {
    setSelectedLines((prev) => ({
      ...prev,
      [model.modelId]: [...(prev[model.modelId] || []), makeDraftLine({ color: model.defaultColor || '' })]
    }));
    void loadModelDetails(model.modelId);
  };

  const removeSubLine = (modelId: string, lineId: string) => {
    setSelectedLines((prev) => {
      const list = (prev[modelId] || []).filter((l) => l.lineId !== lineId);
      if (list.length === 0) {
        const next = { ...prev };
        delete next[modelId];
        return next;
      }
      return { ...prev, [modelId]: list };
    });
  };

  const handleSelectRecipient = (id: string) => {
    setRecipientId(id);
    const found = recipients.find((r) => r.recipientId === id);
    if (found) {
      setRecipientName(found.name);
      if (found.phone) setRecipientPhone(found.phone);
      if (found.receiverPerson) setReceiverPerson(found.receiverPerson);
      if (found.vehicleNumber) setVehicleNumber(formatUzPlate(found.vehicleNumber));
    }
  };

  // Compute live validation & totals
  const modelById = useMemo(
    () => new Map((balance?.models || []).map((m) => [m.modelId, m])),
    [balance?.models]
  );

  const selectionSummary = useMemo(() => {
    let modelCount = 0;
    let lineCount = 0;
    let totalQty = 0;
    let totalPacks = 0;
    let hasPacks = false;
    let totalAmount = 0;
    let hasAmount = false;
    const modelTotals: Record<string, number> = {};
    const overStockModels: string[] = [];

    for (const [modelId, lines] of Object.entries(selectedLines)) {
      modelCount += 1;
      let sum = 0;
      for (const l of lines) {
        lineCount += 1;
        const q = Number(l.qty);
        if (Number.isSafeInteger(q) && q > 0) {
          sum += q;
          totalQty += q;
          const p = Number(String(l.unitPrice || '').replace(/\s+/g, '').replace(',', '.'));
          if (showPrices && l.unitPrice.trim() && Number.isFinite(p) && p >= 0) {
            hasAmount = true;
            totalAmount += q * p;
          }
        }
        const pk = Number(String(l.packCount || '').replace(/\s+/g, '').replace(',', '.'));
        if (l.packCount.trim() && Number.isFinite(pk) && pk >= 0) {
          hasPacks = true;
          totalPacks += pk;
        }
      }
      modelTotals[modelId] = sum;
      const m = modelById.get(modelId);
      if (m && sum > m.remainingQty) {
        overStockModels.push(`${m.name} (qoldiq: ${formatInt(m.remainingQty)}, kiritildi: ${formatInt(sum)})`);
      }
    }

    return {
      modelCount,
      lineCount,
      totalQty,
      totalPacks: hasPacks ? Math.round(totalPacks * 100) / 100 : null,
      totalAmount: hasAmount ? Math.round(totalAmount * 100) / 100 : null,
      modelTotals,
      overStockModels
    };
  }, [selectedLines, modelById, showPrices]);

  const filteredModels = useMemo(() => {
    const q = modelSearch.toLowerCase().trim();
    return (balance?.models || []).filter((m) => {
      if (modelFilter === 'in_stock' && m.remainingQty <= 0 && !selectedLines[m.modelId]) return false;
      if (modelFilter === 'selected' && !selectedLines[m.modelId]) return false;
      if (q && !m.name.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [balance?.models, modelSearch, modelFilter, selectedLines]);

  const buildValidatedDraft = () => {
    const items: Array<Record<string, unknown>> = [];
    const previewItems: NonNullable<WaybillRecord['items']> = [];
    let totalQty = 0;
    let totalPacks = 0;
    let hasPacks = false;
    let totalAmount = 0;
    let hasAmount = false;
    let lineNo = 0;

    for (const [modelId, lines] of Object.entries(selectedLines)) {
      const m = modelById.get(modelId);
      for (const l of lines) {
        const q = Number(l.qty.trim());
        if (!Number.isSafeInteger(q) || q <= 0) {
          setSubmitError(`«${m?.name || modelId}» uchun musbat butun miqdor (dona) kiriting.`);
          return null;
        }
        lineNo += 1;
        const packRaw = l.packCount.trim() ? l.packCount.replace(/\s+/g, '').replace(',', '.') : null;
        const packNum = packRaw !== null ? Number(packRaw) : null;
        if (packNum !== null && Number.isFinite(packNum) && packNum >= 0) {
          hasPacks = true;
          totalPacks += packNum;
        }
        const priceRaw = showPrices && l.unitPrice.trim() ? l.unitPrice.replace(/\s+/g, '').replace(',', '.') : null;
        const priceNum = priceRaw !== null ? Number(priceRaw) : null;
        const lineTotal = priceNum !== null && Number.isFinite(priceNum) && priceNum >= 0
          ? Math.round(q * priceNum * 100) / 100
          : null;
        if (lineTotal !== null) {
          hasAmount = true;
          totalAmount += lineTotal;
        }
        totalQty += q;
        items.push({
          modelId,
          partyRecordId: l.partyRecordId || null,
          partyNumber: l.partyNumber.trim() || null,
          color: l.color.trim() || null,
          size: l.size.trim() || null,
          qty: q,
          packCount: packRaw,
          unitPrice: priceRaw,
          note: l.note.trim() || null
        });
        previewItems.push({
          itemId: l.lineId,
          waybillId: 'draft',
          lineNo,
          modelId,
          modelName: m?.name || modelId,
          partyRecordId: l.partyRecordId || null,
          partyNumber: l.partyNumber.trim() || null,
          color: l.color.trim() || null,
          size: l.size.trim() || null,
          qty: q,
          packCount: packNum !== null && Number.isFinite(packNum) ? packNum : null,
          unitPrice: priceNum !== null && Number.isFinite(priceNum) ? priceNum : null,
          lineTotal,
          note: l.note.trim() || null,
          createdAt: new Date().toISOString()
        });
      }
    }

    if (items.length === 0) {
      setSubmitError('Kamida bitta modelni belgilang va miqdor kiriting.');
      return null;
    }
    if (selectionSummary.overStockModels.length > 0) {
      setSubmitError(`Qoldiqdan ko‘p chiqarish bloklangan: ${selectionSummary.overStockModels.join('; ')}`);
      return null;
    }
    if (!senderCompany.trim() || !recipientName.trim() || !senderPerson.trim() || !receiverPerson.trim() || !vehicleNumber.trim()) {
      setSubmitError('Majburiy maydonlarni to‘ldiring: Kimdan, Kimga, Yuboruvchi, Qabul qiluvchi, Mashina nomeri.');
      return null;
    }

    const nowIso = new Date().toISOString();
    const draftRecord: WaybillRecord = {
      waybillId: 'draft',
      opId: 'draft',
      waybillNo: balance?.nextWaybillNo || 'QORALAMA',
      seqYear: Number(dispatchDate.slice(0, 4)),
      seqNumber: 0,
      dispatchDate,
      status: 'ISSUED',
      senderCompany: senderCompany.trim(),
      recipientId: recipientId || null,
      recipientName: recipientName.trim(),
      recipientPhone: recipientPhone.trim() || null,
      senderPerson: senderPerson.trim(),
      receiverPerson: receiverPerson.trim(),
      vehicleNumber: formatUzPlate(vehicleNumber).trim(),
      driverName: driverName.trim() || null,
      note: note.trim() || null,
      showPrices,
      currency: 'UZS',
      itemCount: previewItems.length,
      totalQty,
      totalPacks: hasPacks ? Math.round(totalPacks * 100) / 100 : null,
      totalAmount: hasAmount ? Math.round(totalAmount * 100) / 100 : null,
      payloadSha256: '0'.repeat(64),
      printStatus: 'PENDING',
      printCount: 0,
      firstPrintedAt: null,
      lastPrintedAt: null,
      voidReason: null,
      voidedAt: null,
      voidedByType: null,
      voidedById: null,
      createdByType: 'DEVICE',
      createdById: '',
      createdAt: nowIso,
      updatedAt: nowIso,
      items: previewItems
    };

    return { items, draftRecord };
  };

  // Step 1: Validate locally and open WIDE preview modal — DO NOT save to DB yet!
  const handleOpenPreview = (e: React.FormEvent) => {
    e.preventDefault();
    if (submitBusy) return;
    setSubmitError('');
    const built = buildValidatedDraft();
    if (!built) return;
    pendingDraftItemsRef.current = built.items;
    setPrintTarget({ waybill: built.draftRecord, isReprint: false, isDraft: true });
  };

  // Step 2: Called only when user clicks "Saqlash va pechat (2 nusxa)" inside preview modal!
  const handleCommitDraft = async (): Promise<WaybillRecord | null> => {
    if (submitBusy) return null;
    const items = pendingDraftItemsRef.current;
    if (!items || items.length === 0) return null;

    const payloadCore = {
      dispatchDate,
      senderCompany: senderCompany.trim(),
      recipientId: recipientId || null,
      recipientName: recipientName.trim(),
      recipientPhone: recipientPhone.trim() || null,
      senderPerson: senderPerson.trim(),
      receiverPerson: receiverPerson.trim(),
      vehicleNumber: formatUzPlate(vehicleNumber).trim(),
      driverName: driverName.trim() || null,
      note: note.trim() || null,
      showPrices,
      currency: 'UZS',
      items
    };
    const fingerprint = JSON.stringify(payloadCore);
    if (!pendingWaybillOpRef.current || pendingWaybillOpRef.current.fingerprint !== fingerprint) {
      pendingWaybillOpRef.current = { fingerprint, opId: newOpId() };
    }

    setSubmitBusy(true);
    setSubmitError('');
    try {
      const res = await waybillCall<{ waybill: WaybillRecord }>(companyId, 'POST', '/api/waybills/create', {
        opId: pendingWaybillOpRef.current.opId,
        ...payloadCore
      });
      pendingWaybillOpRef.current = null;
      pendingDraftItemsRef.current = [];

      savePrefs({ senderCompany: senderCompany.trim(), senderPerson: senderPerson.trim() });
      addNotification(
        'success',
        'Yuk xati saqlandi',
        `${res.waybill.waybillNo} — ${formatInt(res.waybill.totalQty)} dona qoldiqdan ayrildi.`
      );

      // Clear composer so the user can't accidentally double-submit
      setSelectedLines({});
      setExpandedDetailIds(new Set());
      setModelDetailsCache({});
      setNote('');
      await Promise.all([loadBalance(), loadHistory()]);
      return res.waybill;
    } catch (err) {
      const msg = err instanceof WaybillError ? err.message : 'Yuk xatini saqlashda xatolik.';
      setSubmitError(msg);
      addNotification('error', 'Saqlanmadi', msg);
      return null;
    } finally {
      setSubmitBusy(false);
    }
  };

  const openWaybillDetail = async (wb: WaybillRecord) => {
    try {
      const res = await waybillCall<{ waybill: WaybillRecord }>(
        companyId,
        'GET',
        `/api/waybills/${encodeURIComponent(wb.waybillId)}`
      );
      setDetailWaybill(res.waybill);
    } catch (err) {
      addNotification('error', 'Xatolik', err instanceof WaybillError ? err.message : 'Yuk xati ochilmadi.');
    }
  };

  const handleSaveRecipient = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!recName.trim() || recBusy) return;
    setRecBusy(true);
    try {
      await waybillCall(companyId, 'POST', '/api/waybills/recipients', {
        name: recName.trim(),
        phone: recPhone.trim() || null,
        receiverPerson: recPerson.trim() || null,
        vehicleNumber: formatUzPlate(recVehicle).trim() || null,
        address: recAddress.trim() || null
      });
      setRecName('');
      setRecPhone('');
      setRecPerson('');
      setRecVehicle('');
      setRecAddress('');
      await loadRecipients();
      addNotification('success', 'Saqlandi', 'Qabul qiluvchi katalogga qo‘shildi.');
    } catch (err) {
      addNotification('error', 'Xatolik', err instanceof WaybillError ? err.message : 'Saqlanmadi.');
    } finally {
      setRecBusy(false);
    }
  };

  const pendingPrintCount = historyData?.summary.pendingPrintCount || 0;

  return (
    <div className="wb-page">
      <header className="wb-header">
        <div className="wb-header-left">
          <div className="wb-header-icon">
            <Truck size={22} />
          </div>
          <div>
            <h1>Yuk xati</h1>
            <div className="wb-subtitle">
              Modellarni belgilab yuk xati shakllantirish, 2 nusxa pechat va to‘liq arxiv
            </div>
          </div>
        </div>
        <div className="wb-header-actions">
          <button
            type="button"
            className="wb-btn"
            onClick={() => {
              void loadBalance();
              void loadRecipients();
              void loadHistory();
            }}
          >
            <RefreshCw size={14} />
            <span>Yangilash</span>
          </button>
          <button
            type="button"
            className="wb-btn"
            onClick={() => setActiveSheet(SYSTEM_SHEETS.ISH_SONLARI)}
          >
            <Boxes size={14} />
            <span>Jami ish sonlari</span>
          </button>
        </div>
      </header>

      <nav className="wb-tabs" role="tablist">
        <button
          type="button"
          className={`wb-tab ${tab === 'create' ? 'active' : ''}`}
          onClick={() => setTab('create')}
        >
          <Plus size={15} />
          <span>Yangi yuk xati</span>
          {selectionSummary.modelCount > 0 && (
            <span className="wb-tab-badge">{selectionSummary.modelCount}</span>
          )}
        </button>
        <button
          type="button"
          className={`wb-tab ${tab === 'history' ? 'active' : ''}`}
          onClick={() => setTab('history')}
        >
          <FileText size={15} />
          <span>Saqlangan yuk xatlari</span>
          {pendingPrintCount > 0 && (
            <span className="wb-tab-badge">{pendingPrintCount} kutilmoqda</span>
          )}
        </button>
        <button
          type="button"
          className={`wb-tab ${tab === 'recipients' ? 'active' : ''}`}
          onClick={() => setTab('recipients')}
        >
          <Users size={15} />
          <span>Qabul qiluvchilar ({recipients.length})</span>
        </button>
      </nav>

      <div className="wb-body">
        {tab === 'create' && (
          <>
            {balanceError && (
              <div className="wb-alert wb-alert-error">
                <AlertTriangle size={16} />
                <span>{balanceError}</span>
              </div>
            )}

            <form onSubmit={handleOpenPreview} className="wb-composer-layout">
              {/* Left: Models selector with HYBRID details */}
              <div className="wb-card">
                <div className="wb-toolbar">
                  <div className="wb-toolbar-group">
                    <div className="wb-search">
                      <Search size={15} className="wb-search-icon" />
                      <input
                        type="text"
                        value={modelSearch}
                        onChange={(e) => setModelSearch(e.target.value)}
                        placeholder="Model qidirish..."
                      />
                      {modelSearch && (
                        <button type="button" className="wb-search-clear" onClick={() => setModelSearch('')}>
                          <X size={13} />
                        </button>
                      )}
                    </div>
                    <div className="wb-pills">
                      <button
                        type="button"
                        className={`wb-pill ${modelFilter === 'in_stock' ? 'active' : ''}`}
                        onClick={() => setModelFilter('in_stock')}
                      >
                        Qoldiq bor ({balance?.summary.inStockModelCount || 0})
                      </button>
                      <button
                        type="button"
                        className={`wb-pill ${modelFilter === 'all' ? 'active' : ''}`}
                        onClick={() => setModelFilter('all')}
                      >
                        Hammasi ({balance?.models.length || 0})
                      </button>
                      <button
                        type="button"
                        className={`wb-pill ${modelFilter === 'selected' ? 'active' : ''}`}
                        onClick={() => setModelFilter('selected')}
                      >
                        Tanlangan ({selectionSummary.modelCount})
                      </button>
                    </div>
                  </div>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      className="wb-checkbox"
                      checked={showPrices}
                      onChange={(e) => setShowPrices(e.target.checked)}
                    />
                    <span>Narx va summa (ixtiyoriy)</span>
                  </label>
                </div>

                <div className="wb-table-wrap">
                  <table className="wb-table">
                    <thead>
                      <tr>
                        <th className="wb-center" style={{ width: 42 }}>✓</th>
                        <th>Model nomi</th>
                        <th className="wb-num">Tikilgan</th>
                        <th className="wb-num">Chiqgan</th>
                        <th className="wb-num">Qoldiq</th>
                        <th style={{ width: 118 }}>Chiqadigan (dona)</th>
                        <th style={{ width: 92 }}>Qop/Pachka</th>
                        {showPrices && <th style={{ width: 116 }}>Narx (so‘m)</th>}
                        <th className="wb-center" style={{ width: 96 }}>Detallar</th>
                      </tr>
                    </thead>
                    <tbody>
                      {balanceLoading && !balance ? (
                        <tr><td colSpan={showPrices ? 9 : 8} className="wb-empty">Yuklanmoqda...</td></tr>
                      ) : filteredModels.length === 0 ? (
                        <tr><td colSpan={showPrices ? 9 : 8} className="wb-empty">Model topilmadi</td></tr>
                      ) : (
                        filteredModels.map((m) => {
                          const lines = selectedLines[m.modelId];
                          const isSelected = Boolean(lines);
                          const isExpanded = expandedDetailIds.has(m.modelId) || (lines && lines.length > 1);
                          const totalForModel = selectionSummary.modelTotals[m.modelId] || 0;
                          const isOver = isSelected && totalForModel > m.remainingQty;
                          const singleLine = lines?.[0];
                          const details = modelDetailsCache[m.modelId];

                          return (
                            <React.Fragment key={m.modelId}>
                              <tr className={isSelected ? 'selected' : ''}>
                                <td className="wb-center">
                                  <input
                                    type="checkbox"
                                    className="wb-checkbox"
                                    checked={isSelected}
                                    disabled={m.remainingQty <= 0 && !isSelected}
                                    onChange={() => toggleModel(m)}
                                  />
                                </td>
                                <td>
                                  <strong>{m.name}</strong>
                                  {isOver && (
                                    <div style={{ fontSize: 11.5, color: '#dc2626', fontWeight: 600 }}>
                                      Qoldiqdan ko‘p! (maks: {formatInt(m.remainingQty)})
                                    </div>
                                  )}
                                </td>
                                <td className="wb-num wb-muted">{formatInt(m.producedQty)}</td>
                                <td className="wb-num wb-muted">{formatInt(m.dispatchedQty)}</td>
                                <td
                                  className="wb-num"
                                  style={{
                                    fontWeight: 800,
                                    color: m.remainingQty > 0 ? '#047857' : '#94a3b8'
                                  }}
                                >
                                  {formatInt(m.remainingQty)}
                                </td>
                                <td>
                                  {isSelected && lines.length === 1 && singleLine ? (
                                    <input
                                      type="number"
                                      min={1}
                                      step={1}
                                      className={`wb-input ${isOver ? 'invalid' : ''}`}
                                      style={{ height: 32, textAlign: 'right', fontWeight: 700 }}
                                      placeholder="0"
                                      value={singleLine.qty}
                                      onChange={(e) => updateLine(m.modelId, singleLine.lineId, { qty: e.target.value })}
                                    />
                                  ) : isSelected ? (
                                    <div className="wb-num" style={{ fontWeight: 800, color: isOver ? '#dc2626' : '#047857' }}>
                                      {formatInt(totalForModel)} ({lines.length} qat.)
                                    </div>
                                  ) : (
                                    <span className="wb-muted">—</span>
                                  )}
                                </td>
                                <td>
                                  {isSelected && lines.length === 1 && singleLine ? (
                                    <input
                                      type="text"
                                      className="wb-input"
                                      style={{ height: 32, textAlign: 'right' }}
                                      placeholder="—"
                                      value={singleLine.packCount}
                                      onChange={(e) => updateLine(m.modelId, singleLine.lineId, { packCount: e.target.value })}
                                    />
                                  ) : (
                                    <span className="wb-muted">—</span>
                                  )}
                                </td>
                                {showPrices && (
                                  <td>
                                    {isSelected && lines.length === 1 && singleLine ? (
                                      <input
                                        type="text"
                                        className="wb-input"
                                        style={{ height: 32, textAlign: 'right' }}
                                        placeholder="0"
                                        value={singleLine.unitPrice}
                                        onChange={(e) => updateLine(m.modelId, singleLine.lineId, { unitPrice: e.target.value })}
                                      />
                                    ) : (
                                      <span className="wb-muted">—</span>
                                    )}
                                  </td>
                                )}
                                <td className="wb-center">
                                  <button
                                    type="button"
                                    className="wb-btn wb-btn-sm"
                                    disabled={m.remainingQty <= 0 && !isSelected}
                                    onClick={() => toggleDetailExpand(m)}
                                    title="Partiya / Rang / Razmer kesimida kiritish"
                                  >
                                    {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                                    <span>Detal</span>
                                  </button>
                                </td>
                              </tr>

                              {/* Hybrid detail sub-rows */}
                              {isSelected && isExpanded && (
                                <tr>
                                  <td colSpan={showPrices ? 9 : 8} style={{ padding: 0 }}>
                                    <div className="wb-detail-subtable">
                                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                                        <span style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--text-secondary)' }}>
                                          «{m.name}» — Partiya / Rang / Razmer kesimi (gibrid)
                                        </span>
                                        <button
                                          type="button"
                                          className="wb-btn wb-btn-sm"
                                          onClick={() => addSubLine(m)}
                                        >
                                          <Plus size={12} />
                                          <span>Qator qo‘shish</span>
                                        </button>
                                      </div>

                                      <div className={`wb-subline-row ${showPrices ? '' : 'no-price'}`} style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-muted)' }}>
                                        <span>Partiya</span>
                                        <span>Rang</span>
                                        <span>Razmer</span>
                                        <span>Dona *</span>
                                        <span>Qop/Pach.</span>
                                        {showPrices && <span>Narx</span>}
                                        <span>Izoh</span>
                                        <span />
                                      </div>

                                      {lines.map((line) => (
                                        <div key={line.lineId} className={`wb-subline-row ${showPrices ? '' : 'no-price'}`}>
                                          <select
                                            className="wb-select"
                                            style={{ height: 30, fontSize: 12.5 }}
                                            value={line.partyRecordId}
                                            onChange={(e) => {
                                              const pid = e.target.value;
                                              const found = details?.parties.find((p) => p.partyRecordId === pid);
                                              updateLine(m.modelId, line.lineId, {
                                                partyRecordId: pid,
                                                partyNumber: found?.partyNumber || '',
                                                ...(found?.color ? { color: found.color } : {})
                                              });
                                            }}
                                          >
                                            <option value="">Umumiy</option>
                                            {(details?.parties || []).map((p) => (
                                              <option key={p.partyRecordId} value={p.partyRecordId}>
                                                №{p.partyNumber} {p.color ? `(${p.color})` : ''} — {formatInt(p.producedQty)} ta
                                              </option>
                                            ))}
                                          </select>
                                          <input
                                            className="wb-input"
                                            style={{ height: 30, fontSize: 12.5 }}
                                            placeholder="Rang"
                                            value={line.color}
                                            onChange={(e) => updateLine(m.modelId, line.lineId, { color: e.target.value })}
                                          />
                                          <input
                                            className="wb-input"
                                            style={{ height: 30, fontSize: 12.5 }}
                                            list={`sizes-${m.modelId}`}
                                            placeholder="Razmer"
                                            value={line.size}
                                            onChange={(e) => updateLine(m.modelId, line.lineId, { size: e.target.value })}
                                          />
                                          <input
                                            type="number"
                                            min={1}
                                            step={1}
                                            className={`wb-input ${isOver ? 'invalid' : ''}`}
                                            style={{ height: 30, fontSize: 12.5, textAlign: 'right', fontWeight: 700 }}
                                            placeholder="0"
                                            value={line.qty}
                                            onChange={(e) => updateLine(m.modelId, line.lineId, { qty: e.target.value })}
                                          />
                                          <input
                                            className="wb-input"
                                            style={{ height: 30, fontSize: 12.5, textAlign: 'right' }}
                                            placeholder="—"
                                            value={line.packCount}
                                            onChange={(e) => updateLine(m.modelId, line.lineId, { packCount: e.target.value })}
                                          />
                                          {showPrices && (
                                            <input
                                              className="wb-input"
                                              style={{ height: 30, fontSize: 12.5, textAlign: 'right' }}
                                              placeholder="Narx"
                                              value={line.unitPrice}
                                              onChange={(e) => updateLine(m.modelId, line.lineId, { unitPrice: e.target.value })}
                                            />
                                          )}
                                          <input
                                            className="wb-input"
                                            style={{ height: 30, fontSize: 12.5 }}
                                            placeholder="Izoh..."
                                            value={line.note}
                                            onChange={(e) => updateLine(m.modelId, line.lineId, { note: e.target.value })}
                                          />
                                          <button
                                            type="button"
                                            className="wb-btn wb-btn-sm wb-btn-danger"
                                            style={{ padding: 0, width: 30, justifyContent: 'center' }}
                                            onClick={() => removeSubLine(m.modelId, line.lineId)}
                                            title="Qatorni olib tashlash"
                                          >
                                            <Trash2 size={13} />
                                          </button>
                                        </div>
                                      ))}
                                      <datalist id={`sizes-${m.modelId}`}>
                                        {(details?.sizes || []).map((s) => (
                                          <option key={s.size} value={s.size} />
                                        ))}
                                      </datalist>
                                    </div>
                                  </td>
                                </tr>
                              )}
                            </React.Fragment>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Right: Document Metadata & Submit Panel */}
              <div className="wb-meta-panel">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <h2 style={{ margin: 0, fontSize: 15.5, fontWeight: 800 }}>Yuk xati rekvizitlari</h2>
                  <span className="wb-badge wb-badge-INFO wb-mono">
                    {balance?.nextWaybillNo || 'Avtomatik'}
                  </span>
                </div>

                {submitError && (
                  <div className="wb-alert wb-alert-error" style={{ marginBottom: 0, fontSize: 12.5 }}>
                    <AlertTriangle size={14} />
                    <span>{submitError}</span>
                  </div>
                )}

                <div className="wb-field">
                  <label>Sana <span className="wb-req">*</span></label>
                  <input
                    type="date"
                    className="wb-input"
                    value={dispatchDate}
                    onChange={(e) => setDispatchDate(e.target.value)}
                    required
                  />
                </div>

                <div className="wb-field">
                  <label>Kimdan (tashkilot/sex) <span className="wb-req">*</span></label>
                  <input
                    className="wb-input"
                    value={senderCompany}
                    onChange={(e) => setSenderCompany(e.target.value)}
                    placeholder="Masalan: Novda Textile MCHJ"
                    required
                  />
                </div>

                {recipients.length > 0 && (
                  <div className="wb-field">
                    <label>Saqlangan qabul qiluvchidan tanlash</label>
                    <select
                      className="wb-select"
                      value={recipientId}
                      onChange={(e) => handleSelectRecipient(e.target.value)}
                    >
                      <option value="">— Qo‘lda kiritish —</option>
                      {recipients.map((r) => (
                        <option key={r.recipientId} value={r.recipientId}>{r.name}</option>
                      ))}
                    </select>
                  </div>
                )}

                <div className="wb-field">
                  <label>Kimga (mijoz / ombor) <span className="wb-req">*</span></label>
                  <input
                    className="wb-input"
                    value={recipientName}
                    onChange={(e) => {
                      setRecipientName(e.target.value);
                      if (recipientId) setRecipientId('');
                    }}
                    placeholder="Masalan: Toshkent asosiy ombor"
                    required
                  />
                </div>

                <div className="wb-meta-grid-2">
                  <div className="wb-field">
                    <label>Yuboruvchi <span className="wb-req">*</span></label>
                    <input
                      className="wb-input"
                      value={senderPerson}
                      onChange={(e) => setSenderPerson(e.target.value)}
                      placeholder="F.I.Sh."
                      required
                    />
                  </div>
                  <div className="wb-field">
                    <label>Qabul qiluvchi <span className="wb-req">*</span></label>
                    <input
                      className="wb-input"
                      value={receiverPerson}
                      onChange={(e) => setReceiverPerson(e.target.value)}
                      placeholder="F.I.Sh."
                      required
                    />
                  </div>
                </div>

                <div className="wb-meta-grid-2">
                  <div className="wb-field">
                    <label>Mashina nomeri <span className="wb-req">*</span></label>
                    <div className="wb-plate-input">
                      <span className="wb-plate-input-flag">UZ</span>
                      <input
                        value={vehicleNumber}
                        onChange={(e) => setVehicleNumber(formatUzPlate(e.target.value))}
                        placeholder="80 A 123 BB"
                        maxLength={16}
                        required
                      />
                    </div>
                  </div>
                  <div className="wb-field">
                    <label>Telefon (ixtiyoriy)</label>
                    <input
                      className="wb-input"
                      value={recipientPhone}
                      onChange={(e) => setRecipientPhone(e.target.value)}
                      placeholder="+998 90 ..."
                    />
                  </div>
                </div>

                <div className="wb-field">
                  <label>Haydovchi F.I.Sh. (ixtiyoriy)</label>
                  <input
                    className="wb-input"
                    value={driverName}
                    onChange={(e) => setDriverName(e.target.value)}
                    placeholder="F.I.Sh."
                  />
                </div>

                <div className="wb-field">
                  <label>Umumiy izoh (ixtiyoriy)</label>
                  <textarea
                    className="wb-textarea"
                    style={{ minHeight: 52 }}
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder="Qo‘shimcha eslatma..."
                  />
                </div>

                <div className="wb-meta-summary">
                  <div className="wb-meta-summary-row">
                    <span>Belgilangan modellar:</span>
                    <strong>{selectionSummary.modelCount} ta ({selectionSummary.lineCount} qator)</strong>
                  </div>
                  <div className="wb-meta-summary-row">
                    <span>Jami chiqadigan:</span>
                    <strong style={{ fontSize: 15 }}>{formatInt(selectionSummary.totalQty)} dona</strong>
                  </div>
                  {selectionSummary.totalPacks !== null && (
                    <div className="wb-meta-summary-row">
                      <span>Jami qop/pachka:</span>
                      <strong>{selectionSummary.totalPacks}</strong>
                    </div>
                  )}
                  {showPrices && selectionSummary.totalAmount !== null && (
                    <div className="wb-meta-summary-row">
                      <span>Jami summa:</span>
                      <strong>{formatMoney(selectionSummary.totalAmount)}</strong>
                    </div>
                  )}
                </div>

                <button
                  type="submit"
                  className="wb-btn wb-btn-primary"
                  style={{ height: 44, justifyContent: 'center', fontSize: 15 }}
                  disabled={submitBusy || selectionSummary.modelCount === 0 || selectionSummary.overStockModels.length > 0}
                >
                  <Eye size={17} />
                  <span>Oldindan ko‘rish (2 nusxa)</span>
                </button>
                <div className="wb-muted" style={{ fontSize: 12, textAlign: 'center' }}>
                  Avval 2 nusxa A4 ko‘rinishi ochiladi — faqat «Saqlash va pechat» bosilganda saqlanadi.
                </div>
              </div>
            </form>
          </>
        )}

        {tab === 'history' && (
          <>
            <div className="wb-kpi-grid">
              <div className="wb-kpi-card">
                <div className="wb-kpi-icon blue">
                  <FileText size={22} />
                </div>
                <div>
                  <div className="wb-kpi-label">Jami yuk xatlari</div>
                  <div className="wb-kpi-value">{historyData?.summary.totalCount || 0}</div>
                </div>
              </div>
              <div className="wb-kpi-card">
                <div className="wb-kpi-icon emerald">
                  <Truck size={22} />
                </div>
                <div>
                  <div className="wb-kpi-label">Faol (chiqib ketgan)</div>
                  <div className="wb-kpi-value" style={{ color: 'var(--status-success-text)' }}>{historyData?.summary.issuedCount || 0}</div>
                </div>
              </div>
              <div className="wb-kpi-card">
                <div className="wb-kpi-icon amber">
                  <Printer size={22} />
                </div>
                <div>
                  <div className="wb-kpi-label">Pechat kutilmoqda</div>
                  <div className="wb-kpi-value" style={{ color: 'var(--status-warning-text)' }}>{historyData?.summary.pendingPrintCount || 0}</div>
                </div>
              </div>
              <div className="wb-kpi-card">
                <div className="wb-kpi-icon purple">
                  <Boxes size={22} />
                </div>
                <div>
                  <div className="wb-kpi-label">Jami chiqgan dona</div>
                  <div className="wb-kpi-value" style={{ color: 'var(--status-purple-text)' }}>
                    {formatInt(historyData?.summary.totalIssuedQty || 0)}
                  </div>
                </div>
              </div>
            </div>

            <div className="wb-card">
              <div className="wb-toolbar">
                <div className="wb-toolbar-group">
                  <div className="wb-search">
                    <Search size={15} className="wb-search-icon" />
                    <input
                      type="text"
                      value={historySearch}
                      onChange={(e) => setHistorySearch(e.target.value)}
                      placeholder="Raqam, mijoz, mashina, model..."
                    />
                  </div>
                  <input type="date" className="wb-input" style={{ width: 146 }} value={historyFrom} onChange={(e) => setHistoryFrom(e.target.value)} />
                  <span>—</span>
                  <input type="date" className="wb-input" style={{ width: 146 }} value={historyTo} onChange={(e) => setHistoryTo(e.target.value)} />
                  <select className="wb-select" style={{ width: 150 }} value={historyStatus} onChange={(e) => setHistoryStatus(e.target.value)}>
                    <option value="">Barcha holatlar</option>
                    <option value="ISSUED">Chiqib ketgan</option>
                    <option value="VOIDED">Bekor qilingan</option>
                  </select>
                  <select className="wb-select" style={{ width: 165 }} value={historyPrintStatus} onChange={(e) => setHistoryPrintStatus(e.target.value)}>
                    <option value="">Pechat: hammasi</option>
                    <option value="PRINTED">Pechat qilingan</option>
                    <option value="PENDING">Pechat kutilmoqda</option>
                    <option value="CANCELLED">Pechat bekor</option>
                  </select>
                </div>
              </div>

              <div className="wb-table-wrap">
                <table className="wb-table">
                  <thead>
                    <tr>
                      <th>Yuk xati №</th>
                      <th>Sana / Vaqt</th>
                      <th>Kimga</th>
                      <th>Mashina</th>
                      <th>Modellar</th>
                      <th className="wb-num">Jami dona</th>
                      <th className="wb-center">Pechat</th>
                      <th className="wb-center">Holat</th>
                    </tr>
                  </thead>
                  <tbody>
                    {historyLoading && !historyData ? (
                      <tr><td colSpan={8} className="wb-empty">Yuklanmoqda...</td></tr>
                    ) : (historyData?.waybills || []).length === 0 ? (
                      <tr><td colSpan={8} className="wb-empty">Hali yuk xatlari topilmadi</td></tr>
                    ) : (
                      (historyData?.waybills || []).map((w) => (
                        <tr key={w.waybillId} className="clickable" onClick={() => void openWaybillDetail(w)}>
                          <td className="wb-mono" style={{ color: '#047857' }}>{w.waybillNo}</td>
                          <td style={{ whiteSpace: 'nowrap' }}>
                            <div><strong>{formatDateUz(w.dispatchDate)}</strong></div>
                            <div className="wb-muted" style={{ fontSize: 11.5 }}>{formatDateTimeUz(w.createdAt)}</div>
                          </td>
                          <td>
                            <div><strong>{w.recipientName}</strong></div>
                            <div className="wb-muted" style={{ fontSize: 11.5 }}>{w.receiverPerson}</div>
                          </td>
                          <td>
                            {(() => {
                              const p = splitUzPlate(w.vehicleNumber);
                              return p.isUz ? (
                                <span className="wb-plate-badge">
                                  <span className="wb-plate-badge-region">{p.region}</span>
                                  <span className="wb-plate-badge-num">{p.number}</span>
                                  <span className="wb-plate-badge-uz">UZ</span>
                                </span>
                              ) : (
                                <span className="wb-plate-badge">
                                  <span className="wb-plate-badge-num">{p.number}</span>
                                </span>
                              );
                            })()}
                          </td>
                          <td style={{ fontSize: 12.5, maxWidth: 260 }}>
                            {(w.modelNames || []).slice(0, 3).join(', ')}
                            {(w.modelNames || []).length > 3 ? ` +${(w.modelNames || []).length - 3}` : ''}
                          </td>
                          <td className="wb-num" style={{ fontWeight: 800 }}>
                            {formatInt(w.totalQty)}
                            {w.showPrices && w.totalAmount !== null && (
                              <div className="wb-muted" style={{ fontSize: 11.5, fontWeight: 500 }}>
                                {formatMoney(w.totalAmount, w.currency)}
                              </div>
                            )}
                          </td>
                          <td className="wb-center">
                            {w.status === 'VOIDED' && w.printCount === 0 ? (
                              <span className="wb-muted">—</span>
                            ) : (
                              <span className={`wb-badge wb-badge-${w.printStatus}`}>
                                {PRINT_STATUS_LABELS[w.printStatus]}
                                {w.printCount > 0 ? ` (${w.printCount}x)` : ''}
                              </span>
                            )}
                          </td>
                          <td className="wb-center">
                            <span className={`wb-badge wb-badge-${w.status}`}>
                              {w.status === 'VOIDED' ? 'Bekor' : 'Faol'}
                            </span>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </>
        )}

        {tab === 'recipients' && (
          <div className="wb-composer-layout">
            <div className="wb-card">
              <div className="wb-card-header">
                <h2>Saqlangan qabul qiluvchilar</h2>
              </div>
              <div className="wb-table-wrap">
                <table className="wb-table">
                  <thead>
                    <tr>
                      <th>Nomi</th>
                      <th>Telefon</th>
                      <th>Qabul qiluvchi</th>
                      <th>Mashina</th>
                      <th>Manzil</th>
                    </tr>
                  </thead>
                  <tbody>
                    {recipients.length === 0 ? (
                      <tr><td colSpan={5} className="wb-empty">Hali qabul qiluvchi qo‘shilmagan</td></tr>
                    ) : (
                      recipients.map((r) => (
                        <tr key={r.recipientId}>
                          <td><strong>{r.name}</strong></td>
                          <td>{r.phone || '—'}</td>
                          <td>{r.receiverPerson || '—'}</td>
                          <td>
                            {r.vehicleNumber ? (() => {
                              const p = splitUzPlate(r.vehicleNumber);
                              return p.isUz ? (
                                <span className="wb-plate-badge">
                                  <span className="wb-plate-badge-region">{p.region}</span>
                                  <span className="wb-plate-badge-num">{p.number}</span>
                                  <span className="wb-plate-badge-uz">UZ</span>
                                </span>
                              ) : (
                                <span className="wb-plate-badge">
                                  <span className="wb-plate-badge-num">{p.number}</span>
                                </span>
                              );
                            })() : '—'}
                          </td>
                          <td className="wb-muted">{r.address || '—'}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            <form className="wb-meta-panel" onSubmit={(e) => void handleSaveRecipient(e)}>
              <h2 style={{ margin: 0, fontSize: 15.5, fontWeight: 800 }}>Yangi qabul qiluvchi</h2>
              <div className="wb-field">
                <label>Tashkilot / mijoz / ombor <span className="wb-req">*</span></label>
                <input className="wb-input" value={recName} onChange={(e) => setRecName(e.target.value)} required />
              </div>
              <div className="wb-field">
                <label>Telefon</label>
                <input className="wb-input" value={recPhone} onChange={(e) => setRecPhone(e.target.value)} />
              </div>
              <div className="wb-field">
                <label>Qabul qiluvchi F.I.Sh.</label>
                <input className="wb-input" value={recPerson} onChange={(e) => setRecPerson(e.target.value)} />
              </div>
              <div className="wb-field">
                <label>Mashina nomeri</label>
                <div className="wb-plate-input">
                  <span className="wb-plate-input-flag">UZ</span>
                  <input
                    value={recVehicle}
                    onChange={(e) => setRecVehicle(formatUzPlate(e.target.value))}
                    placeholder="80 A 123 BB"
                    maxLength={16}
                  />
                </div>
              </div>
              <div className="wb-field">
                <label>Manzil</label>
                <input className="wb-input" value={recAddress} onChange={(e) => setRecAddress(e.target.value)} />
              </div>
              <button type="submit" className="wb-btn wb-btn-primary" style={{ justifyContent: 'center' }} disabled={recBusy}>
                <Plus size={15} />
                <span>{recBusy ? 'Saqlanmoqda...' : 'Qo‘shish'}</span>
              </button>
            </form>
          </div>
        )}
      </div>

      {/* Saved Waybill Detail Modal */}
      {detailWaybill && (
        <WaybillDetailModal
          waybill={detailWaybill}
          onUpdated={(updated) => {
            setDetailWaybill(updated);
            void loadHistory();
            void loadBalance();
          }}
          onPrint={(wb, isReprint) => {
            setPrintTarget({ waybill: wb, isReprint });
          }}
          onClose={() => setDetailWaybill(null)}
        />
      )}

      {/* A4 2-Copy Preview / Print Modal */}
      {printTarget && (
        <WaybillPrintModal
          waybill={printTarget.waybill}
          isDraft={Boolean(printTarget.isDraft)}
          isReprint={printTarget.isReprint}
          onCommit={printTarget.isDraft ? handleCommitDraft : undefined}
          onUpdated={(updated) => {
            if (detailWaybill?.waybillId === updated.waybillId) setDetailWaybill(updated);
            void loadHistory();
          }}
          onClose={() => setPrintTarget(null)}
        />
      )}
    </div>
  );
};
