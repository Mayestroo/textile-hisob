import { getElectronApi } from '../../store/runtimeMode';

export type RollStatus = 'IN_STOCK' | 'IN_CUTTING' | 'USED_UP' | 'VOIDED';

export interface WarehouseModel { modelId: string; name: string; rollsInStock: number; kgInStock: number }
export interface FabricType { fabricTypeId: string; name: string }
export interface Receipt {
  receiptId: string; receiptDate: string; supplier: string | null; note: string | null;
  createdAt: string; rollCount?: number; totalKg?: number;
}
export interface Roll {
  rollId: string; code: string; receiptId: string; fabricTypeId: string; fabricTypeName: string;
  modelId: string; modelName: string; color: string; initialKg: number; currentKg: number;
  status: RollStatus; takenKg: number | null; takenBy: { cutterId: string; name: string } | null;
  takenAt: string | null; createdAt: string; updatedAt: string;
}
export interface RollMovement {
  kind: string; kgDelta: number; kgAfter: number; consumedKg: number | null;
  modelId: string; modelName: string | null; previousModelId: string | null; color: string;
  note: string | null; createdAt: string; by: { type: 'CUTTER'; name: string } | { type: 'DEVICE'; deviceId: string };
}
export interface StockRow {
  modelId: string; modelName: string; color: string; fabricTypeId: string; fabricTypeName: string;
  rollsInStock: number; kgInStock: number; rollsInCutting: number; kgInCutting: number;
}
export interface Cutter { cutterId: string; name: string; isActive: boolean; createdAt: string }
export interface Scanner { scannerId: string; label: string; isRevoked: boolean; createdAt: string; lastSeenAt: string | null }

export class WarehouseError extends Error {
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
  WAREHOUSE_REQUIRES_SERVER: 'Ombor faqat server bilan ishlaydigan rejimda ochiladi.',
  NETWORK_ERROR: 'Serverga ulanib bo‘lmadi. Internetni tekshirib, qayta urinib ko‘ring — hech narsa saqlanmadi.',
  WAREHOUSE_UNAVAILABLE: 'Server vaqtincha javob bermadi. Qayta urinib ko‘ring — hech narsa saqlanmadi.',
  BUSINESS_MUTATIONS_DISABLED: 'Server vaqtincha yozishni to‘xtatgan.',
  DEVICE_AUTH_REQUIRED: 'Bu kompyuter serverga ulanmagan (litsenziya).',
  MODEL_NOT_FOUND: 'Model serverda topilmadi. Avval modelni sinxronlang.',
  RECEIPT_NOT_FOUND: 'Kirim topilmadi.',
  FABRIC_TYPE_NOT_FOUND: 'Mato turi topilmadi.',
  INVALID_KG: 'Og‘irlikni to‘g‘ri yozing: 0 dan katta, ko‘pi bilan 3 xona kasr (masalan 25.40).',
  INVALID_COLOR: 'Rangni yozing.',
  INVALID_FABRIC_TYPE_NAME: 'Mato turi nomini yozing.',
  INVALID_RECEIPT_DATE: 'Kirim sanasini to‘g‘ri tanlang.',
  ROLL_NOT_FOUND: 'Bunday rulon topilmadi.',
  ROLL_NOT_IN_STOCK: 'Bu amal faqat omborda turgan rulon uchun.',
  ROLL_HAS_CUTTING_HISTORY: 'Bu rulon bichuvda ishlatilgan — uni bekor qilib bo‘lmaydi.',
  KG_EXCEEDS_INITIAL: 'Og‘irlik kirimdagi og‘irlikdan ko‘p bo‘lishi mumkin emas.',
  NOTE_REQUIRED: 'Sababini yozing.',
  NOTHING_TO_CHANGE: 'Hech narsa o‘zgarmadi.',
  INVALID_PIN: 'PIN 4–6 ta raqamdan iborat bo‘lsin.',
  INVALID_CUTTER_NAME: 'Bichuvchi ismini yozing.',
  CUTTER_NAME_TAKEN: 'Bu ismli bichuvchi allaqachon bor.',
  CUTTER_NOT_FOUND: 'Bichuvchi topilmadi.',
  SCANNER_NOT_FOUND: 'Skaner topilmadi.',
  INVALID_DATE_RANGE: 'Sana oralig‘i noto‘g‘ri.',
  OP_ID_CONFLICT: 'So‘rov takrorlandi. Sahifani yangilang.'
};

export function warehouseMessage(code: string, fallback?: string): string {
  return MESSAGES[code] || fallback || `Xatolik: ${code}`;
}

export function newOpId(): string {
  return crypto.randomUUID();
}

export async function warehouseCall<T = any>(companyId: string, method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const api = getElectronApi() as any;
  if (!api?.WarehouseRequest) throw new WarehouseError('WAREHOUSE_REQUIRES_SERVER', warehouseMessage('WAREHOUSE_REQUIRES_SERVER'));
  const result = await api.WarehouseRequest({ companyId, method, path, body });
  if (!result?.success) {
    const code = String(result?.code || 'WAREHOUSE_REQUEST_FAILED');
    throw new WarehouseError(code, warehouseMessage(code, result?.error), result?.details ?? null, Boolean(result?.transient) || code === 'NETWORK_ERROR');
  }
  return result.data as T;
}

export const rollPath = (code: string, action?: string) =>
  `/api/warehouse/rolls/${encodeURIComponent(code)}${action ? `/${action}` : ''}`;

export const STATUS_LABELS: Record<RollStatus, string> = {
  IN_STOCK: 'Omborda', IN_CUTTING: 'Bichuvda', USED_UP: 'Ishlatilgan', VOIDED: 'Bekor qilingan'
};

export const MOVEMENT_LABELS: Record<string, string> = {
  RECEIVED: 'Kirim', TAKEN: 'Bichuvga olindi', RETURNED: 'Qoldiq qaytdi', USED_UP: 'To‘liq ishlatildi',
  ADJUSTED: 'Og‘irlik tuzatildi', MODEL_CHANGED: 'Model o‘zgartirildi', VOIDED: 'Bekor qilindi'
};

export function formatKg(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  return `${Number(value).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 3 })} kg`;
}

/** Same weight rule as the server: > 0, at most 3 decimals, comma allowed. Returns the canonical text or null. */
export function parseKgInput(text: string): string | null {
  const value = String(text || '').trim().replace(',', '.');
  if (!/^\d{1,4}(\.\d{1,3})?$/.test(value)) return null;
  if (Number(value) <= 0 || Number(value) > 2000) return null;
  return value;
}

export function todayIso(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Tashkent' });
}
