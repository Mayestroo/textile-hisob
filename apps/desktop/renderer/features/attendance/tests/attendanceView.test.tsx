/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AttendanceView } from '../AttendanceView';
import { useWorkbookStore } from '../../../store/workbookStore';
import { useAuthStore } from '../../../store/authStore';

describe('Desktop AttendanceView (Calendar, Hourly, Sababli/Sababsiz -> Jarima)', () => {
  const request = vi.fn();
  const updateWorkerMock = vi.fn();
  const confirmActionMock = vi.fn();
  const addNotificationMock = vi.fn();
  const byDate = new Map<string, Array<{
    workerId: number;
    present: boolean;
    hoursWorked: number | null;
    absenceReason: 'EXCUSED' | 'UNEXCUSED' | null;
    nightShift?: boolean;
    note: string | null;
    markedAt: string;
  }>>();
  const confirmedDays = new Set<string>();
  const rates = new Map<number, number>();
  const penaltySync = new Map<number, number>();
  let standardDayHours = 8;
  let unexcusedPenalty = 50000;
  let nightShiftBonus = 40000;

  const buildSummary = (startDate: string, endDate: string, month: string) => {
    const markedDays = [...confirmedDays].filter((d) => d >= startDate && d <= endDate).sort();
    const map = new Map<number, {
      absentDates: string[];
      excusedDates: string[];
      unexcusedDates: string[];
      nightShiftDates: string[];
      partialDays: Array<{ date: string; hoursWorked: number }>;
    }>();
    for (const d of markedDays) {
      for (const rec of byDate.get(d) || []) {
        let entry = map.get(rec.workerId);
        if (!entry) {
          entry = { absentDates: [], excusedDates: [], unexcusedDates: [], nightShiftDates: [], partialDays: [] };
          map.set(rec.workerId, entry);
        }
        if (!rec.present) {
          entry.absentDates.push(d);
          if (rec.absenceReason === 'EXCUSED') entry.excusedDates.push(d);
          if (rec.absenceReason === 'UNEXCUSED') entry.unexcusedDates.push(d);
        } else {
          if (rec.nightShift) entry.nightShiftDates.push(d);
          if (rec.hoursWorked !== null && rec.hoursWorked !== standardDayHours) {
            entry.partialDays.push({ date: d, hoursWorked: rec.hoursWorked });
          }
        }
      }
    }
    const workers = [...map.entries()].map(([workerId, entry]) => {
      const partialSum = entry.partialDays.reduce((s, p) => s + p.hoursWorked, 0);
      const fullDays = Math.max(0, markedDays.length - entry.absentDates.length - entry.partialDays.length);
      const workedHours = Math.round((fullDays * standardDayHours + partialSum) * 100) / 100;
      const workedDays = Math.round((workedHours / standardDayHours) * 100) / 100;
      return {
        workerId,
        absentCount: entry.absentDates.length,
        excusedCount: entry.excusedDates.length,
        unexcusedCount: entry.unexcusedDates.length,
        nightShiftCount: entry.nightShiftDates.length,
        presentMarkedCount: entry.partialDays.length,
        partialCount: entry.partialDays.length,
        fullDays,
        workedHours,
        workedDays,
        penaltyAmount: entry.unexcusedDates.length * unexcusedPenalty,
        nightShiftAmount: entry.nightShiftDates.length * nightShiftBonus,
        absentDates: entry.absentDates,
        excusedDates: entry.excusedDates,
        unexcusedDates: entry.unexcusedDates,
        nightShiftDates: entry.nightShiftDates,
        partialDays: entry.partialDays
      };
    });
    return {
      success: true,
      month,
      startDate,
      endDate,
      standardDayHours,
      unexcusedPenalty,
      nightShiftBonus,
      markedDays,
      totalMarkedDays: markedDays.length,
      workers
    };
  };

  beforeEach(() => {
    byDate.clear();
    confirmedDays.clear();
    rates.clear();
    penaltySync.clear();
    standardDayHours = 8;
    unexcusedPenalty = 50000;
    nightShiftBonus = 40000;
    updateWorkerMock.mockReset().mockResolvedValue(true);
    confirmActionMock.mockReset().mockResolvedValue(true);
    addNotificationMock.mockReset();

    useWorkbookStore.setState({
      licenseStatus: { companyId: 'comp-1' } as any,
      currentPeriod: { id: 'p-1', name: 'Dekabr 2026', startDate: '2026-12-01', isClosed: false } as any,
      payrollValuation: {
        companyId: 'comp-1',
        period: { periodId: 'p-1', name: 'Dekabr 2026', startDate: '2026-12-01', endDate: null, isClosed: false },
        accountingStatus: 'COMPLETE',
        accountingReasons: [],
        syncStatus: 'CURRENT',
        workers: [
          { workerId: 1, oklad: 0, jarima: 20000 }, // existing manual jarima!
          { workerId: 2, oklad: 0, jarima: 0 },
          { workerId: 10, oklad: 0, jarima: 0 }
        ]
      } as any,
      workers: [
        { id: 10, name: 'Ali Valiyev', status: 'ACTIVE' },
        { id: 1, name: 'Zuhra Karimova', status: 'ACTIVE', jarima: 20000 },
        { id: 2, name: 'Bekzod Alimov', status: 'ACTIVE', jarima: 0 }
      ],
      updateWorker: updateWorkerMock as any,
      confirmAction: confirmActionMock as any,
      addNotification: addNotificationMock as any
    });
    useAuthStore.setState({
      role: 'admin',
      permissions: ['view:workers', 'edit:workers', 'edit:avans'] as any
    });

    request.mockReset();
    request.mockImplementation(async ({ method, path, body }: any) => {
      if (method === 'GET' && path === '/api/attendance/settings') {
        return { success: true, data: { success: true, standardDayHours, unexcusedPenalty, nightShiftBonus } };
      }
      if (method === 'POST' && path === '/api/attendance/set-settings') {
        if (body.standardDayHours !== undefined) standardDayHours = body.standardDayHours;
        if (body.unexcusedPenalty !== undefined) unexcusedPenalty = body.unexcusedPenalty;
        if (body.nightShiftBonus !== undefined) nightShiftBonus = body.nightShiftBonus;
        return { success: true, data: { success: true, standardDayHours, unexcusedPenalty, nightShiftBonus } };
      }
      if (method === 'GET' && path.startsWith('/api/attendance/penalty-sync')) {
        return {
          success: true,
          data: {
            success: true,
            periodId: 'p-1',
            items: [...penaltySync.entries()].map(([workerId, syncedAmount]) => ({
              workerId,
              syncedAmount,
              syncedAt: '2026-12-25T05:00:00Z'
            }))
          }
        };
      }
      if (method === 'POST' && path === '/api/attendance/penalty-sync') {
        penaltySync.set(body.workerId, body.syncedAmount);
        return {
          success: true,
          data: {
            success: true,
            periodId: body.periodId,
            item: { workerId: body.workerId, syncedAmount: body.syncedAmount, syncedAt: '2026-12-25T05:00:00Z' }
          }
        };
      }
      if (method === 'GET' && path.startsWith('/api/attendance/day?date=')) {
        const date = decodeURIComponent(path.split('date=')[1]);
        return {
          success: true,
          data: {
            success: true,
            date,
            standardDayHours,
            unexcusedPenalty,
            nightShiftBonus,
            confirmed: confirmedDays.has(date),
            confirmedAt: confirmedDays.has(date) ? '2026-12-24T06:00:00Z' : null,
            records: byDate.get(date) || []
          }
        };
      }
      if (method === 'POST' && path === '/api/attendance/confirm-day') {
        confirmedDays.add(body.date);
        return { success: true, data: { success: true, date: body.date, confirmed: true, confirmedAt: '2026-12-24T06:00:00Z' } };
      }
      if (method === 'POST' && path === '/api/attendance/mark') {
        confirmedDays.add(body.date);
        const records = [...(byDate.get(body.date) || [])].filter((r) => r.workerId !== body.workerId);
        const saved = {
          workerId: body.workerId,
          present: body.present,
          hoursWorked: body.present ? (body.hoursWorked ?? null) : null,
          absenceReason: body.present ? null : (body.absenceReason ?? null),
          nightShift: body.present ? Boolean(body.nightShift) : false,
          note: body.note ?? null,
          markedAt: '2026-12-24T06:00:00Z'
        };
        records.push(saved);
        byDate.set(body.date, records);
        return { success: true, data: { success: true, date: body.date, confirmed: true, confirmedAt: '2026-12-24T06:00:00Z', record: saved } };
      }
      if (method === 'GET' && path === '/api/attendance/rates') {
        return {
          success: true,
          data: {
            success: true,
            rates: [...rates.entries()].map(([workerId, dailyRate]) => ({
              workerId,
              dailyRate,
              updatedAt: '2026-12-24T06:00:00Z'
            }))
          }
        };
      }
      if (method === 'GET' && path.startsWith('/api/attendance/summary?')) {
        const qs = new URLSearchParams(path.split('?')[1]);
        const fromDate = qs.get('fromDate');
        const toDate = qs.get('toDate');
        const month = qs.get('month') || '2026-12';
        return {
          success: true,
          data: buildSummary(fromDate || `${month}-01`, toDate || `${month}-31`, month)
        };
      }
      throw new Error(`unexpected ${method} ${path}`);
    });

    (window as any).electronAPI = { AttendanceRequest: request };
  });

  afterEach(() => {
    cleanup();
    delete (window as any).electronAPI;
  });

  it('shows Sababli / Sababsiz checkboxes when marking absent and adds penalty to Jarima without losing manual fine', async () => {
    confirmedDays.add('2026-12-20');
    confirmedDays.add('2026-12-21');

    render(<AttendanceView />);

    await waitFor(() => {
      expect(screen.getByLabelText('Zuhra Karimova 2026-12-21')).toBeTruthy();
    });

    // Uncheck Zuhra on 2026-12-21 -> opens popover with Sababli / Sababsiz checkboxes
    const zuhraCheckbox = screen.getByLabelText('Zuhra Karimova 2026-12-21');
    fireEvent.click(zuhraCheckbox);

    await waitFor(() => {
      expect(screen.getByLabelText('Sababli')).toBeTruthy();
      expect(screen.getByLabelText('Sababsiz')).toBeTruthy();
    });

    // Mark as Sababsiz -> immediately adds 50 000 to existing manual 20 000 jarima = 70 000
    fireEvent.click(screen.getByLabelText('Sababsiz'));

    await waitFor(() => {
      expect(request).toHaveBeenCalledWith(expect.objectContaining({
        method: 'POST',
        path: '/api/attendance/mark',
        body: expect.objectContaining({
          date: '2026-12-21',
          workerId: 1,
          present: false,
          absenceReason: 'UNEXCUSED'
        })
      }));
      expect(updateWorkerMock).toHaveBeenCalledWith(1, { jarima: 70000 }, { immediate: true });
      expect(request).toHaveBeenCalledWith(expect.objectContaining({
        method: 'POST',
        path: '/api/attendance/penalty-sync',
        body: { periodId: 'p-1', workerId: 1, syncedAmount: 50000 }
      }));
    });
  });

  it('supports inline Sababli / Sababsiz checkboxes in Kunlik ro‘yxat', async () => {
    confirmedDays.add('2026-12-20');
    byDate.set('2026-12-20', [{
      workerId: 2,
      present: false,
      hoursWorked: null,
      absenceReason: null,
      note: null,
      markedAt: '2026-12-20T06:00:00Z'
    }]);

    render(<AttendanceView />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /20/ })).toBeTruthy();
    });

    // Open day 20 in Kunlik ro‘yxat
    fireEvent.click(screen.getByRole('button', { name: /20/ }));

    await waitFor(() => {
      expect(screen.getByLabelText('Bekzod Alimov Sababli')).toBeTruthy();
      expect(screen.getByLabelText('Bekzod Alimov Sababsiz')).toBeTruthy();
    });

    // Click Sababli -> no Jarima added
    fireEvent.click(screen.getByLabelText('Bekzod Alimov Sababli'));

    await waitFor(() => {
      expect(request).toHaveBeenCalledWith(expect.objectContaining({
        method: 'POST',
        path: '/api/attendance/mark',
        body: expect.objectContaining({
          date: '2026-12-20',
          workerId: 2,
          present: false,
          absenceReason: 'EXCUSED'
        })
      }));
      expect(updateWorkerMock).not.toHaveBeenCalled();
    });
  });

  it('adds Kechki smena bonus into Okladga yuborish even when dailyRate is 0 or combined with dailyRate', async () => {
    confirmedDays.add('2026-12-20');
    rates.set(1, 100000); // Zuhra: 1 day × 100 000 = 100 000 + 40 000 night shift = 140 000
    // Bekzod (#2) has dailyRate = 0, only Kechki smena = 40 000

    render(<AttendanceView />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /20/ })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: /20/ }));

    await waitFor(() => {
      expect(screen.getByLabelText('Zuhra Karimova Kechki smena')).toBeTruthy();
      expect(screen.getByLabelText('Bekzod Alimov Kechki smena')).toBeTruthy();
    });

    fireEvent.click(screen.getByLabelText('Zuhra Karimova Kechki smena'));
    await waitFor(() => {
      expect(request).toHaveBeenCalledWith(expect.objectContaining({
        method: 'POST',
        path: '/api/attendance/mark',
        body: expect.objectContaining({
          date: '2026-12-20',
          workerId: 1,
          present: true,
          nightShift: true
        })
      }));
    });

    fireEvent.click(screen.getByLabelText('Bekzod Alimov Kechki smena'));
    await waitFor(() => {
      expect(request).toHaveBeenCalledWith(expect.objectContaining({
        method: 'POST',
        path: '/api/attendance/mark',
        body: expect.objectContaining({
          date: '2026-12-20',
          workerId: 2,
          present: true,
          nightShift: true
        })
      }));
    });

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Okladga yuborish \(2\)/ })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: /Okladga yuborish \(2\)/ }));

    await waitFor(() => {
      expect(confirmActionMock).toHaveBeenCalled();
      expect(updateWorkerMock).toHaveBeenCalledWith(1, { oklad: 140000 }, { immediate: true });
      expect(updateWorkerMock).toHaveBeenCalledWith(2, { oklad: 40000 }, { immediate: true });
    });
  });
});
