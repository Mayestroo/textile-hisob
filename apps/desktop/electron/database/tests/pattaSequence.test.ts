import { describe, expect, it } from 'vitest';

const { allocatePattaNumbers, partyPattaNumbers, releasedPattaNumbers, validatePattaNumbers } = require('../../../../../packages/domain/pattaSequence.cjs');

const row = (numbers: number[], extra: Record<string, unknown> = {}) => ({
  patta_numbers_json: JSON.stringify(numbers), patta_start_number: Math.min(...numbers),
  patta_end_number: Math.max(...numbers), status: 'ACTIVE', is_closed: 0, is_archived: 0, is_reusable: 0, ...extra
});

describe('patta number allocation', () => {
  const p261 = row([2742, 2743, 2744, 2745, 2746, 2747, 2748, 2749]);
  const deleted260 = row([2741], { status: 'CLOSED', is_closed: 1, is_archived: 1, is_reusable: 1 });

  it('refills the deleted party number, then continues from the high-water mark', () => {
    const first = allocatePattaNumbers({ nextPattaNumber: 2750, pattaCount: 4, parties: [p261, deleted260] });
    expect(first).toEqual({ pattaNumbers: [2741, 2750, 2751, 2752], nextPattaNumber: 2753 });
    const reprinted = row(first.pattaNumbers);
    expect(allocatePattaNumbers({ nextPattaNumber: 2753, pattaCount: 2, parties: [p261, deleted260, reprinted] }).pattaNumbers)
      .toEqual([2753, 2754]);
  });

  it('never releases frozen, ended or month-closed archives', () => {
    const frozen = { ...deleted260, is_reusable: 0 };
    const ended = { ...deleted260, ended_at: '2026-11-30T00:00:00Z' };
    const monthClosed = { ...deleted260, month_closed_period_id: 'period-oct' };
    for (const archived of [frozen, ended, monthClosed]) {
      expect(allocatePattaNumbers({ nextPattaNumber: 2750, pattaCount: 1, parties: [p261, archived] }).pattaNumbers).toEqual([2750]);
    }
  });

  it('skips numbers still held by active parties, including month-closed unfinished ones', () => {
    const carried = row([2750, 2751], { status: 'CLOSED', is_closed: 1, month_closed_period_id: 'period-oct' });
    expect(allocatePattaNumbers({ nextPattaNumber: 2750, pattaCount: 2, parties: [carried] }).pattaNumbers).toEqual([2752, 2753]);
    expect(releasedPattaNumbers({ parties: [deleted260, row([2741])], nextPattaNumber: 2750 })).toEqual([]);
  });

  it('keeps the unused rest of a deletion reusable when a refilling party is frozen with tickets', () => {
    // A [1..4] deleted; B refilled [1, 2], got a ticket and was deleted too.
    const a = row([1, 2, 3, 4], { status: 'CLOSED', is_closed: 1, is_archived: 1, is_reusable: 1 });
    const b = row([1, 2], { status: 'CLOSED', is_closed: 1, is_archived: 1, is_reusable: 0 });
    expect(releasedPattaNumbers({ parties: [a, b], nextPattaNumber: 10 })).toEqual([3, 4]);
    // A legacy archive without an explicit list never blocks reuse.
    const legacy = { patta_start_number: 3, patta_end_number: 3, status: 'CLOSED', is_closed: 1, is_archived: 1, is_reusable: 0 };
    expect(releasedPattaNumbers({ parties: [a, b, legacy], nextPattaNumber: 10 })).toEqual([3, 4]);
  });

  it('expands legacy ranges and validates explicit lists', () => {
    expect(partyPattaNumbers({ patta_start_number: 3, patta_end_number: 5 })).toEqual([3, 4, 5]);
    expect(validatePattaNumbers([2741, 2750], 2)).toEqual([2741, 2750]);
    expect(() => validatePattaNumbers([2741, 2741], 2)).toThrow('INVALID_PATTA_NUMBERS');
    expect(() => validatePattaNumbers([2741], 2)).toThrow('INVALID_PATTA_NUMBERS');
  });
});
