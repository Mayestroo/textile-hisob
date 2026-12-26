'use strict';

const fs = require('fs');
const path = require('path');
const { isSafeCompanyId } = require('../database/core/companyPath.cjs');

/**
 * Resolves Electron's safeStorage API.
 * In Electron main process, require('electron').safeStorage is available.
 * Supports dependency injection for testing.
 *
 * @param {object} [injectedSafeStorage]
 * @returns {object|null}
 */
function getSafeStorage(injectedSafeStorage) {
  if (injectedSafeStorage) {
    return injectedSafeStorage;
  }
  try {
    const electron = require('electron');
    if (electron && electron.safeStorage) {
      return electron.safeStorage;
    }
  } catch {
    // Non-electron environment
  }
  return null;
}

/**
 * Resolves the credentials storage directory.
 * Defaults to <userData>/credentials in Electron runtime.
 * Supports dependency injection for testing.
 *
 * @param {string} [injectedBaseDir]
 * @returns {string}
 */
function getCredentialsDir(injectedBaseDir) {
  if (injectedBaseDir) {
    if (!fs.existsSync(injectedBaseDir)) {
      fs.mkdirSync(injectedBaseDir, { recursive: true });
    }
    return injectedBaseDir;
  }

  try {
    const { app } = require('electron');
    if (app && typeof app.getPath === 'function') {
      const credsDir = path.join(app.getPath('userData'), 'credentials');
      if (!fs.existsSync(credsDir)) {
        fs.mkdirSync(credsDir, { recursive: true });
      }
      return credsDir;
    }
  } catch {
    // Fallback if app not yet ready or non-electron
  }

  const defaultDir = path.join(process.cwd(), '.credentials_vault');
  if (!fs.existsSync(defaultDir)) {
    fs.mkdirSync(defaultDir, { recursive: true });
  }
  return defaultDir;
}

/**
 * Resolves the path to the company-specific encrypted credential file.
 *
 * @param {string} companyId
 * @param {string} [baseDir]
 * @returns {string}
 */
function getCredentialFilePath(companyId, baseDir) {
  if (!isSafeCompanyId(companyId)) {
    throw new Error(`SECURITY_ERROR: Invalid or unsafe company ID "${companyId}"`);
  }
  const dir = getCredentialsDir(baseDir);
  return path.join(dir, `${companyId}.enc.json`);
}

function getBackupCredentialFilePath(companyId, baseDir) {
  if (!isSafeCompanyId(companyId)) {
    throw new Error(`SECURITY_ERROR: Invalid or unsafe company ID "${companyId}"`);
  }
  const dir = getCredentialsDir(baseDir);
  return path.join(dir, `${companyId}.enc.bak.json`);
}

let tempCounter = 0;

/**
 * Atomically persists UTF-8 text to disk by flushing file data to hardware
 * (fsync) before renaming over the target path so abrupt power loss cannot
 * leave an empty or NUL-filled target file.
 *
 * @param {string} targetPath
 * @param {string} content
 * @param {object} [options={}]
 */
function writeAtomicDurable(targetPath, content, options = {}) {
  const mode = options.mode ?? 0o600;
  const flag = options.flag ?? 'wx';
  tempCounter += 1;
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.${tempCounter}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(tempPath, flag, mode);
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tempPath, targetPath);
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(tempPath); } catch {}
    throw err;
  }
}

function parseCredentialRecord(rawContent, companyId) {
  const record = JSON.parse(rawContent);
  if (!record || record.companyId !== companyId) return null;
  if (!record.encryptedCredential || typeof record.encryptedCredential !== 'string') return null;
  return record;
}

function tryReadRawEquals(targetPath, expectedRaw) {
  try {
    return fs.readFileSync(targetPath, 'utf8') === expectedRaw;
  } catch {
    return false;
  }
}

function tryReadEncryptedCredential(targetPath, companyId, safeStorage) {
  if (!fs.existsSync(targetPath)) {
    return { ok: false };
  }
  try {
    const raw = fs.readFileSync(targetPath, 'utf8');
    const record = parseCredentialRecord(raw, companyId);
    if (!record) return { ok: false };
    const encBuffer = Buffer.from(record.encryptedCredential, 'hex');
    const decrypted = safeStorage.decryptString(encBuffer);
    return { ok: true, credential: decrypted, raw };
  } catch (err) {
    if (err?.code === 'ENCRYPTION_UNAVAILABLE') {
      throw err;
    }
    return { ok: false };
  }
}

/**
 * Securely stores a device credential for a company using OS-backed encryption (DPAPI on Windows).
 *
 * FAIL-CLOSED: If encryption is unavailable, throws ENCRYPTION_UNAVAILABLE.
 * Plaintext credential is NEVER written to disk.
 *
 * @param {string} companyId
 * @param {string} credential Plaintext bearer token
 * @param {object} [options={}]
 * @param {string} [options.deviceId='electron-workstation']
 * @param {object} [options.safeStorage] DI for testing
 * @param {string} [options.baseDir] DI for testing
 * @returns {boolean}
 */
