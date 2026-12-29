import { getElectronApi } from '../../store/runtimeMode';

export type WaybillStatus = 'ISSUED' | 'VOIDED';
export type WaybillPrintStatus = 'PENDING' | 'PRINTED' | 'CANCELLED';
export type WaybillEventType =
  | 'ISSUED'
  | 'PRINT_REQUESTED'
  | 'PRINT_COMPLETED'
  | 'PRINT_CANCELLED'
  | 'REPRINTED'
  | 'VOIDED'
  | 'EXPORTED';
export type AdjustmentKind = 'OPENING_BALANCE' | 'RETURN' | 'DEFECT_WRITEOFF' | 'ADJUST';

export interface BalanceModelRow {
  modelId: string;
  name: string;
  defaultColor: string | null;
  cutQty: number;
  partyCount: number;
  producedQty: number;
  ticketCount: number;
  lastProducedDate: string | null;
  openingQty: number;
  returnQty: number;
  defectQty: number;
  manualAdjustQty: number;
  adjustmentNetQty: number;
  dispatchedQty: number;
  waybillCount: number;
  lastDispatchDate: string | null;
  remainingQty: number;
  periodProducedQty: number;
  periodDispatchedQty: number;
  periodAdjustQty: number;
}

export interface BalanceSummary {
  modelCount: number;
  inStockModelCount: number;
  negativeModelCount: number;
  totalCutQty: number;
  totalProducedQty: number;
  totalOpeningQty: number;
  totalReturnQty: number;
  totalDefectQty: number;
  totalAdjustmentNetQty: number;
  totalDispatchedQty: number;
  totalRemainingQty: number;
  periodProducedQty: number;
  periodDispatchedQty: number;
  periodAdjustQty: number;
}

export interface MonthlyStatRow {
  month: string;
  year: number;
  monthNum: number;
  producedQty: number;
  dispatchedQty: number;
  adjustNetQty: number;
  waybillCount: number;
  netChange: number;
  closingBalance: number;
}

export interface YearlyStatRow {
  year: number;
  producedQty: number;
  dispatchedQty: number;
  adjustNetQty: number;
  waybillCount: number;
  netChange: number;
  closingBalance: number;
}

export interface BalanceResponse {
  today: string;
  nextWaybillNo: string;
  periodRange: { fromDate: string; toDate: string };
  selectedYear: number | null;
  availableYears: number[];
  summary: BalanceSummary;
  models: BalanceModelRow[];
  monthlyStats: MonthlyStatRow[];
  yearlyStats: YearlyStatRow[];
}

export interface ModelPartySizeOption {
  size: string;
  producedQty: number;
  dispatchedQty: number;
  remainingQty: number;
  cutPattaCount: number | null;
}

export interface ModelPartyOption {
  partyRecordId: string;
  partyNumber: string | null;
  color: string | null;
  cutQty: number;
  producedQty: number;
  dispatchedQty: number;
  remainingQty: number;
  printedAt: string | null;
  sizes: ModelPartySizeOption[];
}

export interface ModelDetailsResponse {
  model: {
    modelId: string;
    name: string;
    producedQty: number;
    adjustmentNetQty: number;
    dispatchedQty: number;
    remainingQty: number;
  };
  parties: ModelPartyOption[];
  sizes: Array<{ size: string; producedQty: number; dispatchedQty: number; remainingQty: number }>;
}

export interface LedgerEntry {
  entryId: string;
  date: string;
  timestamp: string;
  source: 'PRODUCTION' | 'ADJUSTMENT' | 'WAYBILL';
  kind: string;
  qtyDelta: number;
  originalQty?: number;
  reference: string;
  detail: string;
  waybillId: string | null;
  isVoided: boolean;
  balanceAfter: number;
}

export interface FinishedGoodsAdjustment {
  adjustmentId: string;
  opId: string;
  modelId: string;
  modelName: string;
  kind: AdjustmentKind;
  qtyDelta: number;
  effectiveDate: string;
  partyNumber: string | null;
  color: string | null;
  size: string | null;
  reason: string;
  actorType: string;
  actorId: string;
  createdAt: string;
}

