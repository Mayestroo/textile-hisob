'use strict';

/**
 * Reuses the last workbook projection while the database has not changed.
 *
 * Building the projection costs ~200 ms of main-process CPU (tickets, hisob
 * aggregates, payroll). Many reads find nothing changed: background polls,
 * reconnects that pulled nothing, the print flow's refresh. Those now return
 * the previous result.
 *
 * "Not changed" is decided by SQLite itself, never by tracking write sites:
 *   - total_changes(): every row this connection inserted, updated or deleted,
 *     triggers included. All app writes go through this connection.
 *   - PRAGMA data_version: changes whenever any other connection commits to
 *     the file (a backup restore, another process, a second handle).
 * Either moving means a fresh read. A rolled-back write also moves
 * total_changes, which only costs an unneeded rebuild, never a stale result.
 * The calendar date is part of the key because a company without periods gets
 * a default period starting today.
 *
 * The projection read is synchronous and read-only (better-sqlite3), so no
 * write can land between taking the stamp and finishing the read.
 */

const { readWorkbookPayrollProjection } = require('./workbookPayrollRead.cjs');

function readDatabaseChangeStamp(db) {
  const dataVersion = db.pragma('data_version', { simple: true });
  const totalChanges = db.prepare('SELECT total_changes() AS n').get().n;
  return `${dataVersion}:${totalChanges}`;
}

function utcDate() {
  return new Date().toISOString().slice(0, 10);
}

/**
 * A read-only SQLite read, cached per connection and key until the change
 * stamp (or the date) moves. `key` must capture every input of `compute`
 * besides the database itself. Only the latest stamp is kept per key, so the
 * cache holds at most one result per key.
 */
function createChangeStampedCache({ today = utcDate, maxKeysPerDatabase = 8 } = {}) {
  // Keyed by connection: a reopened or switched database starts empty.
  let entries = new WeakMap();

  return {
    /** @returns {{ data: any, cached: boolean }} */
    read(db, key, compute) {
      const stamp = `${readDatabaseChangeStamp(db)}:${today()}`;
      let byKey = entries.get(db);
      if (!byKey) {
        byKey = new Map();
        entries.set(db, byKey);
      }
      const hit = byKey.get(key);
      if (hit && hit.stamp === stamp) {
        byKey.delete(key);
        byKey.set(key, hit);
        return { data: hit.data, cached: true };
      }
      const data = compute();
      byKey.delete(key);
      byKey.set(key, { stamp, data });
      while (byKey.size > maxKeysPerDatabase) byKey.delete(byKey.keys().next().value);
      return { data, cached: false };
    },
    clear() {
      entries = new WeakMap();
    }
  };
}

function createWorkbookProjectionCache({ read = readWorkbookPayrollProjection, today = utcDate } = {}) {
  const cache = createChangeStampedCache({ today });
  return {
    /** @returns {{ data: object, cached: boolean }} */
    read(db, companyId) {
      return cache.read(db, companyId, () => read(db, companyId));
    },
    clear() {
      cache.clear();
    }
  };
}

module.exports = { createChangeStampedCache, createWorkbookProjectionCache, readDatabaseChangeStamp };
