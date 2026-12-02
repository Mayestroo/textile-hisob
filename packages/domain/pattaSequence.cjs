'use strict';

// Patta numbers are issued per party as an explicit list. A party printed after
// a deleted one may own a non-contiguous list such as [2741, 2750, 2751, 2752]:
// the deleted party's numbers are refilled first, then the high-water mark.
// Legacy rows without a stored list keep their contiguous start..end range.

const MAX_PATTA_NUMBERS = 100000;

function flag(value) {
  return value === true || value === 1 || value === '1';
}

function parseNumberList(value) {
  if (value === null || value === undefined || value === '') return null;
  let list = value;
  if (typeof value === 'string') {
    try { list = JSON.parse(value); } catch { return null; }
  }
  if (!Array.isArray(list) || list.length === 0) return null;
  const numbers = list.map(Number);
  if (numbers.some((number) => !Number.isSafeInteger(number) || number < 1)) return null;
  if (new Set(numbers).size !== numbers.length) return null;
  return numbers;
}

/** The exact patta numbers a party owns, in print order; [] when unknown. */
function partyPattaNumbers(row) {
  const explicit = parseNumberList(row?.pattaNumbers ?? row?.patta_numbers_json);
  if (explicit) return explicit;
  const start = Number(row?.pattaStartNumber ?? row?.patta_start_number);
  const end = Number(row?.pattaEndNumber ?? row?.patta_end_number);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) return [];
  if (end - start + 1 > MAX_PATTA_NUMBERS) return [];
  return Array.from({ length: end - start + 1 }, (_, index) => start + index);
}

function partyState(row) {
  const archived = flag(row?.isArchived ?? row?.is_archived);
  const closed = row?.status === 'CLOSED' || flag(row?.isClosed ?? row?.is_closed);
  const ended = Boolean(row?.endedAt ?? row?.ended_at);
  const monthClosed = Boolean(row?.monthClosedPeriodId ?? row?.month_closed_period_id);
  const reusable = flag(row?.isReusable ?? row?.is_reusable);
  return { archived, closed, ended, monthClosed, reusable };
}

/** Holds its numbers in the current series: not deleted, not finished. */
function isOccupyingParty(row) {
  const state = partyState(row);
  return !state.archived && !state.ended && (!state.closed || state.monthClosed);
}

/** Deleted in the current open month before any ticket: its numbers are free. */
function isReleasingParty(row) {
  const state = partyState(row);
  return state.archived && state.reusable && !state.ended && !state.monthClosed;
}

// A party deleted after its tickets were entered keeps its exact numbers out
// of reuse, even when an earlier deletion in the same month released them.
// Only rows with an explicit list qualify, so legacy archives never block.
function isBlockingParty(row) {
  const state = partyState(row);
  const explicit = parseNumberList(row?.pattaNumbers ?? row?.patta_numbers_json);
  return state.archived && !state.reusable && !state.ended && !state.monthClosed && Boolean(explicit);
}

function occupiedPattaNumbers(parties = []) {
  const occupied = new Set();
  for (const party of parties) {
    if (!isOccupyingParty(party)) continue;
    for (const number of partyPattaNumbers(party)) occupied.add(number);
  }
  return occupied;
}

function releasedPattaNumbers({ parties = [], nextPattaNumber, occupied = occupiedPattaNumbers(parties) }) {
  const highWater = Number(nextPattaNumber);
  const blocked = new Set();
  for (const party of parties) {
    if (isBlockingParty(party)) for (const number of partyPattaNumbers(party)) blocked.add(number);
  }
  const released = new Set();
  for (const party of parties) {
    if (!isReleasingParty(party)) continue;
    for (const number of partyPattaNumbers(party)) {
      if (number < highWater && !occupied.has(number) && !blocked.has(number)) released.add(number);
    }
  }
  return [...released].sort((left, right) => left - right);
}

/**
 * Allocate `pattaCount` numbers: released numbers of the current open month
 * first (ascending), then fresh numbers from the high-water mark, skipping
 * every number an active party still holds.
 */
function allocatePattaNumbers({ nextPattaNumber, pattaCount, parties = [], extraOccupied = [] }) {
  const highWater = Number(nextPattaNumber);
  const count = Number(pattaCount);
  if (!Number.isSafeInteger(highWater) || highWater < 1) throw new Error('PATTA_SEQUENCE_INVALID');
  if (!Number.isSafeInteger(count) || count < 1 || count > MAX_PATTA_NUMBERS) throw new Error('INVALID_PATTA_COUNT');
  const occupied = occupiedPattaNumbers(parties);
  for (const number of extraOccupied) occupied.add(Number(number));
  const pattaNumbers = [];
  for (const number of releasedPattaNumbers({ parties, nextPattaNumber: highWater, occupied })) {
    if (pattaNumbers.length === count) break;
    pattaNumbers.push(number);
  }
  let candidate = highWater;
  while (pattaNumbers.length < count) {
    if (!Number.isSafeInteger(candidate)) throw new Error('INVALID_PATTA_COUNT');
    if (!occupied.has(candidate)) pattaNumbers.push(candidate);
    candidate += 1;
  }
  const maxNumber = Math.max(...pattaNumbers);
  return { pattaNumbers, nextPattaNumber: Math.max(highWater, maxNumber + 1) };
}

/**
 * Numbers of a printed list that may not be issued: held by an active party,
 * or below the high-water mark without having been released by a deletion
 * (a frozen archive, a closed month, or a party still in the series).
 */
function unavailablePattaNumbers({ pattaNumbers, parties = [], nextPattaNumber }) {
  const highWater = Number(nextPattaNumber);
  const occupied = occupiedPattaNumbers(parties);
  const released = new Set(releasedPattaNumbers({ parties, nextPattaNumber: highWater, occupied }));
  return pattaNumbers.map(Number).filter((number) => occupied.has(number)
    || (Number.isSafeInteger(highWater) && number < highWater && !released.has(number)));
}

/** Validate a client-supplied list; returns the normalized list or throws. */
function validatePattaNumbers(value, pattaCount) {
  const numbers = parseNumberList(value);
  if (!numbers) throw new Error('INVALID_PATTA_NUMBERS');
  if (Number.isSafeInteger(pattaCount) && numbers.length !== pattaCount) throw new Error('INVALID_PATTA_NUMBERS');
  if (numbers.length > MAX_PATTA_NUMBERS) throw new Error('INVALID_PATTA_NUMBERS');
  return numbers;
}

module.exports = {
  allocatePattaNumbers,
  isOccupyingParty,
  isReleasingParty,
  occupiedPattaNumbers,
  partyPattaNumbers,
  releasedPattaNumbers,
  unavailablePattaNumbers,
  validatePattaNumbers
};
