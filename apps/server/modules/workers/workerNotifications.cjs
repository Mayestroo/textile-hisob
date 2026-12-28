'use strict';

const crypto = require('crypto');

const ALLOWED_EVENTS = new Set([
  'TICKET_SUBMITTED',
  'ADJUSTMENT_POSTED',
  'PAYOUT_PAID'
]);

/**
 * Enqueue a notification for a worker if they currently have an active Telegram binding.
 * Uses a SAVEPOINT so a missing migration table can never break an authoritative write.
 */
async function enqueueWorkerNotification(client, input = {}) {
  const companyId = String(input.companyId || '').trim();
  const workerId = Number(input.workerId);
  const eventType = String(input.eventType || '').trim();
  const dedupKey = String(input.dedupKey || '').trim().slice(0, 255);
  if (!companyId || !Number.isSafeInteger(workerId) || workerId <= 0) return false;
  if (!ALLOWED_EVENTS.has(eventType) || !dedupKey) return false;
  const payload = input.payload && typeof input.payload === 'object' ? input.payload : {};

  let usedSavepoint = false;
  try {
    await client.query('SAVEPOINT novda_worker_notify');
    usedSavepoint = true;
    await client.query(
      `INSERT INTO worker_notifications (company_id, notification_id, worker_id, event_type, dedup_key, payload_json)
       SELECT $1, $2::uuid, $3, $4, $5, $6::jsonb
       WHERE EXISTS (
         SELECT 1 FROM worker_telegram_bindings b
         JOIN workers w ON w.company_id = b.company_id AND w.id = b.worker_id
         WHERE b.company_id = $1 AND b.worker_id = $3 AND w.status = 'ACTIVE'
       )
       ON CONFLICT (company_id, dedup_key) DO NOTHING`,
      [companyId, crypto.randomUUID(), workerId, eventType, dedupKey, JSON.stringify(payload)]
    );
    await client.query('RELEASE SAVEPOINT novda_worker_notify');
    return true;
  } catch {
    if (usedSavepoint) {
      try { await client.query('ROLLBACK TO SAVEPOINT novda_worker_notify'); } catch {}
    }
    return false;
  }
}

async function listPendingWorkerNotifications(pool, limit = 25) {
  const safeLimit = Math.max(1, Math.min(50, Number.parseInt(String(limit ?? 25), 10) || 25));
  const result = await pool.query(
    `SELECT n.notification_id,
            n.company_id,
            n.worker_id,
            b.telegram_id,
            w.name AS worker_name,
            n.event_type,
            n.payload_json,
            n.attempts,
            n.created_at
     FROM worker_notifications n
     JOIN worker_telegram_bindings b ON b.company_id = n.company_id AND b.worker_id = n.worker_id
     JOIN workers w ON w.company_id = n.company_id AND w.id = n.worker_id
     WHERE n.delivered_at IS NULL
       AND n.attempts < 5
       AND w.status = 'ACTIVE'
     ORDER BY n.created_at ASC
     LIMIT $1`,
    [safeLimit]
  );
  return result.rows.map((row) => ({
    notificationId: row.notification_id,
    companyId: row.company_id,
    workerId: Number(row.worker_id),
    telegramId: String(row.telegram_id),
    workerName: row.worker_name || '',
    eventType: row.event_type,
    payload: row.payload_json && typeof row.payload_json === 'object' ? row.payload_json : {},
    attempts: Number(row.attempts) || 0,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at
  }));
}

async function ackWorkerNotifications(pool, body = {}) {
  const input = body && typeof body === 'object' ? body : {};
  const deliveredIds = Array.isArray(input.deliveredIds)
    ? input.deliveredIds.filter((id) => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id)).slice(0, 100)
    : [];
  const failed = Array.isArray(input.failed)
    ? input.failed.filter((item) => item && typeof item.id === 'string' && /^[0-9a-f-]{36}$/i.test(item.id)).slice(0, 100)
    : [];

  let deliveredCount = 0;
  let failedCount = 0;
  if (deliveredIds.length > 0) {
    const res = await pool.query(
      `UPDATE worker_notifications
       SET delivered_at = NOW(), last_error = NULL
       WHERE notification_id = ANY($1::uuid[]) AND delivered_at IS NULL`,
      [deliveredIds]
    );
    deliveredCount = Number(res.rowCount) || 0;
  }
  for (const item of failed) {
    const errText = String(item.error || 'SEND_FAILED').slice(0, 240);
    const res = await pool.query(
      `UPDATE worker_notifications
       SET attempts = attempts + 1, last_error = $2
       WHERE notification_id = $1::uuid AND delivered_at IS NULL`,
      [item.id, errText]
    );
    failedCount += Number(res.rowCount) || 0;
  }
  return { deliveredCount, failedCount };
}

module.exports = {
  ALLOWED_EVENTS,
  enqueueWorkerNotification,
  listPendingWorkerNotifications,
  ackWorkerNotifications
};
