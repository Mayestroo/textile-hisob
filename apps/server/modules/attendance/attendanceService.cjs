'use strict';

const crypto = require('crypto');

// Daily worker attendance ("Davomat") and daily Oklad rates.
// Missing rows on a confirmed day default to present ("Keldi"); users uncheck workers who were absent.
// Server-owned; licensed desktops read and update them through the device-authenticated API.

const MAX_NOTE_LENGTH = 300;
const MAX_BULK_WORKERS = 1000;
const MAX_DAILY_RATE = 1_000_000_000;

function attendanceError(code, statusCode, details) {
  const error = new Error(code);
  error.code = code;
  error.statusCode = statusCode;
  if (details) error.details = details;
  return error;
}

function requireIsoDate(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw attendanceError('INVALID_ATTENDANCE_DATE', 400);
  const [year, month, day] = text.split('-').map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year
    || parsed.getUTCMonth() !== month - 1
    || parsed.getUTCDate() !== day
  ) {
    throw attendanceError('INVALID_ATTENDANCE_DATE', 400);
  }
  return text;
}

function requireMonth(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(text)) throw attendanceError('INVALID_ATTENDANCE_MONTH', 400);
  const [year, month] = text.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return {
    month: text,
    startDate: `${text}-01`,
    endDate: `${text}-${String(lastDay).padStart(2, '0')}`
  };
}

function requireDateRange(query) {
  const q = query && typeof query === 'object' ? query : {};
  if (q.fromDate || q.toDate) {
    const startDate = requireIsoDate(q.fromDate);
    const endDate = requireIsoDate(q.toDate);
    if (startDate > endDate) throw attendanceError('INVALID_DATE_RANGE', 400);
    return { month: startDate.slice(0, 7), startDate, endDate };
  }
  return requireMonth(q.month);
}

function requireWorkerId(value) {
  const id = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
  if (!Number.isSafeInteger(id) || id <= 0 || id > 2_147_483_647) {
    throw attendanceError('INVALID_WORKER_ID', 400);
  }
  return id;
}

function requireDailyRate(value) {
  const num = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
  if (!Number.isSafeInteger(num) || num < 0 || num > MAX_DAILY_RATE) {
    throw attendanceError('INVALID_DAILY_RATE', 400);
  }
  return num;
}

function parseNote(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw attendanceError('INVALID_ATTENDANCE_NOTE', 400);
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_NOTE_LENGTH) throw attendanceError('INVALID_ATTENDANCE_NOTE', 400);
  return trimmed;
}

function parseMarkRequest(body) {
  const input = body && typeof body === 'object' ? body : {};
  if (typeof input.present !== 'boolean') throw attendanceError('INVALID_ATTENDANCE_STATE', 400);
  return {
    date: requireIsoDate(input.date),
    workerId: requireWorkerId(input.workerId),
    present: input.present,
    note: parseNote(input.note)
  };
}

function parseBulkMarkRequest(body) {
  const input = body && typeof body === 'object' ? body : {};
  if (typeof input.present !== 'boolean') throw attendanceError('INVALID_ATTENDANCE_STATE', 400);
  if (!Array.isArray(input.workerIds) || input.workerIds.length === 0 || input.workerIds.length > MAX_BULK_WORKERS) {
    throw attendanceError('INVALID_WORKER_LIST', 400);
  }
  const uniqueIds = [...new Set(input.workerIds.map(requireWorkerId))];
  return {
    date: requireIsoDate(input.date),
    present: input.present,
    workerIds: uniqueIds,
    note: parseNote(input.note)
  };
}

function parseRateRequest(body) {
  const input = body && typeof body === 'object' ? body : {};
  return {
    workerId: requireWorkerId(input.workerId),
    dailyRate: requireDailyRate(input.dailyRate)
  };
}

function toIsoDateString(value) {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const text = String(value || '');
  return /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : text;
}

const recordView = (row) => ({
  workerId: Number(row.worker_id),
  present: Boolean(row.present),
  note: row.note ?? null,
  markedAt: row.marked_at instanceof Date ? row.marked_at.toISOString() : row.marked_at
});

const rateView = (row) => ({
  workerId: Number(row.worker_id),
  dailyRate: Number(row.daily_rate || 0),
  updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at
});

