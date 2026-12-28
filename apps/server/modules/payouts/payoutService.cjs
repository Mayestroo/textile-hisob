'use strict';

const crypto = require('crypto');
const { enqueueWorkerNotification } = require('../workers/workerNotifications.cjs');

// Salary payouts ("Oylik berildi"): which workers have collected a period's salary.
// Server-owned; licensed desktops read and mark them through the device-authenticated API.

const MAX_AMOUNT = 1_000_000_000_000;

function payoutError(code, statusCode, details) {
  const error = new Error(code);
  error.code = code;
  error.statusCode = statusCode;
  if (details) error.details = details;
  return error;
}

function requirePeriodId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!id || id.length > 128 || /[\u0000-\u001f\u007f]/.test(id)) throw payoutError('INVALID_PERIOD_ID', 400);
  return id;
}

function requireWorkerId(value) {
  const id = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
  if (!Number.isSafeInteger(id) || id <= 0 || id > 2_147_483_647) throw payoutError('INVALID_WORKER_ID', 400);
  return id;
}

function requireAmount(value) {
  if (!Number.isSafeInteger(value) || Math.abs(value) > MAX_AMOUNT) throw payoutError('INVALID_PAYOUT_AMOUNT', 400);
  return value;
}

function parseMarkRequest(body) {
  const input = body && typeof body === 'object' ? body : {};
  if (typeof input.paid !== 'boolean') throw payoutError('INVALID_PAYOUT_STATE', 400);
  return {
    periodId: requirePeriodId(input.periodId),
    workerId: requireWorkerId(input.workerId),
    paid: input.paid,
    amount: input.paid ? requireAmount(input.amount) : null
  };
}

const payoutView = (row) => ({
  workerId: Number(row.worker_id),
  amount: Number(row.amount),
  paidAt: row.paid_at instanceof Date ? row.paid_at.toISOString() : row.paid_at
});

function createPayoutService(pool) {
  async function assertPeriod(client, companyId, periodId) {
    const result = await client.query('SELECT 1 FROM periods WHERE company_id = $1 AND id = $2', [companyId, periodId]);
    if (!result.rows.length) throw payoutError('PERIOD_NOT_FOUND', 404);
  }

  async function listPayouts(companyId, periodIdInput) {
    const periodId = requirePeriodId(periodIdInput);
    const result = await pool.query(`
      SELECT worker_id, amount, paid_at FROM worker_payouts
      WHERE company_id = $1 AND period_id = $2 ORDER BY worker_id
    `, [companyId, periodId]);
    return { periodId, payouts: result.rows.map(payoutView) };
  }

  async function markPayout(deviceAuth, body) {
    const request = parseMarkRequest(body);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await assertPeriod(client, deviceAuth.companyId, request.periodId);
      const worker = await client.query('SELECT 1 FROM workers WHERE company_id = $1 AND id = $2',
        [deviceAuth.companyId, request.workerId]);
      if (!worker.rows.length) throw payoutError('WORKER_NOT_FOUND', 404);

      let payout = null;
      if (request.paid) {
        const result = await client.query(`
          INSERT INTO worker_payouts (company_id, period_id, worker_id, amount, paid_by_device)
          VALUES ($1, $2, $3, $4, $5)
          ON CONFLICT (company_id, period_id, worker_id)
          DO UPDATE SET amount = EXCLUDED.amount, paid_at = NOW(), paid_by_device = EXCLUDED.paid_by_device
          RETURNING worker_id, amount, paid_at
        `, [deviceAuth.companyId, request.periodId, request.workerId, request.amount, deviceAuth.deviceId]);
        payout = payoutView(result.rows[0]);
      } else {
        await client.query('DELETE FROM worker_payouts WHERE company_id = $1 AND period_id = $2 AND worker_id = $3',
          [deviceAuth.companyId, request.periodId, request.workerId]);
      }
      const eventId = crypto.randomUUID();
      await client.query(`
        INSERT INTO worker_payout_events (company_id, event_id, period_id, worker_id, paid, amount, device_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
      `, [deviceAuth.companyId, eventId, request.periodId, request.workerId,
        request.paid, request.amount, deviceAuth.deviceId]);
      if (request.paid && payout) {
        let periodName = request.periodId;
        let usedSavepoint = false;
        try {
          await client.query('SAVEPOINT novda_notify_period');
          usedSavepoint = true;
          const pNameRes = await client.query('SELECT name FROM periods WHERE company_id = $1 AND id = $2 LIMIT 1',
            [deviceAuth.companyId, request.periodId]);
          if (pNameRes.rows[0]?.name) periodName = pNameRes.rows[0].name;
          await client.query('RELEASE SAVEPOINT novda_notify_period');
        } catch {
          if (usedSavepoint) {
            try { await client.query('ROLLBACK TO SAVEPOINT novda_notify_period'); } catch {}
          }
        }
        await enqueueWorkerNotification(client, {
          companyId: deviceAuth.companyId,
          workerId: request.workerId,
          eventType: 'PAYOUT_PAID',
          dedupKey: `payout:${request.periodId}:${request.workerId}:${eventId}`,
          payload: {
            periodId: request.periodId,
            periodName,
            amount: payout.amount,
            paidAt: payout.paidAt
          }
        });
      }
      await client.query('COMMIT');
      return { periodId: request.periodId, workerId: request.workerId, paid: request.paid, payout };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  return { listPayouts, markPayout };
}

module.exports = { createPayoutService, parseMarkRequest, payoutError };
