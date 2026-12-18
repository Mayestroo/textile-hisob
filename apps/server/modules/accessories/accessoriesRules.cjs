'use strict';

// Pure input rules for the Accessories ("Aksesuarlar") module. No database access here.

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TELEGRAM_ID_PATTERN = /^\d{1,24}$/;
const MAX_QTY = 1_000_000_000;
const BUSINESS_TIME_ZONE = 'Asia/Tashkent';

function accessoryError(code, statusCode, details) {
  const error = new Error(code);
  error.code = code;
  error.statusCode = statusCode;
  if (details) error.details = details;
  return error;
}

function requireUuid(value, code) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!UUID_PATTERN.test(text)) throw accessoryError(code, 400);
  return text;
}

function requireText(value, code, maxLength) {
  const text = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  if (!text || text.length > maxLength || /[\u0000-\u001f\u007f]/.test(text)) {
    throw accessoryError(code, 400);
  }
  return text;
}

function optionalText(value, code, maxLength) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && !value.trim()) return null;
  return requireText(value, code, maxLength);
}

function requireEntityId(value, code) {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!id || id.length > 128 || /[\u0000-\u001f\u007f]/.test(id)) {
    throw accessoryError(code, 400);
  }
  return id;
}

function requireTelegramId(value, code = 'INVALID_TELEGRAM_ID') {
  const id = String(value ?? '').trim();
  if (!TELEGRAM_ID_PATTERN.test(id)) throw accessoryError(code, 400);
  return id;
}

/**
 * Quantity with up to 3 decimal places, kept as integer milli-units (1/1000)
 * so arithmetic never suffers from floating-point drift.
 */
function parseMilliQty(value, { code = 'INVALID_QTY', allowZero = false } = {}) {
  if (!['number', 'string'].includes(typeof value)) throw accessoryError(code, 400);
  const text = String(value).trim().replace(',', '.');
  if (!/^\d{1,9}(\.\d{1,3})?$/.test(text)) throw accessoryError(code, 400);
  const [whole, fraction = ''] = text.split('.');
  const milli = Number(whole) * 1000 + Number(fraction.padEnd(3, '0'));
  if (!Number.isSafeInteger(milli) || milli > MAX_QTY * 1000 || (!allowZero && milli <= 0)) {
    throw accessoryError(code, 400);
  }
  return milli;
}

const milliToQty = (milli) => Math.round(Number(milli || 0)) / 1000;
const qtyToMilli = (qty) => Math.round(Number(qty || 0) * 1000);
const milliToNumeric = (milli) => (Math.round(Number(milli || 0)) / 1000).toFixed(3);

function parseIsoDate(value, code = 'INVALID_DATE') {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw accessoryError(code, 400);
  const date = new Date(`${text}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== text) {
    throw accessoryError(code, 400);
  }
  return text;
}

function tashkentTodayIso(now = new Date()) {
  return now.toLocaleDateString('en-CA', { timeZone: BUSINESS_TIME_ZONE });
}

function shiftIsoDate(isoDate, days) {
  const base = new Date(`${isoDate}T00:00:00Z`);
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

module.exports = {
  UUID_PATTERN,
  TELEGRAM_ID_PATTERN,
  BUSINESS_TIME_ZONE,
  accessoryError,
  requireUuid,
  requireText,
  optionalText,
  requireEntityId,
  requireTelegramId,
  parseMilliQty,
  milliToQty,
  qtyToMilli,
  milliToNumeric,
  parseIsoDate,
  tashkentTodayIso,
  shiftIsoDate
};
