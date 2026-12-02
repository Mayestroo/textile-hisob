import { WorkbookStore } from './types';
import { ModelPattaBatchConfig, PrintedPartyRecord } from '../types/workbook';

type BatchState = Pick<WorkbookStore,
  'models' | 'workers' | 'nextPartyNumber' | 'nextPattaNumber' | 'pattaBatchConfigs' | 'printedPartyHistory' |
  'submittedTickets' | 'availableSizes' | 'deletedPartyIds' | 'reusablePattaRanges' | 'batchSettingsPrintRevision'>;

type PrintedItem = {
  modelId: string;
  partyNumber: string;
  pattaCount: number;
  ishSoniPerPatta?: number;
  totalIshSoni?: number;
  ishSoni: number;
  sizes?: Record<string, string>;
  sizeOrder?: string[];
  color: string;
  pattaNumbers?: number[];
};

export function createRecordId() {
  const randomUUID = (globalThis.crypto as Crypto & { randomUUID?: () => string } | undefined)?.randomUUID;
  if (typeof randomUUID !== 'function') throw new Error('_COMMAND_REQUIRED: UUID generation is unavailable');
  return randomUUID.call(globalThis.crypto);
}

function computeCumulative(history: PrintedPartyRecord[]) {
  let cumulativePattas = 0;
  let cumulativeIsh = 0;
  for (const party of history) {
    cumulativePattas = Math.max(cumulativePattas, Number(party.pattaEndNumber || party.cumulativePattaCount || 0));
    cumulativeIsh = Math.max(cumulativeIsh, Number(party.cumulativeIshSoni || 0));
  }
  return history.map((party) => {
    const hasExplicitRange = Number.isSafeInteger(party.pattaStartNumber) && Number.isSafeInteger(party.pattaEndNumber);
    const hasPattaEnd = Number(party.pattaEndNumber || party.cumulativePattaCount || 0) > 0;
    if (hasExplicitRange) cumulativePattas = Math.max(cumulativePattas, Number(party.pattaEndNumber));
    else if (hasPattaEnd) cumulativePattas = Math.max(cumulativePattas, Number(party.cumulativePattaCount));
    else cumulativePattas += Number(party.pattaCount || 0);
    if (party.cumulativeIshSoni && party.cumulativeIshSoni > 0) {
      cumulativeIsh = Math.max(cumulativeIsh, party.cumulativeIshSoni);
      if (hasExplicitRange) return party;
      return { ...party, cumulativePattaCount: hasPattaEnd ? Number(party.cumulativePattaCount) : cumulativePattas };
    }
    cumulativeIsh += Number(party.totalIshSoni || party.ishSoni || 0);
    return {
      ...party,
      cumulativePattaCount: hasExplicitRange ? party.cumulativePattaCount
        : hasPattaEnd ? Number(party.cumulativePattaCount) : cumulativePattas,
      cumulativeIshSoni: cumulativeIsh
    };
  });
}

type PattaRange = { start: number; end: number };

/** Exact numbers a party owns in print order; legacy rows expand start..end. */
export function partyPattaNumbers(party: Pick<PrintedPartyRecord, 'pattaNumbers' | 'pattaStartNumber' | 'pattaEndNumber'>): number[] {
  const explicit = party.pattaNumbers;
  if (Array.isArray(explicit) && explicit.length > 0
    && explicit.every((number) => Number.isSafeInteger(number) && number > 0)
    && new Set(explicit).size === explicit.length) return [...explicit];
  const start = Number(party.pattaStartNumber);
  const end = Number(party.pattaEndNumber);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) return [];
  return Array.from({ length: end - start + 1 }, (_, index) => start + index);
}

/** Holds its numbers in the current series: not deleted and not finished. */
function isOccupyingParty(party: PrintedPartyRecord) {
  return party.isArchived !== true && !party.endedAt && (party.isClosed !== true || Boolean(party.monthClosedPeriodId));
}

