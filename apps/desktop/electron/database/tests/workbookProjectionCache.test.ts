import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const Database = require('better-sqlite3');
const databaseManager = require('../core/databaseManager.cjs');
const { createChangeStampedCache, createWorkbookProjectionCache } = require('../readers/workbookProjectionCache.cjs');

describe('workbook projection cache', () => {
  let userData: string;
  const companyId = 'company_projection_cache';

  beforeEach(() => {
    userData = fs.mkdtempSync(path.join(os.tmpdir(), 'novda-projection-cache-'));
  });

  afterEach(() => {
    databaseManager.closeAllCompanyDatabases();
    fs.rmSync(userData, { recursive: true, force: true });
  });

  const touch = (db: any, value: string) => db.prepare(`INSERT INTO local_meta(key, value, updated_at) VALUES('cache_test', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(value, new Date().toISOString());

  it('serves the real projection from cache until this connection writes', () => {
    const db = databaseManager.getCompanyDatabase(userData, companyId);
    const cache = createWorkbookProjectionCache();
    const first = cache.read(db, companyId);
    expect(first.cached).toBe(false);
    // The real projection read itself must not write, or the cache could never hit.
    const second = cache.read(db, companyId);
    expect(second.cached).toBe(true);
    expect(second.data).toBe(first.data);

    touch(db, 'a');
    const third = cache.read(db, companyId);
    expect(third.cached).toBe(false);
    expect(third.data).not.toBe(first.data);
  });

  it('notices commits made through another connection to the same file', () => {
    const db = databaseManager.getCompanyDatabase(userData, companyId);
    const read = vi.fn(() => ({ companyId }));
    const cache = createWorkbookProjectionCache({ read });
    cache.read(db, companyId);
    cache.read(db, companyId);
    expect(read).toHaveBeenCalledTimes(1);

    const other = new Database(db.name);
    try { touch(other, 'b'); } finally { other.close(); }
    expect(cache.read(db, companyId).cached).toBe(false);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('treats a rolled-back write as a change, never as a reason to serve stale data', () => {
    const db = databaseManager.getCompanyDatabase(userData, companyId);
    const read = vi.fn(() => ({ companyId }));
    const cache = createWorkbookProjectionCache({ read });
    cache.read(db, companyId);
    expect(() => db.transaction(() => { touch(db, 'c'); throw new Error('rollback'); })()).toThrow('rollback');
    expect(cache.read(db, companyId).cached).toBe(false);
  });

  it('keys entries by company, connection and calendar date', () => {
    const db = databaseManager.getCompanyDatabase(userData, companyId);
    let day = '2026-12-05';
    const read = vi.fn((_db: any, id: string) => ({ companyId: id }));
    const cache = createWorkbookProjectionCache({ read, today: () => day });
    cache.read(db, companyId);
    expect(cache.read(db, 'other_company').cached).toBe(false);
    expect(cache.read(db, companyId).cached).toBe(true);
    day = '2026-12-06';
    expect(cache.read(db, companyId).cached).toBe(false);
    cache.clear();
    expect(cache.read(db, companyId).cached).toBe(false);
  });

  it('caches keyed reads independently and drops the oldest key past the limit', () => {
    const db = databaseManager.getCompanyDatabase(userData, companyId);
    const cache = createChangeStampedCache({ maxKeysPerDatabase: 2 });
    const compute = vi.fn((key: string) => ({ key }));
    const read = (key: string) => cache.read(db, key, () => compute(key));
    expect(read('current').cached).toBe(false);
    expect(read('archive:p1')).toEqual({ data: { key: 'archive:p1' }, cached: false });
    expect(read('current').cached).toBe(true);
    expect(read('archive:p2').cached).toBe(false);
    // 'current' was used more recently than 'archive:p1', so 'archive:p1' went.
    expect(read('current').cached).toBe(true);
    expect(read('archive:p1').cached).toBe(false);
    touch(db, 'd');
    expect(read('archive:p1').cached).toBe(false);
  });
});
