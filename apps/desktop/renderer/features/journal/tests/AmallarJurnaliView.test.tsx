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
});
