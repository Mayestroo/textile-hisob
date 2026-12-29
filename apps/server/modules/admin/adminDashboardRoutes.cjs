'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { createAdminDashboardService } = require('./adminDashboard.cjs');
const { createCompanyProfitService } = require('./companyProfit.cjs');
const { createAdminWebSession, verifyAdminWebSession } = require('./adminWebAuth.cjs');
const { assertCompanyAccess, formatWebAppAccess, resolveAdminAccess, resolveWebAppAccess, scopeCompanyFilters } = require('./adminAccess.cjs');
const { registerAccessoriesAdminRoutes } = require('../accessories/accessoriesRoutes.cjs');
const {
  listActivationCompanies,
  listApprovedActivationDevices,
  listPendingActivationRequests,
  parseAdminTelegramIds,
  rejectActivationRequest,
  revokeApprovedDeviceByAdmin
} = require('../activation/activationRequests.cjs');
const { readSecret, serviceTokenGuard } = require('../activation/activationRoutes.cjs');

const INTERNAL_SESSION_PATH = '/internal/admin/webapp/session';
const INTERNAL_ACTIVATION_APPROVE_PATH = '/internal/admin/activation/approve';
const WEBAPP_VERSION_MARKER = 'novda-admin-webapp-version';
const MAX_INIT_DATA_LENGTH = 8192;
const MAX_SESSION_REQUESTS_PER_MINUTE = 20;

function sendAdminDashboardError(reply, error) {
  const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(error.code)
    ? error.code
    : 'ADMIN_DASHBOARD_UNAVAILABLE';
  const statusCode = Number.isInteger(error?.statusCode) && error.statusCode >= 400 && error.statusCode <= 599
    ? error.statusCode
    : 500;
  return reply.code(statusCode).header('Cache-Control', 'no-store').send({
    success: false,
    error: { code }
  });
}

function createSessionRateLimiter(options = {}) {
  const maxRequests = options.maxRequests || MAX_SESSION_REQUESTS_PER_MINUTE;
  const windowMs = options.windowMs || 60_000;
  const now = options.now || Date.now;
  const entries = new Map();
  return function checkSessionRateLimit(key) {
    const currentTime = now();
    const current = entries.get(key);
    if (!current || current.startedAt + windowMs <= currentTime) {
      entries.set(key, { startedAt: currentTime, count: 1 });
      return true;
    }
    if (current.count >= maxRequests) return false;
    current.count += 1;
    return true;
  };
}

function isInternalAdminBotUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:'
      && parsed.hostname === 'novda-admin-bot'
      && parsed.port === '8080'
      && parsed.pathname === '/'
      && !parsed.username
      && !parsed.password
      && !parsed.search
      && !parsed.hash;
  } catch {
    return false;
  }
}

function isInternalWorkerBotHealthUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' && parsed.hostname === 'novda-worker-bot' && parsed.port === '8081'
      && parsed.pathname === '/health' && !parsed.username && !parsed.password && !parsed.search && !parsed.hash;
  } catch { return false; }
}

function secureHtmlHeaders(reply) {
  return reply
    .type('text/html; charset=utf-8')
    .header('Cache-Control', 'no-store')
    .header('Referrer-Policy', 'no-referrer')
    .header('X-Content-Type-Options', 'nosniff')
     .header('Content-Security-Policy', "default-src 'self'; script-src 'self' https://telegram.org; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self' https://web.telegram.org https://*.telegram.org")
    .header('X-Novda-Admin-WebApp-Version', '1');
}

