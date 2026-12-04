/**
 * Renderer half of the workbook projection delta (see
 * electron/database/readers/projectionDelta.cjs).
 *
 * The reader keeps the last complete projection it decoded per company and the
 * token the main process gave it. A delta is applied to that base only when it
 * names the same token; anything else falls back to one full read, so a lost,
 * reordered or discarded response costs a full read and never a wrong one.
 *
 * Unchanged sections and tickets keep their previous object references, so
 * store subscribers that select them do not re-render.
 */

type ProjectionData = Record<string, any> & { submittedTickets?: any[] };

type ProjectionDelta = {
  kind: 'delta';
  token: string;
  baseToken: string;
  sections: Record<string, unknown>;
  removedSections: string[];
  tickets: { upserts: any[]; removedIds: string[]; order?: string[] };
};

type ProjectionReadResult = {
  success: boolean;
  data?: ProjectionData;
  code?: string;
  error?: string;
};

type BaseSnapshot = { token: string; data: ProjectionData };

const bases = new Map<string, BaseSnapshot>();

export function resetProjectionDeltaBase(companyId?: string) {
  if (companyId === undefined) bases.clear();
  else bases.delete(companyId);
}

export function applyProjectionDelta(base: ProjectionData, delta: ProjectionDelta): ProjectionData | null {
  const previousTickets = Array.isArray(base.submittedTickets) ? base.submittedTickets : null;
  if (!previousTickets || !delta?.tickets || !Array.isArray(delta.tickets.upserts) || !Array.isArray(delta.tickets.removedIds)) {
    return null;
  }
  const { upserts, removedIds, order } = delta.tickets;
  const removedSections = Array.isArray(delta.removedSections) ? delta.removedSections : [];
  const changedSections = delta.sections && typeof delta.sections === 'object' ? delta.sections : {};
  const changedSectionNames = Object.keys(changedSections);

  let submittedTickets = previousTickets;
  if (upserts.length > 0 || removedIds.length > 0 || order) {
    const byId = new Map<string, any>();
    for (const ticket of previousTickets) byId.set(String(ticket.id), ticket);
    const removed = new Set(removedIds.map(String));
    for (const id of removed) byId.delete(id);
    const added: string[] = [];
    for (const ticket of upserts) {
      const id = String(ticket?.id);
      if (!byId.has(id)) added.push(id);
      byId.set(id, ticket);
    }
    const ids = order
      ? order.map(String)
      : [...previousTickets.map((ticket) => String(ticket.id)).filter((id) => !removed.has(id)), ...added];
    if (ids.length !== byId.size) return null;
    submittedTickets = [];
    for (const id of ids) {
      const ticket = byId.get(id);
      if (!ticket) return null;
      submittedTickets.push(ticket);
    }
  }

  if (submittedTickets === previousTickets && changedSectionNames.length === 0 && removedSections.length === 0) {
    return base;
  }
  const next: ProjectionData = { ...base, ...changedSections, submittedTickets };
  for (const name of removedSections) delete next[name];
  return next;
}

/**
 * Same contract as `eAPI.dbRead(companyId)`: `{ success, data }` with a
 * complete projection, or `{ success: false, code, error }`.
 */
export async function readWorkbookProjectionData(eAPI: any, companyId: string): Promise<ProjectionReadResult> {
  const base = bases.get(companyId);
  const result = await eAPI.dbRead(companyId, { delta: true, ...(base ? { baseToken: base.token } : {}) });
  if (!result?.success) return result;

  let data: ProjectionData | null = null;
  if (result.delta) {
    // Only the base this delta was computed against may receive it.
    const current = bases.get(companyId);
    if (current && current.token === result.delta.baseToken) data = applyProjectionDelta(current.data, result.delta);
    if (!data) {
      bases.delete(companyId);
      return readWorkbookProjectionData(eAPI, companyId);
    }
  } else {
    data = result.data || null;
  }
  if (!data) return result;
  // Ownership is the caller's decision, exactly as with dbRead; a foreign
  // projection is simply never kept as a base for later deltas.
  if (data.companyId !== companyId) {
    bases.delete(companyId);
    return { success: true, data };
  }

  if (typeof result.projectionToken === 'string' && result.projectionToken) {
    bases.set(companyId, { token: result.projectionToken, data });
  } else {
    bases.delete(companyId);
  }
  return { success: true, data };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Returns `next`, reusing every part of `previous` that is deeply equal to the
 * matching part of `next`. If nothing changed, `previous` itself is returned.
 */
export function replaceEqualDeep<T>(previous: unknown, next: T): T {
  if (previous === next) return next;
  const previousIsArray = Array.isArray(previous);
  const nextIsArray = Array.isArray(next);
  if (previousIsArray && nextIsArray) {
    const previousArray = previous as unknown[];
    const nextArray = next as unknown as unknown[];
    let equal = previousArray.length === nextArray.length;
    const result = nextArray.map((item, index) => {
      const shared = replaceEqualDeep(previousArray[index], item);
      if (shared !== previousArray[index]) equal = false;
      return shared;
    });
    return (equal ? previous : result) as T;
  }
  if (!previousIsArray && !nextIsArray && isPlainObject(previous) && isPlainObject(next)) {
    const previousKeys = Object.keys(previous);
    const nextKeys = Object.keys(next);
    let equal = previousKeys.length === nextKeys.length;
    const result: Record<string, unknown> = {};
    for (const key of nextKeys) {
      const shared = replaceEqualDeep(previous[key], next[key]);
      result[key] = shared;
      if (shared !== previous[key] || !Object.prototype.hasOwnProperty.call(previous, key)) equal = false;
    }
    return (equal ? previous : result) as T;
  }
  return next;
}
