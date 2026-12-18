import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHmac, randomUUID } from 'crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import fastify from 'fastify';

const {
  parseMilliQty,
  milliToQty,
  qtyToMilli,
  parseIsoDate,
  requireTelegramId
} = require('../accessoriesRules.cjs');
const { registerAdminDashboardRoutes } = require('../../admin/adminDashboardRoutes.cjs');
const { resolveWebAppAccess, formatWebAppAccess } = require('../../admin/adminAccess.cjs');

const SECRET = 'test-session-secret-with-enough-entropy';
const FULL_ADMIN_ID = '274466315';
const ACC_USER_ID = '555666777';
const NOW = Math.floor(Date.now() / 1000);

function createSession(sub: string) {
  const claims = { exp: NOW + 900, iat: NOW, nonce: '0123456789abcdefghijklmn', sub };
  const encoded = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const signature = createHmac('sha256', SECRET).update(encoded, 'ascii').digest('base64url');
  return `${encoded}.${signature}`;
}

describe('accessories rules', () => {
  it('parses decimal quantities into milli-units without float drift', () => {
    expect(parseMilliQty('25,5')).toBe(25500);
    expect(parseMilliQty(100)).toBe(100000);
    expect(parseMilliQty('0', { allowZero: true })).toBe(0);
    expect(milliToQty(25500)).toBe(25.5);
    expect(qtyToMilli(0.125)).toBe(125);
    expect(() => parseMilliQty('0')).toThrowError(expect.objectContaining({ code: 'INVALID_QTY' }));
    expect(() => parseMilliQty('1.2345')).toThrowError(expect.objectContaining({ code: 'INVALID_QTY' }));
    expect(() => parseMilliQty('-5')).toThrowError(expect.objectContaining({ code: 'INVALID_QTY' }));
  });

  it('validates ISO dates and numeric Telegram IDs', () => {
    expect(parseIsoDate('2026-12-18')).toBe('2026-12-18');
    expect(() => parseIsoDate('2026-02-30')).toThrowError(expect.objectContaining({ code: 'INVALID_DATE' }));
    expect(requireTelegramId(' 123456789 ')).toBe('123456789');
    expect(() => requireTelegramId('abc')).toThrowError(expect.objectContaining({ code: 'INVALID_TELEGRAM_ID' }));
  });
});

