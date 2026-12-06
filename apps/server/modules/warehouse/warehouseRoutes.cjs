'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createWarehouseService } = require('./warehouseService.cjs');
const cutterAuth = require('./cutterAuth.cjs');

const PUBLIC_ERROR_MESSAGE = 'Warehouse request failed';

function sendError(reply, error) {
  const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
  if (statusCode >= 500 && reply.log) reply.log.error(error);
  return reply.code(statusCode).header('Cache-Control', 'no-store').send({
    success: false,
    error: {
      code: statusCode < 500 ? (error.code || 'WAREHOUSE_REQUEST_REJECTED') : 'WAREHOUSE_UNAVAILABLE',
      message: statusCode < 500 ? error.message : PUBLIC_ERROR_MESSAGE,
      ...(statusCode < 500 && error.details ? { details: error.details } : {})
    }
  });
}

function handle(work, successCode = 200) {
  return async (request, reply) => {
    try {
      const result = await work(request);
      const code = typeof successCode === 'function' ? successCode(result) : successCode;
      return reply.code(code).header('Cache-Control', 'no-store').send({ success: true, ...result });
    } catch (error) {
      return sendError(reply, error);
    }
  };
}

const createdUnlessReplay = (result) => (result?.replay ? 200 : 201);

/**
 * Desktop (warehouse) routes. Registered inside the device-authenticated API scope,
 * so request.auth carries the company and device of a licensed desktop.
 */
function registerWarehouseDeviceRoutes(scope, { pool, businessMutationFence }) {
  const service = createWarehouseService(pool);
  const write = businessMutationFence ? { preHandler: businessMutationFence } : {};
  const company = (request) => request.auth.companyId;

  scope.get('/api/warehouse/catalog', handle(async (request) => ({
    models: await service.listModels(company(request)),
    fabricTypes: await service.listFabricTypes(company(request))
  })));
  scope.post('/api/warehouse/fabric-types', write, handle(async (request) => ({
    fabricType: await service.createFabricType(request.auth, request.body)
  })));

  scope.get('/api/warehouse/receipts', handle(async (request) => ({ receipts: await service.listReceipts(company(request)) })));
  scope.post('/api/warehouse/receipts', write, handle(async (request) => ({
    receipt: await service.createReceipt(request.auth, request.body)
  })));

  scope.get('/api/warehouse/rolls', handle(async (request) => ({ rolls: await service.listRolls(company(request), request.query || {}) })));
  scope.post('/api/warehouse/rolls', write, handle((request) => service.registerRoll(request.auth, request.body), createdUnlessReplay));
  scope.get('/api/warehouse/rolls/:code', handle((request) => service.getRollDetails(company(request), request.params.code)));
  scope.post('/api/warehouse/rolls/:code/adjust', write, handle((request) => service.adjustRoll(request.auth, request.params.code, request.body)));
  scope.post('/api/warehouse/rolls/:code/change-model', write, handle((request) => service.changeRollModel(request.auth, request.params.code, request.body)));
  scope.post('/api/warehouse/rolls/:code/void', write, handle((request) => service.voidRoll(request.auth, request.params.code, request.body)));

  scope.get('/api/warehouse/stock', handle((request) => service.getStock(company(request))));
  scope.get('/api/warehouse/consumption', handle((request) => service.getConsumption(company(request), request.query || {})));

  scope.get('/api/warehouse/cutters', handle(async (request) => ({ cutters: await cutterAuth.listCutters(pool, company(request)) })));
  scope.post('/api/warehouse/cutters', write, handle(async (request) => ({
    cutter: await cutterAuth.createCutter(pool, request.auth, request.body)
  }), 201));
  scope.post('/api/warehouse/cutters/:cutterId/pin', write, handle(async (request) => ({
    cutter: await cutterAuth.changeCutterPin(pool, request.auth, request.params.cutterId, request.body)
  })));
  scope.post('/api/warehouse/cutters/:cutterId/deactivate', write, handle(async (request) => ({
    cutter: await cutterAuth.deactivateCutter(pool, request.auth, request.params.cutterId)
  })));

  scope.get('/api/warehouse/scanners', handle(async (request) => ({ scanners: await cutterAuth.listScanners(pool, company(request)) })));
  scope.post('/api/warehouse/scanner-pairings', write, handle(async (request) => ({
    pairing: await cutterAuth.createPairing(pool, request.auth)
  }), 201));
  scope.post('/api/warehouse/scanners/:scannerId/revoke', write, handle(async (request) => ({
    scanner: await cutterAuth.revokeScanner(pool, request.auth, request.params.scannerId)
  })));
}

const CUTTING_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

