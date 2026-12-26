/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

const closedPeriod = {
  id: 'period-nov',
  name: 'Noyabr',
  startDate: '2026-11-01',
  endDate: '2026-11-30',
  isClosed: true,
  archivedTicketIds: ['t-closed-1', 't-span-1']
};
const activePeriod = {
  id: 'period-dec',
  name: 'Dekabr',
  startDate: '2026-12-01',
  isClosed: false
};

const parties = [
  // Closed-period party (hidden/archived from live view)
  {
    id: 'party-closed',
    companyId: 'company-all',
    partyNumber: '101',
    modelId: 'model-a',
    modelName: 'Model A',
    color: 'Qora',
    pattaCount: 1,
    pattaStartNumber: 1,
    pattaEndNumber: 1,
    pattaNumbers: [1],
    sizes: { M: '1' },
    ishSoniPerPatta: 10,
    totalIshSoni: 10,
    ishSoni: 10,
    cumulativeIshSoni: 10,
    cumulativePattaCount: 1,
    printedAt: '2026-11-02T09:00:00.000Z',
    isClosed: true,
    isArchived: true
  },
  // Ended party
  {
    id: 'party-ended',
    companyId: 'company-all',
    partyNumber: '102',
    modelId: 'model-a',
    modelName: 'Model A',
    color: 'Oq',
    pattaCount: 1,
    pattaStartNumber: 1,
    pattaEndNumber: 1,
    pattaNumbers: [1],
    sizes: { L: '1' },
    ishSoniPerPatta: 15,
    totalIshSoni: 15,
    ishSoni: 15,
    cumulativeIshSoni: 15,
    cumulativePattaCount: 1,
    printedAt: '2026-11-15T09:00:00.000Z',
    endedAt: '2026-11-20T09:00:00.000Z',
    endedOperationId: 'op-end-102'
  },
  // Party spanning closed Nov (patta 1) and active Dec (patta 2)
  {
    id: 'party-span',
    companyId: 'company-all',
    partyNumber: '103',
    modelId: 'model-b',
    modelName: 'Model B',
    color: "Ko'k",
    pattaCount: 2,
    pattaStartNumber: 1,
    pattaEndNumber: 2,
    pattaNumbers: [1, 2],
    sizes: { S: '2' },
    ishSoniPerPatta: 20,
    totalIshSoni: 40,
    ishSoni: 20,
    cumulativeIshSoni: 40,
    cumulativePattaCount: 2,
    printedAt: '2026-11-25T09:00:00.000Z',
    isClosed: false
  }
];

const tickets = [
  {
    id: 't-closed-1',
    companyId: 'company-all',
    modelId: 'model-a',
    partyNumber: '101',
    partyRecordId: 'party-closed',
    pattaNumber: 1,
    periodId: 'period-nov',
    status: 'CONFIRMED',
    qty: 10,
    size: 'M',
    color: 'Qora',
    isClosed: true,
    submittedAt: '2026-11-05T10:00:00.000Z',
    entries: []
  },
  {
    id: 't-ended-1',
    companyId: 'company-all',
    modelId: 'model-a',
    partyNumber: '102',
    partyRecordId: 'party-ended',
    pattaNumber: 1,
    periodId: 'period-dec',
    status: 'CONFIRMED',
    qty: 15,
    size: 'L',
    color: 'Oq',
    isClosed: false,
    submittedAt: '2026-12-01T10:00:00.000Z',
    entries: []
  },
  {
    id: 't-span-1',
    companyId: 'company-all',
    modelId: 'model-b',
    partyNumber: '103',
    partyRecordId: 'party-span',
    pattaNumber: 1,
    periodId: 'period-nov',
    status: 'CONFIRMED',
    qty: 20,
    size: 'S',
    color: "Ko'k",
    isClosed: true,
    submittedAt: '2026-11-28T10:00:00.000Z',
    entries: []
  },
  {
    id: 't-span-2',
    companyId: 'company-all',
    modelId: 'model-b',
    partyNumber: '103',
    partyRecordId: 'party-span',
    pattaNumber: 2,
    periodId: 'period-dec',
    status: 'CONFIRMED',
    qty: 18,
    size: 'S',
    color: "Ko'k",
    isClosed: false,
    submittedAt: '2026-12-02T10:00:00.000Z',
    entries: []
  }
];

const api = {
  PattaJournalRead: vi.fn(async ({ mode }: { mode?: string } = {}) => ({
    success: true,
    facts: { companyId: 'company-all', mode: mode || 'current', parties, periods: [activePeriod, closedPeriod], tickets }
  }))
};

