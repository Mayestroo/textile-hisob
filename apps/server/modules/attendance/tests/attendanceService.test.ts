import { describe, expect, it, vi } from 'vitest';

const {
  createAttendanceService,
  requireIsoDate,
  requireMonth,
  requireDateRange,
  requireDailyRate,
  parseMarkRequest,
  parseBulkMarkRequest,
  parseRateRequest
} = require('../attendanceService.cjs');
const { isAttendancePath } = require('../../../../desktop/electron/sync/syncClient.cjs');

describe('attendance validation helpers', () => {
  it('accepts valid ISO calendar dates and rejects invalid ones', () => {
    expect(requireIsoDate('2026-12-24')).toBe('2026-12-24');
    expect(() => requireIsoDate('2026-02-30')).toThrow('INVALID_ATTENDANCE_DATE');
    expect(() => requireIsoDate('24-12-2026')).toThrow('INVALID_ATTENDANCE_DATE');
    expect(() => requireIsoDate('')).toThrow('INVALID_ATTENDANCE_DATE');
  });

  it('computes month and custom date range bounds accurately', () => {
    expect(requireMonth('2024-02')).toEqual({
      month: '2024-02',
      startDate: '2024-02-01',
      endDate: '2024-02-29'
    });
    expect(requireDateRange({ fromDate: '2026-12-01', toDate: '2026-12-24' })).toEqual({
      month: '2026-12',
      startDate: '2026-12-01',
      endDate: '2026-12-24'
    });
    expect(() => requireDateRange({ fromDate: '2026-12-25', toDate: '2026-12-24' })).toThrow('INVALID_DATE_RANGE');
    expect(() => requireMonth('2026-13')).toThrow('INVALID_ATTENDANCE_MONTH');
  });

  it('validates daily rates and attendance payloads', () => {
    expect(requireDailyRate('100000')).toBe(100000);
    expect(requireDailyRate(0)).toBe(0);
    expect(() => requireDailyRate(-100)).toThrow('INVALID_DAILY_RATE');
    expect(parseRateRequest({ workerId: '2', dailyRate: '150000' })).toEqual({
      workerId: 2,
      dailyRate: 150000
    });
    expect(parseMarkRequest({ date: '2026-12-24', workerId: '5', present: false, note: '  Kasal  ' })).toEqual({
      date: '2026-12-24',
      workerId: 5,
      present: false,
      note: 'Kasal'
    });
    expect(parseBulkMarkRequest({ date: '2026-12-24', workerIds: [3, 3, 1], present: true })).toEqual({
      date: '2026-12-24',
      workerIds: [3, 1],
      present: true,
      note: null
    });
    expect(() => parseMarkRequest({ date: '2026-12-24', workerId: 1, present: 'yes' })).toThrow('INVALID_ATTENDANCE_STATE');
    expect(() => parseBulkMarkRequest({ date: '2026-12-24', workerIds: [], present: true })).toThrow('INVALID_WORKER_LIST');
    expect(() => parseMarkRequest({ date: '2026-12-24', workerId: 1, present: false, note: 'x'.repeat(301) })).toThrow('INVALID_ATTENDANCE_NOTE');
  });

  it('restricts IPC proxy paths strictly to attendance endpoints', () => {
    expect(isAttendancePath('/api/attendance/day?date=2026-12-24')).toBe(true);
    expect(isAttendancePath('/api/attendance/summary?fromDate=2026-12-01&toDate=2026-12-24')).toBe(true);
    expect(isAttendancePath('/api/attendance/confirm-day')).toBe(true);
    expect(isAttendancePath('/api/attendance/mark')).toBe(true);
    expect(isAttendancePath('/api/attendance/mark-bulk')).toBe(true);
    expect(isAttendancePath('/api/attendance/rates')).toBe(true);
    expect(isAttendancePath('/api/attendance/set-rate')).toBe(true);
    expect(isAttendancePath('/api/attendance/other')).toBe(false);
    expect(isAttendancePath('/api/attendance/day/../admin')).toBe(false);
    expect(isAttendancePath('https://evil.example/api/attendance/day')).toBe(false);
  });
});