/**
 * Scanner (TSD) routes and the cutting web page. Authenticated by a paired
 * scanner token (x-scanner-token) and, for roll work, a cutter PIN session (x-cutter-token).
 */
function registerCuttingRoutes(app, { pool, businessMutationFence, cuttingWebAppPath }) {
  const service = createWarehouseService(pool);
  const webAppPath = cuttingWebAppPath || path.join(__dirname, '..', '..', '..', 'webapps', 'cutting');
  const write = businessMutationFence ? [businessMutationFence] : [];

  const header = (request, name) => (request.headers[name] ? String(request.headers[name]).trim() : '');

  async function requireScanner(request) {
    request.scanner = await cutterAuth.resolveScanner(pool, header(request, 'x-scanner-token'));
  }
  async function requireCutter(request) {
    await requireScanner(request);
    request.cutter = await cutterAuth.resolveCutterSession(pool, request.scanner, header(request, 'x-cutter-token'));
  }
  const guard = (resolver) => async (request, reply) => {
    try { await resolver(request); } catch (error) { return sendError(reply, error); }
  };
  const scannerOnly = guard(requireScanner);
  const cutterOnly = guard(requireCutter);

  const assets = {
    '': { file: 'index.html', type: 'text/html; charset=utf-8' },
    'cutting.js': { file: 'scripts/cutting.js', type: 'application/javascript; charset=utf-8' },
    'cutting.css': { file: 'styles/cutting.css', type: 'text/css; charset=utf-8' }
  };
  const serveAsset = (name) => async (request, reply) => {
    const asset = assets[name];
    if (!asset) return reply.code(404).header('Cache-Control', 'no-store').send({ success: false, error: { code: 'CUTTING_ASSET_NOT_FOUND' } });
    try {
      const content = fs.readFileSync(path.join(webAppPath, asset.file), 'utf8');
      const etag = `"${crypto.createHash('sha256').update(content).digest('base64url').slice(0, 27)}"`;
      reply.header('ETag', etag).header('Cache-Control', 'no-cache')
        .header('Referrer-Policy', 'no-referrer').header('X-Content-Type-Options', 'nosniff')
        .header('Content-Security-Policy', CUTTING_CSP);
      if (request.headers['if-none-match'] === etag) return reply.code(304).send();
      return reply.type(asset.type).send(content);
    } catch {
      return reply.code(503).header('Cache-Control', 'no-store').send({ success: false, error: { code: 'CUTTING_WEBAPP_NOT_READY' } });
    }
  };
  app.get('/cutting', async (_request, reply) => reply.redirect('/cutting/'));
  app.get('/cutting/', serveAsset(''));
  app.get('/cutting/:asset', async (request, reply) => serveAsset(request.params.asset)(request, reply));

  app.post('/api/cutting/pair', { preHandler: write }, handle((request) => cutterAuth.completePairing(pool, request.body), 201));

  app.get('/api/cutting/cutters', { preHandler: scannerOnly }, handle(async (request) => ({
    scanner: { scannerId: request.scanner.scannerId, label: request.scanner.label },
    cutters: await cutterAuth.listActiveCutters(pool, request.scanner.companyId)
  })));
  app.post('/api/cutting/login', { preHandler: scannerOnly }, handle(async (request) => ({
    session: await cutterAuth.loginCutter(pool, request.scanner, request.body)
  })));
  app.post('/api/cutting/logout', { preHandler: scannerOnly }, handle(async (request) => {
    await cutterAuth.logoutCutter(pool, request.scanner, header(request, 'x-cutter-token'));
    return {};
  }));

  app.get('/api/cutting/me', { preHandler: cutterOnly }, handle(async (request) => ({
    cutter: request.cutter,
    rolls: await service.listCutterRolls(request.scanner, request.cutter)
  })));
  app.get('/api/cutting/models', { preHandler: cutterOnly }, handle(async (request) => ({
    models: await service.listModels(request.scanner.companyId)
  })));
  app.get('/api/cutting/rolls/:code', { preHandler: cutterOnly }, handle((request) => service.scanRoll(request.scanner.companyId, request.params.code)));
  app.post('/api/cutting/rolls/:code/take', { preHandler: [...write, cutterOnly] },
    handle((request) => service.takeRoll(request.scanner, request.cutter, request.params.code, request.body)));
  app.post('/api/cutting/rolls/:code/return', { preHandler: [...write, cutterOnly] },
    handle((request) => service.returnRoll(request.scanner, request.cutter, request.params.code, request.body)));
  app.post('/api/cutting/rolls/:code/finish', { preHandler: [...write, cutterOnly] },
    handle((request) => service.finishRoll(request.scanner, request.cutter, request.params.code, request.body)));
}

module.exports = { registerWarehouseDeviceRoutes, registerCuttingRoutes };