describe('accessories access scoping and admin WebApp routes', () => {
  let app: ReturnType<typeof fastify> | undefined;
  let tempDir: string | undefined;

  afterEach(async () => {
    if (app) await app.close();
    app = undefined;
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  });

  function makeRolePool() {
    return {
      query: vi.fn(async (sql: string, params: unknown[]) => {
        const tg = params[0];
        if (sql.includes('FROM activation_company_admins')) {
          return { rows: tg === FULL_ADMIN_ID ? [{ company_id: 'comp_novda' }] : [] };
        }
        if (sql.includes('FROM accessory_access_users')) {
          return { rows: tg === ACC_USER_ID ? [{ company_id: 'comp_novda' }] : [] };
        }
        return { rows: [] };
      })
    };
  }

  it('resolves FULL_ADMIN vs ACCESSORIES_ONLY cleanly without altering FULL_ADMIN payload shape', async () => {
    const pool = makeRolePool();
    const full = await resolveWebAppAccess(pool, FULL_ADMIN_ID);
    expect(full).toEqual({ telegramId: FULL_ADMIN_ID, companyIds: ['comp_novda'], role: 'FULL_ADMIN' });
    expect(formatWebAppAccess(full)).toEqual({ companyIds: ['comp_novda'] });

    const acc = await resolveWebAppAccess(pool, ACC_USER_ID);
    expect(acc).toEqual({ telegramId: ACC_USER_ID, companyIds: ['comp_novda'], role: 'ACCESSORIES_ONLY' });
    expect(formatWebAppAccess(acc)).toEqual({ companyIds: ['comp_novda'], role: 'ACCESSORIES_ONLY' });

    await expect(resolveWebAppAccess(pool, '999999')).rejects.toMatchObject({
      code: 'ADMIN_TELEGRAM_ID_NOT_AUTHORIZED',
      statusCode: 403
    });
  });

  it('allows ACCESSORIES_ONLY users only into Accessories routes and blocks financial/access-admin routes', async () => {
    app = fastify();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'novda-acc-webapp-'));
    fs.writeFileSync(path.join(tempDir, 'index.html'), '<meta name="novda-admin-webapp-version" content="1">');
    const pool = makeRolePool();
    const accessoriesService = {
      getCatalog: vi.fn().mockResolvedValue({ items: [], categories: [], models: [], summary: { totalItems: 0, activeItems: 0, lowStockCount: 0 } }),
      listMovements: vi.fn().mockResolvedValue({ movements: [] }),
      recordMovement: vi.fn().mockResolvedValue({ replay: false, item: {}, movement: {} }),
      getStatistics: vi.fn().mockResolvedValue({ range: {}, summary: {}, byUnit: [], byItem: [], byModel: [], byDay: [], lowStockItems: [] }),
      listAccessUsers: vi.fn().mockResolvedValue({ users: [] }),
      grantAccessUser: vi.fn().mockResolvedValue({ user: { telegramId: '888' } }),
      revokeAccessUser: vi.fn().mockResolvedValue({ revoked: true, telegramId: '888' }),
      getBotSummary: vi.fn().mockResolvedValue({ companyId: 'comp_novda', date: '2026-12-18', summary: {}, byUnit: [], todayMovements: [], lowStockItems: [] })
    };
    const dashboard = {
      overview: vi.fn().mockResolvedValue({ workers: 10 }),
      listCompanies: vi.fn().mockResolvedValue([{ companyId: 'comp_novda', companyName: 'Novda' }]),
      listWorkers: vi.fn().mockResolvedValue({ workers: [] })
    };

    registerAdminDashboardRoutes(app, {
      pool,
      dashboard,
      accessoriesService,
      sessionSecret: SECRET,
      adminApiToken: 'internal-admin-service-token',
      adminBotInternalUrl: 'http://novda-admin-bot:8080',
      adminWebAppPath: tempDir
    });
    await app.ready();

    const accHeaders = { authorization: `Bearer ${createSession(ACC_USER_ID)}` };
    const fullHeaders = { authorization: `Bearer ${createSession(FULL_ADMIN_ID)}` };

    const sessionRes = await app.inject({ method: 'GET', url: '/api/admin/webapp/session', headers: accHeaders });
    expect(sessionRes.statusCode).toBe(200);
    expect(sessionRes.json().access).toEqual({ companyIds: ['comp_novda'], role: 'ACCESSORIES_ONLY' });

    const catRes = await app.inject({ method: 'GET', url: '/api/admin/webapp/accessories/catalog', headers: accHeaders });
    expect(catRes.statusCode).toBe(200);

    const moveRes = await app.inject({
      method: 'POST',
      url: '/api/admin/webapp/companies/comp_novda/accessories/movements',
      headers: accHeaders,
      payload: { opId: randomUUID(), itemId: randomUUID(), kind: 'OUT', qty: '5' }
    });
    expect(moveRes.statusCode).toBe(201);
    expect(accessoriesService.recordMovement).toHaveBeenCalledWith('comp_novda', { telegramId: ACC_USER_ID }, expect.anything());

    // Financial, worker, and access-management routes MUST fail closed (403) for ACCESSORIES_ONLY.
    for (const req of [
      { method: 'GET' as const, url: '/api/admin/webapp/overview' },
      { method: 'GET' as const, url: '/api/admin/webapp/workers' },
      { method: 'GET' as const, url: '/api/admin/webapp/companies/comp_novda/accessories/access' },
      { method: 'POST' as const, url: '/api/admin/webapp/companies/comp_novda/accessories/access', payload: { telegramId: '111' } }
    ]) {
      const denied = await app.inject({ ...req, headers: accHeaders });
      expect(denied.statusCode, `${req.method} ${req.url}`).toBe(403);
    }
    expect(dashboard.overview).not.toHaveBeenCalled();
    expect(accessoriesService.listAccessUsers).not.toHaveBeenCalled();
    expect(accessoriesService.grantAccessUser).not.toHaveBeenCalled();

    // FULL_ADMIN can manage Telegram access users.
    const grantRes = await app.inject({
      method: 'POST',
      url: '/api/admin/webapp/companies/comp_novda/accessories/access',
      headers: fullHeaders,
      payload: { telegramId: '888', label: 'Omborchi' }
    });
    expect(grantRes.statusCode).toBe(200);
    expect(accessoriesService.grantAccessUser).toHaveBeenCalledWith('comp_novda', { telegramId: FULL_ADMIN_ID }, { telegramId: '888', label: 'Omborchi' });

    // Bot internal summary route requires service token.
    const botDenied = await app.inject({ method: 'GET', url: '/internal/admin/accessories-summary?companyId=comp_novda' });
    expect(botDenied.statusCode).toBe(401);
    const botOk = await app.inject({
      method: 'GET',
      url: '/internal/admin/accessories-summary?companyId=comp_novda',
      headers: { 'x-novda-admin-token': 'internal-admin-service-token' }
    });
    expect(botOk.statusCode).toBe(200);
  });
});
