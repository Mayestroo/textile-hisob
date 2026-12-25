import { describe, expect, it, vi } from 'vitest';

const {
  createAttendanceService,
  requireIsoDate,
  requireMonth,
  requireDateRange,
  requireDailyRate,
  requireStandardDayHours,
  parseHoursWorked,
  parseMarkRequest,
  parseBulkMarkRequest,
  parseRateRequest,
  parseSettingsRequest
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

  it('validates daily rates, standard hours, and attendance payloads', () => {
    expect(requireDailyRate('100000')).toBe(100000);
    expect(requireDailyRate(0)).toBe(0);
    expect(() => requireDailyRate(-100)).toThrow('INVALID_DAILY_RATE');
    expect(requireStandardDayHours('10')).toBe(10);
    expect(requireStandardDayHours('8,5')).toBe(8.5);
    expect(() => requireStandardDayHours(0)).toThrow('INVALID_STANDARD_HOURS');
    expect(() => requireStandardDayHours(25)).toThrow('INVALID_STANDARD_HOURS');
    expect(parseSettingsRequest({ standardDayHours: 10 })).toEqual({ standardDayHours: 10 });
    expect(parseHoursWorked('4,5')).toBe(4.5);
    expect(parseHoursWorked('')).toBeNull();
    expect(() => parseHoursWorked(-1)).toThrow('INVALID_HOURS_WORKED');
    expect(parseRateRequest({ workerId: '2', dailyRate: '150000' })).toEqual({
      workerId: 2,
      dailyRate: 150000
    });
    expect(parseMarkRequest({ date: '2026-12-24', workerId: '5', present: false, note: '  Kasal  ' })).toEqual({
      date: '2026-12-24',
      workerId: 5,
      present: false,
      hoursWorked: null,
      note: 'Kasal'
    });
    // 0 hours worked converts to absent
    expect(parseMarkRequest({ date: '2026-12-24', workerId: 5, present: true, hoursWorked: 0 })).toEqual({
      date: '2026-12-24',
      workerId: 5,
      present: false,
      hoursWorked: null,
      note: null
    });
    expect(parseMarkRequest({ date: '2026-12-24', workerId: 5, present: true, hoursWorked: 5.5 })).toEqual({
      date: '2026-12-24',
      workerId: 5,
      present: true,
      hoursWorked: 5.5,
      note: null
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
    expect(isAttendancePath('/api/attendance/settings')).toBe(true);
    expect(isAttendancePath('/api/attendance/set-settings')).toBe(true);
    expect(isAttendancePath('/api/attendance/other')).toBe(false);
    expect(isAttendancePath('/api/attendance/day/../admin')).toBe(false);
    expect(isAttendancePath('https://evil.example/api/attendance/day')).toBe(false);
  });
});

describe('createAttendanceService', () => {
  it('returns day records and aggregates partial-day hours into workedHours/workedDays', async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('FROM worker_attendance_settings')) {
        return { rows: [{ standard_day_hours: '8.00' }] };
      }
      if (sql.includes('SELECT worker_id, present, hours_worked, note, marked_at')) {
        return {
          rows: [{
            worker_id: 2,
            present: true,
            hours_worked: '4.00',
            note: 'Yarim kun',
            marked_at: new Date('2026-12-24T05:00:00Z')
          }]
        };
      }
      if (sql.includes('SELECT confirmed_at')) {
        return { rows: [{ confirmed_at: new Date('2026-12-24T05:00:00Z') }] };
      }
      if (sql.includes('SELECT attendance_date, worker_id, present, hours_worked, note')) {
        return {
          rows: [
            { attendance_date: '2026-12-10', worker_id: 2, present: false, hours_worked: null, note: null },
            { attendance_date: '2026-12-15', worker_id: 2, present: true, hours_worked: '4.00', note: 'Yarim kun' },
            { attendance_date: '2026-12-15', worker_id: 1, present: true, hours_worked: null, note: null }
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
      standardDayHours: 8,
      confirmed: true,
      confirmedAt: '2026-12-24T05:00:00.000Z',
      records: [{
        workerId: 2,
        present: true,
        hoursWorked: 4,
        note: 'Yarim kun',
        markedAt: '2026-12-24T05:00:00.000Z'
      }]
    });

    const summary = await service.getMonthSummary('comp-1', '2026-12');
    expect(summary).toEqual({
      month: '2026-12',
      startDate: '2026-12-01',
      endDate: '2026-12-31',
      standardDayHours: 8,
      markedDays: ['2026-12-10', '2026-12-15', '2026-12-16'],
      totalMarkedDays: 3,
      workers: [
        {
          workerId: 1,
          absentCount: 0,
          presentMarkedCount: 1,
          partialCount: 0,
          fullDays: 3,
          workedHours: 24,
          workedDays: 3,
          absentDates: [],
          partialDays: []
        },
        {
          workerId: 2,
          absentCount: 1,
          presentMarkedCount: 1,
          partialCount: 1,
          fullDays: 1,
          workedHours: 12,
          workedDays: 1.5,
          absentDates: ['2026-12-10'],
          partialDays: [{ date: '2026-12-15', hoursWorked: 4 }]
        }
      ]
    });
  });

  it('upserts attendance with partial hours, logs event and confirms the day in one transaction', async () => {
    const calls: string[] = [];
    const client = {
      query: vi.fn(async (sql: string) => {
        calls.push(sql.trim().split(/\s+/).slice(0, 3).join(' '));
        if (sql.includes('SELECT 1 FROM workers')) return { rows: [{ '?column?': 1 }] };
        if (sql.includes('FROM worker_attendance_settings')) return { rows: [{ standard_day_hours: '8.00' }] };
        if (sql.includes('INSERT INTO worker_attendance (')) {
          return {
            rows: [{
              worker_id: 4,
              present: true,
              hours_worked: '5.50',
              note: null,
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
      { date: '2026-12-24', workerId: 4, present: true, hoursWorked: 5.5 }
    );
    expect(res.confirmed).toBe(true);
    expect(res.record).toEqual({
      workerId: 4,
      present: true,
      hoursWorked: 5.5,
      note: null,
      markedAt: '2026-12-24T06:00:00.000Z'
    });
    expect(calls[0]).toBe('BEGIN');
    expect(calls).toContain('INSERT INTO worker_attendance_events');
    expect(calls).toContain('INSERT INTO worker_attendance_days');
    expect(calls[calls.length - 1]).toBe('COMMIT');
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('saves and reads standard day hours and daily rates', async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('INSERT INTO worker_attendance_settings')) {
        return { rows: [{ standard_day_hours: '10.00', updated_at: new Date('2026-12-24T06:00:00Z') }] };
      }
      if (sql.includes('FROM worker_attendance_settings')) {
        return { rows: [{ standard_day_hours: '10.00' }] };
      }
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

    expect(await service.setSettings({ companyId: 'comp-1', deviceId: 'pc-1' }, { standardDayHours: 10 }))
      .toEqual({ standardDayHours: 10 });
    expect(await service.getSettings('comp-1')).toEqual({ standardDayHours: 10 });

    const saved = await service.setRate({ companyId: 'comp-1', deviceId: 'pc-1' }, { workerId: 2, dailyRate: 120000 });
    expect(saved.rate.dailyRate).toBe(120000);
    const listed = await service.getRates('comp-1');
    expect(listed.rates).toHaveLength(1);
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
