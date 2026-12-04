'use strict';

/**
 * When a reconnect re-inspects failed (CONFLICT/DEAD_LETTER) outbox rows.
 *
 * Inspecting them costs server round trips: an equivalence check per conflicted
 * model/ticket and an operation-status lookup per failed row. A failed row
 * changes state only through that inspection or through a later push, so
 * repeating it on every reconnect (every patta save) re-asked the server the
 * same questions. A reconnect now inspects them when:
 *   - the set of failed rows changed since the last inspection (a push produced
 *     a new conflict, or a row left the failed set), so a fresh conflict is
 *     resolved at the very next reconnect, as before;
 *   - the interval elapsed, which picks up decisions made elsewhere (a reviewer
 *     cancelling a held allocation on another PC, the server accepting a
 *     receipt whose acknowledgement was lost);
 *   - the caller forces it (manual sync);
 *   - or no inspection has succeeded yet in this process.
 */

const FAILED_INSPECTION_INTERVAL_MS = 5 * 60_000;

function readFailedOperationFingerprint(db, companyId) {
  const row = db.prepare(`SELECT COUNT(*) AS count, COALESCE(MAX(rowid), 0) AS maxRowId,
      COALESCE(SUM(rowid), 0) AS rowIdSum
    FROM local_outbox WHERE company_id = ? AND status IN ('CONFLICT', 'DEAD_LETTER')`).get(companyId);
  return `${row.count}:${row.maxRowId}:${row.rowIdSum}`;
}

function createFailedOperationInspectionSchedule({ intervalMs = FAILED_INSPECTION_INTERVAL_MS, now = Date.now } = {}) {
  // Keyed by database handle: a reopened or switched database starts fresh.
  const states = new WeakMap();

  function stateFor(db, companyId) {
    let byCompany = states.get(db);
    if (!byCompany) {
      byCompany = new Map();
      states.set(db, byCompany);
    }
    return byCompany.get(companyId);
  }

  return {
    /** @returns {boolean} whether this reconnect should inspect failed rows */
    isDue(db, companyId, { force = false } = {}) {
      if (force) return true;
      const state = stateFor(db, companyId);
      if (!state) return true;
      if (now() - state.inspectedAt >= intervalMs) return true;
      return readFailedOperationFingerprint(db, companyId) !== state.fingerprint;
    },
    /**
     * Records a successful inspection. Call it after the inspection and before
     * the push, so conflicts the push creates count as a change next time.
     */
    markInspected(db, companyId) {
      stateFor(db, companyId);
      states.get(db).set(companyId, {
        inspectedAt: now(),
        fingerprint: readFailedOperationFingerprint(db, companyId)
      });
    }
  };
}

const defaultFailedOperationInspectionSchedule = createFailedOperationInspectionSchedule();

module.exports = {
  FAILED_INSPECTION_INTERVAL_MS,
  createFailedOperationInspectionSchedule,
  defaultFailedOperationInspectionSchedule,
  readFailedOperationFingerprint
};
