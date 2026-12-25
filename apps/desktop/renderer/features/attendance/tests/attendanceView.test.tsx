/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AttendanceView } from '../AttendanceView';
import { useWorkbookStore } from '../../../store/workbookStore';
import { useAuthStore } from '../../../store/authStore';

describe('Desktop AttendanceView (Calendar / Hourly Tabel)', () => {
  const request = vi.fn();
  const updateWorkerMock = vi.fn();
  const confirmActionMock = vi.fn();
  const addNotificationMock = vi.fn();
  const byDate = new Map<string, Array<{
    workerId: number;
    present: boolean;
    hoursWorked: number | null;
    note: string | null;
    markedAt: string;
  }>>();
  const confirmedDays = new Set<string>();
  const rates = new Map<number, number>();
  let standardDayHours = 8;

  const buildSummary = (startDate: string, endDate: string, month: string) => {
    const markedDays = [...confirmedDays].filter((d) => d >= startDate && d <= endDate).sort();
    const map = new Map<number, {
      absentDates: string[];
      partialDays: Array<{ date: string; hoursWorked: number }>;
    }>();
    for (const d of markedDays) {
      for (const rec of byDate.get(d) || []) {
        let entry = map.get(rec.workerId);
        if (!entry) {
          entry = { absentDates: [], partialDays: [] };
          map.set(rec.workerId, entry);
        }
        if (!rec.present) {
          entry.absentDates.push(d);
        } else if (rec.hoursWorked !== null && rec.hoursWorked !== standardDayHours) {
          entry.partialDays.push({ date: d, hoursWorked: rec.hoursWorked });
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
        presentMarkedCount: entry.partialDays.length,
        partialCount: entry.partialDays.length,
        fullDays,
        workedHours,
        workedDays,
        absentDates: entry.absentDates,
        partialDays: entry.partialDays
      };
    });
    return {
      success: true,
      month,
      startDate,
      endDate,
      standardDayHours,
      markedDays,
      totalMarkedDays: markedDays.length,
      workers
    };
  };

  beforeEach(() => {
    byDate.clear();
    confirmedDays.clear();
    rates.clear();
    standardDayHours = 8;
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
          { workerId: 1, oklad: 0 },
          { workerId: 2, oklad: 0 },
          { workerId: 10, oklad: 0 }
        ]
      } as any,
      // Deliberately unsorted by both ID and name
      workers: [
        { id: 10, name: 'Ali Valiyev', status: 'ACTIVE' },
        { id: 1, name: 'Zuhra Karimova', status: 'ACTIVE' },
        { id: 2, name: 'Bekzod Alimov', status: 'ACTIVE' }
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
        return { success: true, data: { success: true, standardDayHours } };
      }
      if (method === 'POST' && path === '/api/attendance/set-settings') {
        standardDayHours = body.standardDayHours;
        return { success: true, data: { success: true, standardDayHours } };
      }
      if (method === 'GET' && path.startsWith('/api/attendance/day?date=')) {
        const date = decodeURIComponent(path.split('date=')[1]);
        return {
          success: true,
          data: {
            success: true,
            date,
            standardDayHours,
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
          note: body.note ?? null,
          markedAt: '2026-12-24T06:00:00Z'
        };
        records.push(saved);
        byDate.set(body.date, records);
        return { success: true, data: { success: true, date: body.date, confirmed: true, confirmedAt: '2026-12-24T06:00:00Z', record: saved } };
      }
      if (method === 'POST' && path === '/api/attendance/mark-bulk') {
        confirmedDays.add(body.date);
        const existing = [...(byDate.get(body.date) || [])].filter((r) => !body.workerIds.includes(r.workerId));
        const updated = body.workerIds.map((workerId: number) => ({
          workerId,
          present: body.present,
          hoursWorked: null,
          note: body.note ?? null,
          markedAt: '2026-12-24T06:05:00Z'
        }));
        byDate.set(body.date, [...existing, ...updated]);
        return { success: true, data: { success: true, date: body.date, confirmed: true, confirmedAt: '2026-12-24T06:05:00Z', records: updated } };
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
      if (method === 'POST' && path === '/api/attendance/set-rate') {
        rates.set(body.workerId, body.dailyRate);
        return {
          success: true,
          data: {
            success: true,
            rate: { workerId: body.workerId, dailyRate: body.dailyRate, updatedAt: '2026-12-24T06:00:00Z' }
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

  it('sorts workers by ID, sets partial-day hours via popover, and syncs hourly Oklad', async () => {
    confirmedDays.add('2026-12-20');
    confirmedDays.add('2026-12-21');
    confirmedDays.add('2026-12-22');
    byDate.set('2026-12-20', [{
      workerId: 2,
      present: false,
      hoursWorked: null,
      note: 'Kasal',
      markedAt: '2026-12-20T06:00:00Z'
    }]);
    rates.set(1, 100000);
    rates.set(2, 80000);

    const { container } = render(<AttendanceView />);

    await waitFor(() => {
      expect(screen.getByText('Tasdiqlangan kun: 3')).toBeTruthy();
      expect(screen.getByText('300 000')).toBeTruthy();
    });

    // Verify numeric ID sort order: 1, 2, 10
    const rowIds = [...container.querySelectorAll('tbody .att-cal-sticky-id')].map((el) => el.textContent?.trim());
    expect(rowIds).toEqual(['1', '2', '10']);

    // Right-click Zuhra's cell on 2026-12-21 to set half day (4s out of 8s)
    const zuhraCell = screen.getByLabelText('Zuhra Karimova 2026-12-21').closest('td')!;
    fireEvent.contextMenu(zuhraCell);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Yarim (4s)' })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Yarim (4s)' }));

    await waitFor(() => {
      expect(request).toHaveBeenCalledWith(expect.objectContaining({
        method: 'POST',
        path: '/api/attendance/mark',
        body: { date: '2026-12-21', workerId: 1, present: true, hoursWorked: 4, note: null }
      }));
      // Zuhra now has 2 full days + 4h = 20h -> 2.5 * 100 000 = 250 000
      expect(screen.getByText('250 000')).toBeTruthy();
      expect(screen.getByLabelText('Zuhra Karimova 2026-12-21 (4 soat)')).toBeTruthy();
    });

    // Push hourly-prorated Oklad to Umumiy hisobot
    fireEvent.click(screen.getByRole('button', { name: /Okladga yuborish \(2\)/i }));

    await waitFor(() => {
      expect(updateWorkerMock).toHaveBeenCalledWith(1, { oklad: 250000 }, { immediate: true });
      expect(updateWorkerMock).toHaveBeenCalledWith(2, { oklad: 160000 }, { immediate: true });
    });
  });

  it('updates standard workday hours and allows entering hours in Kunlik ro‘yxat', async () => {
    confirmedDays.add('2026-12-20');
    rates.set(1, 100000);

    render(<AttendanceView />);

    await waitFor(() => {
      expect(screen.getByLabelText('Standart kun soati')).toBeTruthy();
    });

    const stdInput = screen.getByLabelText('Standart kun soati') as HTMLInputElement;
    fireEvent.change(stdInput, { target: { value: '10' } });
    fireEvent.blur(stdInput);

    await waitFor(() => {
      expect(request).toHaveBeenCalledWith(expect.objectContaining({
        method: 'POST',
        path: '/api/attendance/set-settings',
        body: { standardDayHours: 10 }
      }));
    });

    // Open day 20 in Kunlik ro‘yxat
    fireEvent.click(screen.getByRole('button', { name: /20/ }));

    await waitFor(() => {
      expect(screen.getByLabelText('Zuhra Karimova ishlagan soati')).toBeTruthy();
    });

    const hoursInput = screen.getByLabelText('Zuhra Karimova ishlagan soati') as HTMLInputElement;
    fireEvent.change(hoursInput, { target: { value: '6' } });
    fireEvent.blur(hoursInput);

    await waitFor(() => {
      expect(request).toHaveBeenCalledWith(expect.objectContaining({
        method: 'POST',
        path: '/api/attendance/mark',
        body: expect.objectContaining({ date: '2026-12-20', workerId: 1, present: true, hoursWorked: 6 })
      }));
      // 6 / 10 * 100 000 = 60 000
      expect(screen.getByText('60 000')).toBeTruthy();
    });
  });
});
