'use strict';

const { createAccessoriesService } = require('./accessoriesService.cjs');
const { assertCompanyAccess, scopeCompanyFilters } = require('../admin/adminAccess.cjs');

const PUBLIC_ERROR_MESSAGE = 'Accessories request failed';

function sendError(reply, error) {
  const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
  if (statusCode >= 500 && reply.log) reply.log.error(error);
  return reply.code(statusCode).header('Cache-Control', 'no-store').send({
    success: false,
    error: {
      code: statusCode < 500 ? (error.code || 'ACCESSORIES_REQUEST_REJECTED') : 'ACCESSORIES_UNAVAILABLE',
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
 * Desktop ("Aksesuarlar") routes. Registered inside device-authenticated API scope.
 */
function registerAccessoriesDeviceRoutes(scope, { pool, businessMutationFence }) {
  const service = createAccessoriesService(pool);
  const write = businessMutationFence ? { preHandler: businessMutationFence } : {};
  const company = (request) => request.auth.companyId;
  const actor = (request) => ({ deviceId: request.auth.deviceId });

  scope.get('/api/accessories/catalog', handle((request) => service.getCatalog(company(request), request.query || {})));
  scope.post('/api/accessories/items', write, handle((request) => service.createItem(company(request), actor(request), request.body), createdUnlessReplay));
  scope.post('/api/accessories/items/:itemId/update', write, handle((request) => service.updateItem(company(request), request.params.itemId, request.body)));

  scope.get('/api/accessories/movements', handle((request) => service.listMovements(company(request), request.query || {})));
  scope.post('/api/accessories/movements', write, handle((request) => service.recordMovement(company(request), actor(request), request.body), createdUnlessReplay));
  scope.post('/api/accessories/movements/:movementId/void', write, handle((request) => service.voidMovement(company(request), actor(request), request.params.movementId, request.body)));

  scope.get('/api/accessories/stats', handle((request) => service.getStatistics(company(request), request.query || {})));

  scope.get('/api/accessories/access', handle((request) => service.listAccessUsers(company(request))));
  scope.post('/api/accessories/access', write, handle((request) => service.grantAccessUser(company(request), actor(request), request.body)));
  scope.post('/api/accessories/access/:telegramId/revoke', write, handle((request) => service.revokeAccessUser(company(request), actor(request), request.params.telegramId)));
}

/**
 * Admin WebApp & Bot ("Aksesuarlar") routes.
 * - Operational endpoints allow both FULL_ADMIN and ACCESSORIES_ONLY WebApp sessions.
 * - Access management endpoints (/access) allow only FULL_ADMIN sessions.
 */
function registerAccessoriesAdminRoutes(app, {
  pool,
  adminSessionGuard,
  webAppSessionGuard,
  serviceTokenGuard,
  adminApiToken,
  accessoriesService
}) {
  const service = accessoriesService || (pool ? createAccessoriesService(pool) : null);
  const ensureService = () => {
    if (!service) throw Object.assign(new Error('ACCESSORIES_UNAVAILABLE'), { code: 'ACCESSORIES_UNAVAILABLE', statusCode: 503 });
    return service;
  };
  const companyScope = (request) => scopeCompanyFilters(request.adminAccess, request.query || {}).companyId;
  const scopedCompanyParam = (request) => assertCompanyAccess(request.adminAccess, request.params.companyId);
  const actor = (request) => ({ telegramId: request.adminSession.telegramId });

  app.get('/api/admin/webapp/accessories/catalog', { preHandler: webAppSessionGuard }, handle((request) =>
    ensureService().getCatalog(companyScope(request), request.query || {})
  ));
  app.post('/api/admin/webapp/companies/:companyId/accessories/items', { preHandler: webAppSessionGuard }, handle((request) =>
    ensureService().createItem(scopedCompanyParam(request), actor(request), request.body), createdUnlessReplay
  ));
  app.post('/api/admin/webapp/companies/:companyId/accessories/items/:itemId/update', { preHandler: webAppSessionGuard }, handle((request) =>
    ensureService().updateItem(scopedCompanyParam(request), request.params.itemId, request.body)
  ));

  app.get('/api/admin/webapp/accessories/movements', { preHandler: webAppSessionGuard }, handle((request) =>
    ensureService().listMovements(companyScope(request), request.query || {})
  ));
  app.post('/api/admin/webapp/companies/:companyId/accessories/movements', { preHandler: webAppSessionGuard }, handle((request) =>
    ensureService().recordMovement(scopedCompanyParam(request), actor(request), request.body), createdUnlessReplay
  ));
  app.post('/api/admin/webapp/companies/:companyId/accessories/movements/:movementId/void', { preHandler: webAppSessionGuard }, handle((request) =>
    ensureService().voidMovement(scopedCompanyParam(request), actor(request), request.params.movementId, request.body)
  ));

  app.get('/api/admin/webapp/accessories/stats', { preHandler: webAppSessionGuard }, handle((request) =>
    ensureService().getStatistics(companyScope(request), request.query || {})
  ));

  // Only full admins can list, grant or revoke Telegram IDs for the Accessories module.
  app.get('/api/admin/webapp/companies/:companyId/accessories/access', { preHandler: adminSessionGuard }, handle((request) =>
    ensureService().listAccessUsers(scopedCompanyParam(request))
  ));
  app.post('/api/admin/webapp/companies/:companyId/accessories/access', { preHandler: adminSessionGuard }, handle((request) =>
    ensureService().grantAccessUser(scopedCompanyParam(request), actor(request), request.body)
  ));
  app.post('/api/admin/webapp/companies/:companyId/accessories/access/:telegramId/revoke', { preHandler: adminSessionGuard }, handle((request) =>
    ensureService().revokeAccessUser(scopedCompanyParam(request), actor(request), request.params.telegramId)
  ));

  // Internal summary endpoint for the Admin Telegram Bot (/aksesuar command).
  app.get('/internal/admin/accessories-summary', {
    preHandler: serviceTokenGuard('x-novda-admin-token', adminApiToken)
  }, handle(async (request) => {
    const companyId = String(request.query?.companyId || '').trim();
    if (!companyId) throw Object.assign(new Error('ADMIN_COMPANY_SCOPE_REQUIRED'), { code: 'ADMIN_COMPANY_SCOPE_REQUIRED', statusCode: 400 });
    return ensureService().getBotSummary(companyId, request.query?.date);
  }));
}

module.exports = {
  registerAccessoriesDeviceRoutes,
  registerAccessoriesAdminRoutes
};
