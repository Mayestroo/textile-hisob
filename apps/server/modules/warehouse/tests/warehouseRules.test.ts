import { describe, expect, it } from 'vitest';

const {
  parseGrams, normalizeRollCode, formatRollCode, parsePin, parsePairingCode, parseIsoDate, gramsToKg
} = require('../warehouseRules.cjs');
const { hashPin, verifyPin } = require('../cutterAuth.cjs');

describe('warehouse rules', () => {
  it('parses kilograms to whole grams without float drift', () => {
    expect(parseGrams('25.4')).toBe(25400);
    expect(parseGrams(25.405)).toBe(25405);
    expect(parseGrams('3,2')).toBe(3200);
    expect(parseGrams('0.001')).toBe(1);
    expect(gramsToKg(parseGrams('0.1')) + gramsToKg(parseGrams('0.2'))).toBeCloseTo(0.3, 10);
  });

  it('refuses weights that are zero, negative, over the limit or finer than a gram', () => {
    for (const bad of ['0', '-1', '2000.001', '1.2345', 'abc', '', null, undefined, '1e3', ' ']) {
      expect(() => parseGrams(bad)).toThrow();
    }
    expect(parseGrams('0', { allowZero: true })).toBe(0);
  });

  it('normalizes what a scanner or a person types into one roll code', () => {
    expect(formatRollCode(123)).toBe('R-000123');
    expect(normalizeRollCode('R-000123')).toBe('R-000123');
    expect(normalizeRollCode(' r 123 ')).toBe('R-000123');
    expect(normalizeRollCode('R123')).toBe('R-000123');
    expect(normalizeRollCode('R-1234567')).toBe('R-1234567');
    for (const bad of ['', 'X-1', 'R-0', 'R-', '123', 'R-12a', 'NVPAIR:ABC']) {
      expect(() => normalizeRollCode(bad)).toThrow();
    }
  });

  it('accepts 4–6 digit PINs only', () => {
    expect(parsePin('1234')).toBe('1234');
    expect(parsePin('123456')).toBe('123456');
    for (const bad of ['123', '1234567', '12a4', '', 1234]) expect(() => parsePin(bad)).toThrow();
  });

  it('reads a pairing code with or without the QR prefix', () => {
    expect(parsePairingCode('NVPAIR:ABCDEFGHIJKLMNOP')).toBe('ABCDEFGHIJKLMNOP');
    expect(parsePairingCode('abcdefghijklmnop')).toBe('ABCDEFGHIJKLMNOP');
    expect(() => parsePairingCode('ABC')).toThrow();
    expect(() => parsePairingCode('R-000001')).toThrow();
  });

  it('validates calendar dates', () => {
    expect(parseIsoDate('2026-12-06')).toBe('2026-12-06');
    expect(() => parseIsoDate('2026-02-30')).toThrow();
  });

  it('hashes PINs so only the right PIN verifies', async () => {
    const encoded = await hashPin('4821');
    expect(encoded).not.toContain('4821');
    expect(await verifyPin('4821', encoded)).toBe(true);
    expect(await verifyPin('4822', encoded)).toBe(false);
    expect(await verifyPin('4821', 'garbage')).toBe(false);
  });
});