vi.mock('../../../store/runtimeMode', () => ({
  getElectronApi: () => api,
  resolveElectronRuntimeMode: vi.fn().mockResolvedValue({ success: true, mode: 'sync' })
}));
vi.mock('../../review/useAllocationReviewCount', () => ({ useAllocationReviewCount: () => 0 }));

import { PattaHisobView } from '../PattaHisobView';
import { useWorkbookStore } from '../../../store/workbookStore';

describe('PattaHisobView Butun davr statistics', () => {
  const original = useWorkbookStore.getState();

  beforeEach(() => {
    window.sessionStorage.clear();
    api.PattaJournalRead.mockClear();
    useWorkbookStore.setState({
      currentPeriod: activePeriod as any,
      periods: [activePeriod, closedPeriod] as any,
      submittedTickets: [],
      printedPartyHistory: [],
      licenseStatus: { companyId: 'company-all' } as any
    });
  });

  afterEach(() => {
    cleanup();
    useWorkbookStore.setState(original, true);
  });

  it('automatically switches to Barchasi and aggregates all lifecycles in Butun davr without double-counting spanning parties', async () => {
    const view = render(<PattaHisobView />);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

    // Default current month uses Faol tab: only patta 2 of party-span (1 party, 1 patta, 18 ish)
    const activeTab = screen.getByRole('tab', { name: /Faol/ });
    expect(activeTab.getAttribute('aria-selected')).toBe('true');

    const kpiTextCurrent = view.container.querySelector('.patta-hisob-kpis')?.textContent || '';
    expect(kpiTextCurrent).toContain('18 / 20 dona');

    // Open period dropdown and select Butun davr bo'yicha
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Davr:/ }));
    });
    await act(async () => {
      fireEvent.click(screen.getByText("Butun davr bo'yicha"));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    // Barchasi tab is selected automatically
    const allTab = screen.getByRole('tab', { name: /Barchasi/ });
    expect(allTab.getAttribute('aria-selected')).toBe('true');
    expect(allTab.textContent).toContain('3 guruh · 4 patta');

    // KPI totals across closed + ended + active:
    // 3 distinct parties (party-closed, party-ended, party-span counted once),
    // 4 / 4 patta, 10 + 15 + 20 + 18 = 63 dona / 65 dona expected
    const kpiCards = Array.from(view.container.querySelectorAll('.patta-hisob-kpi-card')).map((el) => el.textContent || '');
    expect(kpiCards[0]).toContain('3 ta');
    expect(kpiCards[1]).toContain('4');
    expect(kpiCards[1]).toContain('/ 4');
    expect(kpiCards[2]).toContain('63');
    expect(kpiCards[2]).toContain('/ 65 dona');

    // Returning to current month restores Faol tab and active-only totals
    await act(async () => {
      fireEvent.click(screen.getByText('Joriy oyga qaytish'));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.getByRole('tab', { name: /Faol/ }).getAttribute('aria-selected')).toBe('true');
    expect(view.container.querySelector('.patta-hisob-kpis')?.textContent || '').toContain('18 / 20 dona');
  });

  it('hides delete on closed parties and replaces edit/delete with read-only view on closed pattas', async () => {
    const openModal = vi.fn();
    useWorkbookStore.setState({ openModal });
    const view = render(<PattaHisobView />);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

    // Switch to Yopilgan tab
    await act(async () => {
      fireEvent.click(screen.getByRole('tab', { name: /Yopilgan/ }));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    // Expand Model B (contains party-span's closed November patta t-span-1)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Model B/ }));
    });
    const partyRow = view.container.querySelector('tr[data-party-id="party-span"]')!;
    expect(partyRow).toBeTruthy();
    expect(partyRow.querySelector('.party-del-btn')).toBeNull();

    // Expand party-span to inspect its pattas
    await act(async () => {
      fireEvent.click(partyRow);
    });
    const ticketRow = view.container.querySelector('tr[data-ticket-id="t-span-1"]')!;
    expect(ticketRow).toBeTruthy();
    expect(ticketRow.querySelector('.ticket-act-btn.edit')).toBeNull();
    expect(ticketRow.querySelector('.ticket-act-btn.del')).toBeNull();
    const viewBtn = ticketRow.querySelector('.ticket-act-btn.view') as HTMLButtonElement;
    expect(viewBtn).toBeTruthy();

    fireEvent.click(viewBtn);
    expect(openModal).toHaveBeenCalledWith({
      type: 'edit_ticket',
      data: expect.objectContaining({
        id: 't-span-1',
        periodId: 'period-nov',
        readOnly: true
      })
    });
  });
});
