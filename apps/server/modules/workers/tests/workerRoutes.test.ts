import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const crypto = require('node:crypto');
const Fastify = require('fastify');
const { registerWorkerRoutes } = require('../workerRoutes.cjs');

function signTelegramInitData(botToken: string, telegramId: string, authDate: number) {
  const userJson = JSON.stringify({ id: Number(telegramId), first_name: 'Worker' });
  const pairs: [string, string][] = [['auth_date', String(authDate)], ['user', userJson]];
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken, 'utf8').digest();
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString, 'utf8').digest('hex');
  return new URLSearchParams([...pairs, ['hash', hash]]).toString();
}

it('serves the packaged worker Telegram WebApp from the repository-root asset path', async () => {
  const app = Fastify();
  registerWorkerRoutes(app, {
    pool: { query: async () => ({ rows: [] }) },
    workerApiToken: 'test-worker-token',
    workerAuthHmacSecret: 'test-worker-auth-secret'
  });

  try {
    const response = await app.inject({ method: 'GET', url: '/worker-app' });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
    expect(response.body).toContain('Telegram WebApp SDK');
    expect(response.body).toContain('/worker-app-assets/worker.js');
    expect(response.body).toContain('/worker-app-assets/worker.css');
    const script = await app.inject({ method: 'GET', url: '/worker-app-assets/worker.js' });
    const style = await app.inject({ method: 'GET', url: '/worker-app-assets/worker.css' });
    expect(script.statusCode).toBe(200);
    expect(script.headers['content-type']).toContain('javascript');
    expect(script.body).toContain('/api/worker/profile');
    expect(style.statusCode).toBe(200);
    expect(style.headers['content-type']).toContain('text/css');
    expect((await app.inject({ method: 'GET', url: '/worker-app-assets/private.txt' })).statusCode).toBe(404);
    for (const name of ['IBMPlexSans[wdth,wght].ttf', 'Onest[wght].ttf']) {
      const font = await app.inject({ method: 'GET', url: `/worker-app-font/${encodeURIComponent(name)}` });
      expect(font.statusCode).toBe(200);
      expect(font.headers['content-type']).toContain('font/ttf');
      expect(font.rawPayload).toEqual(readFileSync(join(__dirname, '..', '../../../../packages/assets/fonts', name)));
    }
    expect((await app.inject({ method: 'GET', url: '/worker-app-font/private.txt' })).statusCode).toBe(404);
  } finally {
    await app.close();
  }
});

it('authenticates the bound worker and validates explicit closed period on the profile route', async () => {
  const calls: unknown[][] = [];
  const client = { query: async (sql: string, params: unknown[]) => {
    calls.push([sql, params]);
    if (sql.includes('FROM worker_telegram_bindings b')) return { rows: [{ worker_id: 7, company_id: 'tenant', worker_name: 'W', status: 'ACTIVE', staj: 0 }] };
    if (sql.includes('FROM periods')) return { rows: params[1] === 'P' ? [{ id: 'P', name: 'Closed', start_date: '2026-09-01', is_closed: true }] : [] };
    return { rows: [] };
  }, release() {} };
  const app = Fastify();
  registerWorkerRoutes(app, { pool: { connect: async () => client, query: client.query }, workerApiToken: 'fixture-token', workerAuthHmacSecret: 'fixture-hmac' });
  try {
    const url = '/api/worker/profile?companyId=tenant&workerId=7&telegramId=123&periodId=P';
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
    const headers = { 'x-novda-worker-token': 'fixture-token' };
    const result = await app.inject({ method: 'GET', url, headers });
    expect(result.statusCode).toBe(200);
    expect(result.json().profile).toMatchObject({ worker_id: 7, periodId: 'P', period: { isClosed: true }, gross: 0 });
    expect(calls.filter(([sql]) => String(sql).includes('FROM periods')).at(-1)?.[1]).toEqual(['tenant', 'P']);
    const invalid = await app.inject({ method: 'GET', url: `${url}&periodId=`, headers });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('INVALID_PERIOD_ID');
    const other = await app.inject({ method: 'GET', url: url.replace('periodId=P', 'periodId=other'), headers });
    expect(other.statusCode).toBe(404);
    expect(other.json().error.code).toBe('PERIOD_NOT_FOUND');
  } finally { await app.close(); }
});

it('requires an explicit company scope for worker enrollment checks', async () => {
  const app = Fastify();
  registerWorkerRoutes(app, {
    pool: { query: async () => ({ rows: [] }) },
    workerApiToken: 'fixture-token',
    workerAuthHmacSecret: 'fixture-hmac'
  });
  try {
    const missing = await app.inject({ method: 'GET', url: '/api/worker/enrollment-check?workerId=7' });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.code).toBe('COMPANY_ID_REQUIRED');
  } finally {
    await app.close();
  }
});

