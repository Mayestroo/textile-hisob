import { describe, expect, it } from 'vitest';
import { formatUzPlate, splitUzPlate } from '../waybillApi';

describe('formatUzPlate and splitUzPlate', () => {
  it('formats individual Uzbekistan plates while typing and complete', () => {
    expect(formatUzPlate('80')).toBe('80');
    expect(formatUzPlate('80a')).toBe('80 A');
    expect(formatUzPlate('80a123')).toBe('80 A 123');
    expect(formatUzPlate('80a123bb')).toBe('80 A 123 BB');
    expect(formatUzPlate('01 A 777 AA')).toBe('01 A 777 AA');
  });

  it('formats legal/company truck plates', () => {
    expect(formatUzPlate('80123')).toBe('80 123');
    expect(formatUzPlate('80123a')).toBe('80 123 A');
    expect(formatUzPlate('80123aaa')).toBe('80 123 AAA');
  });

  it('keeps non-standard/foreign plates readable', () => {
    expect(formatUzPlate('kz 123 abc')).toBe('KZ 123 ABC');
    expect(formatUzPlate('')).toBe('');
  });

  it('splits Uzbekistan plates into region and main number', () => {
    expect(splitUzPlate('80A123BB')).toEqual({ region: '80', number: 'A 123 BB', isUz: true });
    expect(splitUzPlate('80123AAA')).toEqual({ region: '80', number: '123 AAA', isUz: true });
    expect(splitUzPlate('KZ 123')).toEqual({ region: '', number: 'KZ 123', isUz: false });
  });
});
