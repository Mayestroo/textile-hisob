'use strict';

const { createWaybillService } = require('./waybillService.cjs');

const PUBLIC_ERROR_MESSAGE = 'Waybill request failed';

function sendError(reply, error) {
  const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
  if (statusCode >= 500 && reply.log) reply.log.error(error);
  return reply.code(statusCode).header('Cache-Control', 'no-store').send({
    success: false,
    error: {
      code: statusCode < 500 ? (error.code || 'WAYBILL_REQUEST_REJECTED') : 'WAYBILLS_UNAVAILABLE',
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
 * Desktop "Yuk xati" & "Jami ish sonlari" routes.
 * Registered inside device-authenticated API scope.
 */
function registerWaybillDeviceRoutes(scope, { pool, businessMutationFence }) {
  const service = createWaybillService(pool);
  const write = businessMutationFence ? { preHandler: businessMutationFence } : {};
  const company = (request) => request.auth.companyId;
  const actor = (request) => ({ deviceId: request.auth.deviceId });

  scope.get('/api/waybills/balance', handle((request) => service.getBalance(company(request), request.query || {})));
  scope.get('/api/waybills/models/:modelId/details', handle((request) => service.getModelDetails(company(request), request.params.modelId)));
  scope.get('/api/waybills/models/:modelId/ledger', handle((request) => service.getModelLedger(company(request), request.params.modelId)));
  scope.post('/api/waybills/adjustments', write, handle((request) => service.recordAdjustment(company(request), actor(request), request.body), createdUnlessReplay));

  scope.get('/api/waybills/recipients', handle((request) => service.listRecipients(company(request))));
  scope.post('/api/waybills/recipients', write, handle((request) => service.saveRecipient(company(request), actor(request), request.body)));

  scope.get('/api/waybills/list', handle((request) => service.listWaybills(company(request), request.query || {})));
  scope.post('/api/waybills/create', write, handle((request) => service.createWaybill(company(request), actor(request), request.body), createdUnlessReplay));
  scope.get('/api/waybills/:waybillId', handle((request) => service.getWaybill(company(request), request.params.waybillId)));
  scope.post('/api/waybills/:waybillId/print-events', write, handle((request) => service.recordPrintEvent(company(request), actor(request), request.params.waybillId, request.body)));
  scope.post('/api/waybills/:waybillId/void', write, handle((request) => service.voidWaybill(company(request), actor(request), request.params.waybillId, request.body)));
}

module.exports = {
  registerWaybillDeviceRoutes
};