it('authenticates and returns party/patta/size/color details for a clicked operation', async () => {
  const client = {
    query: async (sql: string) => {
      if (sql.includes('FROM worker_telegram_bindings b')) return { rows: [{ worker_id: 7, company_id: 'tenant', worker_name: 'W', status: 'ACTIVE', staj: 0 }] };
      if (sql.includes('FROM periods')) return { rows: [{ id: 'P', name: 'Open', is_closed: 0 }] };
      if (sql.includes('FROM ticket_entries e')) {
        return {
          rows: [{
            ticket_id: 't-77',
            model_id: 'lasina',
            model_name: 'КИК-QAXVA',
            party_number: '52',
            patta_number: 8,
            size: 'XL',
            color: 'QAXVA',
            konveyer: '',
            ticket_qty: '24',
            submitted_at: '2026-12-04T09:00:00Z',
            qty: '24'
          }]
        };
      }
      return { rows: [] };
    },
    release() {}
  };
  const app = Fastify();
  registerWorkerRoutes(app, { pool: { connect: async () => client, query: client.query }, workerApiToken: 'fixture-token', workerAuthHmacSecret: 'fixture-hmac' });
  try {
    const base = '/api/worker/operation-details?companyId=tenant&workerId=7&telegramId=123&modelId=lasina&opName=Rashma&periodId=P';
    expect((await app.inject({ method: 'GET', url: base })).statusCode).toBe(401);
    const headers = { 'x-novda-worker-token': 'fixture-token' };
    const ok = await app.inject({ method: 'GET', url: base, headers });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({
      success: true,
      workerId: 7,
      periodId: 'P',
      modelId: 'lasina',
      opName: 'Rashma',
      totalQty: 24,
      items: [{ partyNumber: '52', pattaNumber: 8, size: 'XL', color: 'QAXVA', qty: 24 }]
    });
    const bad = await app.inject({
      method: 'GET',
      url: '/api/worker/operation-details?companyId=tenant&workerId=7&telegramId=123&modelId=&opName=Rashma',
      headers
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('INVALID_MODEL_ID');
  } finally {
    await app.close();
  }
});

it('authenticates via valid Telegram WebApp initData when the URL authToken has expired, rejecting tampered or cross-user initData', async () => {
  const client = {
    query: async (sql: string) => {
      if (sql.includes('FROM worker_telegram_bindings b')) return { rows: [{ worker_id: 7, company_id: 'tenant', worker_name: 'W', status: 'ACTIVE', staj: 0 }] };
      if (sql.includes('FROM periods')) return { rows: [{ id: 'P', name: 'Open', start_date: '2026-10-01', is_closed: false }] };
      return { rows: [] };
    },
    release() {}
  };
  const botToken = '123456:TEST_BOT_TOKEN';
  const app = Fastify();
  registerWorkerRoutes(app, {
    pool: { connect: async () => client },
    workerApiToken: 'fixture-token',
    workerAuthHmacSecret: 'fixture-hmac',
    workerBotToken: botToken
  });
  try {
    const expiredUrl = '/api/worker/profile?companyId=tenant&workerId=7&telegramId=123&expiresAt=1&authToken=' + 'a'.repeat(64);
    expect((await app.inject({ method: 'GET', url: expiredUrl })).statusCode).toBe(401);

    const now = Math.floor(Date.now() / 1000);
    const validInitData = signTelegramInitData(botToken, '123', now);
    const ok = await app.inject({ method: 'GET', url: expiredUrl, headers: { 'x-telegram-init-data': validInitData } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().profile.worker_id).toBe(7);

    const wrongUserInitData = signTelegramInitData(botToken, '999', now);
    expect((await app.inject({ method: 'GET', url: expiredUrl, headers: { 'x-telegram-init-data': wrongUserInitData } })).statusCode).toBe(401);

    const staleInitData = signTelegramInitData(botToken, '123', now - 25 * 3600);
    expect((await app.inject({ method: 'GET', url: expiredUrl, headers: { 'x-telegram-init-data': staleInitData } })).statusCode).toBe(401);

    const tampered = validInitData.replace(/auth_date=\d+/, 'auth_date=1');
    expect((await app.inject({ method: 'GET', url: expiredUrl, headers: { 'x-telegram-init-data': tampered } })).statusCode).toBe(401);
  } finally {
    await app.close();
  }
});

it('authenticates and serves worker periods, pattalar and statistics routes', async () => {
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM worker_telegram_bindings b')) return { rows: [{ worker_id: 7, company_id: 'tenant', worker_name: 'W', status: 'ACTIVE', staj: 0 }] };
      if (sql.includes('ORDER BY is_closed ASC')) {
        return { rows: [{ id: 'dec', name: '2026 — Dekabr', start_date: '2026-12-01', end_date: null, is_closed: 0 }] };
      }
      if (sql.includes('ORDER BY start_date DESC NULLS LAST, id DESC\n       LIMIT 24')) {
        return { rows: [{ id: 'dec', name: '2026 — Dekabr', start_date: '2026-12-01', end_date: null, is_closed: 0 }] };
      }
      if (sql.includes('FROM periods')) {
        return { rows: [{ id: params[1] || 'dec', name: '2026 — Dekabr', start_date: '2026-12-01', end_date: null, is_closed: 0 }] };
      }
      if (sql.includes('FROM models')) {
        return { rows: [{ id: 'm1', operations: [{ name: 'Rashma', rate: 1000 }] }] };
      }
      if (sql.includes('COUNT(DISTINCT t.id)::INTEGER AS ticket_count') && sql.includes('e.op_name')) {
        return { rows: [{ period_id: 'dec', model_id: 'm1', op_name: 'Rashma', ticket_count: 2 }] };
      }
      if (sql.includes('COUNT(DISTINCT t.id)::INTEGER AS ticket_count')) {
        return { rows: [{ period_id: 'dec', ticket_count: 2 }] };
      }
      if (sql.includes('e.brak')) {
        return { rows: [{
          ticket_id: 't1', model_id: 'm1', model_name: 'Model 1', period_id: 'dec', period_name: '2026 — Dekabr',
          period_is_closed: 0, party_number: '12', patta_number: 5, size: 'L', color: 'Oq', konveyer: '1',
          ticket_qty: '20', status: 'CONFIRMED', is_closed: 0, submitted_at: '2026-12-12T08:00:00Z',
          op_name: 'Rashma', entry_qty: '20', brak: null
        }] };
      }
      if (sql.includes('FROM ticket_entries e')) {
        return { rows: [{ worker_id: 7, period_id: 'dec', model_id: 'm1', model_name: 'Model 1', op_name: 'Rashma', rate: '1000', qty: '20' }] };
      }
      return { rows: [] };
    },
    release() {}
  };
  const app = Fastify();
  registerWorkerRoutes(app, { pool: { connect: async () => client, query: client.query }, workerApiToken: 'fixture-token', workerAuthHmacSecret: 'fixture-hmac' });
  const headers = { 'x-novda-worker-token': 'fixture-token' };
  const qs = 'companyId=tenant&workerId=7&telegramId=123';
  try {
    expect((await app.inject({ method: 'GET', url: `/api/worker/periods?${qs}` })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: `/api/worker/pattalar?${qs}` })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: `/api/worker/statistics?${qs}` })).statusCode).toBe(401);

    const periodsRes = await app.inject({ method: 'GET', url: `/api/worker/periods?${qs}`, headers });
    expect(periodsRes.statusCode).toBe(200);
    expect(periodsRes.json().periods).toHaveLength(1);

    const pattalarRes = await app.inject({ method: 'GET', url: `/api/worker/pattalar?${qs}&periodId=dec`, headers });
    expect(pattalarRes.statusCode).toBe(200);
    expect(pattalarRes.json()).toMatchObject({ success: true, total: 1, summary: { ticketCount: 1, totalMyQty: 20, knownAmount: 20000 } });

    const statsRes = await app.inject({ method: 'GET', url: `/api/worker/statistics?${qs}`, headers });
    expect(statsRes.statusCode).toBe(200);
    expect(statsRes.json()).toMatchObject({
      success: true,
      workerId: 7,
      totals: { monthCount: 1, totalPieces: 20, totalPiecework: 20000, totalTickets: 2 }
    });

    const attRes = await app.inject({ method: 'GET', url: `/api/worker/attendance?${qs}&month=2026-12`, headers });
    expect(attRes.statusCode).toBe(200);
    expect(attRes.json()).toMatchObject({ success: true, workerId: 7, enabled: false });

    const dailyRes = await app.inject({ method: 'GET', url: `/api/worker/daily-summary?${qs}`, headers });
    expect(dailyRes.statusCode).toBe(200);
    expect(dailyRes.json()).toMatchObject({ success: true, workerId: 7, timezone: 'Asia/Tashkent' });

    expect((await app.inject({ method: 'GET', url: '/api/worker/notifications/pending' })).statusCode).toBe(401);
    const pendingRes = await app.inject({ method: 'GET', url: '/api/worker/notifications/pending', headers });
    expect(pendingRes.statusCode).toBe(200);
    expect(pendingRes.json()).toMatchObject({ success: true, notifications: [] });

    const ackRes = await app.inject({ method: 'POST', url: '/api/worker/notifications/ack', headers, payload: { deliveredIds: [], failed: [] } });
    expect(ackRes.statusCode).toBe(200);
    expect(ackRes.json()).toMatchObject({ success: true, deliveredCount: 0, failedCount: 0 });
  } finally {
    await app.close();
  }
});
