/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ReceivingTab } from '../tabs/ReceivingTab';
import type { WarehouseContext } from '../WarehouseView';

const RECEIPT = { receiptId: '11111111-1111-4111-8111-111111111111', receiptDate: '2026-12-06', supplier: 'To‘qimachi', note: null, createdAt: '2026-12-06T08:00:00Z', rollCount: 0, totalKg: 0 };
const ctx: WarehouseContext = {
  companyId: 'comp-1',
  catalog: {
    models: [{ modelId: 'm-futbolka', name: 'Futbolka', rollsInStock: 0, kgInStock: 0 }],
    fabricTypes: [{ fabricTypeId: '22222222-2222-4222-8222-222222222222', name: 'Kulirka' }]
  },
  reloadCatalog: async () => {}
};

function rollFrom(body: any, n: number) {
  return { rollId: `roll-${n}`, code: `R-00000${n}`, receiptId: body.receiptId, fabricTypeId: body.fabricTypeId, fabricTypeName: 'Kulirka',
    modelId: body.modelId, modelName: 'Futbolka', color: body.color, initialKg: Number(body.kg), currentKg: Number(body.kg),
    status: 'IN_STOCK', takenKg: null, takenBy: null, takenAt: null, createdAt: '2026-12-06T08:00:00Z', updatedAt: '2026-12-06T08:00:00Z' };
}

describe('warehouse receiving (weigh and label)', () => {
  const request = vi.fn();
  const printLabel = vi.fn();
  const printHtml = vi.fn();
  let rollPosts: any[];
  let failNextRoll: boolean;

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('novda.warehouse.labelPrinter.v1', JSON.stringify({ deviceName: 'Xprinter XP-365B', autoPrint: true, widthMm: 58, heightMm: 40 }));
    rollPosts = [];
    failNextRoll = false;
    request.mockReset(); printLabel.mockReset(); printHtml.mockReset();
    printLabel.mockResolvedValue({ success: true });
    request.mockImplementation(async ({ method, path, body }: any) => {
      if (method === 'GET' && path === '/api/warehouse/receipts') return { success: true, data: { success: true, receipts: [RECEIPT] } };
      if (method === 'GET' && path.startsWith('/api/warehouse/rolls?receiptId=')) return { success: true, data: { success: true, rolls: [] } };
      if (method === 'POST' && path === '/api/warehouse/rolls') {
        rollPosts.push(body);
        if (failNextRoll) { failNextRoll = false; return { success: false, code: 'NETWORK_ERROR', error: 'offline', transient: true }; }
        return { success: true, data: { success: true, replay: false, roll: rollFrom(body, rollPosts.length) } };
      }
      throw new Error(`unexpected ${method} ${path}`);
    });
    (window as any).electronAPI = { WarehouseRequest: request, printLabel, printHtml, listPrinters: async () => ({ success: true, printers: [] }) };
  });
  afterEach(() => { cleanup(); });

  async function fillForm() {
    render(<ReceivingTab ctx={ctx} />);
    await screen.findByText(/Rulon tortish — kirim 2026-12-06/);
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'm-futbolka' } });
    fireEvent.change(screen.getByLabelText('Rang'), { target: { value: 'Qora' } });
    fireEvent.change(screen.getByLabelText('Mato turi'), { target: { value: ctx.catalog.fabricTypes[0].fabricTypeId } });
  }

  const weigh = (kg: string) => {
    const input = screen.getByLabelText('Og‘irlik (kg)');
    fireEvent.change(input, { target: { value: kg } });
    fireEvent.keyDown(input, { key: 'Enter' });
  };

  it('saves a weighed roll, prints its sticker silently and keeps the selection for the next roll', async () => {
    await fillForm();
    weigh('25,4');
    await screen.findByText('R-000001 saqlandi · 25,40 kg');
    expect(rollPosts[0]).toMatchObject({ receiptId: RECEIPT.receiptId, modelId: 'm-futbolka', color: 'Qora', kg: '25.4' });
    expect(printLabel).toHaveBeenCalledTimes(1);
    const printed = printLabel.mock.calls[0][0];
    expect(printed).toMatchObject({ deviceName: 'Xprinter XP-365B', widthMm: 58, heightMm: 40 });
    expect(printed.html).toContain('R-000001');
    expect((screen.getByLabelText('Og‘irlik (kg)') as HTMLInputElement).value).toBe('');

    weigh('18.25');
    await screen.findByText('R-000002 saqlandi · 18,25 kg');
    expect(rollPosts[1]).toMatchObject({ modelId: 'm-futbolka', color: 'Qora', kg: '18.25' });
    expect(rollPosts[1].opId).not.toBe(rollPosts[0].opId);
  });

  it('retries after a lost connection with the same op id so a roll is never registered twice', async () => {
    await fillForm();
    failNextRoll = true;
    weigh('12');
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toMatch(/hech narsa saqlanmadi/);
    expect(printLabel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Saqlash va stiker' }));
    await screen.findByText(/saqlandi · 12,00 kg/);
    expect(rollPosts).toHaveLength(2);
    expect(rollPosts[1].opId).toBe(rollPosts[0].opId);
  });

  it('refuses a bad weight before calling the server', async () => {
    await fillForm();
    weigh('1.2345');
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/Og‘irlikni to‘g‘ri yozing/));
    expect(rollPosts).toHaveLength(0);
  });

  it('keeps the saved roll and says so when the sticker printer fails', async () => {
    printLabel.mockResolvedValue({ success: false, error: 'Printer offline' });
    await fillForm();
    weigh('9');
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/R-000001 saqlandi, lekin Stiker chiqmadi: Printer offline/));
    expect(screen.getByRole('button', { name: 'Stikerni qayta chiqarish' })).toBeTruthy();
  });
});