async function confirmDayRow(client, companyId, date, deviceId) {
  const res = await client.query(`
    INSERT INTO worker_attendance_days (company_id, attendance_date, confirmed_by_device)
    VALUES ($1, $2::date, $3)
    ON CONFLICT (company_id, attendance_date)
    DO UPDATE SET confirmed_at = NOW(), confirmed_by_device = EXCLUDED.confirmed_by_device
    RETURNING confirmed_at
  `, [companyId, date, deviceId]);
  const confirmedAt = res.rows[0]?.confirmed_at;
  return confirmedAt instanceof Date ? confirmedAt.toISOString() : (confirmedAt || new Date().toISOString());
}

function createAttendanceService(pool) {
  async function getDay(companyId, dateInput) {
    const date = requireIsoDate(dateInput);
    const [recordsRes, dayRes] = await Promise.all([
      pool.query(`
        SELECT worker_id, present, note, marked_at
        FROM worker_attendance
        WHERE company_id = $1 AND attendance_date = $2::date
        ORDER BY worker_id
      `, [companyId, date]),
      pool.query(`
        SELECT confirmed_at
        FROM worker_attendance_days
        WHERE company_id = $1 AND attendance_date = $2::date
      `, [companyId, date])
    ]);
    const confirmedRow = dayRes.rows[0];
    const confirmedAt = confirmedRow?.confirmed_at
      ? (confirmedRow.confirmed_at instanceof Date ? confirmedRow.confirmed_at.toISOString() : confirmedRow.confirmed_at)
      : null;
    return {
      date,
      confirmed: Boolean(confirmedRow) || recordsRes.rows.length > 0,
      confirmedAt,
      records: recordsRes.rows.map(recordView)
    };
  }

  async function confirmDay(deviceAuth, body) {
    const input = body && typeof body === 'object' ? body : {};
    const date = requireIsoDate(input.date);
    const confirmedAt = await confirmDayRow(pool, deviceAuth.companyId, date, deviceAuth.deviceId);
    return { date, confirmed: true, confirmedAt };
  }

  async function markAttendance(deviceAuth, body) {
    const request = parseMarkRequest(body);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const worker = await client.query(
        'SELECT 1 FROM workers WHERE company_id = $1 AND id = $2',
        [deviceAuth.companyId, request.workerId]
      );
      if (!worker.rows.length) throw attendanceError('WORKER_NOT_FOUND', 404);

      const upsert = await client.query(`
        INSERT INTO worker_attendance (company_id, attendance_date, worker_id, present, note, marked_by_device)
        VALUES ($1, $2::date, $3, $4, $5, $6)
        ON CONFLICT (company_id, attendance_date, worker_id)
        DO UPDATE SET
          present = EXCLUDED.present,
          note = EXCLUDED.note,
          marked_at = NOW(),
          marked_by_device = EXCLUDED.marked_by_device
        RETURNING worker_id, present, note, marked_at
      `, [deviceAuth.companyId, request.date, request.workerId, request.present, request.note, deviceAuth.deviceId]);

      await client.query(`
        INSERT INTO worker_attendance_events (
          company_id, event_id, attendance_date, worker_id, present, note, device_id
        )
        VALUES ($1, $2, $3::date, $4, $5, $6, $7)
      `, [
        deviceAuth.companyId,
        crypto.randomUUID(),
        request.date,
        request.workerId,
        request.present,
        request.note,
        deviceAuth.deviceId
      ]);

      const confirmedAt = await confirmDayRow(client, deviceAuth.companyId, request.date, deviceAuth.deviceId);
      await client.query('COMMIT');
      return { date: request.date, confirmed: true, confirmedAt, record: recordView(upsert.rows[0]) };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function markBulkAttendance(deviceAuth, body) {
    const request = parseBulkMarkRequest(body);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query(
        'SELECT id FROM workers WHERE company_id = $1 AND id = ANY($2::int[])',
        [deviceAuth.companyId, request.workerIds]
      );
      const validIds = existing.rows.map((row) => Number(row.id)).sort((a, b) => a - b);
      if (validIds.length === 0) throw attendanceError('WORKER_NOT_FOUND', 404);

      const records = [];
      for (const workerId of validIds) {
        const upsert = await client.query(`
          INSERT INTO worker_attendance (company_id, attendance_date, worker_id, present, note, marked_by_device)
          VALUES ($1, $2::date, $3, $4, $5, $6)
          ON CONFLICT (company_id, attendance_date, worker_id)
          DO UPDATE SET
            present = EXCLUDED.present,
            note = EXCLUDED.note,
            marked_at = NOW(),
            marked_by_device = EXCLUDED.marked_by_device
          RETURNING worker_id, present, note, marked_at
        `, [deviceAuth.companyId, request.date, workerId, request.present, request.note, deviceAuth.deviceId]);
        records.push(recordView(upsert.rows[0]));

        await client.query(`
          INSERT INTO worker_attendance_events (
            company_id, event_id, attendance_date, worker_id, present, note, device_id
          )
          VALUES ($1, $2, $3::date, $4, $5, $6, $7)
        `, [
          deviceAuth.companyId,
          crypto.randomUUID(),
          request.date,
          workerId,
          request.present,
          request.note,
          deviceAuth.deviceId
        ]);
      }

      const confirmedAt = await confirmDayRow(client, deviceAuth.companyId, request.date, deviceAuth.deviceId);
      await client.query('COMMIT');
      return { date: request.date, confirmed: true, confirmedAt, records };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function getRates(companyId) {
    const result = await pool.query(`
      SELECT worker_id, daily_rate, updated_at
      FROM worker_attendance_rates
      WHERE company_id = $1
      ORDER BY worker_id
    `, [companyId]);
    return { rates: result.rows.map(rateView) };
  }

  async function setRate(deviceAuth, body) {
    const request = parseRateRequest(body);
    const worker = await pool.query(
      'SELECT 1 FROM workers WHERE company_id = $1 AND id = $2',
      [deviceAuth.companyId, request.workerId]
    );
    if (!worker.rows.length) throw attendanceError('WORKER_NOT_FOUND', 404);

    const upsert = await pool.query(`
      INSERT INTO worker_attendance_rates (company_id, worker_id, daily_rate, updated_by_device)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (company_id, worker_id)
      DO UPDATE SET
        daily_rate = EXCLUDED.daily_rate,
        updated_at = NOW(),
        updated_by_device = EXCLUDED.updated_by_device
      RETURNING worker_id, daily_rate, updated_at
    `, [deviceAuth.companyId, request.workerId, request.dailyRate, deviceAuth.deviceId]);
    return { rate: rateView(upsert.rows[0]) };
  }

  async function getSummary(companyId, query) {
    const { month, startDate, endDate } = requireDateRange(query);
    const [recordsRes, daysRes] = await Promise.all([
      pool.query(`
        SELECT attendance_date, worker_id, present, note
        FROM worker_attendance
        WHERE company_id = $1
          AND attendance_date >= $2::date
          AND attendance_date <= $3::date
        ORDER BY attendance_date, worker_id
      `, [companyId, startDate, endDate]),
      pool.query(`
        SELECT attendance_date
        FROM worker_attendance_days
        WHERE company_id = $1
          AND attendance_date >= $2::date
          AND attendance_date <= $3::date
        ORDER BY attendance_date
      `, [companyId, startDate, endDate])
    ]);

    const markedDaysSet = new Set();
    for (const row of daysRes.rows) {
      markedDaysSet.add(toIsoDateString(row.attendance_date));
    }

    const byWorker = new Map();
    for (const row of recordsRes.rows) {
      const dateStr = toIsoDateString(row.attendance_date);
      const workerId = Number(row.worker_id);
      const present = Boolean(row.present);
      markedDaysSet.add(dateStr);

      let entry = byWorker.get(workerId);
      if (!entry) {
        entry = { workerId, absentCount: 0, presentMarkedCount: 0, absentDates: [] };
        byWorker.set(workerId, entry);
      }
      if (present) {
        entry.presentMarkedCount += 1;
      } else {
        entry.absentCount += 1;
        entry.absentDates.push(dateStr);
      }
    }

    const markedDays = [...markedDaysSet].sort();
    const totalMarkedDays = markedDays.length;
    const workers = [...byWorker.values()]
      .map((entry) => ({
        ...entry,
        workedDays: Math.max(0, totalMarkedDays - entry.absentCount)
      }))
      .sort((a, b) => a.workerId - b.workerId);

    return {
      month,
      startDate,
      endDate,
      markedDays,
      totalMarkedDays,
      workers
    };
  }

  return {
    getDay,
    confirmDay,
    markAttendance,
    markBulkAttendance,
    getRates,
    setRate,
    getSummary,
    getMonthSummary: (companyId, monthInput) => getSummary(companyId, { month: monthInput })
  };
}

module.exports = {
  createAttendanceService,
  requireIsoDate,
  requireMonth,
  requireDateRange,
  requireDailyRate,
  parseMarkRequest,
  parseBulkMarkRequest,
  parseRateRequest,
  attendanceError
};
