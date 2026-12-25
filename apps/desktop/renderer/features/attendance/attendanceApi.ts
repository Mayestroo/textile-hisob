import { getElectronApi } from '../../store/runtimeMode';

export interface AttendanceRecord {
  workerId: number;
  present: boolean;
  note: string | null;
  markedAt: string;
}

export interface AttendanceDayResponse {
  date: string;
  confirmed: boolean;
  confirmedAt: string | null;
  records: AttendanceRecord[];
}

export interface AttendanceRate {
  workerId: number;
  dailyRate: number;
  updatedAt: string;
}

export interface AttendanceWorkerSummary {
  workerId: number;
  absentCount: number;
  presentMarkedCount: number;
  workedDays: number;
  absentDates: string[];
}

export interface AttendanceSummaryResponse {
  month: string;
  startDate: string;
  endDate: string;
  markedDays: string[];
  totalMarkedDays: number;
  workers: AttendanceWorkerSummary[];
}

export class AttendanceError extends Error {
  code: string;
  transient: boolean;
  constructor(code: string, message: string, transient = false) {
    super(message);
    this.code = code;
    this.transient = transient;
  }
}

const MESSAGES: Record<string, string> = {
  ATTENDANCE_REQUIRES_SERVER: 'Davomat faqat server bilan ishlaydigan rejimda ishlaydi.',
  NETWORK_ERROR: 'Serverga ulanib bo‘lmadi. Internetni tekshirib, qayta urinib ko‘ring.',
  ATTENDANCE_UNAVAILABLE: 'Server vaqtincha javob bermadi. Qayta urinib ko‘ring.',
  BUSINESS_MUTATIONS_DISABLED: 'Server vaqtincha yozishni to‘xtatgan.',
  DEVICE_AUTH_REQUIRED: 'Bu kompyuter serverga ulanmagan (litsenziya).',
  WORKER_NOT_FOUND: 'Ishchi serverda topilmadi. Sinxronlash tugashini kuting.',
  INVALID_ATTENDANCE_DATE: 'Sana noto‘g‘ri.',
  INVALID_ATTENDANCE_MONTH: 'Oy noto‘g‘ri.',
  INVALID_DATE_RANGE: 'Sana oralig‘i noto‘g‘ri.',
  INVALID_DAILY_RATE: 'Kunlik summa 0 yoki musbat butun son bo‘lishi kerak.',
  INVALID_ATTENDANCE_NOTE: 'Izoh 300 belgidan oshmasligi kerak.'
};

export function attendanceMessage(code: string, fallback?: string): string {
  return MESSAGES[code] || fallback || `Xatolik: ${code}`;
}

async function attendanceCall<T>(
  companyId: string,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown
): Promise<T> {
  const api = getElectronApi() as any;
  if (typeof api?.AttendanceRequest !== 'function') {
    throw new AttendanceError('ATTENDANCE_REQUIRES_SERVER', attendanceMessage('ATTENDANCE_REQUIRES_SERVER'));
  }
  const result = await api.AttendanceRequest({ companyId, method, path, body });
  if (!result?.success) {
    const code = String(result?.code || 'ATTENDANCE_REQUEST_FAILED');
    throw new AttendanceError(
      code,
      attendanceMessage(code, result?.error),
      Boolean(result?.transient) || code === 'NETWORK_ERROR'
    );
  }
  return result.data as T;
}

export async function getAttendanceDay(companyId: string, date: string): Promise<AttendanceDayResponse> {
  const data = await attendanceCall<AttendanceDayResponse>(
    companyId,
    'GET',
    `/api/attendance/day?date=${encodeURIComponent(date)}`
  );
  return {
    date: data?.date || date,
    confirmed: Boolean(data?.confirmed),
    confirmedAt: data?.confirmedAt ?? null,
    records: Array.isArray(data?.records) ? data.records : []
  };
}

export async function confirmAttendanceDay(
  companyId: string,
  date: string
): Promise<{ date: string; confirmed: boolean; confirmedAt: string | null }> {
  const data = await attendanceCall<{ date: string; confirmed: boolean; confirmedAt: string | null }>(
    companyId,
    'POST',
    '/api/attendance/confirm-day',
    { date }
  );
  return {
    date: data?.date || date,
    confirmed: Boolean(data?.confirmed ?? true),
    confirmedAt: data?.confirmedAt ?? null
  };
}

export async function markAttendance(
  companyId: string,
  payload: { date: string; workerId: number; present: boolean; note?: string | null }
): Promise<{ record: AttendanceRecord; confirmed: boolean; confirmedAt: string | null }> {
  const data = await attendanceCall<{ record: AttendanceRecord; confirmed?: boolean; confirmedAt?: string | null }>(
    companyId,
    'POST',
    '/api/attendance/mark',
    {
      date: payload.date,
      workerId: payload.workerId,
      present: payload.present,
      note: payload.note ?? null
    }
  );
  return {
    record: data.record,
    confirmed: Boolean(data?.confirmed ?? true),
    confirmedAt: data?.confirmedAt ?? null
  };
}

export async function markBulkAttendance(
  companyId: string,
  payload: { date: string; workerIds: number[]; present: boolean; note?: string | null }
): Promise<{ records: AttendanceRecord[]; confirmed: boolean; confirmedAt: string | null }> {
  const data = await attendanceCall<{ records: AttendanceRecord[]; confirmed?: boolean; confirmedAt?: string | null }>(
    companyId,
    'POST',
    '/api/attendance/mark-bulk',
    {
      date: payload.date,
      workerIds: payload.workerIds,
      present: payload.present,
      note: payload.note ?? null
    }
  );
  return {
    records: Array.isArray(data?.records) ? data.records : [],
    confirmed: Boolean(data?.confirmed ?? true),
    confirmedAt: data?.confirmedAt ?? null
  };
}