function registerAdminDashboardRoutes(app, options = {}) {
  const pool = options.pool;
  const env = options.env || process.env;
  const sessionSecret = options.sessionSecret ?? readSecret(env, 'NOVDA_ADMIN_WEBAPP_SESSION_SECRET');
  const adminApiToken = options.adminApiToken ?? readSecret(env, 'NOVDA_ADMIN_API_TOKEN');
  const adminBotInternalUrl = String(options.adminBotInternalUrl ?? env.NOVDA_ADMIN_BOT_INTERNAL_URL ?? '').trim().replace(/\/$/, '');
  const adminBotInternalUrlReady = isInternalAdminBotUrl(adminBotInternalUrl);
  const activationAdminIds = options.allowedAdminIds instanceof Set
    ? options.allowedAdminIds
    : parseAdminTelegramIds(options.adminTelegramIds ?? readSecret(env, 'NOVDA_ADMIN_TELEGRAM_IDS'));
  const workerBotHealthUrl = String(options.workerBotHealthUrl ?? env.NOVDA_WORKER_BOT_HEALTH_URL ?? '').trim();
  const workerBotHealthUrlReady = isInternalWorkerBotHealthUrl(workerBotHealthUrl);
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const adminWebAppPath = options.adminWebAppPath || path.join(__dirname, '..', '..', '..', 'webapps', 'admin');
  const fontPath = path.join(__dirname, '..', '..', '..', '..', 'packages', 'assets', 'fonts');
  const checkSessionRateLimit = options.checkSessionRateLimit || createSessionRateLimiter();

  const dashboard = options.dashboard || createAdminDashboardService({
    pool: options.pool,
    publicKey: options.publicKey
  });
  const profit = options.profit || (pool ? createCompanyProfitService({ pool }) : null);

  function buildSessionGuard(resolver) {
    return async function sessionGuard(request, reply) {
      const authorization = typeof request.headers.authorization === 'string'
        ? request.headers.authorization
        : '';
      const match = /^Bearer ([A-Za-z0-9_.-]{1,4096})$/.exec(authorization);
      if (!match) {
        return reply.code(401).header('Cache-Control', 'no-store').send({
          success: false,
          error: { code: 'ADMIN_SESSION_REQUIRED' }
        });
      }
      try {
        request.adminSession = verifyAdminWebSession(match[1], sessionSecret);
        request.adminAccess = await resolver(pool, request.adminSession.telegramId);
        request.adminSessionToken = match[1];
      } catch (error) {
        return sendAdminDashboardError(reply, error);
      }
    };
  }

  const adminSessionGuard = buildSessionGuard(resolveAdminAccess);
  const webAppSessionGuard = buildSessionGuard(resolveWebAppAccess);

  function formatSessionAccess(access, telegramId) {
    const formatted = formatWebAppAccess(access);
    if (activationAdminIds.has(String(telegramId || '').trim())) {
      return { ...formatted, activationAdmin: true };
    }
    return formatted;
  }

  async function activationAdminGuard(request, reply) {
    await webAppSessionGuard(request, reply);
    if (reply.sent) return reply;
    if (!activationAdminIds.has(String(request.adminSession?.telegramId || ''))) {
      return reply.code(403).header('Cache-Control', 'no-store').send({
        success: false,
        error: { code: 'ADMIN_TELEGRAM_ID_NOT_AUTHORIZED' }
      });
    }
    return undefined;
  }

  function scopedCompany(request, companyId) {
    return assertCompanyAccess(request.adminAccess, companyId);
  }

  app.post('/internal/admin/webapp/authorize', {
    preHandler: serviceTokenGuard('x-novda-admin-token', adminApiToken)
  }, async (request, reply) => {
    try {
      const telegramId = String(request.body?.telegramId || '').trim();
      const access = await resolveWebAppAccess(pool, telegramId);
      const companyId = request.body?.companyId;
      if (companyId !== undefined && companyId !== null && companyId !== '') {
        assertCompanyAccess(access, companyId);
      }
      return reply.header('Cache-Control', 'no-store').send({
        success: true,
        access: formatWebAppAccess(access)
      });
    } catch (error) {
      return sendAdminDashboardError(reply, error);
    }
  });

  app.get('/internal/admin/daily-report', {
    preHandler: serviceTokenGuard('x-novda-admin-token', adminApiToken)
  }, async (request, reply) => {
    try {
      const date = request.query?.date;
      const companyId = request.query?.companyId;
      const result = await dashboard.dailyProductionReport({ date, companyId });
      return reply.header('Cache-Control', 'no-store').send({
        success: true,
        ...result
      });
    } catch (error) {
      return sendAdminDashboardError(reply, error);
    }
  });

  app.post('/internal/admin/webapp/unbind-worker', {
    preHandler: serviceTokenGuard('x-novda-admin-token', adminApiToken)
  }, async (request, reply) => {
    try {
      const binding = await dashboard.unbindWorkerTelegram(request.body?.adminTelegramId, request.body || {});
      return reply.header('Cache-Control', 'no-store').send({ success: true, binding });
    } catch (error) {
      return sendAdminDashboardError(reply, error);
    }
  });

  async function invoke(request, reply, action) {
    try {
      const result = await action();
      return reply.header('Cache-Control', 'no-store').send({ success: true, ...result });
    } catch (error) {
      return sendAdminDashboardError(reply, error);
    }
  }

  app.get('/admin-app', async (_request, reply) => {
    try {
      const html = fs.readFileSync(path.join(adminWebAppPath, 'index.html'), 'utf8');
      if (!html.includes(`name="${WEBAPP_VERSION_MARKER}"`)) {
        return reply.code(503).header('Cache-Control', 'no-store').send({ success: false, error: { code: 'ADMIN_WEBAPP_NOT_READY' } });
      }
      return secureHtmlHeaders(reply).send(html);
    } catch {
      return reply.code(503).header('Cache-Control', 'no-store').send({ success: false, error: { code: 'ADMIN_WEBAPP_NOT_READY' } });
    }
  });

  app.get('/admin-app/:asset', async (request, reply) => {
    const assets = {
      'admin.css': { type: 'text/css; charset=utf-8', file: 'styles/admin.css' },
      'company-admin.css': { type: 'text/css; charset=utf-8', file: 'styles/company-admin.css' },
      'admin.js': { type: 'application/javascript; charset=utf-8', file: 'scripts/admin.js' },
      'financial-intent.js': { type: 'application/javascript; charset=utf-8', file: 'scripts/financial-intent.js' },
      'IBMPlexSans[wdth,wght].ttf': { type: 'font/ttf', file: 'IBMPlexSans[wdth,wght].ttf', binary: true },
      'Onest[wght].ttf': { type: 'font/ttf', file: 'Onest[wght].ttf', binary: true },
      'inter-cyrillic-ext-wght.woff2': { type: 'font/woff2', file: 'inter-cyrillic-ext-wght.woff2', binary: true },
      'inter-cyrillic-wght.woff2': { type: 'font/woff2', file: 'inter-cyrillic-wght.woff2', binary: true },
      'inter-latin-ext-wght.woff2': { type: 'font/woff2', file: 'inter-latin-ext-wght.woff2', binary: true },
      'inter-latin-wght.woff2': { type: 'font/woff2', file: 'inter-latin-wght.woff2', binary: true }
    };
    const asset = assets[request.params.asset];
    if (!asset) return reply.code(404).header('Cache-Control', 'no-store').send({ success: false, error: { code: 'ADMIN_WEBAPP_ASSET_NOT_FOUND' } });
    try {
      const content = fs.readFileSync(path.join(asset.binary ? fontPath : adminWebAppPath, asset.file), asset.binary ? undefined : 'utf8');
      // Fonts never change; code and styles revalidate by ETag so a deploy is picked up on the next open.
      const etag = `"${crypto.createHash('sha256').update(content).digest('base64url').slice(0, 27)}"`;
      reply.header('ETag', etag)
        .header('Cache-Control', asset.binary ? 'public, max-age=2592000, immutable' : 'no-cache');
      if (request.headers['if-none-match'] === etag) return reply.code(304).send();
      return reply.type(asset.type)
        .header('Referrer-Policy', 'no-referrer')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Content-Security-Policy', "default-src 'self'; script-src 'self' https://telegram.org; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self' https://web.telegram.org https://*.telegram.org")
        .send(content);
    } catch {
      return reply.code(503).header('Cache-Control', 'no-store').send({ success: false, error: { code: 'ADMIN_WEBAPP_ASSET_UNAVAILABLE' } });
    }
  });

  app.post('/api/admin/webapp/session', async (request, reply) => {
    const initData = request.body?.initData;
    if (typeof initData !== 'string' || initData.length === 0 || initData.length > MAX_INIT_DATA_LENGTH) {
      return reply.code(400).header('Cache-Control', 'no-store').send({ success: false, error: { code: 'WEBAPP_AUTH_INVALID' } });
    }
    const clientAddress = String(request.ip || 'unknown').slice(0, 128);
    if (!checkSessionRateLimit(clientAddress)) {
      return reply.code(429).header('Cache-Control', 'no-store').send({ success: false, error: { code: 'WEBAPP_AUTH_RATE_LIMITED' } });
    }
    if (!adminApiToken || !adminBotInternalUrlReady || Buffer.byteLength(sessionSecret, 'utf8') < 32 || typeof fetchImpl !== 'function') {
      return reply.code(503).header('Cache-Control', 'no-store').send({ success: false, error: { code: 'ADMIN_WEBAPP_AUTH_UNAVAILABLE' } });
    }
    try {
      const response = await fetchImpl(`${adminBotInternalUrl}${INTERNAL_SESSION_PATH}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-novda-admin-token': adminApiToken
        },
        body: JSON.stringify({ initData })
      });
      let result;
      try { result = await response.json(); } catch { result = null; }
      if (!response.ok || result?.success !== true || !result.session?.token || !result.user) {
        const code = typeof result?.error?.code === 'string' ? result.error.code : 'WEBAPP_AUTH_REJECTED';
        const status = response.status === 403 ? 403 : response.status === 429 ? 429 : response.status >= 500 ? 503 : 401;
        return reply.code(status).header('Cache-Control', 'no-store').send({ success: false, error: { code } });
      }
      const verified = verifyAdminWebSession(result.session.token, sessionSecret);
      if (String(result.user.id || '') !== verified.telegramId || Number(result.session.expiresAt) !== verified.expiresAt) {
        return reply.code(401).header('Cache-Control', 'no-store').send({ success: false, error: { code: 'ADMIN_SESSION_INVALID' } });
      }
      const access = await resolveWebAppAccess(pool, verified.telegramId);
      const safeUser = {
        id: verified.telegramId,
        firstName: String(result.user.first_name || '').slice(0, 128),
        lastName: String(result.user.last_name || '').slice(0, 128),
        username: String(result.user.username || '').slice(0, 64)
      };
      return reply.header('Cache-Control', 'no-store').send({
        success: true,
        session: { token: result.session.token, expiresAt: verified.expiresAt },
        user: safeUser,
        access: formatSessionAccess(access, verified.telegramId)
      });
    } catch (error) {
      if (error?.code === 'ADMIN_TELEGRAM_ID_NOT_AUTHORIZED' || error?.code === 'ADMIN_SESSION_NOT_AUTHORIZED'
        || error?.code === 'ADMIN_SESSION_INVALID' || error?.code === 'ADMIN_SESSION_EXPIRED') {
        return sendAdminDashboardError(reply, error);
      }
      return reply.code(503).header('Cache-Control', 'no-store').send({
        success: false,
        error: { code: 'ADMIN_WEBAPP_AUTH_UNAVAILABLE' }
      });
    }
  });

  app.get('/api/admin/webapp/session', { preHandler: webAppSessionGuard }, async (request, reply) =>
    invoke(request, reply, async () => ({
      session: request.adminSession,
      access: formatSessionAccess(request.adminAccess, request.adminSession.telegramId)
    })));
  // Renews a still-valid session; the guard re-checks admin access, so a revoked admin cannot renew.
  app.post('/api/admin/webapp/session/refresh', { preHandler: webAppSessionGuard }, async (request, reply) =>
    invoke(request, reply, async () => {
      const session = createAdminWebSession(request.adminSession.telegramId, sessionSecret);
      return { session, access: formatSessionAccess(request.adminAccess, request.adminSession.telegramId) };
    }));
  app.get('/api/admin/webapp/overview', { preHandler: adminSessionGuard }, async (request, reply) =>
    invoke(request, reply, async () => ({ overview: await dashboard.overview(scopeCompanyFilters(request.adminAccess, request.query || {})) })));
  app.get('/api/admin/webapp/companies', { preHandler: webAppSessionGuard }, async (request, reply) =>
    invoke(request, reply, async () => {
      const companies = await dashboard.listCompanies();
      return { companies: companies.filter((company) => request.adminAccess.companyIds.includes(company.companyId)) };
    }));
  app.get('/api/admin/webapp/devices', { preHandler: adminSessionGuard }, async (request, reply) =>
    invoke(request, reply, async () => ({ devices: await dashboard.listDevices(scopeCompanyFilters(request.adminAccess, request.query || {})) })));
  app.get('/api/admin/webapp/workers', { preHandler: adminSessionGuard }, async (request, reply) =>
    invoke(request, reply, async () => ({ ...await dashboard.listWorkers(scopeCompanyFilters(request.adminAccess, request.query || {})) })));
  app.get('/api/admin/webapp/companies/:companyId/periods', { preHandler: adminSessionGuard }, async (request, reply) =>
    invoke(request, reply, async () => ({
      periods: await dashboard.listPeriods(request.adminSession.telegramId, scopedCompany(request, request.params.companyId))
    })));
  app.post('/api/admin/webapp/companies/:companyId/periods/:periodId/close', { preHandler: adminSessionGuard }, async (request, reply) =>
    invoke(request, reply, async () => ({ period: await dashboard.closePeriod(request.adminSession.telegramId, {
      ...(request.body || {}), companyId: scopedCompany(request, request.params.companyId), periodId: request.params.periodId
    }) })));
  app.put('/api/admin/webapp/companies/:companyId/models/:modelId/rates', { preHandler: adminSessionGuard }, async (request, reply) =>
    invoke(request, reply, async () => ({ model: await dashboard.updateModelRates(request.adminSession.telegramId, {
      ...(request.body || {}), companyId: scopedCompany(request, request.params.companyId), modelId: request.params.modelId
    }) })));
  app.get('/api/admin/webapp/worker-bot-status', { preHandler: adminSessionGuard }, async (_request, reply) => {
    if (!workerBotHealthUrlReady || typeof fetchImpl !== 'function') {
      return reply.send({ success: true, status: 'unconfigured', checkedAt: new Date().toISOString() });
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);
    try {
      const response = await fetchImpl(workerBotHealthUrl, { method: 'GET', cache: 'no-store', signal: controller.signal });
      let health = null;
      try { health = await response.json(); } catch { }
      const online = response.ok && health?.status === 'ok' && health?.service === 'novda-worker-bot';
      return reply.send({ success: true, status: online ? 'online' : 'offline', checkedAt: new Date().toISOString() });
    } catch {
      return reply.send({ success: true, status: 'offline', checkedAt: new Date().toISOString() });
    } finally { clearTimeout(timeout); }
  });
  app.put('/api/admin/webapp/companies/:companyId/workers/:workerId', { preHandler: adminSessionGuard }, async (request, reply) =>
    invoke(request, reply, async () => ({ worker: await dashboard.updateWorker(request.adminSession.telegramId, {
      ...(request.body || {}), companyId: scopedCompany(request, request.params.companyId), workerId: request.params.workerId
    }) })));
  app.put('/api/admin/webapp/companies/:companyId/workers/:workerId/status', { preHandler: adminSessionGuard }, async (request, reply) =>
    invoke(request, reply, async () => ({ worker: await dashboard.setWorkerStatus(request.adminSession.telegramId, {
      ...(request.body || {}), companyId: scopedCompany(request, request.params.companyId), workerId: request.params.workerId
    }) })));
  app.post('/api/admin/webapp/companies/:companyId/workers/:workerId/unbind', { preHandler: adminSessionGuard }, async (request, reply) =>
    invoke(request, reply, async () => ({ binding: await dashboard.unbindWorkerTelegram(request.adminSession.telegramId, {
      companyId: scopedCompany(request, request.params.companyId), workerId: request.params.workerId,
      telegramId: request.body?.telegramId
    }) })));
  app.get('/api/admin/webapp/payroll', { preHandler: adminSessionGuard }, async (request, reply) =>
    invoke(request, reply, async () => ({ payroll: await dashboard.getPayroll(scopeCompanyFilters(request.adminAccess, request.query || {})) })));
  app.get('/api/admin/webapp/models', { preHandler: adminSessionGuard }, async (request, reply) =>
    invoke(request, reply, async () => dashboard.listModels(scopeCompanyFilters(request.adminAccess, request.query || {}))));
  app.get('/api/admin/webapp/parties', { preHandler: adminSessionGuard }, async (request, reply) =>
    invoke(request, reply, async () => dashboard.listParties(scopeCompanyFilters(request.adminAccess, request.query || {}))));
  app.get('/api/admin/webapp/work-summary', { preHandler: adminSessionGuard }, async (request, reply) =>
    invoke(request, reply, async () => dashboard.workSummary(scopeCompanyFilters(request.adminAccess, request.query || {}))));
  app.get('/api/admin/webapp/tickets', { preHandler: adminSessionGuard }, async (request, reply) =>
    invoke(request, reply, async () => dashboard.listTickets(scopeCompanyFilters(request.adminAccess, request.query || {}))));
  app.get('/api/admin/webapp/daily-report', { preHandler: adminSessionGuard }, async (request, reply) =>
    invoke(request, reply, async () => {
      const filters = scopeCompanyFilters(request.adminAccess, request.query || {});
      const date = request.query?.date;
      return dashboard.dailyProductionReport({ ...filters, date });
    }));
  app.get('/api/admin/webapp/balances', { preHandler: adminSessionGuard }, async (request, reply) =>
    invoke(request, reply, async () => dashboard.getBalances(scopeCompanyFilters(request.adminAccess, request.query || {}))));

  // Net profit ("Sof foyda"): order prices, expenses and the period summary.
  function profitService() {
    if (!profit) throw Object.assign(new Error('ADMIN_PROFIT_UNAVAILABLE'), { code: 'ADMIN_PROFIT_UNAVAILABLE', statusCode: 503 });
    return profit;
  }
  app.get('/api/admin/webapp/profit', { preHandler: adminSessionGuard }, async (request, reply) =>
    invoke(request, reply, async () => profitService().profitSummary(scopeCompanyFilters(request.adminAccess, request.query || {}))));
  app.get('/api/admin/webapp/order-prices', { preHandler: adminSessionGuard }, async (request, reply) =>
    invoke(request, reply, async () => profitService().listOrderPrices(scopeCompanyFilters(request.adminAccess, request.query || {}))));
  app.put('/api/admin/webapp/companies/:companyId/models/:modelId/order-price', { preHandler: adminSessionGuard }, async (request, reply) =>
    invoke(request, reply, async () => profitService().setModelOrderPrice(request.adminSession.telegramId, {
      companyId: scopedCompany(request, request.params.companyId), modelId: request.params.modelId, price: request.body?.price
    })));
  app.put('/api/admin/webapp/companies/:companyId/parties/:partyRecordId/order-price', { preHandler: adminSessionGuard }, async (request, reply) =>
    invoke(request, reply, async () => profitService().setPartyOrderPrice(request.adminSession.telegramId, {
      companyId: scopedCompany(request, request.params.companyId), partyRecordId: request.params.partyRecordId, price: request.body?.price
    })));
  app.post('/api/admin/webapp/companies/:companyId/expenses', { preHandler: adminSessionGuard }, async (request, reply) =>
    invoke(request, reply, async () => profitService().addExpense(request.adminSession.telegramId, {
      ...(request.body || {}), companyId: scopedCompany(request, request.params.companyId)
    })));
  app.delete('/api/admin/webapp/companies/:companyId/expenses/:expenseId', { preHandler: adminSessionGuard }, async (request, reply) =>
    invoke(request, reply, async () => profitService().voidExpense(request.adminSession.telegramId, {
      companyId: scopedCompany(request, request.params.companyId), expenseId: request.params.expenseId
    })));

  registerAccessoriesAdminRoutes(app, {
    pool,
    adminSessionGuard,
    webAppSessionGuard,
    serviceTokenGuard,
    adminApiToken,
    accessoriesService: options.accessoriesService
  });

  // Superadmin-only device activation management (Ed25519 signing stays isolated in novda-admin-bot).
  app.get('/api/admin/webapp/device-activations', { preHandler: activationAdminGuard }, async (request, reply) =>
    invoke(request, reply, async () => {
      const [pendingRows, approvedRows, companyRows] = await Promise.all([
        listPendingActivationRequests(pool),
        listApprovedActivationDevices(pool, { adminTelegramId: request.adminSession.telegramId }, activationAdminIds),
        listActivationCompanies(pool)
      ]);
      return {
        pending: pendingRows.map((row) => ({
          requestId: row.request_id,
          machineId: row.machine_id,
          clientContext: row.client_context || null,
          requestedAt: row.requested_at
        })),
        approved: approvedRows,
        companies: companyRows.map((row) => ({
          companyId: row.company_id,
          companyName: row.company_name,
          allowedRoles: Array.isArray(row.allowed_roles) ? row.allowed_roles : ['admin', 'type', 'print'],
          requireTicketValidation: Boolean(row.require_ticket_validation)
        }))
      };
    }));

  app.post('/api/admin/webapp/device-activations/:requestId/approve', { preHandler: activationAdminGuard }, async (request, reply) => {
    if (!adminApiToken || !adminBotInternalUrlReady || typeof fetchImpl !== 'function') {
      return reply.code(503).header('Cache-Control', 'no-store').send({
        success: false,
        error: { code: 'ADMIN_BOT_INTERNAL_UNAVAILABLE' }
      });
    }
    try {
      const response = await fetchImpl(`${adminBotInternalUrl}${INTERNAL_ACTIVATION_APPROVE_PATH}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-novda-admin-token': adminApiToken
        },
        body: JSON.stringify({
          adminTelegramId: request.adminSession.telegramId,
          requestId: request.params.requestId,
          companyId: request.body?.companyId,
          role: request.body?.role
        })
      });
      let result;
      try { result = await response.json(); } catch { result = null; }
      if (!response.ok || result?.success !== true) {
        const code = typeof result?.error?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(result.error.code)
          ? result.error.code
          : 'ACTIVATION_APPROVAL_FAILED';
        const status = response.status >= 400 && response.status <= 599 ? response.status : 502;
        return reply.code(status).header('Cache-Control', 'no-store').send({
          success: false,
          error: { code }
        });
      }
      return reply.header('Cache-Control', 'no-store').send({
        success: true,
        request: result.request || null
      });
    } catch {
      return reply.code(503).header('Cache-Control', 'no-store').send({
        success: false,
        error: { code: 'ADMIN_BOT_INTERNAL_UNAVAILABLE' }
      });
    }
  });

  app.post('/api/admin/webapp/device-activations/:requestId/reject', { preHandler: activationAdminGuard }, async (request, reply) =>
    invoke(request, reply, async () => ({
      request: await rejectActivationRequest(pool, request.params.requestId, {
        adminTelegramId: request.adminSession.telegramId,
        reason: request.body?.reason
      }, activationAdminIds)
    })));

  app.post('/api/admin/webapp/device-activations/:requestId/revoke', { preHandler: activationAdminGuard }, async (request, reply) =>
    invoke(request, reply, async () => ({
      revoked: await revokeApprovedDeviceByAdmin(pool, {
        adminTelegramId: request.adminSession.telegramId,
        target: request.body?.target || request.params.requestId
      }, activationAdminIds)
    })));
}

module.exports = {
  createSessionRateLimiter,
  isInternalAdminBotUrl,
  isInternalWorkerBotHealthUrl,
  registerAdminDashboardRoutes,
  sendAdminDashboardError
};