/**
 * Numbers for a new party: released numbers of the current open month first
 * (ascending), then fresh numbers from the high-water mark, skipping every
 * number an active party still holds. 260 (2741) deleted after 261
 * (2742..2749) is reprinted with 4 pattas as [2741, 2750, 2751, 2752].
 */
export function allocatePattaNumbers(
  history: PrintedPartyRecord[],
  pattaCount: number,
  nextPattaNumber: number,
  reusablePattaRanges: PattaRange[] = []
): { pattaNumbers: number[]; nextPattaNumber: number } {
  const highWater = Math.max(1, Number(nextPattaNumber) || 1);
  const count = Number(pattaCount);
  if (!Number.isSafeInteger(count) || count < 1) throw new Error('INVALID_PATTA_COUNT');
  const occupied = new Set<number>();
  for (const party of history) {
    if (isOccupyingParty(party)) for (const number of partyPattaNumbers(party)) occupied.add(number);
  }
  const released = new Set<number>();
  for (const range of reusablePattaRanges) {
    const start = Number(range.start);
    const end = Number(range.end);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) continue;
    for (let number = start; number <= end && number < highWater; number += 1) {
      if (!occupied.has(number)) released.add(number);
    }
  }
  const pattaNumbers = [...released].sort((left, right) => left - right).slice(0, count);
  let candidate = highWater;
  while (pattaNumbers.length < count) {
    if (!Number.isSafeInteger(candidate)) throw new Error('INVALID_PATTA_COUNT');
    if (!occupied.has(candidate)) pattaNumbers.push(candidate);
    candidate += 1;
  }
  return { pattaNumbers, nextPattaNumber: Math.max(highWater, Math.max(...pattaNumbers) + 1) };
}

/**
 * Legacy-only contiguous allocator kept for the protected offline slice
 * (createPattaBatchSlice.ts). Canonical printing uses allocatePattaNumbers.
 */
export function findAvailablePattaStart(
  history: PrintedPartyRecord[],
  pattaCount: number,
  nextPattaNumber: number,
  reusablePattaRanges: PattaRange[] = []
): number {
  const highWater = Math.max(1, Number(nextPattaNumber) || 1);
  const count = Number(pattaCount);
  if (!Number.isSafeInteger(count) || count < 1) throw new Error('INVALID_PATTA_COUNT');
  const occupied = history.filter(isOccupyingParty).flatMap((party) => {
    const numbers = partyPattaNumbers(party);
    return numbers.length ? [{ start: Math.min(...numbers), end: Math.max(...numbers) }] : [];
  }).sort((a, b) => a.start - b.start);
  const released = reusablePattaRanges.filter((range) => Number.isSafeInteger(range.start) && Number.isSafeInteger(range.end)
    && range.start > 0 && range.end >= range.start && range.start < highWater).sort((a, b) => a.start - b.start);
  const fits = (candidate: number) => occupied.find((item) => item.start <= candidate + count - 1 && item.end >= candidate);
  for (const range of released) {
    let candidate = range.start;
    while (candidate + count - 1 <= Math.min(range.end, highWater - 1)) {
      const conflict = fits(candidate);
      if (!conflict) return candidate;
      candidate = conflict.end + 1;
    }
  }
  let candidate = highWater;
  while (candidate + count - 1 <= Number.MAX_SAFE_INTEGER) {
    const conflict = fits(candidate);
    if (!conflict) return candidate;
    candidate = conflict.end + 1;
  }
  throw new Error('INVALID_PATTA_COUNT');
}

export function findNextPartyNumber(history: PrintedPartyRecord[]): number {
  // A party finished by CompletePartySeries leaves the series (numbering
  // restarts at 1); a month close keeps unfinished parties in it.
  const seriesNumbers = new Set(history.filter((party) => party.isArchived !== true && !party.endedAt)
    .map((party) => Number.parseInt(String(party.partyNumber).trim(), 10))
    .filter((number) => Number.isSafeInteger(number) && number > 0));
  let next = 1;
  while (seriesNumbers.has(next)) next += 1;
  return next;
}

