'use strict';

const Database = require('better-sqlite3');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { sanitizeCompanyDbPath, isSafeCompanyId } = require('./companyPath.cjs');
const { applyMigrations, verifySchemaCompatibility } = require('./migrationRunner.cjs');
const { MIGRATIONS } = require('./schema.cjs');

const REUSE_HEALTH_CHECK_INTERVAL_MS = 10 * 60 * 1000;

/**
 * Map of managed company SQLite database connections.
 * Key: canonical file path, Value: owning company and connection.
 * A company can exist in both an active and an isolated restore/upgrade profile.
 * @type {Map<string, { companyId: string, db: Database }>}
 */
const activeCompanyConnections = new Map();

/**
 * Runs an integrity check on the database.
 * Returns 'ok' if healthy; throws an error if corruption or errors are detected.
 *
 * @param {Database} db
 * @returns {string} 'ok'
 */
function runIntegrityCheck(db) {
  const runCheck = () => db.prepare('PRAGMA integrity_check').all().map((row) => String(row.integrity_check));
  let results = runCheck();
  if (results.length !== 1 || results[0] !== 'ok') {
    const repairableIndexErrors = results.map((message) => {
      const match = message.match(/^(?:wrong # of entries in index|row \d+ missing from index|row \d+ out of order in index) ([A-Za-z0-9_]+)$/);
      return match?.[1] || null;
    });
    const indexes = [...new Set(repairableIndexErrors.filter(Boolean))];
    const allIndexOnly = indexes.length > 0 && repairableIndexErrors.every(Boolean);
    const existingIndexes = allIndexOnly
      ? new Set(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all().map((row) => row.name))
      : new Set();
    if (allIndexOnly && indexes.every((name) => existingIndexes.has(name))) {
      for (const name of indexes) db.exec(`REINDEX "${name}"`);
      results = runCheck();
    }
  }
  if (results.length !== 1 || results[0] !== 'ok') {
    const result = results.join('; ');
    const err = new Error(`SQLite database integrity check failed: ${result}`);
    err.code = 'DATABASE_CORRUPT';
    err.details = results;
    throw err;
  }
  return 'ok';
}

/**
 * Runs SQLite's foreign-key consistency check.
 * Returns an empty array if no violations are found; otherwise fails closed.
 *
 * @param {Database} db
 * @returns {Array<object>}
 */
function runForeignKeyCheck(db) {
  const rows = db.prepare('PRAGMA foreign_key_check').all();
  if (rows.length > 0) {
    const error = new Error(`SQLite foreign-key check failed: ${JSON.stringify(rows)}`);
    error.code = 'DATABASE_FOREIGN_KEY_VIOLATION';
    error.details = rows;
    throw error;
  }
  return [];
}

/**
 * Runs both independent SQLite health checks.
 *
 * @param {Database} db
 * @returns {{ integrityCheck: 'ok', foreignKeyCheck: Array<object> }}
 */
function runDatabaseIntegrityChecks(db) {
  const result = {
    integrityCheck: runIntegrityCheck(db),
    foreignKeyCheck: runForeignKeyCheck(db)
  };
  lastHealthyCheckAt.set(db, Date.now());
  return result;
}

// When each open connection last passed both checks (failures throw and record nothing).
const lastHealthyCheckAt = new WeakMap();

/**
 * Same checks, reusing a pass from the last interval on this connection.
 *
 * Runtime readiness is asserted on nearly every IPC call (db-read, the 2 s
 * pull poll, outbox diagnostics, every context check inside a sync). Running
 * the full integrity_check + foreign_key_check each time scanned the whole
 * file (~145 ms on a 28 MB profile, ~650 ms cold) on the main process several
 * times a second, which froze the app. This applies the policy connection
 * reuse already follows: opening and migrating always check in full, and a
 * reused connection is re-checked at most once per interval.
 *
 * @param {Database} db
 * @returns {{ integrityCheck: 'ok', foreignKeyCheck: Array<object> }}
 */
function runRecentDatabaseIntegrityChecks(db, intervalMs = REUSE_HEALTH_CHECK_INTERVAL_MS, now = Date.now) {
  const checkedAt = lastHealthyCheckAt.get(db);
  if (checkedAt !== undefined && now() - checkedAt < intervalMs) {
    return { integrityCheck: 'ok', foreignKeyCheck: [] };
  }
  return runDatabaseIntegrityChecks(db);
}

/**
 * Configures required SQLite pragmas on a newly opened database connection:
 * - WAL journal mode
 * - foreign keys = ON
 * - busy_timeout = 5000ms
 * - synchronous = NORMAL
 *
 * @param {Database} db
 */
function configurePragmas(db) {
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma('synchronous = NORMAL');
}

// Rare startup-only operation. VACUUM INTO includes committed WAL pages without
// an unsafe raw file copy; it completes before any forward migration can start.
// Keep all snapshots, including on failure, for operator recovery (never prune here).
function preservePreUpgradeProfile(db, currentVersion) {
  const supported = MIGRATIONS[MIGRATIONS.length - 1].version;
  if (currentVersion === 0 || currentVersion >= supported) return;
  const parent = path.join(path.dirname(db.name), 'pre-upgrade');
  fs.mkdirSync(parent, { recursive: true });
  const directory = fs.mkdtempSync(path.join(parent, `v${currentVersion}-to-v${supported}-`));
  const file = path.join(directory, 'profile.sqlite');
  db.prepare('VACUUM INTO ?').run(file);
  const snapshot = new Database(file, { readonly: true });
  try {
    runDatabaseIntegrityChecks(snapshot);
    if (verifySchemaCompatibility(snapshot) !== currentVersion) throw new Error('PRE_UPGRADE_VERSION_MISMATCH');
  } finally { snapshot.close(); }
  const handle = fs.openSync(file, 'r+'); // Windows FlushFileBuffers requires a writable handle.
  try { fs.fsyncSync(handle); } finally { fs.closeSync(handle); }
  fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify({
    fromVersion: currentVersion, toVersion: supported, createdAt: new Date().toISOString(),
    sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  }, null, 2), { flag: 'wx' });
}

/**
 * Gets or opens a managed connection to the company database.
 * Automatically runs integrity check and applies schema migrations if needed.
 *
 * @param {string} baseUserDataPath
 * @param {string} companyId
 * @param {object} [options={}]
 * @param {boolean} [options.skipMigration=false]
 * @returns {Database}
 */
function getCompanyDatabase(baseUserDataPath, companyId, options = {}) {
  if (!isSafeCompanyId(companyId)) {
    throw new Error(`Invalid or unsafe company ID: "${companyId}"`);
  }

  const dbPath = sanitizeCompanyDbPath(baseUserDataPath, companyId);
  const canonicalPath = path.join(fs.realpathSync(path.dirname(dbPath)), path.basename(dbPath));
  const connectionKey = process.platform === 'win32' ? canonicalPath.toLowerCase() : canonicalPath;
  // Reuse only this exact file, never another profile containing the same tenant.
  if (activeCompanyConnections.has(connectionKey)) {
    const entry = activeCompanyConnections.get(connectionKey);
    const existingDb = entry.db;
    if (existingDb.open) {
      const currentVersion = verifySchemaCompatibility(existingDb);
      // Every IPC call reuses this connection. A full integrity_check plus
      // foreign_key_check scans the whole file (~160 ms on a 25 MB profile)
      // and blocks the main process, so on reuse it runs at most once per
      // interval. Opening a connection and migrating still always check.
      const now = Date.now();
      if (!(now - (entry.checkedAt || 0) < REUSE_HEALTH_CHECK_INTERVAL_MS)) {
        runDatabaseIntegrityChecks(existingDb);
        entry.checkedAt = now;
      }
      if (!options.skipMigration && currentVersion < MIGRATIONS[MIGRATIONS.length - 1].version) {
        preservePreUpgradeProfile(existingDb, currentVersion);
        applyMigrations(existingDb);
        runDatabaseIntegrityChecks(existingDb);
        entry.checkedAt = Date.now();
      }
      return existingDb;
    }
    activeCompanyConnections.delete(connectionKey);
  }

  const db = new Database(dbPath);

  try {
    // Check before WAL/pragmas can change a newer profile's header.
    const currentVersion = verifySchemaCompatibility(db);
    configurePragmas(db);
    runIntegrityCheck(db);

    if (!options.skipMigration) {
      preservePreUpgradeProfile(db, currentVersion);
      applyMigrations(db);
    }

    // The connection is not ready for  use until migrations and both
    // independent SQLite health checks have completed successfully.
    runDatabaseIntegrityChecks(db);

    activeCompanyConnections.set(connectionKey, { companyId, db, checkedAt: Date.now() });
    return db;
  } catch (err) {
    if (db.open) {
      db.close();
    }
    throw err;
  }
}

/**
 * Closes the database connection for a specific company if open.
 *
 * @param {string} companyId
 * @returns {boolean} True if a connection was closed
 */
function closeCompanyDatabase(companyId) {
  let closed = false;
  for (const [key, entry] of activeCompanyConnections) {
    if (entry.companyId !== companyId) continue;
    const { db } = entry;
    activeCompanyConnections.delete(key);
    if (db.open) {
      db.close();
      closed = true;
    }
  }
  return closed;
}

/**
 * Closes all active company database connections.
 */
function closeAllCompanyDatabases() {
  for (const { companyId, db } of activeCompanyConnections.values()) {
    try {
      if (db.open) {
        db.close();
      }
    } catch (e) {
      console.warn(`[DatabaseManager] Error closing database for "${companyId}":`, e);
    }
  }
  activeCompanyConnections.clear();
}

/**
 * Runs a transactional operation against the company database.
 * Uses BEGIN IMMEDIATE to acquire a write lock upfront and avoid deadlocks.
 *
 * @param {string} baseUserDataPath
 * @param {string} companyId
 * @param {Function} fn Function to execute inside transaction
 * @returns {any} Result of fn
 */
function runTransaction(baseUserDataPath, companyId, fn) {
  const db = getCompanyDatabase(baseUserDataPath, companyId);
  const tx = db.transaction(fn);
  return tx.immediate();
}

module.exports = {
  getCompanyDatabase,
  runIntegrityCheck,
  runForeignKeyCheck,
  runDatabaseIntegrityChecks,
  runRecentDatabaseIntegrityChecks,
  configurePragmas,
  closeCompanyDatabase,
  closeAllCompanyDatabases,
  runTransaction
};
