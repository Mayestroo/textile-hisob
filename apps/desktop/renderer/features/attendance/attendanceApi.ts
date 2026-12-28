import { getElectronApi } from '../../store/runtimeMode';
import { DAVOMAT_ENABLED } from '../../constants/sheetConstants';

export type AbsenceReason = 'EXCUSED' | 'UNEXCUSED' | null;

export interface AttendanceRecord {
  workerId: number;
  present: boolean;
  hoursWorked: number | null;
  absenceReason: AbsenceReason;
  nightShift: boolean;
  note: string | null;
  markedAt: string;
}

export interface AttendanceSettings {
  standardDayHours: number;
  unexcusedPenalty: number;
  nightShiftBonus: number;
  davomatEnabled?: boolean;
}

export interface AttendanceDayResponse {
  date: string;
  standardDayHours: number;
  unexcusedPenalty: number;
  nightShiftBonus: number;
  confirmed: boolean;
  confirmedAt: string | null;
  records: AttendanceRecord[];
}

export interface AttendanceRate {
  workerId: number;
  dailyRate: number;
  updatedAt: string;
}

export interface AttendancePenaltySyncItem {
  workerId: number;
  syncedAmount: number;
  syncedAt: string;
}

export interface AttendancePartialDay {
  date: string;
  hoursWorked: number;
}

export interface AttendanceWorkerSummary {
  workerId: number;
  absentCount: number;
  excusedCount: number;
  unexcusedCount: number;
  nightShiftCount: number;
  presentMarkedCount: number;
  partialCount: number;
  fullDays: number;
  workedHours: number;
  workedDays: number;
  penaltyAmount: number;
  nightShiftAmount: number;
  absentDates: string[];
  excusedDates: string[];
  unexcusedDates: string[];
  nightShiftDates: string[];
  partialDays: AttendancePartialDay[];
}

