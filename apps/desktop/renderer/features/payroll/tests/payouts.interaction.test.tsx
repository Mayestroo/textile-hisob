/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { UmumiyView } from '../UmumiyView';
import { useWorkbookStore } from '../../../store/workbookStore';
import { useAuthStore } from '../../../store/authStore';
import { formatMoney } from '../../../utils/formatters';

const valuation = (periodId: string, isClosed: boolean, nets: Record<number, number>) => ({
  companyId: 'company-one',
  period: { periodId, name: periodId, startDate: '2026-11-01', endDate: null, isClosed, restated: false },
  accountingStatus: 'COMPLETE', accountingReasons: [], syncStatus: 'CURRENT',
  workers: Object.entries(nets).map(([id, net]) => ({ workerId: Number(id), name: `W${id}`, gross: net, net, staj: 0 }))
}) as any;

describe('salary payouts on Umumiy hisobot', () => {
  const workbook = useWorkbookStore.getState();
  const auth = useAuthStore.getState();
  const addNotification = vi.fn();
  let paid: Record<string, Array<{ workerId: number; amount: number; paidAt: string }>>;
  let payoutRequest: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    addNotification.mockReset();
    paid = { open: [], november: [{ workerId: 2, amount: 300000, paidAt: '2026-12-02T08:00:00.000Z' }] };
    payoutRequest = vi.fn(async ({ method, path, body }: any) => {
      if (method === 'GET') {
        const periodId = new URLSearchParams(path.split('?')[1]).get('periodId')!;
        return { success: true, data: { success: true, periodId, payouts: paid[periodId] || [] } };
      }
      const list = (paid[body.periodId] ||= []).filter((row) => row.workerId !== body.workerId);
      const payout = body.paid ? { workerId: body.workerId, amount: body.amount, paidAt: '2026-12-07T09:00:00.000Z' } : null;
      paid[body.periodId] = payout ? [...list, payout] : list;
      return { success: true, data: { success: true, payout } };
    });
    (window as any).electronAPI = {
      getRuntimeMode: async () => ({ success: true, mode: 'sync' }),
      PayoutRequest: payoutRequest,
      PeriodArchiveRead: async () => ({ success: false, code: 'PERIOD_ARCHIVE_NOT_FOUND' }),
      PayrollRead: async (_companyId: string, periodId: string) => ({
        success: true, companyId: 'company-one', periodId, payrollValuation: valuation(periodId, true, { 1: 200000, 2: 300000 })
      })
    };
    const open = { id: 'open', name: 'Dekabr', startDate: '2026-12-01', isClosed: false };
    const november = { id: 'november', name: 'Noyabr', startDate: '2026-11-01', endDate: '2026-11-30', isClosed: true };
    useAuthStore.setState({ companyId: 'company-one', permissions: ['edit:workers', 'edit:avans'] as any });
    useWorkbookStore.setState({
      workers: [{ id: 1, name: 'Ali', staj: 0 }, { id: 2, name: 'Vali', staj: 0 }],
      models: [], currentPeriod: open, periods: [open, november], selectedArchiveFilename: null,
      isServerConnected: true, licenseStatus: { companyId: 'company-one' } as any, addNotification,
      payrollValuation: valuation('open', false, { 1: 100000, 2: 50000 })
    });
  });

  afterEach(() => {
    cleanup();
    delete (window as any).electronAPI;
    useWorkbookStore.setState(workbook, true);
    useAuthStore.setState(auth, true);
  });

  it('takes a checked worker’s pay off the total still to pay, and unchecking puts it back', async () => {
    const view = render(<UmumiyView />);
    const box = await screen.findByRole('checkbox', { name: 'Oylik berildi #1' });
    await waitFor(() => expect((box as HTMLInputElement).disabled).toBe(false));
    const kpi = () => view.container.querySelector('.umumiy-kpi-card')!.textContent!;
    expect(kpi()).toContain(formatMoney(150000));

    fireEvent.click(box);
    await waitFor(() => expect((box as HTMLInputElement).checked).toBe(true));
    expect(payoutRequest).toHaveBeenCalledWith(expect.objectContaining({
      method: 'POST', path: '/api/payouts/mark', body: { periodId: 'open', workerId: 1, paid: true, amount: 100000 }
    }));
    expect(kpi()).toContain(formatMoney(50000));
    expect(kpi()).toContain('1/2 ishchi');
    expect(screen.getByText('Ali').closest('tr')!.classList.contains('paid')).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Olmadi' }));
    expect(screen.queryByText('Ali')).toBeNull();
    expect(screen.getByText('Vali')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Oldi' }));
    expect(screen.getByText('Ali')).toBeTruthy();
    expect(screen.queryByText('Vali')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Hammasi' }));

    // The filters remounted Ali's row: look the box up again.
    const again = screen.getByRole('checkbox', { name: 'Oylik berildi #1' }) as HTMLInputElement;
    expect(again.checked).toBe(true);
    fireEvent.click(again);
    await waitFor(() => expect(again.checked).toBe(false));
    await waitFor(() => expect(paid.open).toEqual([]));
    expect(kpi()).toContain(formatMoney(150000));
    expect(addNotification).not.toHaveBeenCalled();
  });

  it('shows a closed month with who took their salary, read-only amounts but markable payouts', async () => {
    render(<UmumiyView />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Hisobot oyi' }), { target: { value: 'november' } });

    const valiBox = await screen.findByRole('checkbox', { name: 'Oylik berildi #2' });
    await waitFor(() => expect((valiBox as HTMLInputElement).checked).toBe(true));
    const aliBox = screen.getByRole('checkbox', { name: 'Oylik berildi #1' });
    expect((aliBox as HTMLInputElement).checked).toBe(false);
    expect(screen.getByText(/Yopilgan oy:/)).toBeTruthy();
    expect((screen.getByRole('textbox', { name: 'Avans #1' }) as HTMLInputElement).disabled).toBe(true);
    const footer = document.querySelector('tfoot')!;
    expect(within(footer as HTMLElement).getByText('1/2', { exact: false })).toBeTruthy();

    await waitFor(() => expect((aliBox as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(aliBox);
    await waitFor(() => expect((aliBox as HTMLInputElement).checked).toBe(true));
    expect(paid.november.map((row) => row.workerId).sort()).toEqual([1, 2]);

    fireEvent.click(screen.getByRole('button', { name: 'Joriy oyga qaytish' }));
    await waitFor(() => expect((screen.getByRole('checkbox', { name: 'Oylik berildi #1' }) as HTMLInputElement).checked).toBe(false));
  });

  it('keeps the box unchecked and explains when the server refuses', async () => {
    payoutRequest.mockImplementation(async ({ method }: any) => method === 'GET'
      ? { success: true, data: { success: true, payouts: [] } }
      : { success: false, code: 'PERIOD_NOT_FOUND', error: 'PERIOD_NOT_FOUND' });
    render(<UmumiyView />);
    const box = await screen.findByRole('checkbox', { name: 'Oylik berildi #1' });
    await waitFor(() => expect((box as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(box);
    await waitFor(() => expect(addNotification).toHaveBeenCalledWith('error', 'Oylik berildi deb belgilanmadi',
      expect.stringContaining('serverda hali yo‘q')));
    expect((box as HTMLInputElement).checked).toBe(false);
  });
});
