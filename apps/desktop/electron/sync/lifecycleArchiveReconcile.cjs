'use strict';

const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { validatePeriodArchive, readCanonicalPeriodTickets } = require('../database/archive/periodArchiveValidator.cjs');

function captureFirstAcceptanceContext(db, companyId, periodId, operationId) {
  const period = db.prepare('SELECT * FROM periods WHERE company_id = ? AND id = ?').get(companyId, periodId) || null;
  const marker = db.prepare('SELECT value, updated_at FROM local_meta WHERE key = ?')
    .get(`accepted_archive_sha256:${periodId}`) || null;
  const archive = db.prepare('SELECT * FROM period_archives WHERE company_id = ? AND period_id = ?')
    .get(companyId, periodId) || null;
  const outbox = db.prepare(`SELECT * FROM local_outbox WHERE company_id = ? AND operation_id = ?
    AND command_type = 'ClosePeriod' AND entity_id = ?`).get(companyId, operationId, periodId) || null;
  return { companyId, periodId, period, marker, archive, outbox };
}

function captureRemoteContext(db, companyId, periodId, expectedCloseOpId) {
  const period = db.prepare('SELECT * FROM periods WHERE company_id = ? AND id = ?').get(companyId, periodId) || null;
  const marker = db.prepare('SELECT value, updated_at FROM local_meta WHERE key = ?')
    .get(`accepted_archive_sha256:${periodId}`) || null;
  const archive = db.prepare('SELECT * FROM period_archives WHERE company_id = ? AND period_id = ?')
    .get(companyId, periodId) || null;
  const hasCloseOutbox = Boolean(db.prepare(`SELECT 1 FROM local_outbox WHERE company_id = ?
    AND command_type = 'ClosePeriod' AND entity_id = ? AND local_archive_json IS NOT NULL LIMIT 1`)
    .get(companyId, periodId));
  return { companyId, periodId, expectedCloseOpId, period, marker, archive, hasCloseOutbox };
}

const validatedArchives = new WeakMap();

function archiveValidationKey(known, stored, canonicalTickets) {
  return `${known}:${stored?.sha256 || ''}:${createHash('sha256').update(JSON.stringify(canonicalTickets)).digest('hex')}`;
}

function getValidatedMap(db) {
  let validated = validatedArchives.get(db);
  if (!validated) validatedArchives.set(db, validated = new Map());
  return validated;
}

function isStoredArchiveValid(db, companyId, periodId, expectedKnown, stored, canonicalTickets) {
  if (!stored) return false;
  const validated = getValidatedMap(db);
  const validationKey = archiveValidationKey(expectedKnown || '', stored, canonicalTickets);
  if (validated.get(periodId) === validationKey) return true;
  let storedData = null;
  try { storedData = JSON.parse(stored.archive_json); } catch { /* invalid stored evidence */ }
  const hashOk = !expectedKnown || stored.sha256 === expectedKnown;
  if (hashOk && !validatePeriodArchive(storedData, stored.sha256, companyId, periodId,
    { binding: 'retained-local-owner', canonicalTickets })) {
    validated.set(periodId, validationKey);
    return true;
  }
  validated.delete(periodId);
  return false;
}

async function fetchAndValidateRemoteArchive(client, companyId, periodId, canonicalTickets, integrityProblems) {
  let response;
  try { response = await client.getPeriodArchive(periodId); }
  catch { return null; }
  let archive;
  try { archive = typeof response?.archive_json === 'string' ? JSON.parse(response.archive_json) : response?.archive_json; }
  catch { return null; }
  const hash = response?.sha256;
  // The client method is the authenticated, tenant-scoped GET adapter. Its
  // request scope is trusted; no claim inside archive_json grants this mode.
  const admissionProblem = validatePeriodArchive(archive, hash, companyId, periodId,
    { binding: 'authenticated-request-scope', canonicalTickets });
  if (admissionProblem) {
    integrityProblems.push({ code: admissionProblem, periodId });
    return null;
  }
  return { response, archive, hash };
}

