import type { payrollDisplay } from '../../../engine/payrollDisplay';
import type { SubmittedTicketRecord } from '../../../types/workbook';

export type ArchiveDisplay = ReturnType<typeof payrollDisplay>;
export type ArchiveReportRow = ArchiveDisplay['masterReport']['workers'][number];
/** Formats an amount for one worker (or for the whole report when workerId is omitted). */
export type MoneyFormatter = (value: number, workerId?: number) => string;

export const num = (value: unknown) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};

const pad = (n: number) => String(n).padStart(2, '0');

export const formatDateTime = (value?: string | null) => {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

/** Local calendar day of a timestamp, as YYYY-MM-DD; '' when it does not parse. */
export const dayKey = (value?: string | null) => {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

export const formatDay = (key: string) => {
  const [y, m, d] = key.split('-');
  return y && m && d ? `${d}.${m}.${y}` : key;
};

export const ticketStatusLabel = (status: SubmittedTicketRecord['status']) => {
  switch (status) {
    case 'VOIDED': return 'Bekor qilingan';
    case 'PENDING_SYNC': return 'Sinxron kutilmoqda';
    case 'PENDING_DELETE': return 'O‘chirish kutilmoqda';
    case 'CONFLICT': return 'Ziddiyat';
    default: return 'Kiritilgan';
  }
};

export const isCounted = (ticket: SubmittedTicketRecord) => ticket.status !== 'VOIDED';

/** Bar width as a percentage of the largest value, never below a visible sliver for non-zero values. */
export const share = (value: number, max: number) => {
  if (!(max > 0) || !(value > 0)) return 0;
  return Math.max(1.5, Math.min(100, (value / max) * 100));
};
