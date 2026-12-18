/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AccessoriesView } from '../AccessoriesView';
import { useWorkbookStore } from '../../../store/workbookStore';

const ITEM_1 = {
  itemId: '11111111-1111-4111-8111-111111111111',
  name: 'Tugma 18mm',
  category: 'Tugma',
  unit: 'dona',
  color: 'Qora',
  currentQty: 500,
  minQty: 100,
  isLowStock: false,
  isActive: true,
  createdAt: '2026-12-18T08:00:00Z',
  updatedAt: '2026-12-18T08:00:00Z'
};

describe('Desktop AccessoriesView', () => {
  const request = vi.fn();
  let items = [ITEM_1];
  let movements: any[] = [];
  let accessUsers: any[] = [];

  beforeEach(() => {
    items = [{ ...ITEM_1 }];
    movements = [];
    accessUsers = [];
    useWorkbookStore.setState({ licenseStatus: { companyId: 'comp-1' } as any });

    request.mockReset();
    request.mockImplementation(async ({ method, path, body }: any) => {
      if (method === 'GET' && path === '/api/accessories/catalog') {
        return {
          success: true,
          data: {
            success: true,
            items,
            categories: ['Tugma'],
            models: [{ modelId: 'm-1', name: 'Futbolka' }],
            summary: { totalItems: items.length, activeItems: items.length, lowStockCount: 0 }
          }
        };
      }
      if (method === 'GET' && path.startsWith('/api/accessories/movements')) {
        return { success: true, data: { success: true, movements } };
      }
      if (method === 'POST' && path === '/api/accessories/movements') {
        items = [{ ...items[0], currentQty: items[0].currentQty - Number(body.qty) }];
        const mov = {
          movementId: 'mov-1',
          opId: body.opId,
          itemId: body.itemId,
          itemName: 'Tugma 18mm',
          itemColor: 'Qora',
          unit: 'dona',
          kind: body.kind,
          qtyDelta: -Number(body.qty),
          qty: Number(body.qty),
          qtyAfter: items[0].currentQty,
          movementDate: body.movementDate,
          modelId: body.modelId,
          modelName: 'Futbolka',
          note: body.note,
          isVoided: false,
          actorType: 'DEVICE',
          actorId: 'pc-1',
          createdAt: '2026-12-18T09:00:00Z'
        };
        movements = [mov, ...movements];
        return { success: true, data: { success: true, replay: false, item: items[0], movement: mov } };
      }
      if (method === 'GET' && path.startsWith('/api/accessories/stats')) {
        return {
          success: true,
          data: {
            success: true,
            range: { fromDate: '2026-11-19', toDate: '2026-12-18' },
            summary: { totalItems: 1, activeItems: 1, lowStockCount: 0, inMovements: 0, outMovements: 1 },
            byUnit: [{ unit: 'dona', inQty: 0, outQty: 120, currentQty: 380 }],
            byItem: [{ ...items[0], inQty: 0, outQty: 120, adjustQty: 0, movementCount: 1 }],
            byModel: [{ modelId: 'm-1', modelName: 'Futbolka', itemId: ITEM_1.itemId, itemName: 'Tugma 18mm', unit: 'dona', outQty: 120, movementCount: 1 }],
            byDay: [],
            lowStockItems: []
          }
        };
      }
      if (method === 'GET' && path === '/api/accessories/access') {
        return { success: true, data: { success: true, users: accessUsers } };
      }
      if (method === 'POST' && path === '/api/accessories/access') {
        const user = { companyId: 'comp-1', telegramId: body.telegramId, label: body.label, isActive: true, assignedAt: '2026-12-18T09:00:00Z' };
        accessUsers = [user];
        return { success: true, data: { success: true, user } };
      }
      throw new Error(`unexpected ${method} ${path}`);
    });

    (window as any).electronAPI = { AccessoriesRequest: request };
  });

  afterEach(() => { cleanup(); });

  it('records outflow movement and manages Telegram access IDs', async () => {
    render(<AccessoriesView />);
    await screen.findByText('Tugma 18mm');

    // Quick outflow from stock table
    fireEvent.click(screen.getByRole('button', { name: '- Chiqim' }));
    const qtyInput = await screen.findByPlaceholderText('Masalan: 250');
    fireEvent.change(qtyInput, { target: { value: '120' } });
    fireEvent.click(screen.getByRole('button', { name: 'Saqlash' }));

    await screen.findByText('Ishlatilgan chiqim saqlandi.');
    expect(request).toHaveBeenCalledWith(expect.objectContaining({
      method: 'POST',
      path: '/api/accessories/movements',
      body: expect.objectContaining({ kind: 'OUT', qty: '120' })
    }));

    // Switch to Telegram access tab and bind a Telegram ID
    fireEvent.click(screen.getByRole('tab', { name: 'Telegram dostup' }));
    await screen.findByText(/Admin botda Aksesuarlar dostupi/);
    fireEvent.change(screen.getByPlaceholderText('Masalan: 123456789'), { target: { value: '777888999' } });
    fireEvent.change(screen.getByPlaceholderText('Masalan: Ali (Omborchi)'), { target: { value: 'Ali' } });
    fireEvent.click(screen.getByRole('button', { name: 'Dostup berish' }));

    await waitFor(() => expect(screen.getByText('777888999')).toBeTruthy());
  });
});