function storeDeviceCredential(companyId, credential, options = {}) {
  if (!isSafeCompanyId(companyId)) {
    throw new Error(`SECURITY_ERROR: Invalid or unsafe company ID`);
  }
  if (!credential || typeof credential !== 'string' || credential.trim().length === 0) {
    throw new Error('VALIDATION_ERROR: Credential must be a non-empty string');
  }

  const safeStorage = getSafeStorage(options.safeStorage);
  if (!safeStorage || typeof safeStorage.isEncryptionAvailable !== 'function' || !safeStorage.isEncryptionAvailable()) {
    const err = new Error('ENCRYPTION_UNAVAILABLE: OS-backed credential encryption (safeStorage/DPAPI) is not available. Refusing to persist unencrypted credentials.');
    err.code = 'ENCRYPTION_UNAVAILABLE';
    throw err;
  }

  const encryptedBuffer = safeStorage.encryptString(credential.trim());
  const ciphertextHex = encryptedBuffer.toString('hex');

  const record = {
    companyId,
    deviceId: options.deviceId || 'electron-workstation',
    encryptedCredential: ciphertextHex,
    createdAt: new Date().toISOString(),
    credentialVersion: 1
  };

  const filePath = getCredentialFilePath(companyId, options.baseDir);
  const backupPath = getBackupCredentialFilePath(companyId, options.baseDir);
  const serialized = JSON.stringify(record, null, 2);

  // Preserve previous valid ciphertext in backup before replacing primary.
  if (fs.existsSync(filePath)) {
    try {
      const existingRaw = fs.readFileSync(filePath, 'utf8');
      if (parseCredentialRecord(existingRaw, companyId)) {
        writeAtomicDurable(backupPath, existingRaw);
      }
    } catch {
      // Ignore corrupt prior primary; new durable write supersedes it.
    }
  }

  writeAtomicDurable(filePath, serialized);
  try {
    writeAtomicDurable(backupPath, serialized);
  } catch {
    // Primary write already succeeded and is fsynced on disk.
  }

  return true;
}

/**
 * Reads and decrypts a device credential for a company.
 *
 * FAIL-CLOSED: If encryption is unavailable or file missing/invalid, returns null or throws.
 *
 * @param {string} companyId
 * @param {object} [options={}]
 * @param {object} [options.safeStorage] DI for testing
 * @param {string} [options.baseDir] DI for testing
 * @returns {string|null} Plaintext credential or null if not found
 */
function readDeviceCredential(companyId, options = {}) {
  if (!isSafeCompanyId(companyId)) {
    return null;
  }

  const filePath = getCredentialFilePath(companyId, options.baseDir);
  const backupPath = getBackupCredentialFilePath(companyId, options.baseDir);
  const primaryExists = fs.existsSync(filePath);
  const backupExists = fs.existsSync(backupPath);
  if (!primaryExists && !backupExists) {
    return null;
  }

  const safeStorage = getSafeStorage(options.safeStorage);
  if (!safeStorage || typeof safeStorage.isEncryptionAvailable !== 'function' || !safeStorage.isEncryptionAvailable()) {
    const err = new Error('ENCRYPTION_UNAVAILABLE: OS-backed credential encryption (safeStorage/DPAPI) is not available.');
    err.code = 'ENCRYPTION_UNAVAILABLE';
    throw err;
  }

  const primary = tryReadEncryptedCredential(filePath, companyId, safeStorage);
  if (primary.ok) {
    // Heal missing/stale backup copies (for example on PCs upgraded from versions
    // written before backup files were introduced) without rewriting on every read.
    if (!fs.existsSync(backupPath) || !tryReadRawEquals(backupPath, primary.raw)) {
      try {
        writeAtomicDurable(backupPath, primary.raw);
      } catch {
        // Returning the valid credential remains safe even if backup heal fails.
      }
    }
    return primary.credential;
  }

  const backup = tryReadEncryptedCredential(backupPath, companyId, safeStorage);
  if (backup.ok) {
    try {
      writeAtomicDurable(filePath, backup.raw);
    } catch {
      // Returning the recovered credential remains safe even if heal fails.
    }
    return backup.credential;
  }

  // Corrupt or tampered record fails closed
  return null;
}

/**
 * Deletes a stored device credential for a company.
 *
 * @param {string} companyId
 * @param {object} [options={}]
 * @param {string} [options.baseDir] DI for testing
 * @returns {boolean}
 */
function deleteDeviceCredential(companyId, options = {}) {
  if (!isSafeCompanyId(companyId)) {
    return false;
  }

  const filePath = getCredentialFilePath(companyId, options.baseDir);
  const backupPath = getBackupCredentialFilePath(companyId, options.baseDir);
  let ok = true;
  for (const target of [filePath, backupPath]) {
    if (fs.existsSync(target)) {
      try {
        fs.unlinkSync(target);
      } catch {
        ok = false;
      }
    }
  }
  return ok;
}

/**
 * Checks whether a device credential exists for a company without decrypting it.
 *
 * @param {string} companyId
 * @param {object} [options={}]
 * @param {string} [options.baseDir] DI for testing
 * @returns {boolean}
 */
function hasDeviceCredential(companyId, options = {}) {
  if (!isSafeCompanyId(companyId)) {
    return false;
  }

  for (const target of [
    getCredentialFilePath(companyId, options.baseDir),
    getBackupCredentialFilePath(companyId, options.baseDir)
  ]) {
    if (!fs.existsSync(target)) continue;
    try {
      const content = fs.readFileSync(target, 'utf8');
      if (parseCredentialRecord(content, companyId)) return true;
    } catch {
      // Try fallback copy
    }
  }
  return false;
}

module.exports = {
  storeDeviceCredential,
  readDeviceCredential,
  deleteDeviceCredential,
  hasDeviceCredential,
  getCredentialFilePath,
  getBackupCredentialFilePath,
  writeAtomicDurable
};
