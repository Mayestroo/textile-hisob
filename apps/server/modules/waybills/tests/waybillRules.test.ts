import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  computeWaybillHash,
  computeWaybillTotals,
  formatWaybillNo,
  normalizeAdjustmentDelta,
  normalizePackLabel,
  parseIsoDate,
  parseOptionalNonNegativeDecimal,
  parsePositiveInt
} = require('../waybillRules.cjs');
const { isWaybillsPath } = require('../../../../desktop/electron/sync/syncClient.cjs');

describe('waybillRules', () => {
  it('formats sequential waybill numbers cleanly', () => {
    expect(formatWaybillNo(2026, 1)).toBe('YX-2026-0001');
    expect(formatWaybillNo(2026, 42)).toBe('YX-2026-0042');
    expect(formatWaybillNo(2026, 12345)).toBe('YX-2026-12345');
  });

  it('validates positive integers and dates strictly', () => {
    expect(parsePositiveInt(10)).toBe(10);
    expect(parsePositiveInt('250')).toBe(250);
    expect(() => parsePositiveInt(0)).toThrow();
    expect(() => parsePositiveInt(-5)).toThrow();
    expect(() => parsePositiveInt(1.5)).toThrow();
    expect(parseIsoDate('2026-12-28')).toBe('2026-12-28');
    expect(() => parseIsoDate('2026-02-30')).toThrow();
    expect(() => parseIsoDate('28.12.2026')).toThrow();
  });

  it('parses optional decimals with comma or dot', () => {
    expect(parseOptionalNonNegativeDecimal('')).toBeNull();
    expect(parseOptionalNonNegativeDecimal('12,50')).toBe(12.5);
    expect(parseOptionalNonNegativeDecimal('15000.25')).toBe(15000.25);
    expect(() => parseOptionalNonNegativeDecimal('-1')).toThrow();
    expect(() => parseOptionalNonNegativeDecimal('12.345')).toThrow();
  });

  it('computes totals with and without optional prices', () => {
    const items = [
      { modelId: 'm1', qty: 100, packCount: 2, unitPrice: 50000 },
      { modelId: 'm2', qty: 40, packCount: 1.5, unitPrice: null }
    ];
    const withoutPrices = computeWaybillTotals(items, false);
    expect(withoutPrices.totalQty).toBe(140);
    expect(withoutPrices.totalPacks).toBe(3.5);
    expect(withoutPrices.totalAmount).toBeNull();
    expect(withoutPrices.items[0].unitPrice).toBeNull();
    expect(withoutPrices.items[0].lineTotal).toBeNull();

    const withPrices = computeWaybillTotals(items, true);
    expect(withPrices.totalQty).toBe(140);
    expect(withPrices.totalAmount).toBe(5000000);
    expect(withPrices.items[0].lineTotal).toBe(5000000);
    expect(withPrices.items[1].lineTotal).toBeNull();
  });

  it('counts shared bags (packLabel) once and combines cleanly with unlabeled packCount', () => {
    expect(normalizePackLabel('  Qop   1 ')).toBe('Qop 1');
    expect(normalizePackLabel('   ')).toBeNull();
    expect(() => normalizePackLabel('a'.repeat(41))).toThrow();

    const mixed = computeWaybillTotals([
      { modelId: 'm1', qty: 30, packLabel: '1', packCount: 1, unitPrice: null },
      { modelId: 'm1', qty: 40, packLabel: '1', packCount: 1, unitPrice: null },
      { modelId: 'm2', qty: 21, packLabel: ' 1 ', packCount: null, unitPrice: null },
      { modelId: 'm3', qty: 50, packLabel: 'Qop 2', packCount: null, unitPrice: null },
      { modelId: 'm4', qty: 10, packLabel: null, packCount: 3, unitPrice: null }
    ], false);

    // Distinct labeled bags: "1" and "Qop 2" (2 bags) + 3 unlabeled dedicated bags = 5
    expect(mixed.totalQty).toBe(151);
    expect(mixed.totalPacks).toBe(5);
    expect(mixed.items[0].packLabel).toBe('1');
    expect(mixed.items[0].packCount).toBeNull();
    expect(mixed.items[2].packLabel).toBe('1');
    expect(mixed.items[4].packLabel).toBeNull();
    expect(mixed.items[4].packCount).toBe(3);

    // Case-insensitive uniqueness: "qop 1" and "QOP  1" are the same physical bag
    const ci = computeWaybillTotals([
      { modelId: 'm1', qty: 10, packLabel: 'qop 1', packCount: null, unitPrice: null },
      { modelId: 'm2', qty: 15, packLabel: 'QOP  1', packCount: null, unitPrice: null }
    ], false);
    expect(ci.totalPacks).toBe(1);
  });

  it('produces deterministic SHA-256 snapshot hashes independent of key order', () => {
    const h1 = computeWaybillHash({ b: 2, a: 1, items: [{ z: 9, y: 8 }] });
    const h2 = computeWaybillHash({ a: 1, b: 2, items: [{ y: 8, z: 9 }] });
    expect(h1).toBe(h2);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
  });

  it('normalizes adjustment deltas by kind', () => {
    expect(normalizeAdjustmentDelta('RETURN', 50)).toBe(50);
    expect(() => normalizeAdjustmentDelta('RETURN', -10)).toThrow();
    expect(normalizeAdjustmentDelta('DEFECT_WRITEOFF', 15)).toBe(-15);
    expect(normalizeAdjustmentDelta('OPENING_BALANCE', -1200)).toBe(-1200);
    expect(normalizeAdjustmentDelta('ADJUST', 30)).toBe(30);
    expect(() => normalizeAdjustmentDelta('ADJUST', 0)).toThrow();
  });
});

describe('isWaybillsPath allowlist', () => {
  it('allows valid waybill endpoints including URL-encoded Cyrillic model IDs and spaced searches', () => {
    expect(isWaybillsPath('/api/waybills/balance')).toBe(true);
    expect(isWaybillsPath('/api/waybills/balance?fromDate=2026-12-01&toDate=2026-12-28')).toBe(true);
    expect(isWaybillsPath('/api/waybills/models/%D0%B1%D1%83%D1%85%D0%BE%D1%80%D0%BE/ledger')).toBe(true);
    expect(isWaybillsPath('/api/waybills/list?status=ISSUED')).toBe(true);
    expect(isWaybillsPath('/api/waybills/list?search=Toshkent+ombor&status=ISSUED')).toBe(true);
    expect(isWaybillsPath('/api/waybills/create')).toBe(true);
  });

  it('blocks traversal, other API paths, and malformed URLs', () => {
    expect(isWaybillsPath('/api/waybills/../sync/bootstrap')).toBe(false);
    expect(isWaybillsPath('/api/waybills/%2e%2e/sync')).toBe(false);
    expect(isWaybillsPath('/api/waybills/a%2fb')).toBe(false);
    expect(isWaybillsPath('/api/accessories/catalog')).toBe(false);
    expect(isWaybillsPath('https://evil.example/api/waybills/list')).toBe(false);
  });
});
