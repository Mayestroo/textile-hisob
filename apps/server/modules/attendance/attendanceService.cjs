'use strict';

const crypto = require('crypto');

// Daily worker attendance ("Davomat"), hourly partial-day overrides,
// excused/unexcused absence reasons ("Sababli" / "Sababsiz"), daily Oklad rates,
// and unexcused absence penalty ("Jarima") tracking.
// Semantics:
//   missing row on a confirmed day           -> present (full standard workday)
//   present = FALSE                          -> absent (0 hours), absence_reason = 'EXCUSED' | 'UNEXCUSED' | NULL
//   present = TRUE AND hours_worked IS NULL  -> present (full standard workday)
//   present = TRUE AND hours_worked = N      -> N hours worked (e.g. 4 or 5.5)
// Server-owned; licensed desktops read and update them through the device-authenticated API.

const MAX_NOTE_LENGTH = 300;
const MAX_BULK_WORKERS = 1000;
const MAX_MONEY = 1_000_000_000;
const DEFAULT_STANDARD_DAY_HOURS = 8;
const VALID_ABSENCE_REASONS = new Set(['EXCUSED', 'UNEXCUSED']);

const round2 = (value) => Math.round(Number(value || 0) * 100) / 100;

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

function requirePeriodId(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > 128 || /[\u0000-\u001f\u007f]/.test(text)) {
    throw attendanceError('INVALID_PERIOD_ID', 400);
  }
  return text;
}

function requireWorkerId(value) {
  const id = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
  if (!Number.isSafeInteger(id) || id <= 0 || id > 2_147_483_647) {
    throw attendanceError('INVALID_WORKER_ID', 400);
  }
  return id;
}

function requireNonNegativeMoney(value, code = 'INVALID_DAILY_RATE') {
  const num = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
  if (!Number.isSafeInteger(num) || num < 0 || num > MAX_MONEY) {
    throw attendanceError(code, 400);
  }
  return num;
}

function requireDailyRate(value) {
  return requireNonNegativeMoney(value, 'INVALID_DAILY_RATE');
}

function requirePenaltyAmount(value) {
  return requireNonNegativeMoney(value, 'INVALID_PENALTY_AMOUNT');
}

function requireNightShiftBonus(value) {
  return requireNonNegativeMoney(value, 'INVALID_NIGHT_SHIFT_BONUS');
}

function requireStandardDayHours(value) {
  const num = typeof value === 'string' && value.trim() !== ''
    ? Number(value.trim().replace(',', '.'))
    : value;
  if (typeof num !== 'number' || !Number.isFinite(num) || num <= 0 || num > 24) {
    throw attendanceError('INVALID_STANDARD_HOURS', 400);
  }
  return round2(num);
}

function parseHoursWorked(value) {
  if (value === undefined || value === null || value === '') return null;
  const num = typeof value === 'string'
    ? Number(value.trim().replace(',', '.'))
    : value;
  if (typeof num !== 'number' || !Number.isFinite(num) || num < 0 || num > 24) {
    throw attendanceError('INVALID_HOURS_WORKED', 400);
  }
  return round2(num);
}

