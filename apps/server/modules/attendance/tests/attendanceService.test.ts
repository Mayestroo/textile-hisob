import { describe, expect, it, vi } from 'vitest';

const {
  createAttendanceService,
  requireIsoDate,
  requireMonth,
  requireDateRange,
  requireDailyRate,
  requirePenaltyAmount,
  requireNightShiftBonus,
  requireStandardDayHours,
  parseHoursWorked,
  parseAbsenceReason,
  parseMarkRequest,
  parseBulkMarkRequest,
  parseRateRequest,
  parseSettingsRequest,
  parsePenaltySyncRequest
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

  it('validates daily rates, penalties, standard hours, absence reasons, and payloads', () => {
    expect(requireDailyRate('100000')).toBe(100000);
    expect(requirePenaltyAmount('50000')).toBe(50000);
    expect(() => requirePenaltyAmount(-1)).toThrow('INVALID_PENALTY_AMOUNT');
    expect(requireNightShiftBonus('40000')).toBe(40000);
    expect(() => requireNightShiftBonus(-1)).toThrow('INVALID_NIGHT_SHIFT_BONUS');
    expect(requireStandardDayHours('10')).toBe(10);
    expect(parseSettingsRequest({ unexcusedPenalty: 50000, nightShiftBonus: 40000 })).toEqual({
      unexcusedPenalty: 50000,
      nightShiftBonus: 40000
    });
    expect(() => parseSettingsRequest({})).toThrow('INVALID_ATTENDANCE_SETTINGS');
    expect(parsePenaltySyncRequest({ periodId: 'p-1', workerId: 3, syncedAmount: 50000 })).toEqual({
      periodId: 'p-1',
      workerId: 3,
      syncedAmount: 50000
    });
    expect(parseAbsenceReason('excused')).toBe('EXCUSED');
    expect(parseAbsenceReason('UNEXCUSED')).toBe('UNEXCUSED');
    expect(() => parseAbsenceReason('OTHER')).toThrow('INVALID_ABSENCE_REASON');
    expect(parseHoursWorked('4,5')).toBe(4.5);
    expect(parseRateRequest({ workerId: '2', dailyRate: '150000' })).toEqual({
      workerId: 2,
      dailyRate: 150000
    });
    expect(parseMarkRequest({
      date: '2026-12-24',
      workerId: '5',
      present: false,
      absenceReason: 'UNEXCUSED',
      nightShift: true,
      note: '  Kech qoldi  '
    })).toEqual({
      date: '2026-12-24',
      workerId: 5,
      present: false,
      hoursWorked: null,
      absenceReason: 'UNEXCUSED',
      nightShift: false,
      note: 'Kech qoldi'
    });
    // Present clears absenceReason and keeps nightShift
    expect(parseMarkRequest({
      date: '2026-12-24',
      workerId: 5,
      present: true,
      hoursWorked: 5.5,
      absenceReason: 'UNEXCUSED',
      nightShift: true
    })).toEqual({
      date: '2026-12-24',
      workerId: 5,
      present: true,
      hoursWorked: 5.5,
      absenceReason: null,
      nightShift: true,
      note: null
    });
    // 0 hours forces absent and clears nightShift
    expect(parseMarkRequest({
      date: '2026-12-24',
      workerId: 5,
      present: true,
      hoursWorked: 0,
      nightShift: true
    })).toEqual({
      date: '2026-12-24',
      workerId: 5,
      present: false,
      hoursWorked: null,
      absenceReason: null,
      nightShift: false,
      note: null
    });
    expect(parseBulkMarkRequest({ date: '2026-12-24', workerIds: [3, 3, 1], present: true })).toEqual({
      date: '2026-12-24',
      workerIds: [3, 1],
      present: true,
      note: null
    });
  });

  it('restricts IPC proxy paths strictly to attendance endpoints', () => {
    expect(isAttendancePath('/api/attendance/day?date=2026-12-24')).toBe(true);
    expect(isAttendancePath('/api/attendance/summary?fromDate=2026-12-01&toDate=2026-12-24')).toBe(true);
    expect(isAttendancePath('/api/attendance/penalty-sync?periodId=p-1')).toBe(true);
    expect(isAttendancePath('/api/attendance/settings')).toBe(true);
    expect(isAttendancePath('/api/attendance/set-settings')).toBe(true);
    expect(isAttendancePath('/api/attendance/other')).toBe(false);
    expect(isAttendancePath('/api/attendance/day/../admin')).toBe(false);
  });
});

