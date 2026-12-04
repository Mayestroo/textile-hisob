import { beforeEach, describe, expect, it, vi } from 'vitest';
import { applyProjectionDelta, readWorkbookProjectionData, replaceEqualDeep, resetProjectionDeltaBase } from '../projectionDelta';

declare const require: (id: string) => any;
const { createProjectionDeltaEncoder } = require('../../../electron/database/readers/projectionDelta.cjs');

const companyId = 'company-a';

function ticket(id: string, qty = 1, extra: Record<string, unknown> = {}) {
  return { id, companyId, modelId: 'm1', pattaNumber: Number(id.replace(/\D/g, '')) || 0, qty, status: 'CONFIRMED',
    entries: [{ entryId: `${id}-e1`, opName: 'Sew', workerId: 1, qty }], ...extra };
}

function projection(tickets: any[], extra: Record<string, unknown> = {}) {
  return {
    companyId,
    workers: [{ id: 1, name: 'W' }],
    models: [{ id: 'm1', name: 'Model', hisobQuantities: {} }],
    printedPartyHistory: [{ id: 'p1', partyNumber: '1' }],
    submittedTickets: tickets,
    currentPeriod: { id: 'period-1', isClosed: false },
    nextPattaNumber: 10,
    payrollValuation: { companyId, workers: [] },
    projections: { heavy: 'main-process only' },
    ...extra
  };
}

/** A fake main process: every read is a full SQLite read pushed through the real encoder. */
function fakeMain() {
  const encoder = createProjectionDeltaEncoder();
  let current: any = projection([]);
  const dbRead = vi.fn(async (requestedCompanyId: string, options?: any) => {
    // Structured clone, as IPC would.
    const data = JSON.parse(JSON.stringify(current));
    if (options?.delta !== true) return { success: true, data };
    const encoded = encoder.encode(`1:${requestedCompanyId}`, data, options.baseToken);
    return encoded.kind === 'full'
      ? { success: true, data: encoded.data, projectionToken: encoded.token }
      : { success: true, delta: encoded, projectionToken: encoded.token };
  });
  return {
    eAPI: { dbRead },
    dbRead,
    set(next: any) { current = next; },
    expected() { const { projections: _omitted, ...rest } = JSON.parse(JSON.stringify(current)); return rest; }
  };
}