export function removePattaSizeFromBatchConfigs(
  configs: Record<string, ModelPattaBatchConfig>,
  sizeName: string
): Record<string, ModelPattaBatchConfig> {
  const normalized = String(sizeName || '').trim().toUpperCase();
  return Object.fromEntries(Object.entries(configs || {}).map(([modelId, config]) => [
    modelId,
    {
      ...config,
      sizes: Object.fromEntries(Object.entries(config.sizes || {})
        .filter(([size]) => size.trim().toUpperCase() !== normalized))
    }
  ]));
}

/** The exact numbers each print sheet will carry, in request order. */
export function buildPattaPreviewNumbers(
  history: PrintedPartyRecord[],
  requests: Array<{ modelId: string; partyNumber: string; pattaCount: number }>,
  nextPattaNumber: number,
  reusablePattaRanges: PattaRange[] = []
): number[][] {
  const working = [...history];
  let highWater = Math.max(1, Number(nextPattaNumber) || 1);
  return requests.map((request, index) => {
    const existing = working.find((party) => !party.isClosed && party.isArchived !== true
      && party.modelId === request.modelId && String(party.partyNumber).trim() === String(request.partyNumber).trim());
    if (existing) return partyPattaNumbers(existing);
    const count = Math.max(1, Number(request.pattaCount) || 1);
    const allocation = allocatePattaNumbers(working, count, highWater, reusablePattaRanges);
    if (request.pattaCount > 0) {
      working.push({
        id: `preview-${index}`,
        partyNumber: String(request.partyNumber),
        modelId: request.modelId,
        modelName: '',
        color: '',
        pattaCount: request.pattaCount,
        cumulativePattaCount: Math.max(...allocation.pattaNumbers),
        pattaStartNumber: Math.min(...allocation.pattaNumbers),
        pattaEndNumber: Math.max(...allocation.pattaNumbers),
        pattaNumbers: allocation.pattaNumbers,
        ishSoni: 0,
        cumulativeIshSoni: 0,
        printedAt: ''
      });
      highWater = allocation.nextPattaNumber;
    }
    return allocation.pattaNumbers;
  });
}

export function buildBatchSettingsPayload(
  state: BatchState,
  pattaBatchConfigs: Record<string, ModelPattaBatchConfig> = state.pattaBatchConfigs,
  availableSizes: string[] = state.availableSizes || []
) {
  return {
    availableSizes,
    configs: Object.entries(pattaBatchConfigs || {}).map(([modelId, config]) => ({
      modelId,
      partyNumber: config.partyNumber || '',
      isCustomParty: Boolean(config.isCustomParty),
      totalIshSoni: config.totalIshSoni || '',
      color: config.color || '',
      sizes: { ...(config.sizes || {}) },
      sizeNames: config.sizeNames != null
        ? [...config.sizeNames]
        : [...new Set([...(availableSizes || []), ...Object.keys(config.sizes || {})])]
    }))
  };
}

