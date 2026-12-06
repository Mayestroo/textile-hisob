'use strict';

const crypto = require('crypto');
const { promisify } = require('util');
const { warehouseError, requireUuid, requireText, parsePin, parsePairingCode, PAIRING_QR_PREFIX } = require('./warehouseRules.cjs');

// A scanner (Android TSD) is paired once: the warehouse desktop shows a short-lived
// QR code, the scanner scans it and receives its own long-lived scanner token.
// A cutter then logs in on that scanner with a personal 4–6 digit PIN.

const scrypt = promisify(crypto.scrypt);
const PIN_SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };
const PAIRING_TTL_MS = 10 * 60 * 1000;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const LOGIN_WINDOW_SECONDS = 15 * 60;
const LOGIN_ATTEMPT_LIMIT = 5;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

const sha256 = (value) => crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');

async function hashPin(pin) {
  const salt = crypto.randomBytes(16);
  const { N, r, p, keylen } = PIN_SCRYPT;
  const derived = await scrypt(pin, salt, keylen, { N, r, p });
  return `scrypt-v1$N=${N},r=${r},p=${p}$${salt.toString('base64')}$${Buffer.from(derived).toString('base64')}`;
}

async function verifyPin(pin, encoded) {
  try {
    const [version, params, saltText, digestText] = String(encoded || '').split('$');
    if (version !== 'scrypt-v1' || !params || !saltText || !digestText) return false;
    const values = Object.fromEntries(params.split(',').map((part) => part.split('=')));
    const expected = Buffer.from(digestText, 'base64');
    const actual = await scrypt(pin, Buffer.from(saltText, 'base64'), expected.length,
      { N: Number(values.N), r: Number(values.r), p: Number(values.p) });
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

// Used so a login for an unknown cutter costs the same time as a real one.
let dummyPinHash = null;
async function getDummyPinHash() {
  if (!dummyPinHash) dummyPinHash = await hashPin('000000');
  return dummyPinHash;
}

function randomBase32(length) {
  const bytes = crypto.randomBytes(length);
  let text = '';
  for (let index = 0; index < length; index += 1) text += BASE32[bytes[index] & 31];
  return text;
}

async function createPairing(pool, deviceAuth) {
  const code = randomBase32(16);
  const expiresAt = new Date(Date.now() + PAIRING_TTL_MS);
  await pool.query(`DELETE FROM cutting_scanner_pairings WHERE expires_at <= NOW() OR used_at IS NOT NULL`);
  await pool.query(
    `INSERT INTO cutting_scanner_pairings (code_hash, company_id, created_by_device, expires_at)
     VALUES ($1, $2, $3, $4)`,
    [sha256(code), deviceAuth.companyId, deviceAuth.deviceId, expiresAt]
  );
  return { code, qrText: `${PAIRING_QR_PREFIX}${code}`, expiresAt: expiresAt.toISOString() };
}

async function completePairing(pool, body) {
  const code = parsePairingCode(body?.code);
  const label = requireText(body?.label ?? 'Skaner', 'INVALID_SCANNER_LABEL', 80);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const pairing = await client.query(
      `UPDATE cutting_scanner_pairings SET used_at = NOW()
       WHERE code_hash = $1 AND used_at IS NULL AND expires_at > NOW()
       RETURNING company_id, created_by_device`,
      [sha256(code)]
    );
    const row = pairing.rows[0];
    if (!row) throw warehouseError('PAIRING_CODE_INVALID', 401);
    const token = crypto.randomBytes(32).toString('hex');
    const scannerId = crypto.randomUUID();
    await client.query(
      `INSERT INTO cutting_scanners (company_id, scanner_id, token_hash, label, created_by_device)
       VALUES ($1, $2, $3, $4, $5)`,
      [row.company_id, scannerId, sha256(token), label, row.created_by_device]
    );
    await client.query('COMMIT');
    return { scannerId, scannerToken: token, label };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function resolveScanner(pool, token) {
  if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) throw warehouseError('SCANNER_AUTH_REQUIRED', 401);
  const result = await pool.query(
    `UPDATE cutting_scanners SET last_seen_at = NOW()
     WHERE token_hash = $1 AND NOT is_revoked
     RETURNING company_id, scanner_id, label`,
    [sha256(token)]
  );
  const row = result.rows[0];
  if (!row) throw warehouseError('SCANNER_AUTH_REQUIRED', 401);
  return { companyId: row.company_id, scannerId: row.scanner_id, label: row.label };
}

async function reserveLoginAttempt(pool, scanner, cutterId) {
  const result = await pool.query(`
    INSERT INTO cutter_login_attempts (company_id, scanner_id, cutter_id, failed_count, window_expires_at)
    VALUES ($1, $2, $3, 1, NOW() + ($4 * INTERVAL '1 second'))
    ON CONFLICT (company_id, scanner_id, cutter_id) DO UPDATE SET
      failed_count = CASE WHEN cutter_login_attempts.window_expires_at <= NOW() THEN 1
                          ELSE cutter_login_attempts.failed_count + 1 END,
      window_expires_at = CASE WHEN cutter_login_attempts.window_expires_at <= NOW()
                               THEN NOW() + ($4 * INTERVAL '1 second')
                               ELSE cutter_login_attempts.window_expires_at END
    RETURNING failed_count
  `, [scanner.companyId, scanner.scannerId, cutterId, LOGIN_WINDOW_SECONDS]);
  await pool.query(`DELETE FROM cutter_login_attempts WHERE window_expires_at <= NOW()`);
  return Number(result.rows[0]?.failed_count || 1) > LOGIN_ATTEMPT_LIMIT;
}

async function loginCutter(pool, scanner, body) {
  const cutterId = requireUuid(body?.cutterId, 'INVALID_CUTTER_ID');
  const pin = typeof body?.pin === 'string' ? body.pin.trim() : '';
  if (!/^\d{4,6}$/.test(pin)) throw warehouseError('CUTTER_LOGIN_REJECTED', 401);
  if (await reserveLoginAttempt(pool, scanner, cutterId)) throw warehouseError('CUTTER_LOGIN_THROTTLED', 429);
  const result = await pool.query(
    `SELECT cutter_id, name, pin_hash, is_active FROM cutters WHERE company_id = $1 AND cutter_id = $2`,
    [scanner.companyId, cutterId]
  );
  const row = result.rows[0];
  const eligible = Boolean(row && row.is_active);
  const valid = await verifyPin(pin, eligible ? row.pin_hash : await getDummyPinHash());
  if (!eligible || !valid) throw warehouseError('CUTTER_LOGIN_REJECTED', 401);
  await pool.query(`DELETE FROM cutter_login_attempts WHERE company_id = $1 AND scanner_id = $2 AND cutter_id = $3`,
    [scanner.companyId, scanner.scannerId, cutterId]);
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await pool.query(
    `INSERT INTO cutter_sessions (session_id, token_hash, company_id, cutter_id, scanner_id, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [crypto.randomUUID(), sha256(token), scanner.companyId, cutterId, scanner.scannerId, expiresAt]
  );
  return { token, expiresAt: expiresAt.toISOString(), cutter: { cutterId: row.cutter_id, name: row.name } };
}

async function resolveCutterSession(pool, scanner, token) {
  if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) throw warehouseError('CUTTER_AUTH_REQUIRED', 401);
  const result = await pool.query(`
    SELECT s.cutter_id, c.name
    FROM cutter_sessions s
    JOIN cutters c ON c.company_id = s.company_id AND c.cutter_id = s.cutter_id
    WHERE s.token_hash = $1 AND s.company_id = $2 AND s.scanner_id = $3
      AND s.revoked_at IS NULL AND s.expires_at > NOW() AND c.is_active
  `, [sha256(token), scanner.companyId, scanner.scannerId]);
  const row = result.rows[0];
  if (!row) throw warehouseError('CUTTER_AUTH_REQUIRED', 401);
  return { cutterId: row.cutter_id, name: row.name };
}

async function logoutCutter(pool, scanner, token) {
  if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) return;
  await pool.query(
    `UPDATE cutter_sessions SET revoked_at = NOW()
     WHERE token_hash = $1 AND company_id = $2 AND scanner_id = $3 AND revoked_at IS NULL`,
    [sha256(token), scanner.companyId, scanner.scannerId]
  );
}

async function listActiveCutters(pool, companyId) {
  const result = await pool.query(
    `SELECT cutter_id, name FROM cutters WHERE company_id = $1 AND is_active ORDER BY lower(name), cutter_id`,
    [companyId]
  );
  return result.rows.map((row) => ({ cutterId: row.cutter_id, name: row.name }));
}

// ---- Desktop management of cutters and scanners ----

function uniqueNameError(error) {
  return error && error.code === '23505' && String(error.constraint || '').includes('uq_cutters_active_name');
}

async function createCutter(pool, deviceAuth, body) {
  const name = requireText(body?.name, 'INVALID_CUTTER_NAME', 120);
  const pinHash = await hashPin(parsePin(body?.pin));
  const cutterId = crypto.randomUUID();
  try {
    await pool.query(
      `INSERT INTO cutters (company_id, cutter_id, name, pin_hash) VALUES ($1, $2, $3, $4)`,
      [deviceAuth.companyId, cutterId, name, pinHash]
    );
  } catch (error) {
    if (uniqueNameError(error)) throw warehouseError('CUTTER_NAME_TAKEN', 409);
    throw error;
  }
  return { cutterId, name, isActive: true };
}

async function changeCutterPin(pool, deviceAuth, cutterIdValue, body) {
  const cutterId = requireUuid(cutterIdValue, 'INVALID_CUTTER_ID');
  const pinHash = await hashPin(parsePin(body?.pin));
  const result = await pool.query(
    `UPDATE cutters SET pin_hash = $3, updated_at = NOW()
     WHERE company_id = $1 AND cutter_id = $2 AND is_active RETURNING cutter_id`,
    [deviceAuth.companyId, cutterId, pinHash]
  );
  if (!result.rows[0]) throw warehouseError('CUTTER_NOT_FOUND', 404);
  // A new PIN ends every open session of that cutter.
  await pool.query(`UPDATE cutter_sessions SET revoked_at = NOW()
    WHERE company_id = $1 AND cutter_id = $2 AND revoked_at IS NULL`, [deviceAuth.companyId, cutterId]);
  return { cutterId };
}

async function deactivateCutter(pool, deviceAuth, cutterIdValue) {
  const cutterId = requireUuid(cutterIdValue, 'INVALID_CUTTER_ID');
  const result = await pool.query(
    `UPDATE cutters SET is_active = FALSE, updated_at = NOW()
     WHERE company_id = $1 AND cutter_id = $2 AND is_active RETURNING cutter_id`,
    [deviceAuth.companyId, cutterId]
  );
  if (!result.rows[0]) throw warehouseError('CUTTER_NOT_FOUND', 404);
  await pool.query(`UPDATE cutter_sessions SET revoked_at = NOW()
    WHERE company_id = $1 AND cutter_id = $2 AND revoked_at IS NULL`, [deviceAuth.companyId, cutterId]);
  return { cutterId, isActive: false };
}

async function listCutters(pool, companyId) {
  const result = await pool.query(
    `SELECT cutter_id, name, is_active, created_at FROM cutters WHERE company_id = $1
     ORDER BY is_active DESC, lower(name), cutter_id`,
    [companyId]
  );
  return result.rows.map((row) => ({ cutterId: row.cutter_id, name: row.name, isActive: row.is_active, createdAt: row.created_at }));
}

async function listScanners(pool, companyId) {
  const result = await pool.query(
    `SELECT scanner_id, label, is_revoked, created_at, last_seen_at FROM cutting_scanners
     WHERE company_id = $1 ORDER BY is_revoked, created_at DESC`,
    [companyId]
  );
  return result.rows.map((row) => ({
    scannerId: row.scanner_id, label: row.label, isRevoked: row.is_revoked,
    createdAt: row.created_at, lastSeenAt: row.last_seen_at
  }));
}

async function revokeScanner(pool, deviceAuth, scannerIdValue) {
  const scannerId = requireUuid(scannerIdValue, 'INVALID_SCANNER_ID');
  const result = await pool.query(
    `UPDATE cutting_scanners SET is_revoked = TRUE, revoked_at = NOW()
     WHERE company_id = $1 AND scanner_id = $2 AND NOT is_revoked RETURNING scanner_id`,
    [deviceAuth.companyId, scannerId]
  );
  if (!result.rows[0]) throw warehouseError('SCANNER_NOT_FOUND', 404);
  await pool.query(`UPDATE cutter_sessions SET revoked_at = NOW()
    WHERE company_id = $1 AND scanner_id = $2 AND revoked_at IS NULL`, [deviceAuth.companyId, scannerId]);
  return { scannerId, isRevoked: true };
}

module.exports = {
  PAIRING_TTL_MS,
  SESSION_TTL_MS,
  LOGIN_ATTEMPT_LIMIT,
  hashPin,
  verifyPin,
  createPairing,
  completePairing,
  resolveScanner,
  loginCutter,
  resolveCutterSession,
  logoutCutter,
  listActiveCutters,
  createCutter,
  changeCutterPin,
  deactivateCutter,
  listCutters,
  listScanners,
  revokeScanner
};