export async function getAttendanceRates(companyId: string): Promise<AttendanceRate[]> {
  const data = await attendanceCall<{ rates: AttendanceRate[] }>(
    companyId,
    'GET',
    '/api/attendance/rates'
  );
  return Array.isArray(data?.rates) ? data.rates : [];
}

export async function setAttendanceRate(
  companyId: string,
  workerId: number,
  dailyRate: number
): Promise<AttendanceRate> {
  const data = await attendanceCall<{ rate: AttendanceRate }>(
    companyId,
    'POST',
    '/api/attendance/set-rate',
    { workerId, dailyRate }
  );
  return data.rate;
}

export async function getAttendanceSummary(
  companyId: string,
  month: string
): Promise<AttendanceSummaryResponse> {
  const data = await attendanceCall<AttendanceSummaryResponse>(
    companyId,
    'GET',
    `/api/attendance/summary?month=${encodeURIComponent(month)}`
  );
  const markedDays = Array.isArray(data?.markedDays) ? data.markedDays : [];
  return {
    month: data?.month || month,
    startDate: data?.startDate || `${month}-01`,
    endDate: data?.endDate || `${month}-31`,
    markedDays,
    totalMarkedDays: Number.isFinite(Number(data?.totalMarkedDays)) ? Number(data.totalMarkedDays) : markedDays.length,
    workers: Array.isArray(data?.workers) ? data.workers : []
  };
}

export async function getAttendanceRangeSummary(
  companyId: string,
  fromDate: string,
  toDate: string
): Promise<AttendanceSummaryResponse> {
  const data = await attendanceCall<AttendanceSummaryResponse>(
    companyId,
    'GET',
    `/api/attendance/summary?fromDate=${encodeURIComponent(fromDate)}&toDate=${encodeURIComponent(toDate)}`
  );
  const markedDays = Array.isArray(data?.markedDays) ? data.markedDays : [];
  return {
    month: data?.month || fromDate.slice(0, 7),
    startDate: data?.startDate || fromDate,
    endDate: data?.endDate || toDate,
    markedDays,
    totalMarkedDays: Number.isFinite(Number(data?.totalMarkedDays)) ? Number(data.totalMarkedDays) : markedDays.length,
    workers: Array.isArray(data?.workers) ? data.workers : []
  };
}

export function todayIso(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Tashkent' });
}

export function currentMonthIso(): string {
  return todayIso().slice(0, 7);
}

export function shiftIsoDate(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const base = new Date(Date.UTC(y, m - 1, d));
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

export function shiftIsoMonth(isoMonth: string, months: number): string {
  const [y, m] = isoMonth.split('-').map(Number);
  const base = new Date(Date.UTC(y, m - 1 + months, 1));
  return `${base.getUTCFullYear()}-${String(base.getUTCMonth() + 1).padStart(2, '0')}`;
}

const UZ_WEEKDAYS_SHORT = ['Ya', 'Du', 'Se', 'Ch', 'Pa', 'Ju', 'Sh'];

const UZ_MONTHS_LONG = [
  'Yanvar', 'Fevral', 'Mart', 'Aprel', 'May', 'Iyun',
  'Iyul', 'Avgust', 'Sentyabr', 'Oktyabr', 'Noyabr', 'Dekabr'
];

export interface CalendarDayInfo {
  isoDate: string;
  day: number;
  weekdayShort: string;
  isSunday: boolean;
}

export function getMonthDays(isoMonth: string): CalendarDayInfo[] {
  const match = /^(\d{4})-(\d{2})$/.exec(isoMonth);
  if (!match) return [];
  const year = Number(match[1]);
  const month = Number(match[2]);
  const totalDays = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const days: CalendarDayInfo[] = [];
  for (let d = 1; d <= totalDays; d += 1) {
    const dt = new Date(Date.UTC(year, month - 1, d));
    const wd = dt.getUTCDay();
    days.push({
      isoDate: `${isoMonth}-${String(d).padStart(2, '0')}`,
      day: d,
      weekdayShort: UZ_WEEKDAYS_SHORT[wd],
      isSunday: wd === 0
    });
  }
  return days;
}

export function formatMonthLongUz(isoMonth: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(isoMonth);
  if (!match) return isoMonth;
  const idx = Number(match[2]) - 1;
  return `${UZ_MONTHS_LONG[idx] || match[2]} ${match[1]}`;
}

export function parseDailyRateInput(text: string): number | null {
  const cleaned = String(text ?? '').replace(/\s+/g, '').replace(/,/g, '');
  if (!cleaned) return 0;
  if (!/^\d+$/.test(cleaned)) return null;
  const num = Number(cleaned);
  if (!Number.isSafeInteger(num) || num < 0 || num > 1_000_000_000) return null;
  return num;
}

const UZ_MONTHS_SHORT = [
  'yan', 'fev', 'mar', 'apr', 'may', 'iyn',
  'iyl', 'avg', 'sen', 'okt', 'noy', 'dek'
];

const UZ_WEEKDAYS = [
  'Yakshanba', 'Dushanba', 'Seshanba', 'Chorshanba',
  'Payshanba', 'Juma', 'Shanba'
];

export function formatShortDateUz(isoDate: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) return isoDate;
  const monthIdx = Number(match[2]) - 1;
  const day = Number(match[3]);
  return `${day}-${UZ_MONTHS_SHORT[monthIdx] || match[2]}`;
}

export function formatLongDateUz(isoDate: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) return isoDate;
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const dt = new Date(Date.UTC(y, m - 1, d));
  const weekday = UZ_WEEKDAYS[dt.getUTCDay()];
  return `${d}-${UZ_MONTHS_SHORT[m - 1] || match[2]} ${y}, ${weekday}`;
}