// Reconciles accepted closed-period archives on both the initiating PC (outbox
// ClosePeriod rows) and peer PCs that received the closure over sync.
// A previously installed authoritative snapshot is never overwritten.
async function reconcileLifecycleArchives(db, companyId, client) {
  if (typeof client?.getPeriodArchive !== 'function') return { reconciled: 0, incomplete: 0 };
  const rows = db.prepare(`SELECT o.operation_id, o.entity_id, p.close_operation_id,
    o.accepted_change_id, o.local_archive_json FROM local_outbox o
    JOIN periods p ON p.company_id = o.company_id AND p.id = o.entity_id
    WHERE o.company_id = ? AND o.command_type = 'ClosePeriod'
      AND o.local_archive_json IS NOT NULL`).all(companyId);
  const remoteClosedPeriods = db.prepare(`SELECT p.id AS period_id, p.close_operation_id
    FROM periods p
    WHERE p.company_id = ? AND p.is_closed = 1 AND p.close_operation_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM local_outbox o
        WHERE o.company_id = p.company_id AND o.command_type = 'ClosePeriod'
          AND o.entity_id = p.id AND o.local_archive_json IS NOT NULL
      )`).all(companyId);
  let reconciled = 0;
  let incomplete = 0;
  const integrityProblems = [];
  const handledPeriodIds = new Set();

  for (const row of rows) {
    const canonicalTickets = readCanonicalPeriodTickets(db, companyId, row.entity_id);
    const record = JSON.parse(row.local_archive_json);
    if (record.kind !== 'period-close-effects') continue;
    handledPeriodIds.add(row.entity_id);
    if (row.close_operation_id !== row.operation_id) {
      incomplete++;
      integrityProblems.push({ code: 'ACCEPTED_ARCHIVE_CONTEXT_MISMATCH', periodId: row.entity_id });
      continue;
    }
    const knownKey = `accepted_archive_sha256:${row.entity_id}`;
    const known = db.prepare('SELECT value FROM local_meta WHERE key = ?').get(knownKey)?.value;
    const stored = db.prepare('SELECT archive_json, sha256 FROM period_archives WHERE company_id = ? AND period_id = ?')
      .get(companyId, row.entity_id);
    if (known) {
      if (isStoredArchiveValid(db, companyId, row.entity_id, known, stored, canonicalTickets)) continue;
      incomplete++;
      integrityProblems.push({ code: 'ACCEPTED_ARCHIVE_REPAIR_REQUIRED', periodId: row.entity_id });
      continue;
    }
    const captured = captureFirstAcceptanceContext(db, companyId, row.entity_id, row.operation_id);
    if (!captured.period || !captured.period.is_closed || captured.period.close_operation_id !== row.operation_id ||
        !captured.outbox || captured.outbox.local_archive_json !== row.local_archive_json) {
      incomplete++;
      integrityProblems.push({ code: 'ACCEPTED_ARCHIVE_CONTEXT_MISMATCH', periodId: row.entity_id });
      continue;
    }
    // A feed fact, not an ACK or optimistic local closure, certifies the
    // accepted operation ID before we request its frozen archive.
    const fetched = await fetchAndValidateRemoteArchive(client, companyId, row.entity_id, canonicalTickets, integrityProblems);
    if (!fetched) { incomplete++; continue; }
    const { response, archive, hash } = fetched;
    try { db.transaction(() => {
      const current = captureFirstAcceptanceContext(db, companyId, row.entity_id, row.operation_id);
      if (!isDeepStrictEqual(current, captured)) throw new Error('ACCEPTED_PERIOD_ARCHIVE_STALE_CONTEXT');
      const existing = current.archive;
      let existingData = null;
      try { existingData = existing && JSON.parse(existing.archive_json); } catch { /* allow repair only for invalid installed bytes */ }
      const existingValid = existing && !validatePeriodArchive(existingData, existing.sha256, companyId, row.entity_id,
        { binding: 'retained-local-owner', canonicalTickets });
      const isOwnProvisional = existing && record.effects?.provisionalArchiveSha256 === existing.sha256;
      if (existingValid && existing.sha256 !== hash && !isOwnProvisional) throw new Error('ACCEPTED_PERIOD_ARCHIVE_CHANGED');
      if (!existingValid && existing && !isOwnProvisional) throw new Error('ACCEPTED_ARCHIVE_REPAIR_REQUIRED');
      const period = current.period;
      if (!period?.is_closed || period.close_operation_id !== row.operation_id) throw new Error('ACCEPTED_PERIOD_ARCHIVE_STALE_CONTEXT');
      // If an already-valid row has the accepted digest, preserve its exact
      // bytes and timestamp. First acceptance only replaces an exact own
      // provisional row; otherwise a missing row is inserted.
      if (!existingValid || existing.sha256 !== hash) {
        const archiveJson = typeof response.archive_json === 'string' ? response.archive_json : JSON.stringify(archive);
        db.prepare(`INSERT INTO period_archives(company_id, period_id, archive_json, sha256, archived_at)
          VALUES (?, ?, ?, ?, ?) ON CONFLICT(company_id, period_id) DO UPDATE SET
          archive_json = excluded.archive_json, sha256 = excluded.sha256, archived_at = excluded.archived_at`)
          .run(companyId, row.entity_id, archiveJson, hash, response.archived_at || new Date().toISOString());
      }
      db.prepare(`INSERT INTO local_meta(key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
        .run(knownKey, hash, new Date().toISOString());
    }).immediate(); }
    catch (error) {
      incomplete++;
      integrityProblems.push({ code: error?.message === 'ACCEPTED_ARCHIVE_REPAIR_REQUIRED' || error?.message === 'ACCEPTED_PERIOD_ARCHIVE_REPAIR_REQUIRED'
        ? 'ACCEPTED_ARCHIVE_REPAIR_REQUIRED' : error?.message === 'ACCEPTED_PERIOD_ARCHIVE_STALE_CONTEXT'
          ? 'ACCEPTED_ARCHIVE_STALE_CONTEXT' : 'ACCEPTED_ARCHIVE_CONTEXT_MISMATCH', periodId: row.entity_id });
      continue;
    }
    reconciled++;
  }

  for (const remote of remoteClosedPeriods) {
    if (handledPeriodIds.has(remote.period_id)) continue;
    const periodId = remote.period_id;
    const canonicalTickets = readCanonicalPeriodTickets(db, companyId, periodId);
    const knownKey = `accepted_archive_sha256:${periodId}`;
    const known = db.prepare('SELECT value FROM local_meta WHERE key = ?').get(knownKey)?.value;
    const stored = db.prepare('SELECT archive_json, sha256 FROM period_archives WHERE company_id = ? AND period_id = ?')
      .get(companyId, periodId);
    if (known) {
      if (isStoredArchiveValid(db, companyId, periodId, known, stored, canonicalTickets)) continue;
      incomplete++;
      integrityProblems.push({ code: 'ACCEPTED_ARCHIVE_REPAIR_REQUIRED', periodId });
      continue;
    }
    if (stored) {
      if (isStoredArchiveValid(db, companyId, periodId, null, stored, canonicalTickets)) continue;
      incomplete++;
      integrityProblems.push({ code: 'ACCEPTED_ARCHIVE_REPAIR_REQUIRED', periodId });
      continue;
    }
    const captured = captureRemoteContext(db, companyId, periodId, remote.close_operation_id);
    if (!captured.period?.is_closed || captured.period.close_operation_id !== remote.close_operation_id ||
        captured.hasCloseOutbox || captured.archive || captured.marker) {
      incomplete++;
      integrityProblems.push({ code: 'ACCEPTED_ARCHIVE_CONTEXT_MISMATCH', periodId });
      continue;
    }
    const fetched = await fetchAndValidateRemoteArchive(client, companyId, periodId, canonicalTickets, integrityProblems);
    if (!fetched) { incomplete++; continue; }
    const { response, archive, hash } = fetched;
    try { db.transaction(() => {
      const current = captureRemoteContext(db, companyId, periodId, remote.close_operation_id);
      if (!isDeepStrictEqual(current, captured) || !current.period?.is_closed ||
          current.period.close_operation_id !== remote.close_operation_id || current.archive || current.marker) {
        throw new Error('ACCEPTED_PERIOD_ARCHIVE_STALE_CONTEXT');
      }
      const archiveJson = typeof response.archive_json === 'string' ? response.archive_json : JSON.stringify(archive);
      db.prepare(`INSERT INTO period_archives(company_id, period_id, archive_json, sha256, archived_at)
        VALUES (?, ?, ?, ?, ?)`)
        .run(companyId, periodId, archiveJson, hash, response.archived_at || new Date().toISOString());
      db.prepare(`INSERT INTO local_meta(key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
        .run(knownKey, hash, new Date().toISOString());
    }).immediate(); }
    catch (error) {
      incomplete++;
      integrityProblems.push({ code: error?.message === 'ACCEPTED_PERIOD_ARCHIVE_STALE_CONTEXT'
        ? 'ACCEPTED_ARCHIVE_STALE_CONTEXT' : 'ACCEPTED_ARCHIVE_CONTEXT_MISMATCH', periodId });
      continue;
    }
    reconciled++;
  }

  const repairRequired = integrityProblems.some(({ code }) => code.includes('REPAIR_REQUIRED') || code.includes('CONTEXT_MISMATCH'));
  return { reconciled, incomplete, ...(integrityProblems.length ? { integrityProblems } : {}),
    ...(repairRequired ? { repairRequired: true } : {}) };
}

module.exports = { reconcileLifecycleArchives };
