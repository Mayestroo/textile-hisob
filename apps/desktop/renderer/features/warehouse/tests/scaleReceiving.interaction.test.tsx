/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ReceivingTab } from '../tabs/ReceivingTab';
import type { WarehouseContext } from '../WarehouseView';

const RECEIPT = { receiptId: '11111111-1111-4111-8111-111111111111', receiptDate: '2026-12-06', supplier: null, note: null, createdAt: '2026-12-06T08:00:00Z' };
const TYPE_ID = '22222222-2222-4222-8222-222222222222';
const ctx: WarehouseContext = {
  companyId: 'comp-1',
  catalog: { models: [{ modelId: 'm1', name: 'Futbolka', rollsInStock: 0, kgInStock: 0 }], fabricTypes: [{ fabricTypeId: TYPE_ID, name: 'Kulirka' }] },
  reloadCatalog: async () => {}
};

// A fake serial scale: the test pushes text, the page reads it from port.readable.
function fakeScale() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const readable = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
  const port = {
    readable,
    open: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    getInfo: () => ({ usbVendorId: 0x1a86, usbProductId: 0x7523 })
  };
  const encoder = new TextEncoder();
  return {
    port,
    send: (text: string) => controller.enqueue(encoder.encode(text)),
    serial: { requestPort: vi.fn(async () => port), getPorts: vi.fn(async () => []) }
  };
}

describe('receiving with a connected scale', () => {
  let rollPosts: any[];
  let scale: ReturnType<typeof fakeScale>;

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('novda.warehouse.labelPrinter.v1', JSON.stringify({ deviceName: 'Label', autoPrint: false, widthMm: 58, heightMm: 40 }));
    rollPosts = [];
    scale = fakeScale();
    Object.defineProperty(navigator, 'serial', { value: scale.serial, configurable: true });
    (window as any).electronAPI = {
      listPrinters: async () => ({ success: true, printers: [] }),
      onSerialPortList: () => () => {},
      chooseSerialPort: vi.fn(),
      WarehouseRequest: vi.fn(async ({ method, path, body }: any) => {
        if (path === '/api/warehouse/receipts') return { success: true, data: { receipts: [RECEIPT] } };
        if (path.startsWith('/api/warehouse/rolls?')) return { success: true, data: { rolls: [] } };
        if (method === 'POST' && path === '/api/warehouse/rolls') {
          rollPosts.push(body);
          const n = rollPosts.length;
          return { success: true, data: { replay: false, roll: { rollId: `r${n}`, code: `R-00000${n}`, receiptId: body.receiptId,
            fabricTypeId: TYPE_ID, fabricTypeName: 'Kulirka', modelId: 'm1', modelName: 'Futbolka', color: body.color,
            initialKg: Number(body.kg), currentKg: Number(body.kg), status: 'IN_STOCK', takenKg: null, takenBy: null, takenAt: null,
            createdAt: '2026-12-06T08:00:00Z', updatedAt: '2026-12-06T08:00:00Z' } } };
        }
        throw new Error(`unexpected ${method} ${path}`);
      })
    };
  });
  afterEach(() => { cleanup(); delete (navigator as any).serial; });

  const kgField = () => screen.getByLabelText('Og‘irlik (kg)') as HTMLInputElement;

  it('fills the weight from a stable reading and waits for an empty scale before the next roll', async () => {
    render(<ReceivingTab ctx={ctx} />);
    await screen.findByText(/Rulon tortish — kirim 2026-12-06/);
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'm1' } });
    fireEvent.change(screen.getByLabelText('Rang'), { target: { value: 'Qora' } });
    fireEvent.change(screen.getByLabelText('Mato turi'), { target: { value: TYPE_ID } });

    fireEvent.click(screen.getByRole('button', { name: 'Tarozini ulash' }));
    await screen.findByText('Tarozi ulangan.');
    expect(scale.port.open).toHaveBeenCalledWith({ baudRate: 9600, dataBits: 8, stopBits: 1, parity: 'none' });

    await act(async () => { scale.send('US,GS,+  25.10kg\r\nST,GS,+  25.40kg\r\nST,GS,+  25.40kg\r\n'); });
    await waitFor(() => expect(kgField().value).toBe('25.40'));

    fireEvent.keyDown(kgField(), { key: 'Enter' });
    await screen.findByText('R-000001 saqlandi · 25,40 kg');
    expect(rollPosts[0].kg).toBe('25.40');

    // The same roll is still on the scale: nothing is offered again.
    await act(async () => { scale.send('ST,GS,+  25.40kg\r\nST,GS,+  25.40kg\r\n'); });
    expect(kgField().value).toBe('');
    expect(screen.getByText(/Keyingi rulonni qo‘yishdan oldin tarozini bo‘shating/)).toBeTruthy();

    // Emptied, then the next roll settles.
    await act(async () => { scale.send('ST,GS,+   0.00kg\r\nST,GS,+  18.25kg\r\nST,GS,+  18.25kg\r\n'); });
    await waitFor(() => expect(kgField().value).toBe('18.25'));
  });
});
