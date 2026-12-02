import { describe, expect, it, vi } from 'vitest';
import { allocatePattaNumbers, buildBatchSettingsPayload, buildBatchPrintMutation, buildPattaPreviewNumbers, findNextPartyNumber, removePattaSizeFromBatchConfigs } from '../pattaBatch';
import { buildPartyWorkSummary } from '../../domain/pattaQuantity';

describe(' patta batch command payloads', () => {
  const models: any[] = [
    { id: 'model-a', name: 'Model A', title: 'Model A', color: 'Qora' },
    { id: 'model-b', name: 'Model B', title: 'Model B', color: 'Ko\'k' }
  ];

  it('creates bounded party summaries, cumulative totals, and reset settings for a batch', () => {
    vi.stubGlobal('crypto', { randomUUID: () => '00000000-0000-4000-8000-000000000501' });
    const state: any = {
      models,
      workers: [],
      nextPartyNumber: 1,
      nextPattaNumber: 1,
      availableSizes: ['M', 'L'],
      batchSettingsPrintRevision: 4,
      pattaBatchConfigs: {
        'model-a': { partyNumber: '1', isCustomParty: false, totalIshSoni: '972', color: 'Qora', sizes: { M: '9', L: '' } },
        'model-b': { partyNumber: '', isCustomParty: false, totalIshSoni: '', color: 'Ko\'k', sizes: { M: '' } }
      },
      printedPartyHistory: [],
      submittedTickets: [],
      deletedPartyIds: []
    };
    const result = buildBatchPrintMutation(state, [{
      modelId: 'model-a', partyNumber: '1', pattaCount: 9,
      ...buildPartyWorkSummary(972, 9), sizes: { M: '9' }, color: 'Qora'
    }], new Date('2026-09-23T10:00:00.000Z'));

    expect(result.batchId).toMatch(/^batch_/);
    expect(result.batchSettingsBaseRevision).toBe(4);
    expect(result.parties).toHaveLength(1);
    expect(result.parties[0]).toMatchObject({
      id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i),
      partyNumber: '1',
      modelId: 'model-a',
      pattaCount: 9,
      ishSoniPerPatta: 108,
      totalIshSoni: 972,
      ishSoni: 972,
      cumulativePattaCount: 9,
      cumulativeIshSoni: 972,
      serverRevision: 0
    });
    expect(result.settings.configs.find((config) => config.modelId === 'model-a')?.sizes).toEqual({ M: '', L: '' });
    expect(result.nextPartyNumber).toBe(2);
  });

  it('preserves current batch settings by company and model', () => {
    const settings = buildBatchSettingsPayload({
      models,
      workers: [],
      nextPartyNumber: 1,
      nextPattaNumber: 1,
      availableSizes: ['M'],
      batchSettingsPrintRevision: 0,
      pattaBatchConfigs: { 'model-a': { partyNumber: '2', isCustomParty: true, totalIshSoni: '25', sizes: { M: '1' } } },
      printedPartyHistory: [],
      submittedTickets: [],
      deletedPartyIds: [],
      reusablePattaRanges: []
    });
    expect(settings).toMatchObject({ availableSizes: ['M'], configs: [expect.objectContaining({ modelId: 'model-a', partyNumber: '2', isCustomParty: true })] });
  });

  it('uses the synchronized series counter independently of closed-party history', () => {
    vi.stubGlobal('crypto', { randomUUID: () => '00000000-0000-4000-8000-000000000502' });
    const history = [{
      id: 'closed-party', partyNumber: '1', modelId: 'model-a', modelName: 'Model A', color: 'Qora',
      pattaCount: 12, cumulativePattaCount: 577, pattaStartNumber: 566, pattaEndNumber: 577,
      ishSoni: 100, cumulativeIshSoni: 100, printedAt: '2026-09-20T10:00:00.000Z', isClosed: true
    }];
    const state: any = {
      models, workers: [], nextPartyNumber: 2, nextPattaNumber: 13,
      availableSizes: ['M'],
      batchSettingsPrintRevision: 0,
      pattaBatchConfigs: { 'model-b': { partyNumber: '2', isCustomParty: false, totalIshSoni: '100', color: 'Qora', sizes: { M: '12' } } },
      printedPartyHistory: history, submittedTickets: [], deletedPartyIds: []
    };
    const result = buildBatchPrintMutation(state, [{
      modelId: 'model-b', partyNumber: '2', pattaCount: 12,
      ...buildPartyWorkSummary(120, 12), sizes: { M: '12' }, color: 'Qora'
    }], new Date('2026-10-06T10:00:00.000Z'));

    expect(result.parties[0]).toMatchObject({ pattaStartNumber: 13, pattaEndNumber: 24 });
    expect(result.nextPattaNumber).toBe(25);
  });

  it('reuses free patta numbers from an archived party without overlapping active ranges', () => {
    let id = 0;
    vi.stubGlobal('crypto', { randomUUID: () => `00000000-0000-4000-8000-${String(++id).padStart(12, '0')}` });
    const history: any[] = [
      { id: 'archived', partyNumber: '20', modelId: 'model-a', pattaCount: 12, cumulativePattaCount: 12,
        pattaStartNumber: 1, pattaEndNumber: 12, ishSoni: 0, cumulativeIshSoni: 0, printedAt: '', isClosed: true, isArchived: true },
      { id: 'active-one', partyNumber: '21', modelId: 'model-a', pattaCount: 4, cumulativePattaCount: 4,
        pattaStartNumber: 1, pattaEndNumber: 4, ishSoni: 0, cumulativeIshSoni: 0, printedAt: '' },
      { id: 'active-two', partyNumber: '22', modelId: 'model-b', pattaCount: 2, cumulativePattaCount: 8,
        pattaStartNumber: 7, pattaEndNumber: 8, ishSoni: 0, cumulativeIshSoni: 0, printedAt: '' }
    ];
    const state: any = {
      models, workers: [], nextPartyNumber: 1, nextPattaNumber: 13,
      availableSizes: ['M'],
      batchSettingsPrintRevision: 0,
      pattaBatchConfigs: {},
      printedPartyHistory: history, submittedTickets: [], deletedPartyIds: [], reusablePattaRanges: [{ start: 1, end: 12 }]
    };

    const result = buildBatchPrintMutation(state, [
      { modelId: 'model-a', partyNumber: '1', pattaCount: 3, ...buildPartyWorkSummary(30, 3), color: 'Qora' },
      { modelId: 'model-b', partyNumber: '2', pattaCount: 3, ...buildPartyWorkSummary(30, 3), color: 'Ko\'k' }
    ], new Date('2026-10-07T10:00:00.000Z'));

    // Every free number is refilled individually (no gap stays empty).
    expect(result.parties.map((party) => party.pattaNumbers)).toEqual([[5, 6, 9], [10, 11, 12]]);
    expect(result.parties.map((party) => [party.pattaStartNumber, party.pattaEndNumber])).toEqual([[5, 9], [10, 12]]);
    expect(result.nextPattaNumber).toBe(13);
  });

  it('makes archived party numbers available for reuse', () => {
    expect(findNextPartyNumber([
      { id: 'archived', partyNumber: '1', modelId: 'model-a', modelName: 'Model A', color: 'Qora', pattaCount: 1, cumulativePattaCount: 1,
        ishSoni: 0, cumulativeIshSoni: 0, printedAt: '', isClosed: true, isArchived: true },
      { id: 'active', partyNumber: '2', modelId: 'model-a', modelName: 'Model A', color: 'Qora', pattaCount: 1, cumulativePattaCount: 2,
        ishSoni: 0, cumulativeIshSoni: 0, printedAt: '' }
    ])).toBe(1);
  });

  it('does not make closed party numbers from current series available for reuse', () => {
    expect(findNextPartyNumber([
      { id: 'closed-in-series', partyNumber: '1', modelId: 'model-a', modelName: 'Model A', color: 'Qora', pattaCount: 1, cumulativePattaCount: 1,
        ishSoni: 0, cumulativeIshSoni: 0, printedAt: '', isClosed: true, isArchived: false },
      { id: 'active', partyNumber: '2', modelId: 'model-a', modelName: 'Model A', color: 'Qora', pattaCount: 1, cumulativePattaCount: 2,
        ishSoni: 0, cumulativeIshSoni: 0, printedAt: '' }
    ])).toBe(3);
  });

  it('previews archived patta ranges before the high-water sequence without overlapping active ranges', () => {
    const numbers = buildPattaPreviewNumbers([{
      id: 'active', partyNumber: '2', modelId: 'model-b', modelName: 'Model B', color: 'Qora',
      pattaCount: 12, cumulativePattaCount: 24, pattaStartNumber: 13, pattaEndNumber: 24,
      ishSoni: 0, cumulativeIshSoni: 0, printedAt: ''
    }], [
      { modelId: 'model-a', partyNumber: '1', pattaCount: 12 },
      { modelId: 'model-c', partyNumber: '3', pattaCount: 2 }
    ], 25, [{ start: 1, end: 12 }]);

    expect(numbers).toEqual([[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], [25, 26]]);
  });

  const party = (id: string, partyNumber: string, pattaNumbers: number[], extra: any = {}): any => ({
    id, partyNumber, modelId: 'model-a', modelName: 'Model A', color: 'Qora', pattaCount: pattaNumbers.length,
    cumulativePattaCount: Math.max(...pattaNumbers), pattaStartNumber: Math.min(...pattaNumbers),
    pattaEndNumber: Math.max(...pattaNumbers), pattaNumbers, ishSoni: 0, cumulativeIshSoni: 0, printedAt: '', ...extra
  });

  it('refills a deleted party gap first, then continues from the high-water mark', () => {
    // 260 (2741) -> 261 (2742..2749) -> 260 deleted -> 260 reprinted with 4 pattas.
    const history = [party('p261', '261', [2742, 2743, 2744, 2745, 2746, 2747, 2748, 2749])];
    const first = allocatePattaNumbers(history, 4, 2750, [{ start: 2741, end: 2741 }]);
    expect(first).toEqual({ pattaNumbers: [2741, 2750, 2751, 2752], nextPattaNumber: 2753 });
    const next = allocatePattaNumbers([...history, party('p260', '260', first.pattaNumbers)], 2, first.nextPattaNumber, [{ start: 2741, end: 2741 }]);
    expect(next.pattaNumbers).toEqual([2753, 2754]);
  });

  it('previews the exact non-contiguous numbers each sheet carries', () => {
    const history = [party('p261', '261', [2742, 2743, 2744, 2745, 2746, 2747, 2748, 2749])];
    expect(buildPattaPreviewNumbers(history, [
      { modelId: 'model-a', partyNumber: '260', pattaCount: 4 },
      { modelId: 'model-b', partyNumber: '262', pattaCount: 2 }
    ], 2750, [{ start: 2741, end: 2741 }])).toEqual([[2741, 2750, 2751, 2752], [2753, 2754]]);
  });

  it('restarts party numbering after a finished series but keeps month-closed parties', () => {
    expect(findNextPartyNumber([party('a', '1', [1], { endedAt: '2026-11-30T00:00:00Z', isClosed: true }), party('b', '2', [2], { endedAt: '2026-11-30T00:00:00Z', isClosed: true })])).toBe(1);
    expect(findNextPartyNumber([party('a', '1', [1], { isClosed: true, monthClosedPeriodId: 'oct' }), party('b', '2', [2])])).toBe(3);
  });

  it('removes a deleted size from every stored model batch config', () => {
    const result = removePattaSizeFromBatchConfigs({
      'model-a': { partyNumber: '', totalIshSoni: '', color: 'Qora', sizes: { '40-42': '3', M: '2' } },
      'model-b': { partyNumber: '', totalIshSoni: '', color: 'Ko\'k', sizes: { '40-42': '', L: '1' } }
    }, '40-42');

    expect(result['model-a'].sizes).toEqual({ M: '2' });
    expect(result['model-b'].sizes).toEqual({ L: '1' });
  });
});
