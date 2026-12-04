/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

const period = { id: 'period-now', name: 'Dekabr', startDate: '2026-12-01', isClosed: false };
const freeTicket = (id: string, pattaNumber: number, qty: number) => ({
  id, companyId: 'company-free', modelId: 'model-a', periodId: period.id, partyNumber: '', partyRecordId: null,
  pattaNumber, qty, size: '', color: '', konveyer: '1', status: 'CONFIRMED', isClosed: false,
  submittedAt: '2026-12-03T09:00:00.000Z', entries: []
});
const api = {
  PattaJournalRead: vi.fn(async () => ({
    success: true,
    facts: { parties: [], periods: [period], tickets: [freeTicket('free-1', 901, 12), freeTicket('free-2', 902, 8)] }
  }))
};

vi.mock('../../../store/runtimeMode', () => ({
  getElectronApi: () => api,
  resolveElectronRuntimeMode: vi.fn().mockResolvedValue({ success: true, mode: 'sync' })
}));
vi.mock('../../review/useAllocationReviewCount', () => ({ useAllocationReviewCount: () => 0 }));

import { PattaHisobView } from '../PattaHisobView';
import { useWorkbookStore } from '../../../store/workbookStore';

describe('PattaHisobView free pattas', () => {
  const original = useWorkbookStore.getState();

  beforeEach(() => {
    window.sessionStorage.clear();
    useWorkbookStore.setState({
      currentPeriod: period as any, periods: [period] as any, submittedTickets: [], printedPartyHistory: [],
      licenseStatus: { companyId: 'company-free' } as any
    });
  });

  afterEach(() => {
    cleanup();
    useWorkbookStore.setState(original, true);
  });

  it('groups pattas without a party under a collapsed accordion that opens and closes', async () => {
    const view = render(<PattaHisobView />);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

    const header = screen.getByRole('button', { name: /Erkin pattalar/ });
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(header.textContent).toContain('Partiyasiz');
    expect(header.textContent).toContain('2 / 2');
    expect(header.textContent).toContain('20 dona');
    expect(header.textContent).toContain("To'liq");
    expect(view.container.querySelector('[data-ticket-id]')).toBeNull();

    await act(async () => { fireEvent.click(header); });
    expect(header.getAttribute('aria-expanded')).toBe('true');
    const rows = Array.from(view.container.querySelectorAll('[data-ticket-id]'));
    expect(rows.map((row) => row.getAttribute('data-ticket-id'))).toEqual(['free-1', 'free-2']);
    expect(rows[0].textContent).toContain('Erkin patta № 901');
    expect(rows[0].textContent).toContain('12 dona kiritilgan');

    await act(async () => { fireEvent.click(header); });
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(view.container.querySelector('[data-ticket-id]')).toBeNull();
  });
});
