'use strict';

const crypto = require('node:crypto');

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ADJUSTMENT_KINDS = Object.freeze(['OPENING_BALANCE', 'RETURN', 'DEFECT_WRITEOFF', 'ADJUST']);
const PRINT_EVENT_TYPES = Object.freeze(['PRINT_COMPLETED', 'PRINT_CANCELLED', 'REPRINTED', 'EXPORTED']);
const MAX_ITEMS_PER_WAYBILL = 200;
const MAX_QTY = 10_000_000;
const MAX_MONEY = 1e12;

function waybillError(code, statusCode = 400, details = null, message = null) {
  const err = new Error(message || code);
  err.code = code;
  err.statusCode = statusCode;
  if (details !== null && details !== undefined) err.details = details;
  return err;
}

function requireUuid(value, code = 'INVALID_UUID') {
  const text = String(value ?? '').trim().toLowerCase();
  if (!UUID_PATTERN.test(text)) throw waybillError(code, 400);
  return text;
}

function optionalUuid(value, code = 'INVALID_UUID') {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  return requireUuid(value, code);
}

function requireEntityId(value, code = 'INVALID_ENTITY_ID') {
  const text = String(value ?? '').trim();
  if (!text || text.length > 128 || /[\u0000-\u001f\u007f]/.test(text)) {
    throw waybillError(code, 400);
  }
  return text;
}

function requireText(value, code, maxLen = 200) {
  const text = String(value ?? '').trim();
  if (!text || text.length > maxLen || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(text)) {
    throw waybillError(code, 400);
  }
  return text;
}

function optionalText(value, code, maxLen = 200) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (!text) return null;
  if (text.length > maxLen || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(text)) {
    throw waybillError(code, 400);
  }
  return text;
}

function normalizePackLabel(value, code = 'INVALID_PACK_LABEL') {
  if (value === undefined || value === null) return null;
  const text = String(value).trim().replace(/\s+/g, ' ');
  if (!text) return null;
  if (text.length > 40 || /[\u0000-\u001f\u007f]/.test(text)) {
    throw waybillError(code, 400);
  }
  return text;
}

function parsePositiveInt(value, code = 'INVALID_QTY', max = MAX_QTY) {
  const num = typeof value === 'number' ? value : Number(String(value ?? '').trim());
  if (!Number.isSafeInteger(num) || num <= 0 || num > max) {
    throw waybillError(code, 400);
  }
  return num;
}

function parseSignedNonZeroInt(value, code = 'INVALID_QTY', max = MAX_QTY) {
  const num = typeof value === 'number' ? value : Number(String(value ?? '').trim());
  if (!Number.isSafeInteger(num) || num === 0 || Math.abs(num) > max) {
    throw waybillError(code, 400);
  }
  return num;
}

function parseOptionalNonNegativeDecimal(value, code = 'INVALID_DECIMAL', max = MAX_MONEY) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const raw = String(value).trim().replace(',', '.');
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(raw)) throw waybillError(code, 400);
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0 || num > max) throw waybillError(code, 400);
  return Math.round(num * 100) / 100;
}

function parseIsoDate(value, code = 'INVALID_DATE') {
  const text = String(value ?? '').trim();
  if (!ISO_DATE_PATTERN.test(text)) throw waybillError(code, 400);
  const d = new Date(`${text}T00:00:00Z`);
  if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0, 10) !== text) {
    throw waybillError(code, 400);
  }
  return text;
}

function tashkentTodayIso(now = new Date()) {
  return now.toLocaleDateString('en-CA', { timeZone: 'Asia/Tashkent' });
}

function formatWaybillNo(year, seqNumber) {
  return `YX-${year}-${String(seqNumber).padStart(4, '0')}`;
}

function round2(value) {
  return Math.round(Number(value || 0) * 100) / 100;
}

function canonicalJson(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return JSON.stringify(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

function computeWaybillHash(snapshot) {
  return crypto.createHash('sha256').update(canonicalJson(snapshot), 'utf8').digest('hex');
}

function computeWaybillTotals(items, showPrices) {
  let totalQty = 0;
  let unlabeledPackSum = 0;
  let hasUnlabeledPacks = false;
  const labeledBags = new Set();
  let totalAmount = 0;
  let hasAnyAmount = false;

  const normalized = items.map((item, idx) => {
    const qty = item.qty;
    totalQty += qty;
    const packLabel = item.packLabel ? String(item.packLabel).trim().replace(/\s+/g, ' ') : null;
    let packCount = null;
    if (packLabel) {
      // Multiple items sharing the same bag/sack label count as 1 physical bag.
      labeledBags.add(packLabel.toLowerCase());
      packCount = null;
    } else if (item.packCount !== null && item.packCount !== undefined) {
      hasUnlabeledPacks = true;
      packCount = item.packCount;
      unlabeledPackSum = round2(unlabeledPackSum + item.packCount);
    }
    let lineTotal = null;
    if (showPrices && item.unitPrice !== null && item.unitPrice !== undefined) {
      lineTotal = round2(qty * item.unitPrice);
      hasAnyAmount = true;
      totalAmount = round2(totalAmount + lineTotal);
    }
    return {
      ...item,
      lineNo: idx + 1,
      packLabel,
      packCount,
      unitPrice: showPrices ? item.unitPrice : null,
      lineTotal
    };
  });

  const hasAnyPacks = labeledBags.size > 0 || hasUnlabeledPacks;
  const totalPacks = hasAnyPacks ? round2(labeledBags.size + unlabeledPackSum) : null;

  return {
    items: normalized,
    itemCount: normalized.length,
    totalQty,
    totalPacks,
    totalAmount: showPrices && hasAnyAmount ? totalAmount : null
  };
}

function normalizeAdjustmentDelta(kind, rawQty) {
  if (!ADJUSTMENT_KINDS.includes(kind)) throw waybillError('INVALID_ADJUSTMENT_KIND', 400);
  if (kind === 'RETURN') {
    return parsePositiveInt(rawQty, 'INVALID_QTY');
  }
  if (kind === 'DEFECT_WRITEOFF') {
    return -parsePositiveInt(rawQty, 'INVALID_QTY');
  }
  return parseSignedNonZeroInt(rawQty, 'INVALID_QTY');
}

function normalizeDateString(val) {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString().slice(0, 10);
  return String(val).slice(0, 10);
}

module.exports = {
  ADJUSTMENT_KINDS,
  PRINT_EVENT_TYPES,
  MAX_ITEMS_PER_WAYBILL,
  waybillError,
  requireUuid,
  optionalUuid,
  requireEntityId,
  requireText,
  optionalText,
  normalizePackLabel,
  parsePositiveInt,
  parseSignedNonZeroInt,
  parseOptionalNonNegativeDecimal,
  parseIsoDate,
  tashkentTodayIso,
  formatWaybillNo,
  round2,
  canonicalJson,
  computeWaybillHash,
  computeWaybillTotals,
  normalizeAdjustmentDelta,
  normalizeDateString
};
