import { describe, expect, it, vi, afterEach } from 'vitest';

const { isPayoutPath, SyncClient } = require('../syncClient.cjs');

describe('payout request boundary', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('allows only the payout list and mark paths', () => {
    for (const ok of ['/api/payouts/list?periodId=period_1765', '/api/payouts/mark', '/api/payouts/list?periodId=a%20b']) {
      expect(isPayoutPath(ok), ok).toBe(true);
    }
    for (const bad of ['/api/payouts/', '/api/payouts/other', '/api/payouts/../sync/operations', '/api/warehouse/catalog',
      'https://evil.test/api/payouts/mark', '//evil.test/api/payouts/mark', '/api/payouts/mark#x', 42, null]) {
      expect(isPayoutPath(bad), String(bad)).toBe(false);
    }
  });

  it('refuses other paths before any network call and keeps server error codes', async () => {
    const fetch = vi.fn(async () => ({ ok: false, status: 404, json: async () => ({ success: false,
      error: { code: 'PERIOD_NOT_FOUND', message: 'PERIOD_NOT_FOUND' } }) }));
    vi.stubGlobal('fetch', fetch);
    const client = new SyncClient({ token: 't', baseUrl: 'https://sync.example.test' });
    await expect(client.payoutRequest('POST', '/api/sync/operations', {})).rejects.toMatchObject({ code: 'INVALID_PAYOUT_REQUEST' });
    await expect(client.payoutRequest('DELETE', '/api/payouts/mark')).rejects.toMatchObject({ code: 'INVALID_PAYOUT_REQUEST' });
    expect(fetch).not.toHaveBeenCalled();
    await expect(client.payoutRequest('POST', '/api/payouts/mark', { periodId: 'p' }))
      .rejects.toMatchObject({ code: 'PERIOD_NOT_FOUND', statusCode: 404 });
    expect((fetch.mock.calls[0] as any)[0]).toBe('https://sync.example.test/api/payouts/mark');
  });
});