function seededRandom(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

describe('workbook projection delta', () => {
  beforeEach(() => resetProjectionDeltaBase());

  it('reconstructs the exact full projection across random edits, inserts, deletes and reorders', async () => {
    const main = fakeMain();
    const random = seededRandom(7);
    let tickets = Array.from({ length: 40 }, (_, index) => ticket(`t${String(index).padStart(3, '0')}`));
    let nextId = 40;
    for (let step = 0; step < 150; step += 1) {
      const roll = random();
      tickets = tickets.map((item) => ({ ...item }));
      if (roll < 0.3 && tickets.length) {
        const index = Math.floor(random() * tickets.length);
        tickets[index] = { ...tickets[index], qty: tickets[index].qty + 1, status: random() < 0.5 ? 'PENDING_SYNC' : 'CONFIRMED' };
      } else if (roll < 0.5) {
        const position = Math.floor(random() * (tickets.length + 1));
        tickets.splice(position, 0, ticket(`t${String(nextId++).padStart(3, '0')}`));
      } else if (roll < 0.65 && tickets.length) {
        tickets.splice(Math.floor(random() * tickets.length), 1);
      } else if (roll < 0.72) {
        tickets.reverse();
      }
      const extra = random() < 0.2 ? { nextPattaNumber: 10 + step } : {};
      main.set(projection(tickets, extra));
      const result = await readWorkbookProjectionData(main.eAPI, companyId);
      expect(result.success).toBe(true);
      expect(result.data).toEqual(main.expected());
    }
    // After the first read every response was a delta, none fell back to full.
    const fullReads = main.dbRead.mock.calls.filter(([, options]) => !options?.baseToken).length;
    expect(fullReads).toBe(1);
  });

  it('ships only what changed and keeps unchanged tickets and sections by reference', async () => {
    const main = fakeMain();
    const tickets = Array.from({ length: 5 }, (_, index) => ticket(`t${index}`));
    main.set(projection(tickets));
    const first = (await readWorkbookProjectionData(main.eAPI, companyId)).data!;
    expect(first).not.toHaveProperty('projections');

    main.set(projection([...tickets.slice(0, 2), ticket('t2', 9), ...tickets.slice(3)]));
    const second = (await readWorkbookProjectionData(main.eAPI, companyId)).data!;
    const response = await main.dbRead.mock.results[main.dbRead.mock.results.length - 1].value as any;
    expect(response.delta.tickets.upserts.map((item: any) => item.id)).toEqual(['t2']);
    expect(Object.keys(response.delta.sections)).toEqual([]);
    expect(response.delta.tickets.order).toBeUndefined();
    expect(second.submittedTickets![0]).toBe(first.submittedTickets![0]);
    expect(second.submittedTickets![2]).not.toBe(first.submittedTickets![2]);
    expect(second.workers).toBe(first.workers);

    // Nothing changed: the very same projection object comes back.
    const third = (await readWorkbookProjectionData(main.eAPI, companyId)).data!;
    expect(third).toBe(second);
  });

  it('falls back to one full read when a delta does not apply to the held base', async () => {
    const main = fakeMain();
    main.set(projection([ticket('t1')]));
    await readWorkbookProjectionData(main.eAPI, companyId);
    // Another caller's read advances the main-process snapshot behind this reader's back.
    resetProjectionDeltaBase(companyId);
    main.set(projection([ticket('t1', 2), ticket('t2')]));
    const result = await readWorkbookProjectionData(main.eAPI, companyId);
    expect(result.data).toEqual(main.expected());

    const staleDelta = {
      kind: 'delta', token: 'next', baseToken: 'not-the-held-base', sections: {}, removedSections: [],
      tickets: { upserts: [], removedIds: [] }
    };
    const dbRead = vi.fn()
      .mockResolvedValueOnce({ success: true, delta: staleDelta, projectionToken: 'next' })
      .mockResolvedValueOnce({ success: true, data: projection([ticket('t9')]), projectionToken: 'fresh' });
    const recovered = await readWorkbookProjectionData({ dbRead }, companyId);
    expect(dbRead).toHaveBeenCalledTimes(2);
    expect(dbRead.mock.calls[1][1]).toEqual({ delta: true });
    expect(recovered.data!.submittedTickets!.map((item: any) => item.id)).toEqual(['t9']);
  });

  it('never keeps another company projection as a delta base', async () => {
    const dbRead = vi.fn().mockResolvedValue({ success: true, data: projection([], { companyId: 'company-b' }), projectionToken: 'x' });
    const result = await readWorkbookProjectionData({ dbRead }, companyId);
    expect(result.data!.companyId).toBe('company-b');
    await readWorkbookProjectionData({ dbRead }, companyId);
    expect(dbRead.mock.calls[1][1]).toEqual({ delta: true });
  });

  it('rejects a delta whose ticket list cannot be rebuilt', () => {
    const base = projection([ticket('t1')]);
    expect(applyProjectionDelta(base, {
      kind: 'delta', token: 'b', baseToken: 'a', sections: {}, removedSections: [],
      tickets: { upserts: [], removedIds: [], order: ['t1', 'missing'] }
    })).toBeNull();
  });

  it('replaceEqualDeep shares equal subtrees and returns the previous value when nothing changed', () => {
    const previous = { a: [1, { b: 2 }], c: { d: 'x' } };
    expect(replaceEqualDeep(previous, JSON.parse(JSON.stringify(previous)))).toBe(previous);
    const next = replaceEqualDeep(previous, { a: [1, { b: 3 }], c: { d: 'x' } });
    expect(next).not.toBe(previous);
    expect(next.c).toBe(previous.c);
    expect(next.a).toEqual([1, { b: 3 }]);
  });
});

describe('projection delta encoder fast path', () => {
  it('answers an unchanged cached projection with an empty delta without re-serializing it', () => {
    const encoder = createProjectionDeltaEncoder();
    const data = projection([ticket('t1')]);
    const first = encoder.encode('1:company-a', data, undefined);
    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      const second = encoder.encode('1:company-a', data, first.token);
      expect(second).toMatchObject({ kind: 'delta', baseToken: first.token, sections: {}, tickets: { upserts: [], removedIds: [] } });
      expect(stringify).not.toHaveBeenCalled();
      // The fresh token keeps working as the base for the next read.
      const changed = encoder.encode('1:company-a', projection([ticket('t1', 5)]), second.token);
      expect(changed.kind).toBe('delta');
      expect(changed.tickets.upserts.map((item: any) => item.id)).toEqual(['t1']);
    } finally {
      stringify.mockRestore();
    }
  });
});