describe('createAttendanceService', () => {
  it('returns excused/unexcused counts, night shift bonus, and calculates penaltyAmount in summary', async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('FROM worker_attendance_settings')) {
        return { rows: [{ standard_day_hours: '8.00', unexcused_penalty: '50000', night_shift_bonus: '40000' }] };
      }
      if (sql.includes('SELECT worker_id, present, hours_worked, absence_reason, night_shift, note, marked_at')) {
        return {
          rows: [{
            worker_id: 2,
            present: false,
            hours_worked: null,
            absence_reason: 'UNEXCUSED',
            night_shift: false,
            note: null,
            marked_at: new Date('2026-12-24T05:00:00Z')
          }]
        };
      }
      if (sql.includes('SELECT confirmed_at')) {
        return { rows: [{ confirmed_at: new Date('2026-12-24T05:00:00Z') }] };
      }
      if (sql.includes('SELECT attendance_date, worker_id, present, hours_worked, absence_reason, night_shift, note')) {
        return {
          rows: [
            { attendance_date: '2026-12-10', worker_id: 2, present: false, hours_worked: null, absence_reason: 'EXCUSED', night_shift: false, note: null },
            { attendance_date: '2026-12-15', worker_id: 2, present: false, hours_worked: null, absence_reason: 'UNEXCUSED', night_shift: false, note: null },
            { attendance_date: '2026-12-16', worker_id: 2, present: false, hours_worked: null, absence_reason: 'UNEXCUSED', night_shift: false, note: null },
            { attendance_date: '2026-12-15', worker_id: 1, present: true, hours_worked: '4.00', absence_reason: null, night_shift: true, note: null },
            { attendance_date: '2026-12-16', worker_id: 1, present: true, hours_worked: null, absence_reason: null, night_shift: true, note: null }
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
    expect(day.unexcusedPenalty).toBe(50000);
    expect(day.nightShiftBonus).toBe(40000);
    expect(day.records[0].absenceReason).toBe('UNEXCUSED');
    expect(day.records[0].nightShift).toBe(false);

    const summary = await service.getMonthSummary('comp-1', '2026-12');
    expect(summary.unexcusedPenalty).toBe(50000);
    expect(summary.nightShiftBonus).toBe(40000);
    expect(summary.workers).toEqual([
      {
        workerId: 1,
        absentCount: 0,
        excusedCount: 0,
        unexcusedCount: 0,
        nightShiftCount: 2,
        presentMarkedCount: 2,
        partialCount: 1,
        fullDays: 2,
        workedHours: 20,
        workedDays: 2.5,
        penaltyAmount: 0,
        nightShiftAmount: 80000,
        absentDates: [],
        excusedDates: [],
        unexcusedDates: [],
        nightShiftDates: ['2026-12-15', '2026-12-16'],
        partialDays: [{ date: '2026-12-15', hoursWorked: 4 }]
      },
      {
        workerId: 2,
        absentCount: 3,
        excusedCount: 1,
        unexcusedCount: 2,
        nightShiftCount: 0,
        presentMarkedCount: 0,
        partialCount: 0,
        fullDays: 0,
        workedHours: 0,
        workedDays: 0,
        penaltyAmount: 100000,
        nightShiftAmount: 0,
        absentDates: ['2026-12-10', '2026-12-15', '2026-12-16'],
        excusedDates: ['2026-12-10'],
        unexcusedDates: ['2026-12-15', '2026-12-16'],
        nightShiftDates: [],
        partialDays: []
      }
    ]);
  });

  it('tracks penalty sync state per company, period and worker', async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('INSERT INTO worker_attendance_penalty_sync')) {
        return { rows: [{ worker_id: 2, synced_amount: '50000', synced_at: new Date('2026-12-25T05:00:00Z') }] };
      }
      if (sql.includes('SELECT worker_id, synced_amount')) {
        return { rows: [{ worker_id: 2, synced_amount: '50000', synced_at: new Date('2026-12-25T05:00:00Z') }] };
      }
      return { rows: [] };
    });
    const service = createAttendanceService({ query });

    const saved = await service.setPenaltySync({ companyId: 'comp-1', deviceId: 'pc-1' }, {
      periodId: 'p-1',
      workerId: 2,
      syncedAmount: 50000
    });
    expect(saved.item.syncedAmount).toBe(50000);
    const listed = await service.getPenaltySync('comp-1', 'p-1');
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0].workerId).toBe(2);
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
      { date: '2026-12-24', workerId: 999, present: false, absenceReason: 'UNEXCUSED' }
    )).rejects.toThrow('WORKER_NOT_FOUND');
    expect(client.query).toHaveBeenCalledWith('ROLLBACK');
    expect(client.release).toHaveBeenCalledTimes(1);
  });
});