export function buildBatchPrintMutation(state: BatchState, printedItems: PrintedItem[], now = new Date()): {
  batchId: string;
  parties: PrintedPartyRecord[];
  settings: ReturnType<typeof buildBatchSettingsPayload>;
  nextPartyNumber: number;
  nextPattaNumber: number;
  deletedPartyIds: string[];
  batchSettingsBaseRevision: number;
} {
  if (!Number.isSafeInteger(state.batchSettingsPrintRevision) || state.batchSettingsPrintRevision === null || state.batchSettingsPrintRevision < 0) {
    throw new Error('REVISION_CONFLICT: reload batch settings before printing');
  }
  if (!Array.isArray(printedItems) || printedItems.length === 0 || printedItems.length > 128) {
    throw new Error('INVALID_BATCH_PARTIES: at least one and at most 128 parties are required');
  }
  const history = [...(state.printedPartyHistory || [])];
  const printedModelIds = new Set(printedItems.map((item) => item.modelId));
  let nextSequential = findNextPartyNumber(history);
  const working = [...history];
  const changedPartyIds = new Set<string>();
  let nextGlobalPatta = Math.max(1, Number(state.nextPattaNumber) || 1);
  for (const item of printedItems) {
    let partyNumber = String(item.partyNumber).trim();
    const conflictingModel = working.find((party) => party.isArchived !== true && !party.endedAt && party.modelId !== item.modelId && String(party.partyNumber).trim() === partyNumber);
    if (conflictingModel) {
      while (working.some((party) => party.isArchived !== true && !party.endedAt && String(party.partyNumber).trim() === String(nextSequential))) nextSequential += 1;
      partyNumber = String(nextSequential++);
    }
    const model = state.models.find((candidate) => candidate.id === item.modelId);
    if (!model) throw new Error(`MODEL_NOT_FOUND: ${item.modelId}`);
    const existingIndex = working.findIndex((party) => !party.isClosed && party.modelId === item.modelId && String(party.partyNumber).trim() === partyNumber);
    const existing = existingIndex >= 0 ? working[existingIndex] : undefined;
    const pattaCount = Number(item.pattaCount || 0);
    let pattaNumbers = existing ? partyPattaNumbers(existing) : [];
    if (!existing && pattaCount > 0) {
      const highWaterBefore = nextGlobalPatta;
      const allocation = allocatePattaNumbers(working, pattaCount, nextGlobalPatta, state.reusablePattaRanges);
      pattaNumbers = allocation.pattaNumbers;
      nextGlobalPatta = allocation.nextPattaNumber;
      // The preview already put numbers on paper: keep exactly those, unless
      // another party took one meanwhile (then the operator must reprint).
      if (item.pattaNumbers && item.pattaNumbers.length) {
        const printed = item.pattaNumbers.map(Number);
        const held = new Set(working.filter((party) => party.isArchived !== true && !party.endedAt
          && (party.isClosed !== true || Boolean(party.monthClosedPeriodId))).flatMap(partyPattaNumbers));
        // Same rule as SQLite and the server: below the high-water mark only a
        // number a deletion released may be issued again.
        const released = (number: number) => (state.reusablePattaRanges || [])
          .some((range) => number >= Number(range.start) && number <= Number(range.end));
        if (printed.length !== pattaCount || new Set(printed).size !== printed.length
          || printed.some((number) => !Number.isSafeInteger(number) || number < 1 || held.has(number)
            || (number < highWaterBefore && !released(number)))) {
          throw new Error('PATTA_RANGE_CONFLICT: patta raqamlari o‘zgardi, pechat oynasini qayta oching');
        }
        pattaNumbers = printed;
        nextGlobalPatta = Math.max(highWaterBefore, Math.max(...printed) + 1);
      }
    }
    const pattaStartNumber = existing?.pattaStartNumber ?? (pattaNumbers.length ? Math.min(...pattaNumbers) : nextGlobalPatta);
    const pattaEndNumber = existing?.pattaEndNumber ?? (pattaNumbers.length ? Math.max(...pattaNumbers) : pattaStartNumber - 1);
    const totalIshSoni = Number(item.totalIshSoni ?? item.ishSoni ?? 0);
    const party: PrintedPartyRecord = {
      id: existingIndex >= 0 ? working[existingIndex].id : createRecordId(),
      partyNumber,
      modelId: item.modelId,
      modelName: model.title || model.name || item.modelId,
      color: item.color,
      pattaCount: Number(item.pattaCount || 0),
      cumulativePattaCount: Math.max(0, pattaEndNumber),
      pattaStartNumber: pattaCount ? pattaStartNumber : undefined,
      pattaEndNumber: pattaCount ? pattaEndNumber : undefined,
      ...(pattaCount && pattaNumbers.length === pattaCount ? { pattaNumbers } : {}),
      ishSoniPerPatta: Number(item.ishSoniPerPatta || 0),
      totalIshSoni,
      ishSoni: totalIshSoni,
      cumulativeIshSoni: existingIndex >= 0 ? Number(working[existingIndex].cumulativeIshSoni || 0) : 0,
      sizes: item.sizes ? { ...item.sizes } : undefined,
      sizeOrder: existing ? existing.sizeOrder : (item.sizeOrder ? [...item.sizeOrder] : undefined),
      printedAt: now.toISOString(),
      serverRevision: existingIndex >= 0 ? Number(working[existingIndex].serverRevision || 0) : 0
    };
    changedPartyIds.add(party.id);
    if (existingIndex >= 0) working[existingIndex] = party;
    else working.push(party);
  }

  const updatedHistory = computeCumulative(working);
  const configs: Record<string, ModelPattaBatchConfig> = {};
  for (const model of state.models) {
    const current = state.pattaBatchConfigs[model.id];
    const printed = printedModelIds.has(model.id);
    const sizes: Record<string, string> = {};
    const sizeNames = current?.sizeNames ?? [...new Set([...(state.availableSizes || []), ...Object.keys(current?.sizes || {})])];
    for (const size of sizeNames) sizes[size] = printed ? '' : current?.sizes?.[size] || '';
    configs[model.id] = {
      partyNumber: printed ? '' : (current?.isCustomParty ? current.partyNumber : ''),
      isCustomParty: printed ? false : Boolean(current?.isCustomParty),
      totalIshSoni: printed ? '' : current?.totalIshSoni || '',
      color: current?.color || model.color || 'Кора',
      sizes,
      sizeNames: current?.sizeNames,
      scaleType: current?.scaleType,
      isConfigured: current?.isConfigured,
      customSizes: current?.customSizes
    };
  }
  const nextPartyNumber = findNextPartyNumber(updatedHistory);
  const printedKeys = new Set(printedItems.map((item) => `${item.modelId}#${item.partyNumber}`));
  const deletedPartyIds = (state.deletedPartyIds || []).filter((id) => !printedKeys.has(id));
  return {
    batchId: `batch_${createRecordId()}`,
    parties: updatedHistory.filter((party) => changedPartyIds.has(party.id)),
    settings: buildBatchSettingsPayload(state, configs),
    nextPartyNumber,
    nextPattaNumber: nextGlobalPatta,
    deletedPartyIds,
    batchSettingsBaseRevision: state.batchSettingsPrintRevision
  };
}

export function buildPartySummary(state: BatchState, item: {
  partyNumber: string; modelId: string; modelName: string; color: string; pattaCount: number; ishSoni: number;
}): PrintedPartyRecord {
  const now = new Date().toISOString();
  const existing = (state.printedPartyHistory || []).find((party) =>
    !party.isClosed && party.modelId === item.modelId && String(party.partyNumber).trim() === String(item.partyNumber).trim()
  );
  const record: PrintedPartyRecord = {
    id: existing?.id || createRecordId(),
    partyNumber: item.partyNumber,
    modelId: item.modelId,
    modelName: item.modelName,
    color: item.color,
    pattaCount: item.pattaCount || 0,
    cumulativePattaCount: Number(existing?.cumulativePattaCount || 0),
    ishSoni: item.ishSoni || 0,
    cumulativeIshSoni: Number(existing?.cumulativeIshSoni || 0),
    printedAt: now,
    serverRevision: Number(existing?.serverRevision || 0)
  };
  const history = [...(state.printedPartyHistory || [])];
  const index = history.findIndex((party) => party.id === record.id);
  if (index >= 0) history[index] = record;
  else history.push(record);
  return computeCumulative(history).find((party) => party.id === record.id) || record;
}
