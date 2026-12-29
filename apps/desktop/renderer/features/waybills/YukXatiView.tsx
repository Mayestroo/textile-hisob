import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Boxes,
  Check,
  ChevronDown,
  ChevronRight,
  Eye,
  FileText,
  MessageSquare,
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
import { CustomSelect } from '../../components/ui/CustomSelect';
import { CustomDatePicker } from '../../components/ui/CustomDatePicker';
import { CustomCombobox } from '../../components/ui/CustomCombobox';
import {
  computePackStats,
  formatDateTimeUz,
  formatDateUz,
  formatInt,
  formatMoney,
  formatPackLabelDisplay,
  formatUzPlate,
  newOpId,
  normalizePackLabelClient,
  PRINT_STATUS_LABELS,
  splitUzPlate,
  todayIso,
  waybillCall,
  WaybillError,
  type BalanceModelRow,
  type BalanceResponse,
  type ModelDetailsResponse,
  type ModelPartyOption,
  type ModelPartySizeOption,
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
  packLabel: string;
  unitPrice: string;
  note: string;
  customSize?: boolean;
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
    packLabel: '',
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
  const [modelDetailsCache, setModelDetailsCache] = useState<Record<string, ModelDetailsResponse>>({});
  const [collapsedModelIds, setCollapsedModelIds] = useState<Set<string>>(() => new Set());
  const [openNoteLineIds, setOpenNoteLineIds] = useState<Set<string>>(() => new Set());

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
      void loadModelDetails(model.modelId);
      return {
        ...prev,
        [model.modelId]: [makeDraftLine({ color: model.defaultColor || '' })]
      };
    });
  };

  const removeModelCard = (modelId: string) => {
    setSelectedLines((prev) => {
      const next = { ...prev };
      delete next[modelId];
      return next;
    });
    setCollapsedModelIds((prev) => {
      if (!prev.has(modelId)) return prev;
      const next = new Set(prev);
      next.delete(modelId);
      return next;
    });
  };

  const toggleCollapseModel = (modelId: string) => {
    setCollapsedModelIds((prev) => {
      const next = new Set(prev);
      if (next.has(modelId)) next.delete(modelId);
      else next.add(modelId);
      return next;
    });
  };

  const toggleLineNote = (lineId: string) => {
    setOpenNoteLineIds((prev) => {
      const next = new Set(prev);
      if (next.has(lineId)) next.delete(lineId);
      else next.add(lineId);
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

  const applyPartySizeChip = (model: BalanceModelRow, party: ModelPartyOption, sizeOpt: ModelPartySizeOption) => {
    const suggestedQty = sizeOpt.remainingQty > 0 ? String(sizeOpt.remainingQty) : '';
    const sizeVal = sizeOpt.size === '—' ? '' : sizeOpt.size;
    setSelectedLines((prev) => {
      const current = prev[model.modelId] || [];
      // If a blank/matching row for this party already exists, update it instead of duplicating.
      const existingSame = current.find(
        (l) => l.partyRecordId === party.partyRecordId && l.size.trim() === sizeVal
      );
      if (existingSame) {
        return {
          ...prev,
          [model.modelId]: current.map((l) =>
            l.lineId === existingSame.lineId && (!l.qty.trim() || Number(l.qty) <= 0) && suggestedQty
              ? { ...l, qty: suggestedQty }
              : l
          )
        };
      }
      const emptyForParty = current.find(
        (l) => l.partyRecordId === party.partyRecordId && !l.size.trim()
      );
      if (emptyForParty) {
        return {
          ...prev,
          [model.modelId]: current.map((l) =>
            l.lineId === emptyForParty.lineId
              ? {
                ...l,
                partyNumber: party.partyNumber || l.partyNumber,
                color: party.color || l.color,
                size: sizeVal,
                customSize: false,
                qty: (!l.qty.trim() || Number(l.qty) <= 0) ? suggestedQty : l.qty
              }
              : l
          )
        };
      }
      return {
        ...prev,
        [model.modelId]: [
          ...current,
          makeDraftLine({
            partyRecordId: party.partyRecordId,
            partyNumber: party.partyNumber || '',
            color: party.color || model.defaultColor || '',
            size: sizeVal,
            qty: suggestedQty
          })
        ]
      };
    });
  };

  const fillAllPartySizes = (model: BalanceModelRow, party: ModelPartyOption) => {
    const fillable = (party.sizes || []).filter((s) => s.remainingQty > 0);
    if (fillable.length === 0) return;
    setSelectedLines((prev) => {
      const current = prev[model.modelId] || [];
      const firstMatch = current.find((l) => l.partyRecordId === party.partyRecordId);
      const keepPackLabel = firstMatch?.packLabel || '';
      const otherLines = current.filter((l) => l.partyRecordId !== party.partyRecordId);
      const generated = fillable.map((s) =>
        makeDraftLine({
          partyRecordId: party.partyRecordId,
          partyNumber: party.partyNumber || '',
          color: party.color || model.defaultColor || '',
          size: s.size === '—' ? '' : s.size,
          qty: String(s.remainingQty),
          packLabel: keepPackLabel
        })
      );
      return {
        ...prev,
        [model.modelId]: [...otherLines, ...generated]
      };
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
    let totalAmount = 0;
    let hasAmount = false;
    const allLines: DraftLine[] = [];
    const modelTotals: Record<string, number> = {};
    const overStockModels: string[] = [];
    const draftPackMap = new Map<string, { displayLabel: string; lineCount: number; totalQty: number }>();

    for (const [modelId, lines] of Object.entries(selectedLines)) {
      modelCount += 1;
      let sum = 0;
      for (const l of lines) {
        allLines.push(l);
        lineCount += 1;
        const q = Number(l.qty);
        const validQ = Number.isSafeInteger(q) && q > 0 ? q : 0;
        if (validQ > 0) {
          sum += validQ;
          totalQty += validQ;
          const p = Number(String(l.unitPrice || '').replace(/\s+/g, '').replace(',', '.'));
          if (showPrices && l.unitPrice.trim() && Number.isFinite(p) && p >= 0) {
            hasAmount = true;
            totalAmount += validQ * p;
          }
        }
        const label = normalizePackLabelClient(l.packLabel);
        if (label) {
          const key = label.toLowerCase();
          const ex = draftPackMap.get(key);
          if (ex) {
            ex.lineCount += 1;
            ex.totalQty += validQ;
          } else {
            draftPackMap.set(key, {
              displayLabel: formatPackLabelDisplay(label),
              lineCount: 1,
              totalQty: validQ
            });
          }
        }
      }
      modelTotals[modelId] = sum;
      const m = modelById.get(modelId);
      if (m && sum > m.remainingQty) {
        overStockModels.push(`${m.name} (qoldiq: ${formatInt(m.remainingQty)}, kiritildi: ${formatInt(sum)})`);
      }
    }

    const packStats = computePackStats(allLines);
    const draftPackGroups = [...draftPackMap.values()].sort((a, b) =>
      a.displayLabel.localeCompare(b.displayLabel, undefined, { numeric: true, sensitivity: 'base' })
    );

    return {
      modelCount,
      lineCount,
      totalQty,
      totalPacks: packStats.totalPacks,
      sharedBagCount: packStats.sharedBagCount,
      unlabeledPackSum: packStats.unlabeledPackSum,
      distinctPackLabels: packStats.distinctLabels,
      draftPackGroups,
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
        const packLabel = normalizePackLabelClient(l.packLabel) || null;
        const packRaw = !packLabel && l.packCount.trim() ? l.packCount.replace(/\s+/g, '').replace(',', '.') : null;
        const packNum = packRaw !== null ? Number(packRaw) : null;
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
          packLabel,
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
          packLabel,
          unitPrice: priceNum !== null && Number.isFinite(priceNum) ? priceNum : null,
          lineTotal,
          note: l.note.trim() || null,
          createdAt: new Date().toISOString()
        });
      }
    }

    const packStats = computePackStats(previewItems);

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
      totalPacks: packStats.totalPacks,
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
      setCollapsedModelIds(new Set());
      setOpenNoteLineIds(new Set());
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
              {/* Left: Compact Click-to-Add Models Catalog */}
              <div className="wb-card wb-catalog-card">
                <div className="wb-section-head">
                  <h2>Modellar</h2>
                  <span className="wb-muted" style={{ fontSize: 12.5 }}>
                    {filteredModels.length} ta model
                  </span>
                </div>

                <div className="wb-search" style={{ width: '100%' }}>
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
                  {selectionSummary.modelCount > 0 && (
                    <button
                      type="button"
                      className={`wb-pill ${modelFilter === 'selected' ? 'active' : ''}`}
                      onClick={() => setModelFilter('selected')}
                    >
                      Tanlangan ({selectionSummary.modelCount})
                    </button>
                  )}
                </div>

                <div className="wb-catalog-list">
                  {balanceLoading && !balance ? (
                    <div className="wb-empty" style={{ padding: '28px 12px' }}>Yuklanmoqda...</div>
                  ) : filteredModels.length === 0 ? (
                    <div className="wb-empty" style={{ padding: '28px 12px' }}>Model topilmadi</div>
                  ) : (
                    filteredModels.map((m) => {
                      const lines = selectedLines[m.modelId];
                      const isSelected = Boolean(lines);
                      const totalForModel = selectionSummary.modelTotals[m.modelId] || 0;
                      const isDisabled = m.remainingQty <= 0 && !isSelected;

                      return (
                        <button
                          key={m.modelId}
                          type="button"
                          className={`wb-catalog-item ${isSelected ? 'selected' : ''}`}
                          disabled={isDisabled}
                          onClick={() => {
                            if (!isSelected) {
                              toggleModel(m);
                            } else {
                              void loadModelDetails(m.modelId);
                              const el = document.getElementById(`wb-card-${m.modelId}`);
                              el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                            }
                          }}
                          title={isSelected ? 'O‘ng tomonda tanlangan — ko‘rish uchun bosing' : 'Yuk xatiga qo‘shish'}
                        >
                          <div className="wb-catalog-item-main">
                            <span className="wb-catalog-item-name">{m.name}</span>
                            <span className="wb-catalog-item-sub">
                              Tikilgan: {formatInt(m.producedQty)}
                              {m.dispatchedQty > 0 ? ` · Chiqgan: ${formatInt(m.dispatchedQty)}` : ''}
                            </span>
                          </div>
                          <div className="wb-catalog-item-right">
                            <span className={`wb-catalog-qty ${m.remainingQty <= 0 ? 'zero' : ''}`}>
                              {formatInt(m.remainingQty)}
                            </span>
                            <span className="wb-catalog-add-pill">
                              {isSelected ? (
                                totalForModel > 0 ? (
                                  <><Check size={12} style={{ marginRight: 3 }} />{formatInt(totalForModel)}</>
                                ) : (
                                  <Check size={13} />
                                )
                              ) : (
                                <Plus size={14} />
                              )}
                            </span>
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>

              {/* Right: Clean Waybill Basket + Rekvizitlar */}
              <div className="wb-workspace-col">
                {/* Step 1: Selected Items Basket (clean cards, NO horizontal scrolling) */}
                <div className="wb-card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <div className="wb-section-head">
                    <h2>
                      <span className="wb-step-num">1</span>
                      <span>Tanlangan yuklar</span>
                      {selectionSummary.modelCount > 0 && (
                        <span className="wb-badge wb-badge-ISSUED">
                          {selectionSummary.modelCount} model · {selectionSummary.lineCount} qator
                        </span>
                      )}
                    </h2>
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                      {selectionSummary.modelCount >= 2 && (
                        <button
                          type="button"
                          className="wb-btn wb-btn-sm"
                          onClick={() => {
                            const ids = Object.keys(selectedLines);
                            const allCollapsed = ids.every((id) => collapsedModelIds.has(id));
                            setCollapsedModelIds(allCollapsed ? new Set() : new Set(ids));
                          }}
                        >
                          {Object.keys(selectedLines).every((id) => collapsedModelIds.has(id))
                            ? 'Hammasini ochish'
                            : 'Hammasini yig‘ish'}
                        </button>
                      )}
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          className="wb-checkbox"
                          checked={showPrices}
                          onChange={(e) => setShowPrices(e.target.checked)}
                        />
                        <span>Narx va summa</span>
                      </label>
                    </div>
                  </div>

                  {Object.keys(selectedLines).length === 0 ? (
                    <div className="wb-basket-empty">
                      Chap ro‘yxatdan kerakli modellarni bosing — ular shu yerda tartibli kartalar ko‘rinishida ochiladi.
                    </div>
                  ) : (
                    <div className="wb-basket-list">
                      {Object.entries(selectedLines).map(([modelId, lines]) => {
                        const m = modelById.get(modelId);
                        if (!m) return null;
                        const totalForModel = selectionSummary.modelTotals[modelId] || 0;
                        const isOver = totalForModel > m.remainingQty;
                        const isCollapsed = collapsedModelIds.has(modelId);
                        const details = modelDetailsCache[modelId];
                        const selectedPartyIds = [...new Set(lines.map((l) => l.partyRecordId).filter(Boolean))];
                        const activeParties = selectedPartyIds
                          .map((pid) => details?.parties.find((p) => p.partyRecordId === pid))
                          .filter((p): p is ModelPartyOption => Boolean(p && p.sizes && p.sizes.length > 0));
                        const collapsedPreview = lines
                          .map((l) => {
                            const parts = [
                              l.partyNumber ? `№${l.partyNumber}` : '',
                              l.color || '',
                              l.size || '',
                              l.qty ? `(${formatInt(Number(l.qty))})` : '',
                              l.packLabel ? formatPackLabelDisplay(l.packLabel) : ''
                            ].filter(Boolean);
                            return parts.join(' ');
                          })
                          .filter(Boolean)
                          .slice(0, 3)
                          .join(' · ');

                        return (
                          <div key={modelId} id={`wb-card-${modelId}`} className={`wb-item-card ${isOver ? 'over' : ''} ${isCollapsed ? 'collapsed' : ''}`}>
                            <div className="wb-item-card-head">
                              <button
                                type="button"
                                className="wb-item-card-toggle"
                                onClick={() => toggleCollapseModel(modelId)}
                                title={isCollapsed ? 'Ochish' : 'Yig‘ish'}
                              >
                                {isCollapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
                                <div className="wb-item-card-title">
                                  <strong>{m.name}</strong>
                                  <span className="wb-badge wb-badge-INFO" style={{ padding: '2px 8px', fontSize: 11.5 }}>
                                    Qoldiq: {formatInt(m.remainingQty)}
                                  </span>
                                  {totalForModel > 0 && (
                                    <span className={`wb-badge ${isOver ? 'wb-badge-VOIDED' : 'wb-badge-ISSUED'}`} style={{ padding: '2px 8px', fontSize: 11.5 }}>
                                      {isOver ? `Oshiq: ${formatInt(totalForModel)}` : `${formatInt(totalForModel)} ta`}
                                    </span>
                                  )}
                                  {isCollapsed && collapsedPreview && (
                                    <span className="wb-item-collapsed-summary">{collapsedPreview}</span>
                                  )}
                                </div>
                              </button>
                              <div className="wb-inline-actions">
                                {!isCollapsed && (
                                  <button
                                    type="button"
                                    className="wb-btn wb-btn-sm"
                                    style={{ height: 28, padding: '0 9px', fontSize: 12 }}
                                    onClick={() => addSubLine(m)}
                                  >
                                    <Plus size={12} />
                                    <span>Qator</span>
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="wb-icon-btn danger"
                                  style={{ height: 28, width: 28 }}
                                  onClick={() => removeModelCard(modelId)}
                                  title="Modelni olib tashlash"
                                >
                                  <X size={13} />
                                </button>
                              </div>
                            </div>

                            {!isCollapsed && (
                              <>
                                {/* Compact one-click per-party size chips */}
                                {activeParties.map((party) => {
                                  const hasFillable = party.sizes.some((s) => s.remainingQty > 0);
                                  return (
                                    <div key={party.partyRecordId} className="wb-party-sizes-strip" style={{ padding: '5px 9px', marginBottom: 0 }}>
                                      <div className="wb-party-sizes-chips">
                                        <span className="wb-party-sizes-title" style={{ fontSize: 11.5 }}>
                                          №{party.partyNumber || '—'}{party.color ? ` (${party.color})` : ''}:
                                        </span>
                                        {party.sizes.map((s) => {
                                          const sizeLabel = s.size === '—' ? 'Razmersiz' : s.size;
                                          const isPicked = lines.some(
                                            (l) => l.partyRecordId === party.partyRecordId && l.size.trim() === (s.size === '—' ? '' : s.size)
                                          );
                                          const isCutOnly = s.producedQty === 0 && s.cutPattaCount !== null;
                                          return (
                                            <button
                                              key={s.size}
                                              type="button"
                                              className={`wb-size-chip ${isPicked ? 'active' : ''} ${isCutOnly ? 'cut-only' : ''}`}
                                              style={{ padding: '2px 7px', fontSize: 11.5 }}
                                              disabled={s.remainingQty <= 0 && !isCutOnly}
                                              title={
                                                isCutOnly
                                                  ? `Bichilgan: ${s.cutPattaCount} patta (hali topshirilgan patta yo‘q)`
                                                  : `Tikilgan: ${formatInt(s.producedQty)}, chiqgan: ${formatInt(s.dispatchedQty)}, qoldiq: ${formatInt(s.remainingQty)}`
                                              }
                                              onClick={() => applyPartySizeChip(m, party, s)}
                                            >
                                              <span>{sizeLabel}</span>
                                              <span className="wb-size-chip-qty">
                                                {isCutOnly
                                                  ? `(${s.cutPattaCount}p)`
                                                  : s.dispatchedQty > 0
                                                    ? `${formatInt(s.remainingQty)}/${formatInt(s.producedQty)}`
                                                    : `${formatInt(s.producedQty)}`}
                                              </span>
                                            </button>
                                          );
                                        })}
                                      </div>
                                      {hasFillable && (
                                        <button
                                          type="button"
                                          className="wb-btn wb-btn-sm"
                                          style={{ height: 26, padding: '0 9px', fontSize: 11.5 }}
                                          onClick={() => fillAllPartySizes(m, party)}
                                        >
                                          Hammasi
                                        </button>
                                      )}
                                    </div>
                                  );
                                })}

                                {/* Single shared header row per card */}
                                <div className={`wb-compact-grid wb-compact-head ${showPrices ? 'with-price' : ''}`}>
                                  <span>Partiya</span>
                                  <span>Razmer</span>
                                  <span>Rang</span>
                                  <span style={{ textAlign: 'right' }}>Dona *</span>
                                  <span style={{ textAlign: 'center' }} title="Bir xil raqam yozilsa, bitta umumiy qop sifatida sanaladi">Qop №</span>
                                  <span style={{ textAlign: 'right' }} title="Alohida qop soni (Qop № bo‘sh bo‘lsa)">Soni</span>
                                  {showPrices && <span style={{ textAlign: 'right' }}>Narx</span>}
                                  <span />
                                  <span />
                                </div>

                                {/* Ultra-compact 1-row line items */}
                                {lines.map((line) => {
                                  const selectedParty = line.partyRecordId
                                    ? details?.parties.find((p) => p.partyRecordId === line.partyRecordId)
                                    : undefined;
                                  const partySizes = (selectedParty?.sizes || []).filter((s) => s.size !== '—');
                                  const useSizeSelect = partySizes.length > 0 && !line.customSize;
                                  const hasPackLabel = Boolean(line.packLabel.trim());
                                  const hasNote = Boolean(line.note.trim());
                                  const showNote = openNoteLineIds.has(line.lineId) || hasNote;

                                  return (
                                    <div key={line.lineId} className="wb-compact-row-wrap">
                                      <div className={`wb-compact-grid ${showPrices ? 'with-price' : ''}`}>
                                        <CustomSelect
                                          value={line.partyRecordId}
                                          size="sm"
                                          options={[
                                            { value: '', label: 'Umumiy' },
                                            ...(details?.parties || []).map((p) => ({
                                              value: p.partyRecordId,
                                              label: `№${p.partyNumber || '—'}${p.color ? ` (${p.color})` : ''} — ${p.dispatchedQty > 0 ? `${formatInt(p.remainingQty)}/${formatInt(p.producedQty)}` : `${formatInt(p.producedQty)} ta`}`,
                                              sublabel: (p.sizes || []).filter((s) => s.size !== '—' && s.producedQty > 0).length > 0
                                                ? (p.sizes || []).filter((s) => s.size !== '—' && s.producedQty > 0).map((s) => `${s.size}: ${formatInt(p.dispatchedQty > 0 ? s.remainingQty : s.producedQty)}`).join(', ')
                                                : undefined
                                            }))
                                          ]}
                                          onChange={(pid) => {
                                            const found = details?.parties.find((p) => p.partyRecordId === pid);
                                            const nonBlankSizes = (found?.sizes || []).filter((s) => s.size !== '—' && s.remainingQty > 0);
                                            const autoSize = nonBlankSizes.length === 1 ? nonBlankSizes[0] : null;
                                            updateLine(m.modelId, line.lineId, {
                                              partyRecordId: pid,
                                              partyNumber: found?.partyNumber || '',
                                              customSize: false,
                                              ...(found?.color ? { color: found.color } : {}),
                                              ...(autoSize
                                                ? { size: autoSize.size, qty: (!line.qty.trim() || Number(line.qty) <= 0) ? String(autoSize.remainingQty) : line.qty }
                                                : {})
                                            });
                                          }}
                                          placeholder="Umumiy"
                                          maxMenuWidth="440px"
                                          buttonStyle={{ height: 32, fontSize: 12.5, padding: '0 6px 0 8px' }}
                                          ariaLabel="Partiya"
                                        />

                                        {useSizeSelect ? (
                                          <CustomSelect
                                            value={line.size}
                                            size="sm"
                                            options={[
                                              { value: '', label: 'Razmer' },
                                              ...partySizes.map((s) => ({
                                                value: s.size,
                                                label: s.producedQty > 0
                                                  ? `${s.size} — ${formatInt(s.dispatchedQty > 0 ? s.remainingQty : s.producedQty)}`
                                                  : `${s.size} (${s.cutPattaCount ?? 0}p)`
                                              })),
                                              { value: '__custom__', label: '+ Boshqa...' }
                                            ]}
                                            onChange={(val) => {
                                              if (val === '__custom__') {
                                                updateLine(m.modelId, line.lineId, { customSize: true, size: '' });
                                                return;
                                              }
                                              const matched = partySizes.find((s) => s.size === val);
                                              updateLine(m.modelId, line.lineId, {
                                                size: val,
                                                ...(matched && matched.remainingQty > 0 && (!line.qty.trim() || Number(line.qty) <= 0)
                                                  ? { qty: String(matched.remainingQty) }
                                                  : {})
                                              });
                                            }}
                                            placeholder="Razmer"
                                            buttonStyle={{ height: 32, fontSize: 12.5, padding: '0 6px 0 8px' }}
                                            ariaLabel="Razmer"
                                          />
                                        ) : (
                                          <CustomCombobox
                                            value={line.size}
                                            placeholder="Razmer"
                                            options={(details?.sizes || [])
                                              .filter((s) => s.size !== '—')
                                              .map((s) => ({
                                                value: s.size,
                                                label: s.size,
                                                meta: `${formatInt(s.remainingQty)} ta`
                                              }))}
                                            onChange={(val) => updateLine(m.modelId, line.lineId, { size: val })}
                                            ariaLabel="Razmer"
                                          />
                                        )}

                                        <input
                                          className="wb-input"
                                          placeholder="Rang"
                                          value={line.color}
                                          onChange={(e) => updateLine(m.modelId, line.lineId, { color: e.target.value })}
                                        />

                                        <input
                                          type="number"
                                          min={1}
                                          step={1}
                                          className={`wb-input ${isOver ? 'invalid' : ''}`}
                                          style={{ textAlign: 'right', fontWeight: 800 }}
                                          placeholder="0"
                                          value={line.qty}
                                          onChange={(e) => updateLine(m.modelId, line.lineId, { qty: e.target.value })}
                                        />

                                        <CustomCombobox
                                          value={line.packLabel}
                                          placeholder="№"
                                          align="center"
                                          options={selectionSummary.distinctPackLabels.map((lbl) => ({
                                            value: lbl,
                                            label: formatPackLabelDisplay(lbl)
                                          }))}
                                          onChange={(val) => updateLine(m.modelId, line.lineId, {
                                            packLabel: val,
                                            ...(val.trim() ? { packCount: '' } : {})
                                          })}
                                          ariaLabel="Qop raqami"
                                        />

                                        <input
                                          className="wb-input"
                                          style={{ textAlign: 'right' }}
                                          placeholder={hasPackLabel ? 'um.' : '—'}
                                          title={hasPackLabel ? 'Umumiy qopga biriktirilgan' : 'Alohida qop soni'}
                                          disabled={hasPackLabel}
                                          value={hasPackLabel ? '' : line.packCount}
                                          onChange={(e) => updateLine(m.modelId, line.lineId, { packCount: e.target.value })}
                                        />

                                        {showPrices && (
                                          <input
                                            className="wb-input"
                                            style={{ textAlign: 'right' }}
                                            placeholder="Narx"
                                            value={line.unitPrice}
                                            onChange={(e) => updateLine(m.modelId, line.lineId, { unitPrice: e.target.value })}
                                          />
                                        )}

                                        <button
                                          type="button"
                                          className={`wb-icon-btn ${hasNote || openNoteLineIds.has(line.lineId) ? 'has-note' : ''}`}
                                          onClick={() => toggleLineNote(line.lineId)}
                                          title={hasNote ? `Izoh: ${line.note}` : 'Izoh qo‘shish'}
                                        >
                                          <MessageSquare size={13} />
                                        </button>

                                        <button
                                          type="button"
                                          className="wb-icon-btn danger"
                                          onClick={() => removeSubLine(m.modelId, line.lineId)}
                                          title="Qatorni o‘chirish"
                                        >
                                          <Trash2 size={13} />
                                        </button>
                                      </div>

                                      {showNote && (
                                        <input
                                          className="wb-input wb-inline-note-input"
                                          placeholder="Qator izohi (ixtiyoriy)..."
                                          value={line.note}
                                          onChange={(e) => updateLine(m.modelId, line.lineId, { note: e.target.value })}
                                        />
                                      )}
                                    </div>
                                  );
                                })}
                              </>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Step 2: Document Metadata & Preview Action */}
                <div className="wb-meta-panel">
                  <div className="wb-section-head">
                    <h2>
                      <span className="wb-step-num">2</span>
                      <span>Yuk xati rekvizitlari</span>
                    </h2>
                    <span className="wb-badge wb-badge-INFO wb-mono">
                      {balance?.nextWaybillNo || 'Avtomatik'}
                    </span>
                  </div>

                  {submitError && (
                    <div className="wb-alert wb-alert-error" style={{ marginBottom: 0, fontSize: 13 }}>
                      <AlertTriangle size={15} />
                      <span>{submitError}</span>
                    </div>
                  )}

                  <div className="wb-meta-grid-2">
                    <div className="wb-field">
                      <label>Sana <span className="wb-req">*</span></label>
                      <CustomDatePicker
                        value={dispatchDate}
                        onChange={setDispatchDate}
                        required
                        ariaLabel="Yuk xati sanasi"
                      />
                    </div>
                    <div className="wb-field">
                      <label>Kimdan <span className="wb-req">*</span></label>
                      <input
                        className="wb-input"
                        value={senderCompany}
                        onChange={(e) => setSenderCompany(e.target.value)}
                        placeholder="Masalan: Novda Textile MCHJ"
                        required
                      />
                    </div>
                  </div>

                  {recipients.length > 0 ? (
                    <div className="wb-meta-grid-2">
                      <div className="wb-field">
                        <label>Saqlangan mijoz</label>
                        <CustomSelect
                          value={recipientId}
                          options={[
                            { value: '', label: '— Qo‘lda kiritish —' },
                            ...recipients.map((r) => ({
                              value: r.recipientId,
                              label: r.name,
                              sublabel: [r.receiverPerson, r.phone].filter(Boolean).join(' · ') || undefined
                            }))
                          ]}
                          onChange={handleSelectRecipient}
                          placeholder="— Qo‘lda kiritish —"
                          ariaLabel="Saqlangan mijoz"
                        />
                      </div>
                      <div className="wb-field">
                        <label>Kimga <span className="wb-req">*</span></label>
                        <input
                          className="wb-input"
                          value={recipientName}
                          onChange={(e) => {
                            setRecipientName(e.target.value);
                            if (recipientId) setRecipientId('');
                          }}
                          placeholder="Mijoz yoki ombor nomi"
                          required
                        />
                      </div>
                    </div>
                  ) : (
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
                  )}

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

                  <div className="wb-meta-grid-2">
                    <div className="wb-field">
                      <label>Telefon</label>
                      <input
                        className="wb-input"
                        value={recipientPhone}
                        onChange={(e) => setRecipientPhone(e.target.value)}
                        placeholder="+998 90 123 45 67"
                      />
                    </div>
                    <div className="wb-field">
                      <label>Haydovchi</label>
                      <input
                        className="wb-input"
                        value={driverName}
                        onChange={(e) => setDriverName(e.target.value)}
                        placeholder="F.I.Sh."
                      />
                    </div>
                  </div>

                  <div className="wb-field">
                    <label>Umumiy izoh</label>
                    <input
                      className="wb-input"
                      value={note}
                      onChange={(e) => setNote(e.target.value)}
                      placeholder="Qo‘shimcha eslatma (ixtiyoriy)..."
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
                      <>
                        <div className="wb-meta-summary-row">
                          <span>Jami qop/pachka:</span>
                          <strong>{selectionSummary.totalPacks} ta</strong>
                        </div>
                        {selectionSummary.draftPackGroups.length > 0 && (
                          <div style={{ fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.4 }}>
                            {selectionSummary.draftPackGroups.map((g) => `${g.displayLabel} (${g.lineCount} qat., ${formatInt(g.totalQty)} dona)`).join(' · ')}
                            {selectionSummary.unlabeledPackSum > 0 ? ` · Alohida: ${selectionSummary.unlabeledPackSum} ta` : ''}
                          </div>
                        )}
                      </>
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
                  <CustomDatePicker
                    value={historyFrom}
                    onChange={setHistoryFrom}
                    placeholder="Dan"
                    style={{ width: 148 }}
                    ariaLabel="Boshlanish sanasi"
                  />
                  <span>—</span>
                  <CustomDatePicker
                    value={historyTo}
                    onChange={setHistoryTo}
                    placeholder="Gacha"
                    style={{ width: 148 }}
                    ariaLabel="Tugash sanasi"
                  />
                  <CustomSelect
                    value={historyStatus}
                    onChange={setHistoryStatus}
                    width="168px"
                    options={[
                      { value: '', label: 'Barcha holatlar' },
                      { value: 'ISSUED', label: 'Chiqib ketgan' },
                      { value: 'VOIDED', label: 'Bekor qilingan' }
                    ]}
                    ariaLabel="Yuk xati holati"
                  />
                  <CustomSelect
                    value={historyPrintStatus}
                    onChange={setHistoryPrintStatus}
                    width="178px"
                    options={[
                      { value: '', label: 'Pechat: hammasi' },
                      { value: 'PRINTED', label: 'Pechat qilingan' },
                      { value: 'PENDING', label: 'Pechat kutilmoqda' },
                      { value: 'CANCELLED', label: 'Pechat bekor' }
                    ]}
                    ariaLabel="Pechat holati"
                  />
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
