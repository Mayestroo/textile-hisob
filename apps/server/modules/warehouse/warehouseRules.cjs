'use strict';

// Pure input rules for the fabric warehouse and cutting. No database access here.

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ROLL_CODE_PREFIX = 'R-';
const ROLL_CODE_DIGITS = 6;
const MAX_ROLL_KG = 2000;
const PAIRING_QR_PREFIX = 'NVPAIR:';

function warehouseError(code, statusCode, details) {
  const error = new Error(code);
  error.code = code;
  error.statusCode = statusCode;
  if (details) error.details = details;
  return error;
}

function requireUuid(value, code) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!UUID_PATTERN.test(text)) throw warehouseError(code, 400);
  return text;
}

function requireText(value, code, maxLength) {
  const text = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  if (!text || text.length > maxLength || /[\u0000-\u001f\u007f]/.test(text)) throw warehouseError(code, 400);
  return text;
}

function optionalText(value, code, maxLength) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && !value.trim()) return null;
  return requireText(value, code, maxLength);
}

function requireEntityId(value, code) {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!id || id.length > 128 || /[\u0000-\u001f\u007f]/.test(id)) throw warehouseError(code, 400);
  return id;
}

/**
 * Weight in kilograms with at most three decimals (gram precision).
 * Returned as integer grams so sums and comparisons never drift.
 */
function parseGrams(value, { code = 'INVALID_KG', allowZero = false } = {}) {
  if (!['number', 'string'].includes(typeof value)) throw warehouseError(code, 400);
  const text = String(value).trim().replace(',', '.');
  if (!/^\d{1,4}(\.\d{1,3})?$/.test(text)) throw warehouseError(code, 400);
  const [whole, fraction = ''] = text.split('.');
  const grams = Number(whole) * 1000 + Number(fraction.padEnd(3, '0'));
  if (!Number.isSafeInteger(grams) || grams > MAX_ROLL_KG * 1000 || (!allowZero && grams <= 0)) {
    throw warehouseError(code, 400);
  }
  return grams;
}

const gramsToKg = (grams) => Math.round(Number(grams)) / 1000;
const kgToGrams = (kg) => Math.round(Number(kg) * 1000);
const gramsToNumeric = (grams) => (Math.round(grams) / 1000).toFixed(3);

function formatRollCode(rollNumber) {
  return `${ROLL_CODE_PREFIX}${String(rollNumber).padStart(ROLL_CODE_DIGITS, '0')}`;
}

/**
 * Accepts what a scanner or a person types: "R-000123", "r 123", "R123".
 * Returns the canonical "R-000123" or throws INVALID_ROLL_CODE.
 */
function normalizeRollCode(value) {
  const text = typeof value === 'string' ? value.trim().toUpperCase().replace(/\s+/g, '') : '';
  const match = text.match(/^R-?(\d{1,12})$/);
  if (!match) throw warehouseError('INVALID_ROLL_CODE', 400);
  const number = Number(match[1]);
  if (!Number.isSafeInteger(number) || number <= 0) throw warehouseError('INVALID_ROLL_CODE', 400);
  return formatRollCode(number);
}

function parsePin(value) {
  const pin = typeof value === 'string' ? value.trim() : '';
  if (!/^\d{4,6}$/.test(pin)) throw warehouseError('INVALID_PIN', 400);
  return pin;
}

function parseIsoDate(value, code = 'INVALID_DATE') {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw warehouseError(code, 400);
  const date = new Date(`${text}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== text) throw warehouseError(code, 400);
  return text;
}

function parsePairingCode(value) {
  let text = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (text.startsWith(PAIRING_QR_PREFIX)) text = text.slice(PAIRING_QR_PREFIX.length);
  if (!/^[A-Z2-7]{16}$/.test(text)) throw warehouseError('INVALID_PAIRING_CODE', 400);
  return text;
}

module.exports = {
  UUID_PATTERN,
  MAX_ROLL_KG,
  PAIRING_QR_PREFIX,
  warehouseError,
  requireUuid,
  requireText,
  optionalText,
  requireEntityId,
  parseGrams,
  gramsToKg,
  kgToGrams,
  gramsToNumeric,
  formatRollCode,
  normalizeRollCode,
  parsePin,
  parseIsoDate,
  parsePairingCode
};