describe('createAttendanceService', () => {
  it('returns day records with confirmed state and aggregates worked days across confirmed days', async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('SELECT worker_id, present, note, marked_at')) {
        return {
          rows: [{
            worker_id: 2,
            present: false,
            note: 'Ruxsat',
            marked_at: new Date('2026-12-24T05:00:00Z')
          }]
        };
      }
      if (sql.includes('SELECT confirmed_at')) {
        return { rows: [{ confirmed_at: new Date('2026-12-24T05:00:00Z') }] };
      }
      if (sql.includes('SELECT attendance_date, worker_id, present, note')) {
        return {
          rows: [
            { attendance_date: '2026-12-10', worker_id: 2, present: false, note: null },
            { attendance_date: '2026-12-15', worker_id: 2, present: false, note: 'Kasal' },
            { attendance_date: '2026-12-15', worker_id: 1, present: true, note: null }
          ]
        };
      }
      if (sql.includes('FROM worker_attendance_days') && sql.includes('SELECT attendance_date')) {
        return {
          rows: [
            { attendance_date: '2026-12-10' },
            { attendance_date: '2026-12-15' },
            { attendance_date: '2026-12-16' }
          ]
        };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    const service = createAttendanceService({ query });

    const day = await service.getDay('comp-1', '2026-12-24');
    expect(day).toEqual({
      date: '2026-12-24',
      confirmed: true,
      confirmedAt: '2026-12-24T05:00:00.000Z',
      records: [{ workerId: 2, present: false, note: 'Ruxsat', markedAt: '2026-12-24T05:00:00.000Z' }]
    });

    const summary = await service.getMonthSummary('comp-1', '2026-12');
    expect(summary).toEqual({
      month: '2026-12',
      startDate: '2026-12-01',
      endDate: '2026-12-31',
      markedDays: ['2026-12-10', '2026-12-15', '2026-12-16'],
      totalMarkedDays: 3,
      workers: [
        { workerId: 1, absentCount: 0, presentMarkedCount: 1, workedDays: 3, absentDates: [] },
        { workerId: 2, absentCount: 2, presentMarkedCount: 0, workedDays: 1, absentDates: ['2026-12-10', '2026-12-15'] }
      ]
    });
  });

  it('upserts attendance, logs event and confirms the day in one transaction', async () => {
    const calls: string[] = [];
    const client = {
      query: vi.fn(async (sql: string) => {
        calls.push(sql.trim().split(/\s+/).slice(0, 3).join(' '));
        if (sql.includes('SELECT 1 FROM workers')) return { rows: [{ '?column?': 1 }] };
        if (sql.includes('INSERT INTO worker_attendance (')) {
          return {
            rows: [{
              worker_id: 4,
              present: false,
              note: 'Kelmagan',
              marked_at: new Date('2026-12-24T06:00:00Z')
            }]
          };
        }
        if (sql.includes('INSERT INTO worker_attendance_days')) {
          return { rows: [{ confirmed_at: new Date('2026-12-24T06:00:00Z') }] };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    const service = createAttendanceService({ connect: vi.fn(async () => client) });

    const res = await service.markAttendance(
      { companyId: 'comp-1', deviceId: 'pc-1' },
      { date: '2026-12-24', workerId: 4, present: false, note: 'Kelmagan' }
    );
    expect(res.confirmed).toBe(true);
    expect(res.record).toEqual({
      workerId: 4,
      present: false,
      note: 'Kelmagan',
      markedAt: '2026-12-24T06:00:00.000Z'
    });
    expect(calls[0]).toBe('BEGIN');
    expect(calls).toContain('INSERT INTO worker_attendance_events');
    expect(calls).toContain('INSERT INTO worker_attendance_days');
    expect(calls[calls.length - 1]).toBe('COMMIT');
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('saves and reads daily rates', async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('SELECT 1 FROM workers')) return { rows: [{ '?column?': 1 }] };
      if (sql.includes('INSERT INTO worker_attendance_rates')) {
        return { rows: [{ worker_id: 2, daily_rate: '120000', updated_at: new Date('2026-12-24T06:00:00Z') }] };
      }
      if (sql.includes('SELECT worker_id, daily_rate')) {
        return { rows: [{ worker_id: 2, daily_rate: '120000', updated_at: new Date('2026-12-24T06:00:00Z') }] };
      }
      return { rows: [] };
    });
    const service = createAttendanceService({ query });

    const saved = await service.setRate({ companyId: 'comp-1', deviceId: 'pc-1' }, { workerId: 2, dailyRate: 120000 });
    expect(saved.rate).toEqual({
      workerId: 2,
      dailyRate: 120000,
      updatedAt: '2026-12-24T06:00:00.000Z'
    });
    const listed = await service.getRates('comp-1');
    expect(listed.rates).toHaveLength(1);
    expect(listed.rates[0].dailyRate).toBe(120000);
  });

  it('rolls back when worker does not exist', async () => {
    const client = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('SELECT 1 FROM workers')) return { rows: [] };
        return { rows: [] };
      }),
      release: vi.fn()
    };
    const service = createAttendanceService({ connect: vi.fn(async () => client) });

    await expect(service.markAttendance(
      { companyId: 'comp-1', deviceId: 'pc-1' },
      { date: '2026-12-24', workerId: 999, present: false }
    )).rejects.toThrow('WORKER_NOT_FOUND');
    expect(client.query).toHaveBeenCalledWith('ROLLBACK');
    expect(client.release).toHaveBeenCalledTimes(1);
  });
});
