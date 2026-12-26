/** @vitest-environment jsdom */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { AmallarJurnaliView } from '../AmallarJurnaliView';
import { useWorkbookStore } from '../../../store/workbookStore';

// jsdom has no layout: give the journal's scroll area a real viewport size.
const VIEWPORT: Record<string, number> = { offsetHeight: 600, clientHeight: 600, offsetWidth: 1000, clientWidth: 1000 };
const originals = new Map<string, PropertyDescriptor | undefined>();

const party = (index: number) => ({
  id: `p${index}`, modelId: 'm1', modelName: 'Model 1', partyNumber: String(index + 1),
  printedAt: new Date(Date.UTC(2026, 11, 1) + index * 60_000).toISOString()
});

function storeActions(count: number) {
  // No ids: the view must still key them stably.
  localStorage.setItem('hisob:audit-log', JSON.stringify(Array.from({ length: count }, (_, i) => ({
    vaqt: new Date(Date.UTC(2026, 10, 1) + i * 60_000).toISOString(), foydalanuvchi: 'Admin',
    amal: 'Patta tahrirlandi', actionType: 'edit', obyekt: `Patta ${i}`
  }))));
}

const rows = (container: HTMLElement) => Array.from(container.querySelectorAll('tr.amallar-row')) as HTMLTableRowElement[];

