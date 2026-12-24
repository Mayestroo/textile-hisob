import { describe, expect, it, vi } from 'vitest';

const Fastify = require('fastify');
const { registerActivationRoutes } = require('../activationRoutes.cjs');

describe('admin bot activation revoke endpoints', () => {
  it('requires service token and superadmin Telegram ID, lists approved devices, and revokes uniquely matched HWID prefix', async () => {
    const queries: Array<[string, unknown[]]> = [];
    const client = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        queries.push([sql, params]);
        if (sql.includes('FROM activation_requests') && sql.includes('FOR UPDATE')) {
          return {
            rows: params[0] === '1F53-%'
              ? [{ request_id: '95ef272f-3a57-48a7-b8c3-3570f3295a97', machine_id: '1F53-D9B6-9EA5-D0B8', company_id: 'comp_novda', company_name: 'Novda', role: 'type' }]
              : params[0] === 'ABCD-%'
                ? [{ machine_id: 'ABCD-1111' }, { machine_id: 'ABCD-2222' }]
                : []
          };
        }
        if (sql.includes('UPDATE activation_requests')) {
          return {
            rows: [{
              request_id: '95ef272f-3a57-48a7-b8c3-3570f3295a97',
              machine_id: '1F53-D9B6-9EA5-D0B8',
              company_id: 'comp_novda',
              company_name: 'Novda',
              role: 'type',
              status: 'REVOKED',
              revoked_at: '2026-12-24T06:45:00.000Z'
            }]
          };
        }
        return { rows: [] };
      }),
      release: vi.fn()
    };
    const pool = {
      query: vi.fn(async () => ({
        rows: [{
          request_id: '95ef272f-3a57-48a7-b8c3-3570f3295a97',
          machine_id: '1F53-D9B6-9EA5-D0B8',
          company_id: 'comp_novda',
          company_name: 'Novda',
          role: 'type',
          approved_at: '2026-12-02T03:35:42.000Z'
        }]
      })),
      connect: vi.fn(async () => client)
    };

    const app = Fastify();
    registerActivationRoutes(app, {
      pool,
      adminApiToken: 'secret-admin-token',
      allowedAdminIds: new Set(['1526974123'])
    });

    try {
      expect((await app.inject({ method: 'GET', url: '/api/admin/activation/devices/approved?adminTelegramId=1526974123' })).statusCode).toBe(401);

      const headers = { 'x-novda-admin-token': 'secret-admin-token' };
      expect((await app.inject({
        method: 'GET',
        url: '/api/admin/activation/devices/approved?adminTelegramId=274466315',
        headers
      })).statusCode).toBe(403);

      const listRes = await app.inject({
        method: 'GET',
        url: '/api/admin/activation/devices/approved?adminTelegramId=1526974123',
        headers
      });
      expect(listRes.statusCode).toBe(200);
      expect(listRes.json().devices).toHaveLength(1);
      expect(listRes.json().devices[0].machineId).toBe('1F53-D9B6-9EA5-D0B8');

      const badTarget = await app.inject({
        method: 'POST',
        url: '/api/admin/activation/devices/revoke',
        headers,
        payload: { adminTelegramId: '1526974123', target: 'x' }
      });
      expect(badTarget.statusCode).toBe(400);
      expect(badTarget.json().error.code).toBe('INVALID_DEVICE_TARGET');

      const ambiguous = await app.inject({
        method: 'POST',
        url: '/api/admin/activation/devices/revoke',
        headers,
        payload: { adminTelegramId: '1526974123', target: 'ABCD-' }
      });
      expect(ambiguous.statusCode).toBe(409);
      expect(ambiguous.json().error.code).toBe('AMBIGUOUS_DEVICE_TARGET');
      expect(ambiguous.json().error.matches).toEqual(['ABCD-1111', 'ABCD-2222']);

      const revokeRes = await app.inject({
        method: 'POST',
        url: '/api/admin/activation/devices/revoke',
        headers,
        payload: { adminTelegramId: '1526974123', target: '1F53-' }
      });
      expect(revokeRes.statusCode).toBe(200);
      expect(revokeRes.json().revoked).toMatchObject({
        machineId: '1F53-D9B6-9EA5-D0B8',
        companyId: 'comp_novda',
        role: 'type',
        status: 'REVOKED'
      });
      expect(queries.some(([sql]) => sql.includes('UPDATE server_devices'))).toBe(true);
      expect(queries.some(([sql]) => sql.includes("VALUES ($1, 'REVOKED'"))).toBe(true);
    } finally {
      await app.close();
    }
  });
});
