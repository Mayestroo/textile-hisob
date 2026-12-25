/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AttendanceView } from '../AttendanceView';
import { useWorkbookStore } from '../../../store/workbookStore';
import { useAuthStore } from '../../../store/authStore';

describe('Desktop AttendanceView (Calendar / Tabel)', () => {
  const request = vi.fn();
  const updateWorkerMock = vi.fn();
  const confirmActionMock = vi.fn();
  const addNotificationMock = vi.fn();
  const byDate = new Map<string, Array<{ workerId: number; present: boolean; note: string | null; markedAt: string }>>();
  const confirmedDays = new Set<string>();
  const rates = new Map<number, number>();

  const buildSummary = (startDate: string, endDate: string, month: string) => {
    const markedDays = [...confirmedDays].filter((d) => d >= startDate && d <= endDate).sort();
    const absents = new Map<number, string[]>();
    for (const d of markedDays) {
      for (const rec of byDate.get(d) || []) {
        if (!rec.present) {
          const list = absents.get(rec.workerId) || [];
          list.push(d);
          absents.set(rec.workerId, list);
        }
      }
    }
    const workers = [...absents.entries()].map(([workerId, absentDates]) => ({
      workerId,
      absentCount: absentDates.length,
      presentMarkedCount: 0,
      workedDays: Math.max(0, markedDays.length - absentDates.length),
      absentDates
    }));
    return {
      success: true,
      month,
      startDate,
      endDate,
      markedDays,
      totalMarkedDays: markedDays.length,
      workers
    };
  };

  beforeEach(() => {
    byDate.clear();
    confirmedDays.clear();
    rates.clear();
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
      // Deliberately unsorted by both ID and name (Zuhra #1, Bekzod #10, Ali #2)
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
      if (method === 'GET' && path.startsWith('/api/attendance/day?date=')) {
        const date = decodeURIComponent(path.split('date=')[1]);
        return {
          success: true,
          data: {
            success: true,
            date,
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

  it('renders monthly calendar sorted by worker ID, toggles cells, and syncs Oklad', async () => {
    confirmedDays.add('2026-12-20');
    confirmedDays.add('2026-12-21');
    confirmedDays.add('2026-12-22');
    byDate.set('2026-12-20', [{ workerId: 2, present: false, note: 'Kasal', markedAt: '2026-12-20T06:00:00Z' }]);
    rates.set(1, 100000);
    rates.set(2, 80000);

    const { container } = render(<AttendanceView />);

    await waitFor(() => {
      expect(screen.getByText('Tasdiqlangan kun: 3')).toBeTruthy();
      expect(screen.getByText('300 000')).toBeTruthy();
      expect(screen.getByText('160 000')).toBeTruthy();
    });

    // Verify numeric ID sort order: 1 (Zuhra), 2 (Bekzod), 10 (Ali)
    const rowIds = [...container.querySelectorAll('tbody .att-cal-sticky-id')].map((el) => el.textContent?.trim());
    expect(rowIds).toEqual(['1', '2', '10']);

    // Toggle worker #1 absent on 2026-12-21 directly in the calendar grid
    const zuhraCell = screen.getByLabelText('Zuhra Karimova 2026-12-21') as HTMLInputElement;
    expect(zuhraCell.checked).toBe(true);
    fireEvent.click(zuhraCell);

    await waitFor(() => {
      expect(zuhraCell.checked).toBe(false);
      expect(request).toHaveBeenCalledWith(expect.objectContaining({
        method: 'POST',
        path: '/api/attendance/mark',
        body: { date: '2026-12-21', workerId: 1, present: false, note: null }
      }));
      // Zuhra now has 2 worked days * 100 000 = 200 000
      expect(screen.getByText('200 000')).toBeTruthy();
    });

    // Push calculated Oklad to Umumiy hisobot via updateWorker
    fireEvent.click(screen.getByRole('button', { name: /Okladga yuborish \(2\)/i }));

    await waitFor(() => {
      expect(confirmActionMock).toHaveBeenCalledTimes(1);
      expect(updateWorkerMock).toHaveBeenCalledWith(1, { oklad: 200000 }, { immediate: true });
      expect(updateWorkerMock).toHaveBeenCalledWith(2, { oklad: 160000 }, { immediate: true });
    });
  });

  it('saves daily rate inline and opens confirmed day in Kunlik ro‘yxat sorted by ID', async () => {
    confirmedDays.add('2026-12-20');
    byDate.set('2026-12-20', [{ workerId: 2, present: false, note: null, markedAt: '2026-12-20T06:00:00Z' }]);

    const { container } = render(<AttendanceView />);

    await waitFor(() => {
      expect(screen.getByLabelText('Zuhra Karimova kunlik summasi')).toBeTruthy();
    });

    const rateInput = screen.getByLabelText('Zuhra Karimova kunlik summasi') as HTMLInputElement;
    fireEvent.change(rateInput, { target: { value: '120000' } });
    fireEvent.blur(rateInput);

    await waitFor(() => {
      expect(request).toHaveBeenCalledWith(expect.objectContaining({
        method: 'POST',
        path: '/api/attendance/set-rate',
        body: { workerId: 1, dailyRate: 120000 }
      }));
    });

    // Click confirmed day header (20) to open Kunlik ro‘yxat on 2026-12-20
    const day20Btn = screen.getByRole('button', { name: /20/ });
    fireEvent.click(day20Btn);

    await waitFor(() => {
      const dateInput = screen.getByLabelText('Davomat sanasi') as HTMLInputElement;
      expect(dateInput.value).toBe('2026-12-20');
      const dailyIds = [...container.querySelectorAll('tbody .att-col-id')].map((el) => el.textContent?.trim());
      expect(dailyIds).toEqual(['1', '2', '10']);
    });
  });
});