function parseAbsenceReason(value) {
  if (value === undefined || value === null || value === '') return null;
  const text = String(value).trim().toUpperCase();
  if (!VALID_ABSENCE_REASONS.has(text)) {
    throw attendanceError('INVALID_ABSENCE_REASON', 400);
  }
  return text;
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
  const parsedHours = parseHoursWorked(input.hoursWorked);
  const parsedReason = parseAbsenceReason(input.absenceReason);
  const nightShift = input.nightShift === true;
  // Entering 0 hours is equivalent to marking absent.
  if (input.present && parsedHours === 0) {
    return {
      date: requireIsoDate(input.date),
      workerId: requireWorkerId(input.workerId),
      present: false,
      hoursWorked: null,
      absenceReason: parsedReason,
      nightShift: false,
      note: parseNote(input.note)
    };
  }
  return {
    date: requireIsoDate(input.date),
    workerId: requireWorkerId(input.workerId),
    present: input.present,
    hoursWorked: input.present ? parsedHours : null,
    absenceReason: input.present ? null : parsedReason,
    nightShift: input.present ? nightShift : false,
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

function parseSettingsRequest(body) {
  const input = body && typeof body === 'object' ? body : {};
  const result = {};
  if (input.standardDayHours !== undefined) {
    result.standardDayHours = requireStandardDayHours(input.standardDayHours);
  }
  if (input.unexcusedPenalty !== undefined) {
    result.unexcusedPenalty = requirePenaltyAmount(input.unexcusedPenalty);
  }
  if (input.nightShiftBonus !== undefined) {
    result.nightShiftBonus = requireNightShiftBonus(input.nightShiftBonus);
  }
  if (input.davomatEnabled !== undefined) {
    if (typeof input.davomatEnabled !== 'boolean') {
      throw attendanceError('INVALID_ATTENDANCE_SETTINGS', 400);
    }
    result.davomatEnabled = input.davomatEnabled;
  }
  if (
    result.standardDayHours === undefined
    && result.unexcusedPenalty === undefined
    && result.nightShiftBonus === undefined
    && result.davomatEnabled === undefined
  ) {
    throw attendanceError('INVALID_ATTENDANCE_SETTINGS', 400);
  }
  return result;
}

function parsePenaltySyncRequest(body) {
  const input = body && typeof body === 'object' ? body : {};
  return {
    periodId: requirePeriodId(input.periodId),
    workerId: requireWorkerId(input.workerId),
    syncedAmount: requirePenaltyAmount(input.syncedAmount)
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
  hoursWorked: row.hours_worked === null || row.hours_worked === undefined ? null : round2(row.hours_worked),
  absenceReason: row.absence_reason || null,
  nightShift: Boolean(row.night_shift),
  note: row.note ?? null,
  markedAt: row.marked_at instanceof Date ? row.marked_at.toISOString() : row.marked_at
});

const rateView = (row) => ({
  workerId: Number(row.worker_id),
  dailyRate: Number(row.daily_rate || 0),
  updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at
});

async function readSettings(client, companyId) {
  const res = await client.query(`
    SELECT standard_day_hours, unexcused_penalty, night_shift_bonus, davomat_enabled
    FROM worker_attendance_settings
    WHERE company_id = $1
  `, [companyId]);
  const row = res.rows[0];
  const rawHours = row?.standard_day_hours;
  const numHours = rawHours === null || rawHours === undefined ? NaN : Number(rawHours);
  const standardDayHours = Number.isFinite(numHours) && numHours > 0 && numHours <= 24
    ? round2(numHours)
    : DEFAULT_STANDARD_DAY_HOURS;
  const rawPenalty = row?.unexcused_penalty;
  const numPenalty = rawPenalty === null || rawPenalty === undefined ? 0 : Number(rawPenalty);
  const unexcusedPenalty = Number.isSafeInteger(numPenalty) && numPenalty >= 0 ? numPenalty : 0;
  const rawNight = row?.night_shift_bonus;
  const numNight = rawNight === null || rawNight === undefined ? 0 : Number(rawNight);
  const nightShiftBonus = Number.isSafeInteger(numNight) && numNight >= 0 ? numNight : 0;
  const davomatEnabled = row?.davomat_enabled === true;
  return { standardDayHours, unexcusedPenalty, nightShiftBonus, davomatEnabled };
}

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
  async function getSettings(companyId) {
    return readSettings(pool, companyId);
  }

  async function setSettings(deviceAuth, body) {
    const patch = parseSettingsRequest(body);
    const current = await readSettings(pool, deviceAuth.companyId);
    const standardDayHours = patch.standardDayHours !== undefined ? patch.standardDayHours : current.standardDayHours;
    const unexcusedPenalty = patch.unexcusedPenalty !== undefined ? patch.unexcusedPenalty : current.unexcusedPenalty;
    const nightShiftBonus = patch.nightShiftBonus !== undefined ? patch.nightShiftBonus : current.nightShiftBonus;
    const davomatEnabled = patch.davomatEnabled !== undefined ? patch.davomatEnabled : current.davomatEnabled;

    const res = await pool.query(`
      INSERT INTO worker_attendance_settings (
        company_id, standard_day_hours, unexcused_penalty, night_shift_bonus, davomat_enabled, updated_by_device
      )
      VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (company_id)
      DO UPDATE SET
        standard_day_hours = EXCLUDED.standard_day_hours,
        unexcused_penalty = EXCLUDED.unexcused_penalty,
        night_shift_bonus = EXCLUDED.night_shift_bonus,
        davomat_enabled = EXCLUDED.davomat_enabled,
        updated_at = NOW(),
        updated_by_device = EXCLUDED.updated_by_device
      RETURNING standard_day_hours, unexcused_penalty, night_shift_bonus, davomat_enabled, updated_at
    `, [deviceAuth.companyId, standardDayHours, unexcusedPenalty, nightShiftBonus, davomatEnabled, deviceAuth.deviceId]);
    const row = res.rows[0];
    return {
      standardDayHours: round2(row?.standard_day_hours ?? standardDayHours),
      unexcusedPenalty: Number(row?.unexcused_penalty ?? unexcusedPenalty),
      nightShiftBonus: Number(row?.night_shift_bonus ?? nightShiftBonus),
      davomatEnabled: row?.davomat_enabled === true
    };
  }

  async function getDay(companyId, dateInput) {
    const date = requireIsoDate(dateInput);
    const [recordsRes, dayRes, settings] = await Promise.all([
      pool.query(`
        SELECT worker_id, present, hours_worked, absence_reason, night_shift, note, marked_at
        FROM worker_attendance
        WHERE company_id = $1 AND attendance_date = $2::date
        ORDER BY worker_id
      `, [companyId, date]),
      pool.query(`
        SELECT confirmed_at
        FROM worker_attendance_days
        WHERE company_id = $1 AND attendance_date = $2::date
      `, [companyId, date]),
      readSettings(pool, companyId)
    ]);
    const confirmedRow = dayRes.rows[0];
    const confirmedAt = confirmedRow?.confirmed_at
      ? (confirmedRow.confirmed_at instanceof Date ? confirmedRow.confirmed_at.toISOString() : confirmedRow.confirmed_at)
      : null;
    return {
      date,
      standardDayHours: settings.standardDayHours,
      unexcusedPenalty: settings.unexcusedPenalty,
      nightShiftBonus: settings.nightShiftBonus,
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

      const settings = await readSettings(client, deviceAuth.companyId);
      const normalizedHours = request.present && request.hoursWorked !== null && request.hoursWorked === settings.standardDayHours
        ? null
        : request.hoursWorked;
      const absenceReason = request.present ? null : request.absenceReason;

      const upsert = await client.query(`
        INSERT INTO worker_attendance (
          company_id, attendance_date, worker_id, present, hours_worked, absence_reason, night_shift, note, marked_by_device
        )
        VALUES ($1, $2::date, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (company_id, attendance_date, worker_id)
        DO UPDATE SET
          present = EXCLUDED.present,
          hours_worked = EXCLUDED.hours_worked,
          absence_reason = EXCLUDED.absence_reason,
          night_shift = EXCLUDED.night_shift,
          note = EXCLUDED.note,
          marked_at = NOW(),
          marked_by_device = EXCLUDED.marked_by_device
        RETURNING worker_id, present, hours_worked, absence_reason, night_shift, note, marked_at
      `, [
        deviceAuth.companyId,
        request.date,
        request.workerId,
        request.present,
        normalizedHours,
        absenceReason,
        request.present ? request.nightShift : false,
        request.note,
        deviceAuth.deviceId
      ]);

      await client.query(`
        INSERT INTO worker_attendance_events (
          company_id, event_id, attendance_date, worker_id, present, hours_worked, absence_reason, night_shift, note, device_id
        )
        VALUES ($1, $2, $3::date, $4, $5, $6, $7, $8, $9, $10)
      `, [
        deviceAuth.companyId,
        crypto.randomUUID(),
        request.date,
        request.workerId,
        request.present,
        normalizedHours,
        absenceReason,
        request.present ? request.nightShift : false,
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
          INSERT INTO worker_attendance (
            company_id, attendance_date, worker_id, present, hours_worked, absence_reason, night_shift, note, marked_by_device
          )
          VALUES ($1, $2::date, $3, $4, NULL, NULL, FALSE, $5, $6)
          ON CONFLICT (company_id, attendance_date, worker_id)
          DO UPDATE SET
            present = EXCLUDED.present,
            hours_worked = NULL,
            absence_reason = NULL,
            night_shift = FALSE,
            note = EXCLUDED.note,
            marked_at = NOW(),
            marked_by_device = EXCLUDED.marked_by_device
          RETURNING worker_id, present, hours_worked, absence_reason, night_shift, note, marked_at
        `, [deviceAuth.companyId, request.date, workerId, request.present, request.note, deviceAuth.deviceId]);
        records.push(recordView(upsert.rows[0]));

        await client.query(`
          INSERT INTO worker_attendance_events (
            company_id, event_id, attendance_date, worker_id, present, hours_worked, absence_reason, night_shift, note, device_id
          )
          VALUES ($1, $2, $3::date, $4, $5, NULL, NULL, FALSE, $6, $7)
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

  async function getPenaltySync(companyId, periodIdInput) {
    const periodId = requirePeriodId(periodIdInput);
    const result = await pool.query(`
      SELECT worker_id, synced_amount, synced_at
      FROM worker_attendance_penalty_sync
      WHERE company_id = $1 AND period_id = $2
      ORDER BY worker_id
    `, [companyId, periodId]);
    return {
      periodId,
      items: result.rows.map((row) => ({
        workerId: Number(row.worker_id),
        syncedAmount: Number(row.synced_amount || 0),
        syncedAt: row.synced_at instanceof Date ? row.synced_at.toISOString() : row.synced_at
      }))
    };
  }

  async function setPenaltySync(deviceAuth, body) {
    const request = parsePenaltySyncRequest(body);
    const res = await pool.query(`
      INSERT INTO worker_attendance_penalty_sync (
        company_id, period_id, worker_id, synced_amount, synced_by_device
      )
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (company_id, period_id, worker_id)
      DO UPDATE SET
        synced_amount = EXCLUDED.synced_amount,
        synced_at = NOW(),
        synced_by_device = EXCLUDED.synced_by_device
      RETURNING worker_id, synced_amount, synced_at
    `, [deviceAuth.companyId, request.periodId, request.workerId, request.syncedAmount, deviceAuth.deviceId]);
    const row = res.rows[0];
    return {
      periodId: request.periodId,
      item: {
        workerId: Number(row.worker_id),
        syncedAmount: Number(row.synced_amount || 0),
        syncedAt: row.synced_at instanceof Date ? row.synced_at.toISOString() : row.synced_at
      }
    };
  }

  async function getSummary(companyId, query) {
    const { month, startDate, endDate } = requireDateRange(query);
    const [recordsRes, daysRes, settings] = await Promise.all([
      pool.query(`
        SELECT attendance_date, worker_id, present, hours_worked, absence_reason, night_shift, note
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
      `, [companyId, startDate, endDate]),
      readSettings(pool, companyId)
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
      const hours = row.hours_worked === null || row.hours_worked === undefined
        ? null
        : round2(row.hours_worked);
      const reason = row.absence_reason || null;
      const nightShift = present && Boolean(row.night_shift);
      markedDaysSet.add(dateStr);

      let entry = byWorker.get(workerId);
      if (!entry) {
        entry = {
          workerId,
          absentCount: 0,
          excusedCount: 0,
          unexcusedCount: 0,
          nightShiftCount: 0,
          presentMarkedCount: 0,
          partialCount: 0,
          partialHoursSum: 0,
          absentDates: [],
          excusedDates: [],
          unexcusedDates: [],
          nightShiftDates: [],
          partialDays: []
        };
        byWorker.set(workerId, entry);
      }
      if (!present) {
        entry.absentCount += 1;
        entry.absentDates.push(dateStr);
        if (reason === 'EXCUSED') {
          entry.excusedCount += 1;
          entry.excusedDates.push(dateStr);
        } else if (reason === 'UNEXCUSED') {
          entry.unexcusedCount += 1;
          entry.unexcusedDates.push(dateStr);
        }
      } else {
        entry.presentMarkedCount += 1;
        if (nightShift) {
          entry.nightShiftCount += 1;
          entry.nightShiftDates.push(dateStr);
        }
        if (hours !== null && hours !== settings.standardDayHours) {
          entry.partialCount += 1;
          entry.partialHoursSum += hours;
          entry.partialDays.push({ date: dateStr, hoursWorked: hours });
        }
      }
    }

    const markedDays = [...markedDaysSet].sort();
    const totalMarkedDays = markedDays.length;
    const workers = [...byWorker.values()]
      .map((entry) => {
        const fullDays = Math.max(0, totalMarkedDays - entry.absentCount - entry.partialCount);
        const workedHours = round2(fullDays * settings.standardDayHours + entry.partialHoursSum);
        const workedDays = round2(workedHours / settings.standardDayHours);
        const penaltyAmount = entry.unexcusedCount * settings.unexcusedPenalty;
        const nightShiftAmount = entry.nightShiftCount * settings.nightShiftBonus;
        return {
          workerId: entry.workerId,
          absentCount: entry.absentCount,
          excusedCount: entry.excusedCount,
          unexcusedCount: entry.unexcusedCount,
          nightShiftCount: entry.nightShiftCount,
          presentMarkedCount: entry.presentMarkedCount,
          partialCount: entry.partialCount,
          fullDays,
          workedHours,
          workedDays,
          penaltyAmount,
          nightShiftAmount,
          absentDates: entry.absentDates,
          excusedDates: entry.excusedDates,
          unexcusedDates: entry.unexcusedDates,
          nightShiftDates: entry.nightShiftDates,
          partialDays: entry.partialDays
        };
      })
      .sort((a, b) => a.workerId - b.workerId);

    return {
      month,
      startDate,
      endDate,
      standardDayHours: settings.standardDayHours,
      unexcusedPenalty: settings.unexcusedPenalty,
      nightShiftBonus: settings.nightShiftBonus,
      markedDays,
      totalMarkedDays,
      workers
    };
  }

  return {
    getSettings,
    setSettings,
    getDay,
    confirmDay,
    markAttendance,
    markBulkAttendance,
    getRates,
    setRate,
    getPenaltySync,
    setPenaltySync,
    getSummary,
    getMonthSummary: (companyId, monthInput) => getSummary(companyId, { month: monthInput })
  };
}

module.exports = {
  createAttendanceService,
  DEFAULT_STANDARD_DAY_HOURS,
  requireIsoDate,
  requireMonth,
  requireDateRange,
  requirePeriodId,
  requireDailyRate,
  requirePenaltyAmount,
  requireNightShiftBonus,
  requireStandardDayHours,
  parseHoursWorked,
  parseAbsenceReason,
  parseMarkRequest,
  parseBulkMarkRequest,
  parseRateRequest,
  parseSettingsRequest,
  parsePenaltySyncRequest,
  attendanceError
};
