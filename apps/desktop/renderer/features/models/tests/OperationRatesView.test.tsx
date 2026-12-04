/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { OperationRatesView } from '../OperationRatesView';
import { useWorkbookStore } from '../../../store/workbookStore';

const model = (id: string, name: string, operations: Array<[string, number | null]>): any => ({
  id, name, hisobSheetName: `${id}-hisob`, title: '', party: '', color: '', size: '', pattaOpsOrder: [], hisobQuantities: {},
  operations: operations.map(([opName, rate], index) => ({ id: `${id}-${index}`, name: opName, rate, col: 3 + index * 2 }))
});

const rateInput = (name: string) => screen.getByLabelText(`${name} narxi`) as HTMLInputElement;

describe('OperationRatesView', () => {
  const original = useWorkbookStore.getState();
  let addNotification: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    addNotification = vi.fn();
    useWorkbookStore.setState({
      addNotification: addNotification as any,
      models: [
        model('target', 'Maqsad', [['Tikish', 100], ['Bichish', 50], ['Dazmol', 30]]),
        model('source', 'Manba', [['tikish ', 120], ['Dazmol', 35], ['Qadoq', 10]])
      ]
    });
  });

  afterEach(() => {
    cleanup();
    useWorkbookStore.setState(original, true);
  });

  it('fills only the empty rates, reports how many and marks the draft changed', async () => {
    render(<OperationRatesView initialModelId="target" />);
    await act(async () => { fireEvent.change(rateInput('Bichish'), { target: { value: '' } }); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Bekor qilish' })); });
    expect(rateInput('Bichish').value).toBe('50');

    await act(async () => { fireEvent.change(rateInput('Bichish'), { target: { value: '' } }); });
    await act(async () => { fireEvent.change(rateInput('Dazmol'), { target: { value: '' } }); });
    await act(async () => { fireEvent.change(document.querySelector('.rates-bulk-input')!, { target: { value: '55' } }); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: "Qo'llash" })); });

    expect([rateInput('Tikish').value, rateInput('Bichish').value, rateInput('Dazmol').value]).toEqual(['100', '55', '55']);
    expect(addNotification).toHaveBeenLastCalledWith('success', "Qo'llandi", expect.stringContaining("2 ta bo'sh operatsiyaga"));
    expect((screen.getByRole('button', { name: 'Bekor qilish' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('says so when no rate is empty and changes nothing', async () => {
    render(<OperationRatesView initialModelId="target" />);
    await act(async () => { fireEvent.change(document.querySelector('.rates-bulk-input')!, { target: { value: '55' } }); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: "Qo'llash" })); });
    expect(addNotification).toHaveBeenLastCalledWith('info', "Ma'lumot", "Bo'sh narxli operatsiyalar topilmadi.");
    expect((screen.getByRole('button', { name: 'Bekor qilish' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('copies rates of same-named operations from another model and reports the match count', async () => {
    render(<OperationRatesView initialModelId="target" />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Boshqa modeldan nusxalash/ })); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Manba/ })); });

    expect([rateInput('Tikish').value, rateInput('Bichish').value, rateInput('Dazmol').value]).toEqual(['120', '50', '35']);
    expect(addNotification).toHaveBeenLastCalledWith('success', 'Nusxalandi', expect.stringContaining('2 ta mos operatsiya'));
    expect((screen.getByRole('button', { name: 'Bekor qilish' }) as HTMLButtonElement).disabled).toBe(false);
  });

  const setSavedRates = (rates: Array<[string, number]>) => act(async () => {
    useWorkbookStore.setState({ models: useWorkbookStore.getState().models.map((m: any) => m.id === 'target'
      ? model('target', 'Maqsad', rates) : m) });
  });
  const banner = () => document.querySelector('.rates-remote-change');

  it('follows rates changed elsewhere while the draft has no edits', async () => {
    render(<OperationRatesView initialModelId="target" />);
    await setSavedRates([['Tikish', 140], ['Bichish', 50], ['Dazmol', 30]]);
    expect(rateInput('Tikish').value).toBe('140');
    expect(banner()).toBeNull();
    expect((screen.getByRole('button', { name: 'Bekor qilish' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps unsaved edits when rates change elsewhere, flags it, and can load the new rates', async () => {
    render(<OperationRatesView initialModelId="target" />);
    await act(async () => { fireEvent.change(rateInput('Bichish'), { target: { value: '70' } }); });
    await setSavedRates([['Tikish', 140], ['Bichish', 50], ['Dazmol', 30]]);
    expect(rateInput('Bichish').value).toBe('70');
    expect(rateInput('Tikish').value).toBe('100');
    expect(banner()?.textContent).toContain('boshqa joyda o‘zgartirildi');

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Yangi narxlarni yuklash' })); });
    expect([rateInput('Tikish').value, rateInput('Bichish').value]).toEqual(['140', '50']);
    expect(banner()).toBeNull();
  });

  it('asks before saving over rates changed elsewhere', async () => {
    const updateModelOperations = vi.fn(async () => true);
    const confirmAction = vi.fn(async () => false);
    useWorkbookStore.setState({ updateModelOperations: updateModelOperations as any, confirmAction: confirmAction as any });
    render(<OperationRatesView initialModelId="target" />);
    await act(async () => { fireEvent.change(rateInput('Bichish'), { target: { value: '70' } }); });
    await setSavedRates([['Tikish', 140], ['Bichish', 50], ['Dazmol', 30]]);

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Saqlash' })); });
    expect(confirmAction).toHaveBeenCalledTimes(1);
    expect(updateModelOperations).not.toHaveBeenCalled();

    confirmAction.mockResolvedValueOnce(true);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Saqlash' })); });
    expect(updateModelOperations).toHaveBeenCalledWith('target', expect.arrayContaining([expect.objectContaining({ name: 'Bichish', rate: 70 })]));
    expect(banner()).toBeNull();
  });

  it('does not treat its own save coming back from the store as a change elsewhere', async () => {
    const confirmAction = vi.fn(async () => true);
    const updateModelOperations = vi.fn(async (_id: string, operations: any[]) => {
      // The store rewrites ids and columns and trims names, as the real save does.
      await setSavedRates(operations.map((op) => [` ${op.name} `.trim(), op.rate] as [string, number]));
      return true;
    });
    useWorkbookStore.setState({ updateModelOperations: updateModelOperations as any, confirmAction: confirmAction as any });
    render(<OperationRatesView initialModelId="target" />);
    await act(async () => { fireEvent.change(rateInput('Bichish'), { target: { value: '70' } }); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Saqlash' })); });
    expect(updateModelOperations).toHaveBeenCalledTimes(1);
    expect(confirmAction).not.toHaveBeenCalled();
    expect(banner()).toBeNull();
    expect(rateInput('Bichish').value).toBe('70');
    expect((screen.getByRole('button', { name: 'Bekor qilish' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