describe('AmallarJurnaliView', () => {
  const original = useWorkbookStore.getState();

  beforeAll(() => {
    for (const [prop, size] of Object.entries(VIEWPORT)) {
      originals.set(prop, Object.getOwnPropertyDescriptor(HTMLElement.prototype, prop));
      Object.defineProperty(HTMLElement.prototype, prop, {
        configurable: true,
        get() { return (this as HTMLElement).classList?.contains('amallar-table-scroll') ? size : 0; }
      });
    }
  });

  afterAll(() => {
    for (const [prop, descriptor] of originals) {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, prop, descriptor);
      else delete (HTMLElement.prototype as any)[prop];
    }
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    useWorkbookStore.setState(original, true);
  });

  it('renders every row of a short journal, newest first', () => {
    useWorkbookStore.setState({ printedPartyHistory: [party(0), party(1)] as any, models: [] });
    storeActions(3);
    const view = render(<AmallarJurnaliView />);
    expect(rows(view.container).map((row) => row.cells[3].textContent))
      .toEqual(['Model 1 · Partiya 2', 'Model 1 · Partiya 1', 'Patta 2', 'Patta 1', 'Patta 0']);
  });

  it('renders only the rows in view of a long journal, and the matching rows when filtered', async () => {
    useWorkbookStore.setState({ printedPartyHistory: Array.from({ length: 50 }, (_, i) => party(i)) as any, models: [] });
    storeActions(2000);
    const view = render(<AmallarJurnaliView />);
    const visible = rows(view.container);
    expect(visible.length).toBeGreaterThan(10);
    expect(visible.length).toBeLessThan(80);
    expect(visible[0].cells[3].textContent).toBe('Model 1 · Partiya 50');

    await act(async () => { fireEvent.click(view.container.querySelectorAll('.amallar-pill-btn')[1]); });
    expect(rows(view.container)).toHaveLength(50);

    await act(async () => { fireEvent.change(view.container.querySelector('.amallar-search-input')!, { target: { value: 'partiya 7' } }); });
    expect(rows(view.container).map((row) => row.cells[3].textContent)).toEqual(['Model 1 · Partiya 7']);
  });

  it('keeps stored rows mounted when the workbook changes', async () => {
    useWorkbookStore.setState({ printedPartyHistory: [] as any, models: [] });
    storeActions(5);
    const view = render(<AmallarJurnaliView />);
    const before = rows(view.container);
    await act(async () => { useWorkbookStore.setState({ printedPartyHistory: [party(0)] as any }); });
    const after = rows(view.container);
    expect(after).toHaveLength(6);
    // Same DOM nodes: the rows were not remounted under new keys.
    for (const row of before) expect(after).toContain(row);
  });

  it('shows submitted/voided tickets, finished parties, and closed periods alongside printed parties without duplicates', async () => {
    localStorage.setItem('hisob:audit-log', JSON.stringify([{
      id: 'ticket_submit_t1',
      vaqt: '2026-12-02T10:00:00.000Z',
      foydalanuvchi: 'Kirituvchi',
      amal: 'Patta kiritildi',
      actionType: 'create',
      obyekt: 'Model 1 · Partiya 1 · Patta №5 (100 dona)'
    }]));
    useWorkbookStore.setState({
      models: [{ id: 'm1', name: 'Model 1' }] as any,
      printedPartyHistory: [{
        ...party(0),
        endedAt: '2026-12-04T12:00:00.000Z'
      }] as any,
      submittedTickets: [
        { id: 't1', modelId: 'm1', partyNumber: '1', pattaNumber: 5, qty: 100, status: 'CONFIRMED', submittedAt: '2026-12-02T10:00:00.000Z' },
        { id: 't2', modelId: 'm1', partyNumber: '1', pattaNumber: 6, qty: 40, status: 'VOIDED', submittedAt: '2026-12-03T11:00:00.000Z' }
      ] as any,
      periods: [{ id: 'p-nov', name: 'Noyabr', startDate: '2026-11-01', isClosed: true, closedAt: '2026-11-30T18:00:00.000Z' }] as any
    });

    const view = render(<AmallarJurnaliView />);
    const rendered = rows(view.container).map((row) => ({
      user: row.cells[1].textContent,
      action: row.cells[2].textContent,
      obj: row.cells[3].textContent
    }));

    expect(rendered).toHaveLength(5);
    expect(rendered.map((r) => r.action)).toEqual([
      'Partiya yakunlandi',
      "Kiritilgan patta o'chirildi",
      'Patta kiritildi',
      'Partiya chop etildi',
      'Oy yopildi'
    ]);
    // Stored entry takes precedence over derived ticket_submit_t1
    expect(rendered.find((r) => r.action === 'Patta kiritildi')?.user).toBe('Kirituvchi');

    // Filter by Kiritish pill (index 4)
    await act(async () => { fireEvent.click(view.container.querySelectorAll('.amallar-pill-btn')[4]); });
    expect(rows(view.container)).toHaveLength(1);
    expect(rows(view.container)[0].cells[2].textContent).toBe('Patta kiritildi');
  });

  it("loads past O'chirildi, Tahrirlandi, and Kiritilgan patta o'chirildi actions from SQLite AuditJournalRead", async () => {
    const prevApi = (window as any).electronAPI;
    (window as any).electronAPI = {
      AuditJournalRead: async () => ({
        success: true,
        entries: [
          {
            operationId: 'op-1', commandType: 'DeleteTicket', entityType: 'ticket', entityId: 't-del',
            status: 'CONFIRMED', createdAt: '2026-12-05T10:00:00.000Z',
            payload: { modelId: 'm1', partyNumber: '7', pattaNumber: 21, qty: 50 }
          },
          {
            operationId: 'op-2', commandType: 'UpdateTicket', entityType: 'ticket', entityId: 't-edit',
            status: 'CONFIRMED', createdAt: '2026-12-05T09:00:00.000Z',
            payload: { modelId: 'm1', partyNumber: '7', pattaNumber: 22, qty: 60 }
          },
          {
            operationId: 'op-3', commandType: 'DeactivateWorker', entityType: 'worker', entityId: '9',
            status: 'CONFIRMED', createdAt: '2026-12-05T08:00:00.000Z',
            payload: { workerId: 9, name: 'Aziz' }
          },
          {
            operationId: 'op-4', commandType: 'UpsertWorker', entityType: 'worker', entityId: '3',
            status: 'CONFIRMED', createdAt: '2026-12-05T07:00:00.000Z',
            payload: { workerId: 3, name: 'Vali', balanceAdjustments: [{ type: 'AVANS', amountDelta: 50000 }] }
          },
          {
            operationId: 'op-5', commandType: 'ArchivePartyHistory', entityType: 'party', entityId: 'c1',
            status: 'CONFIRMED', createdAt: '2026-12-05T06:00:00.000Z',
            payload: { partyRecordIds: ['p0'] }
          }
        ]
      })
    };
    try {
      useWorkbookStore.setState({
        licenseStatus: { companyId: 'c1' } as any,
        models: [{ id: 'm1', name: 'Model 1' }] as any,
        printedPartyHistory: [party(0)] as any,
        submittedTickets: [] as any,
        workers: [] as any,
        periods: [] as any
      });
      const view = render(<AmallarJurnaliView />);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

      const rendered = rows(view.container).map((row) => ({
        action: row.cells[2].textContent,
        obj: row.cells[3].textContent
      }));
      expect(rendered.slice(0, 5)).toEqual([
        { action: "Kiritilgan patta o'chirildi", obj: 'Model 1 · Partiya 7 · Patta №21 (50 dona)' },
        { action: 'Tahrirlandi', obj: 'Model 1 · Partiya 7 · Patta №22 (60 dona)' },
        { action: "O'chirildi", obj: 'Ishchi: Aziz' },
        { action: 'Tahrirlandi', obj: 'Ishchi: Vali (AVANS)' },
        { action: "O'chirildi", obj: 'Model 1 · Partiya 1' }
      ]);
    } finally {
      if (prevApi === undefined) delete (window as any).electronAPI;
      else (window as any).electronAPI = prevApi;
    }
  });
});
