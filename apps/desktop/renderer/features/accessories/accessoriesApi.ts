import { getElectronApi } from '../../store/runtimeMode';

export type MovementKind = 'IN' | 'OUT' | 'ADJUST' | 'VOID';

export interface AccessoryItem {
  itemId: string;
  name: string;
  category: string | null;
  unit: string;
  color: string | null;
  currentQty: number;
  minQty: number;
  isLowStock: boolean;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AccessoryModel {
  modelId: string;
  name: string;
}

export interface AccessoryCatalog {
  items: AccessoryItem[];
  categories: string[];
  models: AccessoryModel[];
  summary: { totalItems: number; activeItems: number; lowStockCount: number };
}

export interface AccessoryMovement {
  movementId: string;
  opId: string;
  itemId: string;
  itemName: string | null;
  itemCategory: string | null;
  itemColor: string | null;
  unit: string | null;
  kind: MovementKind;
  qtyDelta: number;
  qty: number;
  qtyAfter: number;
  movementDate: string;
  modelId: string | null;
  modelName: string | null;
  note: string | null;
  voidedMovementId: string | null;
  isVoided: boolean;
  actorType: string;
  actorId: string;
  createdAt: string;
}

export interface AccessoryStats {
  range: { fromDate: string; toDate: string };
  summary: {
    totalItems: number;
    activeItems: number;
    lowStockCount: number;
    inMovements: number;
    outMovements: number;
  };
  byUnit: { unit: string; inQty: number; outQty: number; currentQty: number }[];
  byItem: {
    itemId: string;
    name: string;
    category: string | null;
    color: string | null;
    unit: string;
    currentQty: number;
    minQty: number;
    isLowStock: boolean;
    inQty: number;
    outQty: number;
    adjustQty: number;
    movementCount: number;
  }[];
  byModel: {
    modelId: string;
    modelName: string;
    itemId: string;
    itemName: string;
    unit: string;
    outQty: number;
    movementCount: number;
  }[];
  byDay: { date: string; inCount: number; outCount: number }[];
  lowStockItems: AccessoryItem[];
}

export interface AccessoryAccessUser {
  companyId: string;
  telegramId: string;
  label: string | null;
  isActive: boolean;
  assignedByType: string;
  assignedById: string;
  assignedAt: string;
  updatedAt: string;
}

export class AccessoriesError extends Error {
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
  ACCESSORIES_REQUIRES_SERVER: 'Aksesuarlar faqat server bilan ishlaydigan rejimda ochiladi.',
  NETWORK_ERROR: 'Serverga ulanib bo‘lmadi. Internetni tekshirib, qayta urinib ko‘ring — hech narsa saqlanmadi.',
  ACCESSORIES_UNAVAILABLE: 'Server vaqtincha javob bermadi. Qayta urinib ko‘ring.',
  BUSINESS_MUTATIONS_DISABLED: 'Server vaqtincha yozishni to‘xtatgan.',
  DEVICE_AUTH_REQUIRED: 'Bu kompyuter serverga ulanmagan (litsenziya).',
  INVALID_ACCESSORY_NAME: 'Aksesuar nomini yozing.',
  ACCESSORY_NAME_TAKEN: 'Bu nom va rangdagi aksesuar allaqachon mavjud.',
  ACCESSORY_NOT_FOUND: 'Aksesuar topilmadi.',
  ACCESSORY_INACTIVE: 'Bu aksesuar nofaol qilingan.',
  INVALID_QTY: 'Miqdorni to‘g‘ri yozing (0 dan katta, ko‘pi bilan 3 xona kasr).',
  INVALID_MIN_QTY: 'Minimal qoldiqni to‘g‘ri yozing (0 yoki musbat son).',
  INSUFFICIENT_STOCK: 'Omborda yetarli qoldiq yo‘q.',
  NOTHING_TO_CHANGE: 'Qoldiq o‘zgarmadi.',
  NOTE_REQUIRED: 'Sabab yoki izoh yozing.',
  MODEL_NOT_FOUND: 'Tanlangan model serverda topilmadi.',
  MOVEMENT_NOT_FOUND: 'Harakat topilmadi.',
  MOVEMENT_ALREADY_VOIDED: 'Bu harakat allaqachon bekor qilingan.',
  CANNOT_VOID_VOID: 'Bekor qilish yozuvini qayta bekor qilib bo‘lmaydi.',
  INVALID_DATE_RANGE: 'Sana oralig‘i noto‘g‘ri.',
  INVALID_TELEGRAM_ID: 'Telegram ID faqat raqamlardan iborat bo‘lishi kerak (masalan: 123456789).',
  ACCESS_USER_NOT_FOUND: 'Bunday Telegram ID topilmadi.',
  OP_ID_CONFLICT: 'So‘rov takrorlandi. Sahifani yangilang.'
};

export function accessoriesMessage(code: string, fallback?: string, details?: any): string {
  if (code === 'INSUFFICIENT_STOCK' && details && details.availableQty !== undefined) {
    return `Omborda yetarli qoldiq yo‘q (mavjud: ${formatQty(details.availableQty)}).`;
  }
  return MESSAGES[code] || fallback || `Xatolik: ${code}`;
}

export function newOpId(): string {
  return crypto.randomUUID();
}

export async function accessoriesCall<T = any>(
  companyId: string,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown
): Promise<T> {
  const api = getElectronApi() as any;
  if (!api?.AccessoriesRequest) {
    throw new AccessoriesError('ACCESSORIES_REQUIRES_SERVER', accessoriesMessage('ACCESSORIES_REQUIRES_SERVER'));
  }
  const result = await api.AccessoriesRequest({ companyId, method, path, body });
  if (!result?.success) {
    const code = String(result?.code || 'ACCESSORIES_REQUEST_FAILED');
    throw new AccessoriesError(
      code,
      accessoriesMessage(code, result?.error, result?.details),
      result?.details ?? null,
      Boolean(result?.transient) || code === 'NETWORK_ERROR'
    );
  }
  return result.data as T;
}

export const KIND_LABELS: Record<MovementKind, string> = {
  IN: 'Kirim',
  OUT: 'Ishlatildi',
  ADJUST: 'Tuzatish',
  VOID: 'Bekor qilindi'
};

export function formatQty(value: number | null | undefined, unit?: string | null): string {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  const num = Number(value);
  const formatted = Number.isInteger(num)
    ? num.toLocaleString('ru-RU')
    : num.toLocaleString('ru-RU', { minimumFractionDigits: 1, maximumFractionDigits: 3 });
  return unit ? `${formatted} ${unit}` : formatted;
}

export function parseQtyInput(text: string, allowZero = false): string | null {
  const value = String(text || '').trim().replace(',', '.');
  if (!/^\d{1,9}(\.\d{1,3})?$/.test(value)) return null;
  const num = Number(value);
  if (!Number.isFinite(num) || (!allowZero && num <= 0)) return null;
  return value;
}

export function todayIso(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Tashkent' });
}

export function shiftIsoDate(isoDate: string, days: number): string {
  const base = new Date(`${isoDate}T00:00:00Z`);
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}