export interface AttendanceSummaryResponse {
  month: string;
  startDate: string;
  endDate: string;
  standardDayHours: number;
  unexcusedPenalty: number;
  nightShiftBonus: number;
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
  INVALID_PENALTY_AMOUNT: 'Jarima summasi 0 yoki musbat butun son bo‘lishi kerak.',
  INVALID_NIGHT_SHIFT_BONUS: 'Kechki smena summasi 0 yoki musbat butun son bo‘lishi kerak.',
  INVALID_STANDARD_HOURS: 'Standart kun soati 0 dan katta va 24 dan oshmasligi kerak.',
  INVALID_HOURS_WORKED: 'Ishlagan soat 0 dan 24 gacha bo‘lishi kerak.',
  INVALID_ABSENCE_REASON: 'Sabab turi noto‘g‘ri.',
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

export async function getAttendanceSettings(companyId: string): Promise<AttendanceSettings> {
  const data = await attendanceCall<Partial<AttendanceSettings>>(
    companyId,
    'GET',
    '/api/attendance/settings'
  );
  const numHours = Number(data?.standardDayHours);
  const numPenalty = Number(data?.unexcusedPenalty);
  const numNight = Number(data?.nightShiftBonus);
  const remoteEnabled = data?.davomatEnabled === true;
  if (remoteEnabled !== DAVOMAT_ENABLED) {
    void setAttendanceSettings(companyId, { davomatEnabled: DAVOMAT_ENABLED }).catch(() => undefined);
  }
  return {
    standardDayHours: Number.isFinite(numHours) && numHours > 0 && numHours <= 24 ? numHours : 8,
    unexcusedPenalty: Number.isSafeInteger(numPenalty) && numPenalty >= 0 ? numPenalty : 0,
    nightShiftBonus: Number.isSafeInteger(numNight) && numNight >= 0 ? numNight : 0,
    davomatEnabled: DAVOMAT_ENABLED
  };
}

export async function setAttendanceSettings(
  companyId: string,
  patch: Partial<AttendanceSettings>
): Promise<AttendanceSettings> {
  const data = await attendanceCall<Partial<AttendanceSettings>>(
    companyId,
    'POST',
    '/api/attendance/set-settings',
    patch
  );
  const numHours = Number(data?.standardDayHours);
  const numPenalty = Number(data?.unexcusedPenalty);
  const numNight = Number(data?.nightShiftBonus);
  return {
    standardDayHours: Number.isFinite(numHours) && numHours > 0 && numHours <= 24 ? numHours : (patch.standardDayHours ?? 8),
    unexcusedPenalty: Number.isSafeInteger(numPenalty) && numPenalty >= 0 ? numPenalty : (patch.unexcusedPenalty ?? 0),
    nightShiftBonus: Number.isSafeInteger(numNight) && numNight >= 0 ? numNight : (patch.nightShiftBonus ?? 0),
    davomatEnabled: data?.davomatEnabled === true
  };
}

export async function getAttendanceDay(companyId: string, date: string): Promise<AttendanceDayResponse> {
  const data = await attendanceCall<AttendanceDayResponse>(
    companyId,
    'GET',
    `/api/attendance/day?date=${encodeURIComponent(date)}`
  );
  const std = Number(data?.standardDayHours);
  const penalty = Number(data?.unexcusedPenalty);
  const nightBonus = Number(data?.nightShiftBonus);
  return {
    date: data?.date || date,
    standardDayHours: Number.isFinite(std) && std > 0 && std <= 24 ? std : 8,
    unexcusedPenalty: Number.isSafeInteger(penalty) && penalty >= 0 ? penalty : 0,
    nightShiftBonus: Number.isSafeInteger(nightBonus) && nightBonus >= 0 ? nightBonus : 0,
    confirmed: Boolean(data?.confirmed),
    confirmedAt: data?.confirmedAt ?? null,
    records: Array.isArray(data?.records)
      ? data.records.map((r) => ({
        ...r,
        hoursWorked: r.hoursWorked ?? null,
        absenceReason: r.absenceReason || null,
        nightShift: Boolean(r.nightShift)
      }))
      : []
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
  payload: {
    date: string;
    workerId: number;
    present: boolean;
    hoursWorked?: number | null;
    absenceReason?: AbsenceReason;
    nightShift?: boolean;
    note?: string | null;
  }
): Promise<{ record: AttendanceRecord; confirmed: boolean; confirmedAt: string | null }> {
  const data = await attendanceCall<{ record: AttendanceRecord; confirmed?: boolean; confirmedAt?: string | null }>(
    companyId,
    'POST',
    '/api/attendance/mark',
    {
      date: payload.date,
      workerId: payload.workerId,
      present: payload.present,
      hoursWorked: payload.hoursWorked ?? null,
      absenceReason: payload.present ? null : (payload.absenceReason ?? null),
      nightShift: payload.present ? Boolean(payload.nightShift) : false,
      note: payload.note ?? null
    }
  );
  return {
    record: {
      ...data.record,
      hoursWorked: data.record?.hoursWorked ?? null,
      absenceReason: data.record?.absenceReason || null,
      nightShift: Boolean(data.record?.nightShift)
    },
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
    records: Array.isArray(data?.records)
      ? data.records.map((r) => ({
        ...r,
        hoursWorked: r.hoursWorked ?? null,
        absenceReason: r.absenceReason || null,
        nightShift: Boolean(r.nightShift)
      }))
      : [],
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

export async function getPenaltySync(
  companyId: string,
  periodId: string
): Promise<AttendancePenaltySyncItem[]> {
  const data = await attendanceCall<{ items: AttendancePenaltySyncItem[] }>(
    companyId,
    'GET',
    `/api/attendance/penalty-sync?periodId=${encodeURIComponent(periodId)}`
  );
  return Array.isArray(data?.items) ? data.items : [];
}

export async function setPenaltySync(
  companyId: string,
  periodId: string,
  workerId: number,
  syncedAmount: number
): Promise<AttendancePenaltySyncItem> {
  const data = await attendanceCall<{ item: AttendancePenaltySyncItem }>(
    companyId,
    'POST',
    '/api/attendance/penalty-sync',
    { periodId, workerId, syncedAmount }
  );
  return data.item;
}

function normalizeSummaryResponse(data: any, fallbackMonth: string, fallbackStart: string, fallbackEnd: string): AttendanceSummaryResponse {
  const markedDays = Array.isArray(data?.markedDays) ? data.markedDays : [];
  const std = Number(data?.standardDayHours);
  const standardDayHours = Number.isFinite(std) && std > 0 && std <= 24 ? std : 8;
  const penaltyRaw = Number(data?.unexcusedPenalty);
  const unexcusedPenalty = Number.isSafeInteger(penaltyRaw) && penaltyRaw >= 0 ? penaltyRaw : 0;
  const nightRaw = Number(data?.nightShiftBonus);
  const nightShiftBonus = Number.isSafeInteger(nightRaw) && nightRaw >= 0 ? nightRaw : 0;
  const totalMarkedDays = Number.isFinite(Number(data?.totalMarkedDays)) ? Number(data.totalMarkedDays) : markedDays.length;
  const workers: AttendanceWorkerSummary[] = Array.isArray(data?.workers)
    ? data.workers.map((w: any) => {
      const absentDates = Array.isArray(w.absentDates) ? w.absentDates : [];
      const excusedDates = Array.isArray(w.excusedDates) ? w.excusedDates : [];
      const unexcusedDates = Array.isArray(w.unexcusedDates) ? w.unexcusedDates : [];
      const nightShiftDates = Array.isArray(w.nightShiftDates) ? w.nightShiftDates : [];
      const partialDays = Array.isArray(w.partialDays) ? w.partialDays : [];
      const absentCount = Number(w.absentCount ?? absentDates.length);
      const excusedCount = Number(w.excusedCount ?? excusedDates.length);
      const unexcusedCount = Number(w.unexcusedCount ?? unexcusedDates.length);
      const nightShiftCount = Number(w.nightShiftCount ?? nightShiftDates.length);
      const partialCount = Number(w.partialCount ?? partialDays.length);
      const fullDays = Number.isFinite(Number(w.fullDays))
        ? Number(w.fullDays)
        : Math.max(0, totalMarkedDays - absentCount - partialCount);
      const partialHoursSum = partialDays.reduce((s: number, p: AttendancePartialDay) => s + Number(p.hoursWorked || 0), 0);
      const workedHours = Number.isFinite(Number(w.workedHours))
        ? Number(w.workedHours)
        : Math.round((fullDays * standardDayHours + partialHoursSum) * 100) / 100;
      const workedDays = Number.isFinite(Number(w.workedDays))
        ? Number(w.workedDays)
        : Math.round((workedHours / standardDayHours) * 100) / 100;
      const penaltyAmount = Number.isFinite(Number(w.penaltyAmount))
        ? Number(w.penaltyAmount)
        : unexcusedCount * unexcusedPenalty;
      const nightShiftAmount = Number.isFinite(Number(w.nightShiftAmount))
        ? Number(w.nightShiftAmount)
        : nightShiftCount * nightShiftBonus;
      return {
        workerId: Number(w.workerId),
        absentCount,
        excusedCount,
        unexcusedCount,
        nightShiftCount,
        presentMarkedCount: Number(w.presentMarkedCount || 0),
        partialCount,
        fullDays,
        workedHours,
        workedDays,
        penaltyAmount,
        nightShiftAmount,
        absentDates,
        excusedDates,
        unexcusedDates,
        nightShiftDates,
        partialDays
      };
    })
    : [];

  return {
    month: data?.month || fallbackMonth,
    startDate: data?.startDate || fallbackStart,
    endDate: data?.endDate || fallbackEnd,
    standardDayHours,
    unexcusedPenalty,
    nightShiftBonus,
    markedDays,
    totalMarkedDays,
    workers
  };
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
  return normalizeSummaryResponse(data, month, `${month}-01`, `${month}-31`);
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
  return normalizeSummaryResponse(data, fromDate.slice(0, 7), fromDate, toDate);
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function computeOklad(workedHours: number, standardDayHours: number, dailyRate: number): number {
  if (dailyRate <= 0 || workedHours <= 0 || standardDayHours <= 0) return 0;
  return Math.round((workedHours / standardDayHours) * dailyRate);
}

export function formatHoursShort(hours: number): string {
  const rounded = round2(hours);
  return `${rounded}s`;
}

export function formatDaysShort(days: number): string {
  const rounded = round2(days);
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2).replace(/\.?0+$/, '');
}

export function parseHoursInput(text: string): number | null {
  const cleaned = String(text ?? '').trim().replace(',', '.');
  if (!cleaned) return null;
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return NaN;
  const num = Number(cleaned);
  if (!Number.isFinite(num) || num < 0 || num > 24) return NaN;
  return round2(num);
}

export function parseStandardHoursInput(text: string): number | null {
  const cleaned = String(text ?? '').trim().replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const num = Number(cleaned);
  if (!Number.isFinite(num) || num <= 0 || num > 24) return null;
  return round2(num);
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
