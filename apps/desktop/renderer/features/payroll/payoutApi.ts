import { getElectronApi } from '../../store/runtimeMode';

/** A worker who has collected the period's salary, and the amount due when it was marked. */
export interface WorkerPayout {
  workerId: number;
  amount: number;
  paidAt: string;
}

export class PayoutError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

const MESSAGES: Record<string, string> = {
  PAYOUT_REQUIRES_SERVER: 'Oylik berilganini belgilash faqat server bilan ishlaydigan rejimda mumkin.',
  PERIOD_NOT_FOUND: 'Bu oy serverda hali yo‘q. Sinxronlash tugashini kuting va qayta urinib ko‘ring.',
  WORKER_NOT_FOUND: 'Ishchi serverda topilmadi. Sinxronlash tugashini kuting.',
  INVALID_PAYOUT_AMOUNT: 'Summa noto‘g‘ri.',
  NETWORK_ERROR: 'Server bilan aloqa yo‘q. Internetni tekshiring.',
  PAYOUT_UNAVAILABLE: 'Server hozir javob bermayapti. Birozdan keyin urinib ko‘ring.'
};

export function payoutMessage(code: string, fallback?: string): string {
  return MESSAGES[code] || fallback || `Xatolik: ${code}`;
}

async function payoutCall<T>(companyId: string, method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const api = getElectronApi() as any;
  if (typeof api?.PayoutRequest !== 'function') {
    throw new PayoutError('PAYOUT_REQUIRES_SERVER', payoutMessage('PAYOUT_REQUIRES_SERVER'));
  }
  const result = await api.PayoutRequest({ companyId, method, path, body });
  if (!result?.success) {
    const code = String(result?.code || 'PAYOUT_REQUEST_FAILED');
    throw new PayoutError(code, payoutMessage(code, result?.error));
  }
  return result.data as T;
}

export async function listPayouts(companyId: string, periodId: string): Promise<WorkerPayout[]> {
  const data = await payoutCall<{ payouts?: WorkerPayout[] }>(companyId, 'GET',
    `/api/payouts/list?periodId=${encodeURIComponent(periodId)}`);
  return Array.isArray(data?.payouts) ? data.payouts : [];
}

export async function markPayout(companyId: string, periodId: string, workerId: number, paid: boolean, amount: number) {
  const data = await payoutCall<{ payout?: WorkerPayout | null }>(companyId, 'POST', '/api/payouts/mark',
    { periodId, workerId, paid, amount: paid ? amount : null });
  return data?.payout ?? null;
}
