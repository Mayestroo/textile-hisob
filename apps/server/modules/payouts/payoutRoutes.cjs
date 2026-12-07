'use strict';

const { createPayoutService } = require('./payoutService.cjs');

function sendError(reply, error) {
  const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
  if (statusCode >= 500 && reply.log) reply.log.error(error);
  return reply.code(statusCode).header('Cache-Control', 'no-store').send({
    success: false,
    error: {
      code: statusCode < 500 ? (error.code || 'PAYOUT_REQUEST_REJECTED') : 'PAYOUT_UNAVAILABLE',
      message: statusCode < 500 ? error.message : 'Payout request failed'
    }
  });
}

function handle(work) {
  return async (request, reply) => {
    try {
      const result = await work(request);
      return reply.code(200).header('Cache-Control', 'no-store').send({ success: true, ...result });
    } catch (error) {
      return sendError(reply, error);
    }
  };
}

/**
 * Salary payout routes. Registered inside the device-authenticated API scope,
 * so request.auth carries the company and device of a licensed desktop.
 */
function registerPayoutDeviceRoutes(scope, { pool, businessMutationFence }) {
  const service = createPayoutService(pool);
  const write = businessMutationFence ? { preHandler: businessMutationFence } : {};

  scope.get('/api/payouts/list', handle((request) =>
    service.listPayouts(request.auth.companyId, request.query?.periodId)));
  scope.post('/api/payouts/mark', write, handle((request) =>
    service.markPayout(request.auth, request.body)));
}

module.exports = { registerPayoutDeviceRoutes };