export interface ModelLedgerResponse {
  model: {
    modelId: string;
    name: string;
    producedQty: number;
    adjustmentNetQty: number;
    dispatchedQty: number;
    remainingQty: number;
  };
  ledger: LedgerEntry[];
  adjustments: FinishedGoodsAdjustment[];
}

export interface WaybillItem {
  itemId: string;
  waybillId: string;
  lineNo: number;
  modelId: string;
  modelName: string;
  partyRecordId: string | null;
  partyNumber: string | null;
  color: string | null;
  size: string | null;
  qty: number;
  packCount: number | null;
  packLabel: string | null;
  unitPrice: number | null;
  lineTotal: number | null;
  note: string | null;
  createdAt: string;
}

export interface WaybillEvent {
  eventId: string;
  waybillId: string;
  eventType: WaybillEventType;
  copyNumber: number | null;
  note: string | null;
  meta: Record<string, unknown>;
  actorType: string;
  actorId: string;
  createdAt: string;
}

export interface WaybillRecord {
  waybillId: string;
  opId: string;
  waybillNo: string;
  seqYear: number;
  seqNumber: number;
  dispatchDate: string;
  status: WaybillStatus;
  senderCompany: string;
  recipientId: string | null;
  recipientName: string;
  recipientPhone: string | null;
  senderPerson: string;
  receiverPerson: string;
  vehicleNumber: string;
  driverName: string | null;
  note: string | null;
  showPrices: boolean;
  currency: string;
  itemCount: number;
  totalQty: number;
  totalPacks: number | null;
  totalAmount: number | null;
  payloadSha256: string;
  printStatus: WaybillPrintStatus;
  printCount: number;
  firstPrintedAt: string | null;
  lastPrintedAt: string | null;
  voidReason: string | null;
  voidedAt: string | null;
  voidedByType: string | null;
  voidedById: string | null;
  createdByType: string;
  createdById: string;
  createdAt: string;
  updatedAt: string;
  modelNames?: string[];
  items?: WaybillItem[];
  events?: WaybillEvent[];
}

export interface WaybillListResponse {
  waybills: WaybillRecord[];
  summary: {
    totalCount: number;
    issuedCount: number;
    voidedCount: number;
    pendingPrintCount: number;
    totalIssuedQty: number;
    totalIssuedAmount: number;
  };
}

