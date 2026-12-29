import { describe, expect, it } from 'vitest';
import {
  computePackStats,
  formatPackLabelDisplay,
  groupItemsByPack,
  type WaybillItem
} from '../waybillApi';

function makeItem(overrides: Partial<WaybillItem>): WaybillItem {
  return {
    itemId: 'i1',
    waybillId: 'w1',
    lineNo: 1,
    modelId: 'm1',
    modelName: 'BODY-LONG',
    partyRecordId: 'p1',
    partyNumber: '11',
    color: 'Меланж',
    size: 'M',
    qty: 30,
    packCount: null,
    packLabel: null,
    unitPrice: null,
    lineTotal: null,
    note: null,
    createdAt: '2026-12-29T03:00:00Z',
    ...overrides
  };
}

describe('waybill mixed-bag helpers', () => {
  it('formats numeric and named pack labels nicely', () => {
    expect(formatPackLabelDisplay('1')).toBe('1-qop');
    expect(formatPackLabelDisplay(' 2 ')).toBe('2-qop');
    expect(formatPackLabelDisplay('Qop A')).toBe('Qop A');
    expect(formatPackLabelDisplay('')).toBe('');
  });

  it('counts shared bags once and adds unlabeled packCount', () => {
    const stats = computePackStats([
      { packLabel: '1', packCount: '' },
      { packLabel: ' 1 ', packCount: '1' },
      { packLabel: 'Qop 2', packCount: '' },
      { packLabel: '', packCount: '3' }
    ]);
    expect(stats.sharedBagCount).toBe(2);
    expect(stats.unlabeledPackSum).toBe(3);
    expect(stats.totalPacks).toBe(5);
    expect(stats.distinctLabels).toEqual(['1', 'Qop 2']);
  });

  it('groups items by bag label sorted naturally', () => {
    const groups = groupItemsByPack([
      makeItem({ itemId: '1', packLabel: '2', modelName: 'DZ-270', size: 'XL', qty: 21 }),
      makeItem({ itemId: '2', packLabel: '1', modelName: 'BODY-LONG', size: 'M', qty: 30 }),
      makeItem({ itemId: '3', packLabel: '1', modelName: 'BODY-LONG', size: 'L', qty: 40 }),
      makeItem({ itemId: '4', packLabel: null, packCount: 2, modelName: 'TOP', qty: 10 })
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({ displayLabel: '1-qop', lineCount: 2, totalQty: 70 });
    expect(groups[1]).toMatchObject({ displayLabel: '2-qop', lineCount: 1, totalQty: 21 });
  });
});
