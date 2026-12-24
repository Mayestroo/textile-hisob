import crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

const { buildSignedActivation, parseArgs, submitApproval } = require('../approve_activation.cjs');
const { ACTIVATION_FIELDS, verifySignedActivation } = require('../../../apps/server/modules/activation/licenseActivation.cjs');

describe('approve_activation CLI helper', () => {
  it('builds a canonical Ed25519 activation payload verified by the pinned verifier interface', () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const signed = buildSignedActivation({
      companyId: 'comp_novda',
      companyName: 'comp_novda',
      machineId: '1f53-d9b6-9ea5-d0b8',
      role: 'TYPE',
      requireTicketValidation: true,
      privateKey,
      pinnedPublicKey: pubPem
    });

    expect(Object.keys(signed.payload)).toEqual([...ACTIVATION_FIELDS]);
    expect(signed.payload.machineId).toBe('1F53-D9B6-9EA5-D0B8');
    expect(signed.payload.role).toBe('type');
    expect(verifySignedActivation(signed, {
      companyId: 'comp_novda',
      companyName: 'comp_novda',
      machineId: '1F53-D9B6-9EA5-D0B8',
      role: 'type',
      requireTicketValidation: true,
      status: 'active'
    }, pubPem)).toBe(true);
  });

  it('parses CLI flags and posts signed approval payload with x-novda-admin-token', async () => {
    const parsed = parseArgs(['--request-id', 'req-1', '--sign-only', '--company-id=comp_novda']);
    expect(parsed).toEqual({ 'request-id': 'req-1', 'sign-only': 'true', 'company-id': 'comp_novda' });

    const fetchMock = vi.fn(async (_url: string, init: any) => {
      expect(init.headers['x-novda-admin-token']).toBe('tok-1');
      return new Response(JSON.stringify({ success: true, request: { request_id: 'req-1', status: 'APPROVED' } }), { status: 200 });
    });
    const origFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as any;
    try {
      const res = await submitApproval({
        apiBaseUrl: 'https://sync.novdatextile.uz',
        adminApiToken: 'tok-1',
        requestId: 'req-1',
        adminTelegramId: '1526974123',
        companyId: 'comp_novda',
        role: 'type',
        signedActivation: { payload: {}, signature: 'sig' }
      });
      expect(res.status).toBe('APPROVED');
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