export interface WaybillRecipient {
  recipientId: string;
  name: string;
  phone: string | null;
  receiverPerson: string | null;
  vehicleNumber: string | null;
  address: string | null;
  note: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export class WaybillError extends Error {
  code: string;
  details: any;
  transient: boolean;
  constructor(code: string, message: string, details: any = null, transient = false) {
    super(message);
    this.code = code;
    this.details = details;
    this.transient = transient;
  }
}

const MESSAGES: Record<string, string> = {
  WAYBILLS_REQUIRES_SERVER: 'Yuk xati va Jami ish sonlari faqat server bilan ishlaydigan rejimda ochiladi.',
  NETWORK_ERROR: 'Serverga ulanib bo‘lmadi. Internetni tekshirib, qayta urinib ko‘ring — hech narsa saqlanmadi.',
  WAYBILLS_UNAVAILABLE: 'Server vaqtincha javob bermadi. Qayta urinib ko‘ring.',
  BUSINESS_MUTATIONS_DISABLED: 'Server vaqtincha yozishni to‘xtatgan.',
  DEVICE_AUTH_REQUIRED: 'Bu kompyuter serverga ulanmagan (litsenziya).',
  MODEL_NOT_FOUND: 'Model serverda topilmadi.',
  WAYBILL_NOT_FOUND: 'Yuk xati topilmadi.',
  SENDER_COMPANY_REQUIRED: '«Kimdan» (tashkilot/sex nomi) maydonini to‘ldiring.',
  RECIPIENT_NAME_REQUIRED: '«Kimga» (qabul qiluvchi tashkilot/mijoz) maydonini to‘ldiring.',
  SENDER_PERSON_REQUIRED: '«Yuboruvchi» (F.I.Sh.) maydonini to‘ldiring.',
  RECEIVER_PERSON_REQUIRED: '«Qabul qiluvchi» (F.I.Sh.) maydonini to‘ldiring.',
  VEHICLE_NUMBER_REQUIRED: '«Mashina nomeri» maydonini to‘ldiring.',
  ITEMS_REQUIRED: 'Kamida bitta model belgilang va miqdorini kiriting.',
  INVALID_QTY: 'Miqdorni to‘g‘ri butun son sifatida kiriting (0 dan katta).',
  INVALID_PACK_COUNT: 'Qop/pachka soni noto‘g‘ri kiritilgan.',
  INVALID_PACK_LABEL: 'Qop raqami/nomi noto‘g‘ri (maks. 40 belgi).',
  INVALID_PRICE: 'Narx noto‘g‘ri kiritilgan (musbat son, ko‘pi bilan 2 kasr).',
  INVALID_DATE: 'Sana noto‘g‘ri formatda.',
  INVALID_DATE_RANGE: 'Sana oralig‘i noto‘g‘ri.',
  REASON_REQUIRED: 'Sababni yozish majburiy.',
  RECIPIENT_NAME_TAKEN: 'Bu nomdagi qabul qiluvchi allaqachon mavjud.',
  OP_ID_CONFLICT: 'So‘rov takrorlandi. Sahifani yangilang.',
  TOO_MANY_ITEMS: 'Bitta yuk xatiga ko‘pi bilan 200 ta qator kiritish mumkin.',
  INVALID_ADJUSTMENT_KIND: 'Tuzatish turi noto‘g‘ri tanlangan.',
  INVALID_EVENT_TYPE: 'Hujjat hodisasi turi noto‘g‘ri.',
  INVALID_STATUS: 'Yuk xati holati filtri noto‘g‘ri.',
  INVALID_PRINT_STATUS: 'Pechat holati filtri noto‘g‘ri.',
  WAYBILL_ACTOR_REQUIRED: 'Qurilma avtorizatsiyasi topilmadi.',
  WAYBILL_VOIDED_CANNOT_PRINT: 'Bekor qilingan yuk xatini pechat qilish mumkin emas.',
  INSUFFICIENT_FINISHED_GOODS: 'Omborda yetarli qoldiq yo‘q! Qoldiqdan ko‘p chiqarish qat’iy bloklangan.'
};

export function waybillErrorMessage(code: string, fallback?: string, details?: any): string {
  if (code === 'INSUFFICIENT_FINISHED_GOODS') {
    if (Array.isArray(details?.shortages) && details.shortages.length > 0) {
      const list = details.shortages
        .map((s: any) => `${s.modelName}: mavjud ${formatInt(s.availableQty)}, so‘raldi ${formatInt(s.requestedQty)}`)
        .join('; ');
      return `Yetarli qoldiq yo‘q — ${list}`;
    }
    if (details?.modelName !== undefined && details?.availableQty !== undefined) {
      return `${details.modelName}: mavjud qoldiq ${formatInt(details.availableQty)} dona. Minusga ketish bloklangan.`;
    }
  }
  return MESSAGES[code] || fallback || `Xatolik: ${code}`;
}

export function newOpId(): string {
  return crypto.randomUUID();
}

export async function waybillCall<T = any>(
  companyId: string,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown
): Promise<T> {
  const api = getElectronApi() as any;
  if (!api?.WaybillRequest) {
    throw new WaybillError('WAYBILLS_REQUIRES_SERVER', waybillErrorMessage('WAYBILLS_REQUIRES_SERVER'));
  }
  const result = await api.WaybillRequest({ companyId, method, path, body });
  if (!result?.success) {
    const code = String(result?.code || 'WAYBILL_REQUEST_FAILED');
    throw new WaybillError(
      code,
      waybillErrorMessage(code, result?.error, result?.details),
      result?.details ?? null,
      Boolean(result?.transient) || code === 'NETWORK_ERROR'
    );
  }
  return result.data as T;
}

export const ADJUSTMENT_KIND_LABELS: Record<AdjustmentKind, string> = {
  OPENING_BALANCE: 'Boshlang‘ich qoldiq',
  RETURN: 'Qaytgan yuk (+)',
  DEFECT_WRITEOFF: 'Brak / yaroqsiz (−)',
  ADJUST: 'Qo‘lda tuzatish (±)'
};

export const PRINT_STATUS_LABELS: Record<WaybillPrintStatus, string> = {
  PENDING: 'Pechat kutilmoqda',
  PRINTED: 'Pechat qilingan',
  CANCELLED: 'Pechat bekor qilingan'
};

export const EVENT_LABELS: Record<WaybillEventType, string> = {
  ISSUED: 'Yuk xati yaratildi (qoldiqdan ayrildi)',
  PRINT_REQUESTED: 'Pechatga yuborildi',
  PRINT_COMPLETED: 'Pechat muvaffaqiyatli yakunlandi',
  PRINT_CANCELLED: 'Pechat oynasi bekor qilindi',
  REPRINTED: 'Qayta pechat qilindi (nusxa)',
  VOIDED: 'Bekor qilindi (qoldiq qaytarildi)',
  EXPORTED: 'Excelga eksport qilindi'
};

export const MONTH_NAMES_UZ = [
  'Yanvar', 'Fevral', 'Mart', 'Aprel', 'May', 'Iyun',
  'Iyul', 'Avgust', 'Sentabr', 'Oktabr', 'Noyabr', 'Dekabr'
];

export function formatMonthLabel(ym: string): string {
  if (!ym || ym.length < 7) return ym;
  const year = ym.slice(0, 4);
  const monthIdx = Number(ym.slice(5, 7)) - 1;
  return `${MONTH_NAMES_UZ[monthIdx] || ym.slice(5, 7)} ${year}`;
}

export function formatInt(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '0';
  return Math.round(Number(value)).toLocaleString('ru-RU');
}

export function formatMoney(value: number | null | undefined, currency = 'UZS'): string {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  const num = Number(value);
  const text = num.toLocaleString('ru-RU', {
    minimumFractionDigits: Number.isInteger(num) ? 0 : 2,
    maximumFractionDigits: 2
  });
  return currency === 'UZS' ? `${text} so‘m` : `${text} ${currency}`;
}

export function formatDateTimeUz(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return String(value);
  return date.toLocaleString('uz-UZ', {
    timeZone: 'Asia/Tashkent',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}

export function formatDateUz(value: string | null | undefined): string {
  if (!value) return '—';
  const text = String(value).slice(0, 10);
  const parts = text.split('-');
  if (parts.length !== 3) return text;
  return `${parts[2]}.${parts[1]}.${parts[0]}`;
}

export function todayIso(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Tashkent' });
}

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Formats Uzbekistan license plates while typing or displaying:
 * - Individual: "80A123BB" -> "80 A 123 BB"
 * - Legal/truck: "80123AAA" -> "80 123 AAA"
 * Non-standard/foreign plates stay uppercased with clean single spaces.
 */
export function formatUzPlate(raw: string | null | undefined): string {
  const input = String(raw ?? '').toUpperCase().replace(/[^A-Z0-9\s-]/g, '');
  const compact = input.replace(/[\s-]+/g, '');
  if (!compact) return '';

  // Individual plate: 2 digits + 1 letter + up to 3 digits + up to 2 letters
  const ind = /^(\d{2})([A-Z])(\d{0,3})([A-Z]{0,2})$/.exec(compact);
  if (ind) {
    return [ind[1], ind[2], ind[3], ind[4]].filter(Boolean).join(' ');
  }

  // Legal/company/truck plate: 2 digits + 1..3 digits + up to 3 letters
  const legal = /^(\d{2})(\d{1,3})([A-Z]{0,3})$/.exec(compact);
  if (legal) {
    return [legal[1], legal[2], legal[3]].filter(Boolean).join(' ');
  }

  // Keep foreign/trailer/special text readable without losing characters
  return input.replace(/\s+/g, ' ').trimStart().slice(0, 20);
}

/** Splits a formatted UZ plate into [region, mainNumber] for plate badge rendering. */
export function splitUzPlate(raw: string | null | undefined): { region: string; number: string; isUz: boolean } {
  const formatted = formatUzPlate(raw);
  const uzMatch = /^(\d{2})\s+(.+)$/.exec(formatted);
  if (uzMatch) {
    return { region: uzMatch[1], number: uzMatch[2], isUz: true };
  }
  return { region: '', number: formatted || '—', isUz: false };
}

export interface PackLikeLine {
  packLabel?: string | null;
  packCount?: number | string | null;
}

export interface PackStats {
  totalPacks: number | null;
  sharedBagCount: number;
  unlabeledPackSum: number;
  distinctLabels: string[];
}

export function normalizePackLabelClient(raw: string | null | undefined): string {
  return String(raw ?? '').trim().replace(/\s+/g, ' ');
}

/**
 * Displays a bag label nicely: "1" -> "1-qop", "Qop 2" -> "Qop 2".
 */
export function formatPackLabelDisplay(raw: string | null | undefined): string {
  const label = normalizePackLabelClient(raw);
  if (!label) return '';
  if (/^\d+$/.test(label)) return `${label}-qop`;
  return label;
}

/**
 * Counts unique physical bags:
 * - Multiple lines sharing the same normalized packLabel count as 1 bag.
 * - Lines without a packLabel sum their numeric packCount normally.
 */
export function computePackStats(lines: PackLikeLine[]): PackStats {
  const labelByKey = new Map<string, string>();
  let unlabeledPackSum = 0;
  let hasUnlabeled = false;

  for (const line of lines) {
    const label = normalizePackLabelClient(line.packLabel);
    if (label) {
      const key = label.toLowerCase();
      if (!labelByKey.has(key)) labelByKey.set(key, label);
      continue;
    }
    const rawStr = String(line.packCount ?? '').trim();
    if (!rawStr) continue;
    const pk = Number(rawStr.replace(/\s+/g, '').replace(',', '.'));
    if (Number.isFinite(pk) && pk >= 0) {
      hasUnlabeled = true;
      unlabeledPackSum += pk;
    }
  }

  const sharedBagCount = labelByKey.size;
  const roundedUnlabeled = Math.round(unlabeledPackSum * 100) / 100;
  const hasAny = sharedBagCount > 0 || hasUnlabeled;
  return {
    totalPacks: hasAny ? Math.round((sharedBagCount + roundedUnlabeled) * 100) / 100 : null,
    sharedBagCount,
    unlabeledPackSum: roundedUnlabeled,
    distinctLabels: [...labelByKey.values()]
  };
}

export interface PackGroupSummary {
  key: string;
  label: string;
  displayLabel: string;
  lineCount: number;
  totalQty: number;
  items: WaybillItem[];
}

export function groupItemsByPack(items: WaybillItem[]): PackGroupSummary[] {
  const groups = new Map<string, PackGroupSummary>();
  for (const item of items) {
    const label = normalizePackLabelClient(item.packLabel);
    if (!label) continue;
    const key = label.toLowerCase();
    const existing = groups.get(key);
    if (existing) {
      existing.lineCount += 1;
      existing.totalQty += item.qty;
      existing.items.push(item);
    } else {
      groups.set(key, {
        key,
        label,
        displayLabel: formatPackLabelDisplay(label),
        lineCount: 1,
        totalQty: item.qty,
        items: [item]
      });
    }
  }
  return [...groups.values()].sort((a, b) =>
    a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: 'base' })
  );
}
