import { describe, expect, it } from 'vitest';
import { getPartyHealth } from '../../../domain/partyAnalytics';
import { countPendingActualUncertainty } from '../../../domain/pattaLifecycle';
import {
  buildPartyCohortStatsMap, filterLifecycleItems, indexTicketsById, indexTicketsByModelParty, type JournalPartyRow
} from '../pattaJournalModel';

function seededRandom(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

const LIFECYCLES = ['active', 'closed', 'ended', 'legacy'] as const;

function fixture(seed: number) {
  const random = seededRandom(seed);
  const parties = Array.from({ length: 12 }, (_, index) => ({
    id: `party-${index}`, modelId: `model-${index % 3}`, modelName: `Model ${index % 3}`,
    partyNumber: String(index + 1), color: index % 2 ? 'Qora' : 'Oq'
  })) as any[];
  const tickets: any[] = [];
  const items: any[] = [];
  const rows = new Map<string, JournalPartyRow[]>();
  for (const party of parties) {
    const partyRows: any[] = [];
    for (let patta = 1; patta <= 8; patta += 1) {
      const accepted = random() < 0.6;
      const lifecycle = LIFECYCLES[Math.floor(random() * 4)];
      const ticketId = accepted || random() < 0.2 ? `${party.id}-t${patta}` : null;
      if (ticketId) tickets.push({ id: ticketId, modelId: party.modelId, partyNumber: party.partyNumber,
        pattaNumber: patta, konveyer: random() < 0.5 ? 'K1' : 'K2' });
      const expectedQty = 10;
      const actualQuantity = accepted ? Math.floor(random() * 3) + 9 : (random() < 0.5 ? null : 0);
      items.push({ key: `${party.id}:${patta}`, partyId: party.id, pattaNumber: patta, ticketId, accepted,
        actualQuantity, lifecycle, pendingAttempt: !accepted && random() < 0.3, modelId: party.modelId });
      partyRows.push({ pattaNumber: patta, isSubmitted: accepted, enteredQty: accepted ? actualQuantity : 0,
        expectedQty, size: 'M', deficit: 0 });
    }
    rows.set(party.id, partyRows);
  }
  for (let i = 0; i < 5; i += 1) {
    items.push({ key: `free-${i}`, partyId: null, pattaNumber: 900 + i, ticketId: `free-${i}`, accepted: random() < 0.5,
      actualQuantity: 5, lifecycle: LIFECYCLES[i % 4], pendingAttempt: false, modelId: 'model-0' });
    tickets.push({ id: `free-${i}`, modelId: 'model-0', partyNumber: '', pattaNumber: 900 + i, konveyer: 'K9' });
  }
  return { parties, tickets, items, rows };
}

/** The view's previous expression, kept verbatim as the reference. */
function referenceFilter(lifecycleItems: any[], printedPartyHistory: any[], submittedTickets: any[],
  journalPartyRows: Map<string, any[]>, searchQuery: string, statusFilter: string) {
  const partyById = new Map(printedPartyHistory.map((party) => [party.id, party]));
  const q = searchQuery.trim().toLocaleLowerCase();
  return lifecycleItems.filter((item) => {
    const party = item.partyId ? partyById.get(item.partyId) : undefined;
    const ticket = submittedTickets.find((candidate) => candidate.id === item.ticketId);
    if (q && ![party?.modelName, party?.partyNumber, party?.color, item.pattaNumber, ticket?.id, ticket?.konveyer]
      .some((value) => String(value ?? '').toLocaleLowerCase().includes(q))) return false;
    if (!item.partyId) {
      if (statusFilter === 'mismatch') return false;
      if (statusFilter === 'complete') return item.accepted;
      if (statusFilter === 'in_progress') return !item.accepted;
      return true;
    }
    const slot = lifecycleItems.filter((candidate) => candidate.partyId === item.partyId && candidate.lifecycle === item.lifecycle);
    const cohortNumbers = new Set(slot.map((entry) => entry.pattaNumber));
    const tickets = party ? (journalPartyRows.get(party.id) || []).filter((candidate) => cohortNumbers.has(candidate.pattaNumber)) : [];
    const health = getPartyHealth(tickets);
    if (statusFilter === 'mismatch') return health.hasMismatch || health.isError;
    if (statusFilter === 'complete') return health.status === 'complete' && !health.hasMismatch;
    if (statusFilter === 'in_progress') return health.status !== 'complete' && !health.hasMismatch;
    return true;
  });
}

describe('patta journal model', () => {
  it('filters exactly like the previous nested-scan implementation', () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const { parties, tickets, items, rows } = fixture(seed);
      for (const statusFilter of ['all', 'mismatch', 'complete', 'in_progress'] as const) {
        for (const searchQuery of ['', '1', 'qora', 'k2', 'party-3-t', ' Model 2 ']) {
          expect(filterLifecycleItems({ lifecycleItems: items, printedPartyHistory: parties, ticketById: indexTicketsById(tickets),
            journalPartyRows: rows, searchQuery, statusFilter }))
            .toEqual(referenceFilter(items, parties, tickets, rows, searchQuery, statusFilter));
        }
      }
    }
  });

  it('computes per-party stats exactly like the previous per-row expressions', () => {
    for (const seed of [11, 12, 13]) {
      const { parties, items, rows } = fixture(seed);
      for (const tab of LIFECYCLES) {
        const selected = items.filter((item) => item.lifecycle === tab);
        const stats = buildPartyCohortStatsMap(parties, selected, rows);
        for (const party of parties) {
          const slots = selected.filter((item) => item.partyId === party.id);
          const numbers = new Set(slots.map((item) => item.pattaNumber));
          const partyTickets = (rows.get(party.id) || []).filter((ticket) => numbers.has(ticket.pattaNumber));
          const got = stats.get(party.id)!;
          expect(got.tickets).toEqual(partyTickets);
          expect(got.health).toEqual(getPartyHealth(partyTickets));
          expect(got.submittedCount).toBe(partyTickets.filter((t) => t.isSubmitted).length);
          expect(got.expectedIsh).toBe(partyTickets.reduce((sum, t) => sum + t.expectedQty, 0));
          expect(got.actualIsh).toBe(partyTickets.filter((t) => t.isSubmitted).reduce((sum, t) => sum + t.enteredQty, 0));
          expect(got.unsubmittedIsh).toBe(partyTickets.filter((t) => !t.isSubmitted).reduce((sum, t) => sum + t.expectedQty, 0));
          expect(got.unknownActualCount).toBe(slots.filter((item) => item.lifecycle === 'legacy' && !item.accepted && item.actualQuantity === null).length
            + countPendingActualUncertainty(slots));
          expect(got.hasUnknownActual).toBe(partyTickets.some((ticket) => selected.some((entry) => entry.partyId === party.id
            && entry.pattaNumber === ticket.pattaNumber && !entry.accepted && entry.actualQuantity === null
            && (entry.lifecycle === 'legacy' || entry.pendingAttempt))));
        }
      }
    }
  });

  it('indexes tickets the way find and the model/party scan did', () => {
    const tickets: any[] = [
      { id: 'a', modelId: 'm', partyNumber: '1', pattaNumber: 1 },
      { id: 'a', modelId: 'm', partyNumber: '2', pattaNumber: 2 },
      { id: 'b', modelId: 'm', partyNumber: 1, pattaNumber: 3 }
    ];
    expect(indexTicketsById(tickets).get('a')).toBe(tickets[0]);
    const ticketsOf = indexTicketsByModelParty(tickets);
    expect(ticketsOf('m', '1')).toEqual([tickets[0]]);
    // Strict equality, as before: the number 1 is not the string '1'.
    expect(ticketsOf('m', 1)).toEqual([tickets[2]]);
    expect(ticketsOf('x', '1')).toEqual([]);
  });
});
