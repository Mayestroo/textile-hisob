/**
 * Derived data for the Patta-hisob journal, computed with indexes instead of
 * nested scans.
 *
 * The view used to look items up with `find`/`filter` over every item for
 * every item (filtering, per-party totals, per-row stats), and recomputed it
 * all on every render. With ~4k pattas and ~450 parties a single click or
 * keystroke spent close to a second in these loops. Each function here keeps
 * the exact semantics of the expression it replaces; only the lookups changed.
 */
import type { PrintedPartyRecord, SubmittedTicketRecord } from '../../types/workbook';
import { getPartyHealth, type buildPartyTicketsList } from '../../domain/partyAnalytics';
import { countPendingActualUncertainty, type LifecycleItem } from '../../domain/pattaLifecycle';

export type JournalPartyRow = ReturnType<typeof buildPartyTicketsList>[number] & { inReview?: boolean };
type PartyHealth = ReturnType<typeof getPartyHealth>;

export function groupBy<T, K>(items: readonly T[], keyOf: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

/** First ticket per id, matching `tickets.find((ticket) => ticket.id === id)`. */
export function indexTicketsById(tickets: readonly SubmittedTicketRecord[]): Map<string, SubmittedTicketRecord> {
  const byId = new Map<string, SubmittedTicketRecord>();
  for (const ticket of tickets) if (!byId.has(ticket.id)) byId.set(ticket.id, ticket);
  return byId;
}

const cohortKey = (partyId: string, lifecycle: string) => `${partyId}\u0000${lifecycle}`;

/**
 * Search and health filtering on canonical lifecycle items. A party cohort's
 * health is computed once per cohort, not once per item.
 */
export function filterLifecycleItems(input: {
  lifecycleItems: readonly LifecycleItem[];
  printedPartyHistory: readonly PrintedPartyRecord[];
  ticketById: ReadonlyMap<string, SubmittedTicketRecord>;
  journalPartyRows: ReadonlyMap<string, JournalPartyRow[]>;
  searchQuery: string;
  statusFilter: 'all' | 'mismatch' | 'complete' | 'in_progress';
}): LifecycleItem[] {
  const { lifecycleItems, printedPartyHistory, ticketById, journalPartyRows, searchQuery, statusFilter } = input;
  const partyById = new Map(printedPartyHistory.map((party) => [party.id, party]));
  const q = searchQuery.trim().toLocaleLowerCase();
  let cohorts: Map<string, LifecycleItem[]> | null = null;
  const healthByCohort = new Map<string, PartyHealth>();
  const cohortHealth = (item: LifecycleItem & { partyId: string }, party: PrintedPartyRecord | undefined) => {
    const key = cohortKey(item.partyId, item.lifecycle);
    let health = healthByCohort.get(key);
    if (!health) {
      cohorts ??= groupBy(lifecycleItems.filter((candidate) => candidate.partyId),
        (candidate) => cohortKey(candidate.partyId as string, candidate.lifecycle));
      const cohortNumbers = new Set((cohorts.get(key) || []).map((entry) => entry.pattaNumber));
      const tickets = party ? (journalPartyRows.get(party.id) || [])
        .filter((candidate) => cohortNumbers.has(candidate.pattaNumber)) : [];
      health = getPartyHealth(tickets);
      healthByCohort.set(key, health);
    }
    return health;
  };

  return lifecycleItems.filter((item) => {
    const party = item.partyId ? partyById.get(item.partyId) : undefined;
    if (q) {
      const ticket = item.ticketId ? ticketById.get(item.ticketId) : undefined;
      if (![party?.modelName, party?.partyNumber, party?.color, item.pattaNumber, ticket?.id, ticket?.konveyer]
        .some((value) => String(value ?? '').toLocaleLowerCase().includes(q))) return false;
    }
    if (!item.partyId) {
      if (statusFilter === 'mismatch') return false;
      if (statusFilter === 'complete') return item.accepted;
      if (statusFilter === 'in_progress') return !item.accepted;
      return true;
    }
    if (statusFilter === 'all') return true;
    const health = cohortHealth(item as LifecycleItem & { partyId: string }, party);
    if (statusFilter === 'mismatch') return health.hasMismatch || health.isError;
    if (statusFilter === 'complete') return health.status === 'complete' && !health.hasMismatch;
    return health.status !== 'complete' && !health.hasMismatch;
  });
}

export type PartyCohortStats = {
  /** The party's items in the selected lifecycle tab. */
  slots: LifecycleItem[];
  /** Journal rows of the party restricted to those slots' patta numbers. */
  tickets: JournalPartyRow[];
  health: PartyHealth;
  submittedCount: number;
  expectedIsh: number;
  actualIsh: number;
  unsubmittedIsh: number;
  unknownActualCount: number;
  hasUnknownActual: boolean;
};

const EMPTY_STATS_SLOTS: LifecycleItem[] = [];

export function buildPartyCohortStats(
  party: PrintedPartyRecord,
  slots: LifecycleItem[],
  journalPartyRows: ReadonlyMap<string, JournalPartyRow[]>
): PartyCohortStats {
  const numbers = new Set(slots.map((slot) => slot.pattaNumber));
  const tickets = (journalPartyRows.get(party.id) || []).filter((ticket) => numbers.has(ticket.pattaNumber));
  let submittedCount = 0;
  let expectedIsh = 0;
  let actualIsh = 0;
  let unsubmittedIsh = 0;
  for (const ticket of tickets) {
    expectedIsh += ticket.expectedQty;
    if (ticket.isSubmitted) {
      submittedCount += 1;
      actualIsh += ticket.enteredQty;
    } else {
      unsubmittedIsh += ticket.expectedQty;
    }
  }
  const unknownNumbers = new Set(slots.filter((entry) => !entry.accepted && entry.actualQuantity === null
    && (entry.lifecycle === 'legacy' || entry.pendingAttempt)).map((entry) => entry.pattaNumber));
  return {
    slots,
    tickets,
    health: getPartyHealth(tickets),
    submittedCount,
    expectedIsh,
    actualIsh,
    unsubmittedIsh,
    unknownActualCount: slots.filter((item) => item.lifecycle === 'legacy' && !item.accepted && item.actualQuantity === null).length
      + countPendingActualUncertainty(slots),
    hasUnknownActual: tickets.some((ticket) => unknownNumbers.has(ticket.pattaNumber))
  };
}

/** Stats for every party, from the selected tab's items grouped once. */
export function buildPartyCohortStatsMap(
  parties: readonly PrintedPartyRecord[],
  selectedCohortItems: readonly LifecycleItem[],
  journalPartyRows: ReadonlyMap<string, JournalPartyRow[]>
): Map<string, PartyCohortStats> {
  const slotsByParty = groupBy(selectedCohortItems, (item) => item.partyId);
  const stats = new Map<string, PartyCohortStats>();
  for (const party of parties) {
    stats.set(party.id, buildPartyCohortStats(party, slotsByParty.get(party.id) || EMPTY_STATS_SLOTS, journalPartyRows));
  }
  return stats;
}

/**
 * Whether any ticket of the party matches the search, as
 * `tickets.some((ticket) => ticket.modelId === p.modelId && ticket.partyNumber === p.partyNumber && …)`.
 */
export function indexTicketsByModelParty(tickets: readonly SubmittedTicketRecord[]) {
  const byModel = new Map<unknown, Map<unknown, SubmittedTicketRecord[]>>();
  for (const ticket of tickets) {
    let byParty = byModel.get(ticket.modelId);
    if (!byParty) byModel.set(ticket.modelId, byParty = new Map());
    const list = byParty.get(ticket.partyNumber);
    if (list) list.push(ticket);
    else byParty.set(ticket.partyNumber, [ticket]);
  }
  return (modelId: unknown, partyNumber: unknown): readonly SubmittedTicketRecord[] =>
    byModel.get(modelId)?.get(partyNumber) || [];
}
