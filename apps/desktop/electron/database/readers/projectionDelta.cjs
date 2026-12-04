'use strict';

/**
 * Workbook projection delta encoder.
 *
 * The workbook projection is ~8 MB, ~85% of it submittedTickets, and a write
 * usually changes one ticket or one section. Each read is still computed from
 * authoritative SQLite in full (cheap: ~70 ms); this encoder only decides what
 * has to cross IPC. It remembers what it last sent to each view and returns the
 * sections and tickets that differ from that.
 *
 * Correctness never depends on knowing which code paths wrote to SQLite: the
 * diff is taken between two complete reads. A reader that does not present the
 * exact token of the last snapshot sent to its view gets a full projection.
 */

const { randomUUID } = require('crypto');

const TICKET_SECTION = 'submittedTickets';
// Main-process aggregates the renderer never reads (it gets hisob quantities
// on the models), so they are not shipped at all.
const OMITTED_SECTIONS = new Set(['projections']);
const MAX_TRACKED_VIEWS = 16;

function serialize(value) {
  return value === undefined ? '\u0000undefined' : JSON.stringify(value);
}

function withoutOmittedSections(data) {
  const result = {};
  for (const [name, value] of Object.entries(data)) {
    if (!OMITTED_SECTIONS.has(name)) result[name] = value;
  }
  return result;
}

function sameOrder(left, right) {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function createProjectionDeltaEncoder({ createToken = randomUUID, maxViews = MAX_TRACKED_VIEWS } = {}) {
  const views = new Map();

  function remember(viewKey, snapshot) {
    views.delete(viewKey);
    views.set(viewKey, snapshot);
    while (views.size > maxViews) views.delete(views.keys().next().value);
  }

  /**
   * @param {string} viewKey one renderer's view of one company
   * @param {object} data a complete workbook projection
   * @param {string|undefined} baseToken the token of the snapshot the reader holds
   */
  function encode(viewKey, data, baseToken) {
    const token = createToken();
    const held = views.get(viewKey);
    // The projection cache hands back the very same object while SQLite is
    // unchanged: nothing to serialize or compare.
    if (held && held.source === data && typeof baseToken === 'string' && held.token === baseToken) {
      remember(viewKey, { ...held, token });
      return { kind: 'delta', token, baseToken, sections: {}, removedSections: [],
        tickets: { upserts: [], removedIds: [] } };
    }
    const sections = new Map();
    for (const [name, value] of Object.entries(data)) {
      if (OMITTED_SECTIONS.has(name) || name === TICKET_SECTION) continue;
      sections.set(name, serialize(value));
    }
    const ticketList = Array.isArray(data[TICKET_SECTION]) ? data[TICKET_SECTION] : [];
    const tickets = new Map();
    for (const ticket of ticketList) tickets.set(String(ticket?.id), serialize(ticket));
    const previous = held;

    // Ticket ids key the diff; a projection that repeats one cannot be diffed.
    if (tickets.size !== ticketList.length || !Array.isArray(data[TICKET_SECTION])) {
      views.delete(viewKey);
      return { kind: 'full', token: null, data: withoutOmittedSections(data) };
    }
    remember(viewKey, { token, source: data, sections, tickets });
    if (!previous || typeof baseToken !== 'string' || previous.token !== baseToken) {
      return { kind: 'full', token, data: withoutOmittedSections(data) };
    }

    const changedSections = {};
    for (const [name, text] of sections) {
      if (previous.sections.get(name) !== text) changedSections[name] = data[name];
    }
    const removedSections = [...previous.sections.keys()].filter((name) => !sections.has(name));

    const upserts = ticketList.filter((ticket) => previous.tickets.get(String(ticket.id)) !== tickets.get(String(ticket.id)));
    const removedIds = [...previous.tickets.keys()].filter((id) => !tickets.has(id));

    // The reader rebuilds the list as: its previous order without removed ids,
    // then new ids in arrival order. Send the full order only when that
    // reconstruction would differ from this read's order.
    const currentOrder = [...tickets.keys()];
    const removed = new Set(removedIds);
    const expectedOrder = [...previous.tickets.keys()].filter((id) => !removed.has(id));
    for (const id of currentOrder) if (!previous.tickets.has(id)) expectedOrder.push(id);

    return {
      kind: 'delta',
      token,
      baseToken,
      sections: changedSections,
      removedSections,
      tickets: {
        upserts,
        removedIds,
        ...(sameOrder(expectedOrder, currentOrder) ? {} : { order: currentOrder })
      }
    };
  }

  return {
    encode,
    forget(viewKey) { views.delete(viewKey); },
    forgetMatching(predicate) {
      for (const key of [...views.keys()]) if (predicate(key)) views.delete(key);
    }
  };
}

module.exports = { createProjectionDeltaEncoder, OMITTED_SECTIONS, TICKET_SECTION };
