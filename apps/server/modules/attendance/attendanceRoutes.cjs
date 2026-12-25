'use strict';

const { createAttendanceService } = require('./attendanceService.cjs');

function sendError(reply, error) {
  const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
  if (statusCode >= 500 && reply.log) reply.log.error(error);
  return reply.code(statusCode).header('Cache-Control', 'no-store').send({
    success: false,
    error: {
      code: statusCode < 500 ? (error.code || 'ATTENDANCE_REQUEST_REJECTED') : 'ATTENDANCE_UNAVAILABLE',
      message: statusCode < 500 ? error.message : 'Attendance request failed'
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
 * Worker daily attendance ("Davomat") routes.
 * Registered inside the device-authenticated API scope.
 */
function registerAttendanceDeviceRoutes(scope, { pool, businessMutationFence }) {
  const service = createAttendanceService(pool);
  const write = businessMutationFence ? { preHandler: businessMutationFence } : {};

  scope.get('/api/attendance/settings', handle((request) =>
    service.getSettings(request.auth.companyId)));
  scope.post('/api/attendance/set-settings', write, handle((request) =>
    service.setSettings(request.auth, request.body)));
  scope.get('/api/attendance/day', handle((request) =>
    service.getDay(request.auth.companyId, request.query?.date)));
  scope.get('/api/attendance/summary', handle((request) =>
    service.getSummary(request.auth.companyId, request.query || {})));
  scope.post('/api/attendance/confirm-day', write, handle((request) =>
    service.confirmDay(request.auth, request.body)));
  scope.post('/api/attendance/mark', write, handle((request) =>
    service.markAttendance(request.auth, request.body)));
  scope.post('/api/attendance/mark-bulk', write, handle((request) =>
    service.markBulkAttendance(request.auth, request.body)));
  scope.get('/api/attendance/rates', handle((request) =>
    service.getRates(request.auth.companyId)));
  scope.post('/api/attendance/set-rate', write, handle((request) =>
    service.setRate(request.auth, request.body)));
  scope.get('/api/attendance/penalty-sync', handle((request) =>
    service.getPenaltySync(request.auth.companyId, request.query?.periodId)));
  scope.post('/api/attendance/penalty-sync', write, handle((request) =>
    service.setPenaltySync(request.auth, request.body)));
}

module.exports = { registerAttendanceDeviceRoutes };
