/** @vitest-environment jsdom */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { HisobView } from '../HisobView';
import { useWorkbookStore } from '../../../store/workbookStore';

// jsdom has no layout: give the sheet's scroll area a real viewport size.
const VIEWPORT: Record<string, number> = { offsetHeight: 800, clientHeight: 800, offsetWidth: 1200, clientWidth: 1200 };
const originals = new Map<string, PropertyDescriptor | undefined>();

function sheetModel(): any {
  return {
    id: 'm1', name: 'Model 1', hisobSheetName: 'm1-hisob', title: '', party: '', color: '', size: '', pattaOpsOrder: [],
    operations: [{ id: 'o1', name: 'Tikish', rate: 10 }, { id: 'o2', name: 'Bichish', rate: 5 }],
    hisobQuantities: { 3: { Tikish: 4 } }
  };
}

function setWorkers(count: number) {
  useWorkbookStore.setState({
    workers: Array.from({ length: count }, (_, index) => ({ id: index + 1, name: `Ishchi ${index + 1}`, staj: 0, avans: 0, jarima: 0 })) as any,
    payrollValuation: null as any,
    currentPeriod: { id: 'P', name: 'P', startDate: '2026-12-01', isClosed: false } as any,
    licenseStatus: null as any
  });
}

const renderedNumbers = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('tr.hisob-row')).map((row) => Number(row.querySelector('td')!.textContent));

describe('HisobView rows', () => {
  const original = useWorkbookStore.getState();

  beforeAll(() => {
    for (const [prop, size] of Object.entries(VIEWPORT)) {
      originals.set(prop, Object.getOwnPropertyDescriptor(HTMLElement.prototype, prop));
      Object.defineProperty(HTMLElement.prototype, prop, {
        configurable: true,
        get() { return (this as HTMLElement).classList?.contains('hisob-scroll-area') ? size : 0; }
      });
    }
  });

  afterAll(() => {
    for (const [prop, descriptor] of originals) {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, prop, descriptor);
      else delete (HTMLElement.prototype as any)[prop];
    }
  });

  beforeEach(() => window.sessionStorage.clear());

  afterEach(() => {
    cleanup();
    useWorkbookStore.setState(original, true);
  });

  it('renders every row of a small sheet', () => {
    setWorkers(12);
    const view = render(<HisobView model={sheetModel()} />);
    expect(renderedNumbers(view.container)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
  });

  it('renders only the rows in view for a large sheet and follows scrolling', async () => {
    setWorkers(300);
    const view = render(<HisobView model={sheetModel()} />);
    const first = renderedNumbers(view.container);
    expect(first[0]).toBe(1);
    expect(first.length).toBeGreaterThan(15);
    expect(first.length).toBeLessThan(60);
    // The footer still totals the whole sheet.
    expect(view.container.querySelector('tfoot')!.textContent).toContain('Jami · 300');

    const area = view.container.querySelector('.hisob-scroll-area') as HTMLElement;
    await act(async () => { area.scrollTop = 44 * 200; fireEvent.scroll(area); });
    const scrolled = renderedNumbers(view.container);
    expect(scrolled).toContain(201);
    expect(scrolled).not.toContain(1);
    // Spacers keep the scroll height of all rows.
    const spacerHeight = Array.from(view.container.querySelectorAll('tbody tr[aria-hidden="true"]'))
      .reduce((sum, row) => sum + parseFloat((row as HTMLElement).style.height), 0);
    expect(spacerHeight + scrolled.length * 44).toBe(300 * 44);
  });

  it('keeps a row being edited rendered, with its draft, while it is scrolled out of view', async () => {
    setWorkers(300);
    const view = render(<HisobView model={sheetModel()} />);
    const row = () => Array.from(view.container.querySelectorAll('tr.hisob-row')).find((tr) => tr.querySelector('td')!.textContent === '3');
    const input = row()!.querySelector('td.hisob-td-cell input') as HTMLInputElement;
    await act(async () => { fireEvent.focus(input); fireEvent.change(input, { target: { value: '17' } }); });

    const area = view.container.querySelector('.hisob-scroll-area') as HTMLElement;
    await act(async () => { area.scrollTop = 44 * 250; fireEvent.scroll(area); });
    expect(renderedNumbers(view.container)).toContain(251);
    expect(row()).toBeTruthy();
    expect((row()!.querySelector('td.hisob-td-cell input') as HTMLInputElement).value).toBe('17');
  });

  it('shows "Narx yo\'q" placeholder and allows committing 0 when an operation rate is null', async () => {
    const calls: Array<[string, string, number]> = [];
    setWorkers(2);
    useWorkbookStore.setState({
      updateOperationRate: (async (modelId: string, opName: string, rate: number) => {
        calls.push([modelId, opName, rate]);
        return true;
      }) as any
    });
    const model = sheetModel();
    model.operations[0].rate = null;
    const view = render(<HisobView model={model} />);
    const rateInput = view.container.querySelector('input.hisob-rate-pill') as HTMLInputElement;
    expect(rateInput.placeholder).toBe("Narx yo'q");
    await act(async () => {
      fireEvent.change(rateInput, { target: { value: '0' } });
      fireEvent.blur(rateInput);
    });
    expect(calls).toEqual([['m1', 'Tikish', 0]]);
  });
});
