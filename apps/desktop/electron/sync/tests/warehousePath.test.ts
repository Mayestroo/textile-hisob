import { describe, expect, it, vi, afterEach } from 'vitest';

const { isWarehousePath, SyncClient } = require('../syncClient.cjs');

describe('warehouse request boundary', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('allows only warehouse API paths with a simple query', () => {
    for (const ok of ['/api/warehouse/catalog', '/api/warehouse/rolls/R-000001/adjust',
      '/api/warehouse/rolls?status=IN_STOCK&modelId=m-1', '/api/warehouse/consumption?from=2026-12-01&to=2026-12-06']) {
      expect(isWarehousePath(ok), ok).toBe(true);
    }
    for (const bad of ['/api/sync/operations', '/api/warehouse/../sync/operations', '/api/warehouse/', 'https://evil.test/api/warehouse/x',
      '/api/warehouse/rolls/R 1', '/api/warehouse/x#y', '//evil.test/api/warehouse/x', '/api/cutting/rolls/R-1/take', 42, null]) {
      expect(isWarehousePath(bad), String(bad)).toBe(false);
    }
  });

  it('refuses other paths before any network call and keeps server error codes', async () => {
    const fetch = vi.fn(async () => ({ ok: false, status: 409, json: async () => ({ success: false,
      error: { code: 'ROLL_NOT_IN_STOCK', message: 'ROLL_NOT_IN_STOCK', details: { status: 'IN_CUTTING' } } }) }));
    vi.stubGlobal('fetch', fetch);
    const client = new SyncClient({ token: 't', baseUrl: 'https://sync.example.test' });
    await expect(client.warehouseRequest('POST', '/api/sync/operations', {})).rejects.toMatchObject({ code: 'INVALID_WAREHOUSE_REQUEST' });
    await expect(client.warehouseRequest('DELETE', '/api/warehouse/catalog')).rejects.toMatchObject({ code: 'INVALID_WAREHOUSE_REQUEST' });
    expect(fetch).not.toHaveBeenCalled();
    await expect(client.warehouseRequest('POST', '/api/warehouse/rolls/R-000001/void', { opId: 'x' }))
      .rejects.toMatchObject({ code: 'ROLL_NOT_IN_STOCK', statusCode: 409, details: { status: 'IN_CUTTING' } });
    expect((fetch.mock.calls[0] as any)[0]).toBe('https://sync.example.test/api/warehouse/rolls/R-000001/void');
  });
});
