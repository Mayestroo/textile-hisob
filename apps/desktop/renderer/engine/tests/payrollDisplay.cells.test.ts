import { describe, expect, it } from 'vitest';
import { payrollDisplay } from '../payrollDisplay';

const model: any = {
  id: 'm', name: 'Model', hisobSheetName: 'm-hisob', title: '', party: '', color: '', size: '', pattaOpsOrder: [],
  operations: [{ id: 'o1', name: 'Sew', rate: 7 }, { id: 'o2', name: 'Cut', rate: 3 }, { id: 'o3', name: 'Pack', rate: 1 }],
  hisobQuantities: { 7: { Sew: 4, Cut: 2 }, 8: { Pack: 5 } }
};
const workers: any[] = [{ id: 7, name: 'A', staj: 0, avans: 0, jarima: 0 }, { id: 8, name: 'B', staj: 0, avans: 0, jarima: 0 }];
const valuation: any = {
  companyId: 'c', period: { periodId: 'P', isClosed: false }, accountingStatus: 'COMPLETE', syncStatus: 'CURRENT',
  accountingReasons: [],
  tariffs: [{ id: 'm', operations: [{ name: 'Sew', rate: 7 }, { name: 'Cut', rate: 3 }, { name: 'Pack', rate: null }] }],
  workers: [{ workerId: 7, gross: 34, net: 34, models_breakdown: { m: { name: 'Model', earnings: 34, operations: [
    { name: 'Sew', qty: 2, amount: 14 }, { name: 'Cut', qty: 2, amount: 6 }, { name: 'Sew', qty: 2, amount: 14 }
  ] } } }]
};

describe('payroll display cells', () => {
  it('answers single cells without building the record of every cell', () => {
    const display = payrollDisplay([model], workers, valuation, 'c', 'P');
    // Repeated lines for one operation are summed, as before.
    expect(display.cellAmount('m', 7, 'Sew')).toBe(28);
    expect(display.cellQuantity('m', 7, 'Sew')).toBe(4);
    expect(display.cellAmount('m', 7, 'Pack')).toBe(0);
    // Worker 8 has no valuation: unknown money and quantity.
    expect(display.cellAmount('m', 8, 'Sew')).toBeNull();
    expect(display.cellQuantity('m', 8, 'Sew')).toBeNull();
    expect(display.isUnknownCell('m', 8, 'Sew')).toBe(true);
    expect(display.isUnknownCell('m', 7, 'Sew')).toBe(false);
    // Cells outside the report read as absent, like a missing record key.
    expect(display.cellAmount('m', 99, 'Sew')).toBeUndefined();
    expect(display.cellAmount('other', 7, 'Sew')).toBeUndefined();
    expect(display.isUnknownCell('m', 7, 'Nope')).toBe(false);
  });

  it('keeps the record fields readable, consistent and out of enumeration', () => {
    const display = payrollDisplay([model], workers, valuation, 'c', 'P');
    expect(Object.keys(display)).not.toEqual(expect.arrayContaining(['cellAmounts']));
    expect(display.cellAmounts[display.key('m', 7, 'Sew')]).toBe(28);
    expect(display.cellQuantities[display.key('m', 8, 'Pack')]).toBeNull();
    expect(display.unknown.has(display.key('m', 8, 'Cut'))).toBe(true);
    expect(display.unknown.size).toBe(3);
    expect(Object.keys(display.cellAmounts)).toHaveLength(6);
    expect(display.cellAmounts).toBe(display.cellAmounts);
  });

  it('values legacy workbooks from grid quantities and never reports unknown money', () => {
    const display = payrollDisplay([model], workers, valuation, undefined, 'P');
    expect(display.cellQuantity('m', 7, 'Sew')).toBe(4);
    expect(display.cellAmount('m', 7, 'Sew')).toBe(28);
    expect(display.cellAmount('m', 8, 'Pack')).toBe(5);
    expect(display.cellAmount('m', 8, 'Sew')).toBe(0);
    expect(display.isUnknownCell('m', 8, 'Sew')).toBe(false);
    expect(display.unknown.size).toBe(0);
  });
});
