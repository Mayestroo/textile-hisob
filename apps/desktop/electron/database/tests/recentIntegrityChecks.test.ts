import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const databaseManager = require('../core/databaseManager.cjs');

describe('recent integrity checks for runtime readiness', () => {
  let userData: string;
  const companyId = 'company_recent_integrity';

  beforeEach(() => {
    userData = fs.mkdtempSync(path.join(os.tmpdir(), 'novda-recent-integrity-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    databaseManager.closeAllCompanyDatabases();
    fs.rmSync(userData, { recursive: true, force: true });
  });

  function countIntegrityScans(db: any) {
    const prepare = vi.spyOn(db, 'prepare');
    return () => prepare.mock.calls.filter(([sql]) => String(sql).includes('integrity_check')).length;
  }

  it('reuses a pass from the interval instead of scanning the file on every call', () => {
    const db = databaseManager.getCompanyDatabase(userData, companyId);
    const scans = countIntegrityScans(db);
    let clock = Date.now();
    const now = () => clock;
    for (let i = 0; i < 20; i += 1) {
      expect(databaseManager.runRecentDatabaseIntegrityChecks(db, 60_000, now))
        .toEqual({ integrityCheck: 'ok', foreignKeyCheck: [] });
    }
    // Opening the connection already ran the full check.
    expect(scans()).toBe(0);
    clock += 60_000;
    databaseManager.runRecentDatabaseIntegrityChecks(db, 60_000, now);
    expect(scans()).toBe(1);
  });

  it('never remembers a failed check', () => {
    const db = databaseManager.getCompanyDatabase(userData, companyId);
    const failing = { prepare: () => ({ all: () => [{ integrity_check: 'database disk image is malformed' }] }) };
    expect(() => databaseManager.runRecentDatabaseIntegrityChecks(failing)).toThrow(/integrity check failed/);
    expect(() => databaseManager.runRecentDatabaseIntegrityChecks(failing)).toThrow(/integrity check failed/);
    expect(databaseManager.runRecentDatabaseIntegrityChecks(db)).toEqual({ integrityCheck: 'ok', foreignKeyCheck: [] });
  });

  it('is the readiness default, so assertRuntimeReady no longer scans on every IPC call', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../runtime/runtimeMode.cjs'), 'utf8');
    expect(source).toContain('runDatabaseIntegrityChecks = databaseManager.runRecentDatabaseIntegrityChecks');
  });
});
