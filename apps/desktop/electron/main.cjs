const { app, BrowserWindow, ipcMain, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const recordDiagnostic = require('./runtime/diagnostics.cjs').installRuntimeDiagnostics({
  app, directory: path.join(app.getPath('userData'), 'logs')
});
const license = require('./license/license.cjs');
const { createAppUpdater } = require('./updater/appUpdater.cjs');
const { configureSecureWebContents } = require('./security/windowSecurity.cjs');
const { configureSerialPortAccess } = require('./security/serialPortAccess.cjs');
const { isValidCompanyId, validateRequestedCompanyId } = require('./auth/companyAuthority.cjs');
const { rejectRendererCompanyAssignment, rejectRendererLicenseSettings } = require('./security/licenseBoundary.cjs');
const { registerLicenseIpcHandlers } = require('./ipc/licenseIpcHandlers.cjs');
const { resolveApiBaseUrl } = require('./config/apiConfig.cjs');
const databaseManager = require('./database/core/databaseManager.cjs');
const migrator = require('./database/core/migrator.cjs');
const parityReporter = require('./database/maintenance/parityReporter.cjs');
const commandPipeline = require('./database/commands/commandPipeline.cjs');
const workbookCommandPipeline = require('./database/commands/workbookCommandPipeline.cjs');
const outboxManager = require('./database/outbox/outboxManager.cjs');
const {
  loadWorkbookProjectionFromSqlite,
  loadAdjustmentSources,
  rebuildCompanyProjections
} = require('./database/readers/projectionReader.cjs');
const { storeOperatorSession, readOperatorSession, deleteOperatorSession } = require('./security/operatorSessionStore.cjs');
const { readDeviceCredential } = require('./security/deviceCredentialStore.cjs');
const {
  resolveRuntimeMode,
  canOpenActivationUi,
  assertReadiness,
  loadDefaultDependencies,
  createReadinessError
} = require('./runtime/runtimeMode.cjs');

let mainWindow;
const selectedRuntimeMode = resolveRuntimeMode(process.env, { packaged: app.isPackaged === true });

// ==================== SINGLE INSTANCE LOCK ====================
const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  // If another instance is already running, quit immediately
  app.quit();
} else {
  app.on('second-instance', (event, commandLine, workingDirectory) => {
    // If user attempted to launch a second instance, focus and restore our window
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(createWindow);
}

// ==================== DATA LAYER ====================
function getDataDir() {
  const userData = app.getPath('userData');
  const dataDir = path.join(userData, 'NovdaData');
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
  return dataDir;
}

function getActiveCompanyId() {
  try {
    const lic = license.checkLicenseStatus(app.getPath('userData'));
    return isValidCompanyId(lic?.companyId) ? lic.companyId : null;
  } catch {
    return null;
  }
}

function assertRuntimeReady(targetCompanyId, options = {}) {
  if (selectedRuntimeMode !== 'sync') {
    throw createReadinessError(
      '_MODE_REQUIRED',
      'The  runtime is not enabled; no legacy fallback is allowed for this handler'
    );
  }

  const userData = app.getPath('userData');
  let licenseStatus;
  try {
    licenseStatus = license.checkLicenseStatus(userData);
  } catch (error) {
    throw createReadinessError(
      'LICENSE_STATUS_UNAVAILABLE',
      error?.message || 'The license status could not be read'
    );
  }

  const companyId = targetCompanyId || licenseStatus?.companyId;
  let db = null;
  let databaseError = null;
  let deviceCredential = null;
  let deviceCredentialError = null;

  if (isValidCompanyId(companyId)) {
    try {
      db = databaseManager.getCompanyDatabase(userData, companyId);
    } catch (error) {
      databaseError = error;
    }
    try {
      deviceCredential = readDeviceCredential(companyId);
    } catch (error) {
      deviceCredentialError = error;
    }
  }

  const readiness = assertReadiness({
    companyId,
    licenseStatus,
    db,
    deviceCredential,
    deviceCredentialError,
    databaseError,
    syncServerUrl: resolveApiBaseUrl({ allowHttp: !app.isPackaged }),
    dependencies: loadDefaultDependencies()
  });

  let bootstrapState;
  try {
    bootstrapState = require('./sync/bootstrapApplier.cjs').getBootstrapState(db, companyId);
  } catch (error) {
    throw createReadinessError(
      error?.code || '_BOOTSTRAP_STATE_INVALID',
      error?.message || 'The local authoritative bootstrap state is invalid'
    );
  }
  if (options.allowUnbootstrapped !== true && bootstrapState.status !== 'COMPLETE') {
    throw createReadinessError(
      '_BOOTSTRAP_REQUIRED',
      'The PostgreSQL authoritative bootstrap must complete before  business data is used'
    );
  }

  return { ...readiness, db, licenseStatus, bootstrapState };
}

function ErrorResponse(error, fallbackCode = '_READINESS_FAILED') {
  return {
    success: false,
    error: error?.message || ' operation rejected',
    code: error?.code || fallbackCode,
    details: error?.details || null
  };
}

function JsonWriteForbidden() {
  return {
    success: false,
    error: '_JSON_WRITE_FORBIDDEN: JSON snapshot writes are not available in  mode',
    code: '_JSON_WRITE_FORBIDDEN'
  };
}

function LegacyStorageForbidden() {
  return {
    success: false,
    error: '_LEGACY_STORAGE_FORBIDDEN: archive and backup JSON storage is unavailable in  mode',
    code: '_LEGACY_STORAGE_FORBIDDEN'
  };
}

function validateTargetCompanyId(companyId) {
  return validateRequestedCompanyId(companyId, getActiveCompanyId());
}

function getCompanyDbPath(companyId) {
  const compId = companyId || getActiveCompanyId();
  const safeCompId = (compId || 'company_main').replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(getDataDir(), `hisob_database_${safeCompId}.json`);
}

function getBackupsDir(companyId) {
  const compId = companyId || getActiveCompanyId();
  const safeCompId = compId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const dir = path.join(getDataDir(), 'backups', safeCompId);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getArchivesDir(companyId) {
  const compId = companyId || getActiveCompanyId();
  const safeCompId = compId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const dir = path.join(getDataDir(), 'archives', safeCompId);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getLocalTimestamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
}

function readDb(companyId) {
  const compId = companyId || getActiveCompanyId();
  const p = getCompanyDbPath(compId);

  if (!fs.existsSync(p)) {
    // Migration fallback: if company specific db doesn't exist, check legacy hisob_database.json
    const legacyPath = path.join(getDataDir(), 'hisob_database.json');
    if (fs.existsSync(legacyPath)) {
      try {
        const legacyData = JSON.parse(fs.readFileSync(legacyPath, 'utf-8'));
        // Only allow legacy data if it matches company_main or matches the current company
        if (compId === 'company_main' || !legacyData.companyId || legacyData.companyId === compId) {
          return legacyData;
        }
      } catch {}
    }
    return null;
  }

  try {
    return JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch {
    return null;
  }
}

// Serialized per-company write queues to prevent read-modify-write races
const companyWriteQueues = new Map();

function enqueueCompanyWrite(companyId, task) {
  const safeCompId = companyId || 'company_main';
  const currentPromise = companyWriteQueues.get(safeCompId) || Promise.resolve();
  const nextPromise = currentPromise
    .catch(() => {})
    .then(() => task());
  companyWriteQueues.set(safeCompId, nextPromise);
  return nextPromise;
}

async function writeDbAsync(data, companyId) {
  const compId = companyId || data?.companyId || getActiveCompanyId();
  if (data && typeof data === 'object') {
    data.companyId = compId;
  }
  const p = getCompanyDbPath(compId);
  const dir = path.dirname(p);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const tempPath = `${p}.tmp.${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const json = JSON.stringify(data);
  await fs.promises.writeFile(tempPath, json, 'utf-8');

  try {
    await fs.promises.rename(tempPath, p);
  } catch (renameErr) {
    if (renameErr.code === 'EEXIST' || renameErr.code === 'EPERM') {
      try {
        await fs.promises.unlink(p);
      } catch {}
      await fs.promises.rename(tempPath, p);
    } else {
      try { await fs.promises.unlink(tempPath); } catch {}
      throw renameErr;
    }
  }
}

const companyBackupTimes = new Map();
async function maybeCreateBackup(data, force = false, companyId) {
  const compId = companyId || data?.companyId || getActiveCompanyId();
  const now = Date.now();
  const lastTime = companyBackupTimes.get(compId) || 0;
  if (!force && (now - lastTime < 3 * 60 * 1000)) {
    return;
  }
  companyBackupTimes.set(compId, now);
  try {
    const compBackupDir = getBackupsDir(compId);
    if (!fs.existsSync(compBackupDir)) {
      fs.mkdirSync(compBackupDir, { recursive: true });
    }
    const ts = getLocalTimestamp();
    const nonce = Math.random().toString(36).slice(2, 6);
    const backupPath = path.join(compBackupDir, `backup_${ts}_${nonce}.json`);
    const tempBackupPath = `${backupPath}.tmp`;
    await fs.promises.writeFile(tempBackupPath, JSON.stringify(data), 'utf-8');
    await fs.promises.rename(tempBackupPath, backupPath);

    // Asynchronously prune older backups (keep last 30) without blocking
    setImmediate(async () => {
      try {
        const files = (await fs.promises.readdir(compBackupDir)).filter(f => f.endsWith('.json')).sort();
        if (files.length > 30) {
          for (const f of files.slice(0, files.length - 30)) {
            try { await fs.promises.unlink(path.join(compBackupDir, f)); } catch {}
          }
        }
      } catch {}
    });
  } catch (err) {
    console.warn('[Main] Backup write error:', err);
  }
}

// ==================== IPC HANDLERS ====================
ipcMain.handle('get-runtime-mode', () => {
  if (selectedRuntimeMode === 'legacy') {
    return { success: true, mode: 'legacy' };
  }

  try {
    const ready = assertRuntimeReady(undefined, { allowUnbootstrapped: true });
    return {
      success: true,
      mode: 'sync',
      bootstrapComplete: ready.bootstrapState.status === 'COMPLETE'
    };
  } catch (error) {
    return { ...ErrorResponse(error), mode: 'sync' };
  }
});

const projectionDeltaEncoder = require('./database/readers/projectionDelta.cjs').createProjectionDeltaEncoder();
// Unchanged database => the previous projection is returned without rebuilding it.
const workbookProjectionCache = require('./database/readers/workbookProjectionCache.cjs').createWorkbookProjectionCache();
const pattaJournalCache = require('./database/readers/workbookProjectionCache.cjs').createChangeStampedCache();
const projectionDeltaSenders = new Set();

function projectionDeltaViewKey(sender, companyId) {
  const senderId = sender.id;
  if (!projectionDeltaSenders.has(senderId)) {
    projectionDeltaSenders.add(senderId);
    sender.once('destroyed', () => {
      projectionDeltaSenders.delete(senderId);
      projectionDeltaEncoder.forgetMatching((key) => key.startsWith(`${senderId}:`));
    });
  }
  return `${senderId}:${companyId}`;
}

ipcMain.handle('db-read', (event, targetCompanyId, options) => {
  if (selectedRuntimeMode === 'sync') {
    try {
      const ready = assertRuntimeReady(targetCompanyId);
      const { data } = workbookProjectionCache.read(ready.db, ready.companyId);
      // Opt-in: only the renderer's projection reader keeps the base snapshot
      // a delta applies to. Every other caller still gets the full projection.
      if (options?.delta === true) {
        const encoded = projectionDeltaEncoder.encode(
          projectionDeltaViewKey(event.sender, ready.companyId), data, options.baseToken);
        return encoded.kind === 'full'
          ? { success: true, data: encoded.data, projectionToken: encoded.token }
          : { success: true, delta: encoded, projectionToken: encoded.token };
      }
      return {
        success: true,
        data
      };
    } catch (error) {
      return ErrorResponse(error);
    }
  }

  try {
    return { success: true, data: readDb(validateTargetCompanyId(targetCompanyId)) };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// Lightweight proof-only refresh; does not hydrate or redraw the workbook.
ipcMain.handle('payroll-read', (event, targetCompanyId, periodId) => {
  try {
    if (selectedRuntimeMode !== 'sync') throw new Error('SYNC_MODE_REQUIRED');
    const ready = assertRuntimeReady(targetCompanyId);
    if (typeof periodId !== 'string' || !periodId) throw new Error('PERIOD_ID_REQUIRED');
    const payrollValuation = require('./database/readers/payrollReader.cjs')
      .loadPayrollValuationFromSqlite(ready.db, ready.companyId, periodId);
    return { success: true, companyId: ready.companyId, periodId, payrollValuation };
  } catch (error) { return ErrorResponse(error, 'PAYROLL_READ_FAILED'); }
});

ipcMain.handle('adjustment-sources', (event, companyId, modelId, workerId, opName) => {
  try {
    const ready = assertRuntimeReady(companyId);
    if (typeof modelId !== 'string' || !modelId.trim() || !Number.isSafeInteger(workerId) ||
        typeof opName !== 'string' || !opName.trim()) {
      return { success: false, code: 'INVALID_SOURCE_QUERY', error: 'Model, worker and operation are required' };
    }
    return { success: true, data: loadAdjustmentSources(ready.db, ready.companyId, modelId, workerId, opName) };
  } catch (error) {
    return ErrorResponse(error);
  }
});

ipcMain.handle('db-write', async (event, data, options = {}) => {
  if (selectedRuntimeMode === 'sync') {
    return JsonWriteForbidden();
  }

  let compId;
  try {
    compId = validateTargetCompanyId(options?.companyId || data?.companyId);
    if (data?.companyId !== undefined && data.companyId !== compId) {
      throw new Error('Payload company context does not match the active company');
    }
  } catch (err) {
    return { success: false, error: err.message };
  }
  return enqueueCompanyWrite(compId, async () => {
    try {
      await writeDbAsync(data, compId);
      const isMajor = options?.forceBackup || false;
      await maybeCreateBackup(data, isMajor, compId);
      return { success: true, savedAt: new Date().toISOString() };
    } catch (err) {
      console.error('[Main] db-write error:', err);
      return { success: false, error: err.message };
    }
  });
});

// Phase 5: Fast Delta Patch IPC with serialized queue
ipcMain.handle('db-patch', async (event, patches, options = {}) => {
  if (selectedRuntimeMode === 'sync') {
    return JsonWriteForbidden();
  }

  let compId;
  try {
    compId = validateTargetCompanyId(options?.companyId || patches?.companyId);
    if (patches?.companyId !== undefined && patches.companyId !== compId) {
      throw new Error('Patch company context does not match the active company');
    }
  } catch (err) {
    return { success: false, error: err.message };
  }
  return enqueueCompanyWrite(compId, async () => {
    try {
      const current = readDb(compId) || {};
      const updated = { ...current, ...patches, companyId: compId, updatedAt: new Date().toISOString() };
      await writeDbAsync(updated, compId);
      return { success: true, savedAt: updated.updatedAt };
    } catch (err) {
      console.error('[Main] db-patch error:', err);
      return { success: false, error: err.message };
    }
  });
});

// ====================  LOCAL SQLITE / MIGRATION IPC ====================
// Domain-limited read-only / controlled migration IPC boundaries.
// Renderer CANNOT provide raw SQL, arbitrary file paths, or cross-company context.

ipcMain.handle('migration-status', (event, targetCompanyId) => {
  try {
    const ready = assertRuntimeReady(targetCompanyId);
    const compId = ready.companyId;
    const userData = app.getPath('userData');
    const discovery = migrator.discoverLegacySource(userData, compId);
    const db = ready.db;
    const lastRun = db.prepare(`
      SELECT * FROM migration_runs WHERE company_id = ? ORDER BY started_at DESC LIMIT 1
    `).get(compId);
    return {
      success: true,
      companyId: compId,
      discovery,
      lastRun: lastRun || null
    };
  } catch (err) {
    return ErrorResponse(err);
  }
});

ipcMain.handle('migration-verify', (event, targetCompanyId) => {
  try {
    const compId = assertRuntimeReady(targetCompanyId).companyId;
    const userData = app.getPath('userData');
    const report = parityReporter.generateParityReport(userData, compId);
    return { success: true, report };
  } catch (err) {
    return ErrorResponse(err);
  }
});

ipcMain.handle('migration-run', (event, targetCompanyId) => {
  try {
    const compId = assertRuntimeReady(targetCompanyId).companyId;
    const userData = app.getPath('userData');
    const result = migrator.migrateLegacyData(userData, compId);
    return { success: true, result };
  } catch (err) {
    return ErrorResponse(err);
  }
});

// ====================  COMMAND PIPELINE & OUTBOX IPC ====================
// Domain-limited write seam. Raw SQL and arbitrary table writes are strictly disallowed.

ipcMain.handle('command-submit-ticket', (event, command) => {
  try {
    const compId = assertRuntimeReady(command?.companyId).companyId;
    const userData = app.getPath('userData');
    const result = commandPipeline.executeSubmitTicketCommand(userData, compId, command);
    return { success: true, result };
  } catch (err) {
    return ErrorResponse(err, 'COMMAND_FAILED');
  }
});

ipcMain.handle('command-record-adjustment', (event, command) => {
  try {
    const compId = assertRuntimeReady(command?.companyId).companyId;
    const userData = app.getPath('userData');
    const result = commandPipeline.executeRecordAdjustmentCommand(userData, compId, command);
    return { success: true, result };
  } catch (err) {
    return ErrorResponse(err, 'COMMAND_FAILED');
  }
});

ipcMain.handle('command-reverse-adjustment', (event, command) => {
  try {
    const compId = assertRuntimeReady(command?.companyId).companyId;
    const userData = app.getPath('userData');
    const result = commandPipeline.executeReverseAdjustmentCommand(userData, compId, command);
    return { success: true, result };
  } catch (err) {
    return ErrorResponse(err, 'COMMAND_FAILED');
  }
});

// Fixed reconciliation intent endpoint; this is deliberately not a generic command executor.
ipcMain.handle('command-resolve-reconciliation', (event, command) => {
  try {
    const validatedCompanyId = validateTargetCompanyId(command?.companyId);
    const compId = assertRuntimeReady(validatedCompanyId).companyId;
    const userData = app.getPath('userData');
    const result = commandPipeline.executeResolveReconciliationCandidateCommand(userData, compId, command);
    return { success: true, result };
  } catch (err) {
    return {
      success: false,
      error: err.message,
      code: err.code || 'COMMAND_FAILED',
      details: err.details || null
    };
  }
});

ipcMain.handle('workbook-command', (event, command) => {
  try {
    const ready = assertRuntimeReady(command?.companyId);
    const result = workbookCommandPipeline.executeWorkbookCommand(
      app.getPath('userData'),
      ready.companyId,
      command
    );
    return { success: true, result };
  } catch (error) {
    return ErrorResponse(error, 'WORKBOOK_COMMAND_FAILED');
  }
});

ipcMain.handle('ticket-draft-save', (event, args) => {
  try {
    const ready = assertRuntimeReady(args?.companyId);
    const result = workbookCommandPipeline.saveTicketDraft(
      app.getPath('userData'),
      ready.companyId,
      args?.companyId,
      args?.modelId,
      args?.form
    );
    return result;
  } catch (error) {
    return ErrorResponse(error, 'TICKET_DRAFT_SAVE_FAILED');
  }
});

ipcMain.handle('outbox-diagnostics', (event, targetCompanyId) => {
  try {
    const ready = assertRuntimeReady(targetCompanyId);
    const compId = ready.companyId;
    const userData = app.getPath('userData');
    const db = ready.db;
    const diagnostics = outboxManager.getOutboxDiagnostics(db, compId);
    return { success: true, diagnostics };
  } catch (err) {
    return ErrorResponse(err);
  }
});

ipcMain.handle('outbox-pending', (event, args) => {
  try {
    const ready = assertRuntimeReady(typeof args === 'string' ? args : args?.companyId);
    const compId = ready.companyId;
    const limit = typeof args === 'object' && typeof args?.limit === 'number' ? args.limit : 100;
    const userData = app.getPath('userData');
    const db = ready.db;
    const pending = outboxManager.listPendingOperations(db, compId, limit);
    return { success: true, pending };
  } catch (err) {
    return ErrorResponse(err);
  }
});

ipcMain.handle('audit-journal-read', (_event, targetCompanyId, options) => {
  try {
    const ready = assertRuntimeReady(targetCompanyId);
    const rawLimit = typeof options?.limit === 'number' ? Math.trunc(options.limit) : 500;
    const limit = Math.max(1, Math.min(rawLimit || 500, 1000));
    const rows = ready.db.prepare(`
      SELECT operation_id, command_type, entity_type, entity_id, payload_json, status, created_at
      FROM local_outbox
      WHERE company_id = ?
        AND status != 'REJECTED'
        AND command_type NOT IN ('UpdateBatchSettings')
      ORDER BY created_at DESC, causal_sequence DESC
      LIMIT ?
    `).all(ready.companyId, limit);
    const entries = rows.map((row) => {
      let payload = null;
      try { payload = row.payload_json ? JSON.parse(row.payload_json) : null; } catch { payload = null; }
      return {
        operationId: row.operation_id,
        commandType: row.command_type,
        entityType: row.entity_type,
        entityId: row.entity_id,
        status: row.status,
        createdAt: row.created_at,
        payload
      };
    });
    return { success: true, entries };
  } catch (err) {
    return ErrorResponse(err, 'AUDIT_JOURNAL_READ_FAILED');
  }
});

ipcMain.handle('allocation-review-list', (event, args) => {
  try {
    const ready = assertRuntimeReady(typeof args === 'string' ? args : args?.companyId);
    const limit = typeof args === 'object' && typeof args?.limit === 'number' ? args.limit : 100;
    return { success: true, conflicts: outboxManager.listAllocationReviewOperations(ready.db, ready.companyId, limit) };
  } catch (err) {
    return ErrorResponse(err);
  }
});

ipcMain.handle('allocation-review-retry', (event, args) => {
  try {
    const ready = assertRuntimeReady(args?.companyId);
    if (typeof args?.operationId !== 'string' || !args.operationId.trim()) {
      throw Object.assign(new Error('operationId talab qilinadi'), { code: 'INVALID_OPERATION_ID' });
    }
    const operation = outboxManager.requeueAllocationReviewOperation(ready.db, ready.companyId, args.operationId.trim());
    return { success: true, operation };
  } catch (err) {
    return ErrorResponse(err);
  }
});

ipcMain.handle('rebuild-projections', (event, targetCompanyId) => {
  try {
    const compId = assertRuntimeReady(targetCompanyId).companyId;
    const userData = app.getPath('userData');
    const projections = rebuildCompanyProjections(userData, compId);
    return { success: true, projections };
  } catch (err) {
    return ErrorResponse(err);
  }
});

// ====================  DISTRIBUTED SYNC IPC (FEATURE GATED) ====================
// Gated by NOVDA_SYNC_ENABLED=1 to prevent silent production cutover.
const isSyncEnabled = selectedRuntimeMode === 'sync';

if (isSyncEnabled) {
  const { SyncClient } = require('./sync/syncClient.cjs');
  const { ensureCompanyBootstrapped } = require('./sync/bootstrapInitializer.cjs');
  const { dispatchOutbox } = require('./sync/outboxDispatcher.cjs');
  const { executePullOnlyProtocol, executeReconnectProtocol } = require('./sync/reconnectManager.cjs');
  const { acquireAndStoreLease, consumeNextPartyNumber } = require('./sync/leaseManager.cjs');
  const operatorSessionDir = path.join(app.getPath('userData'), 'credentials');

  function createSyncClient(compId, withOperator = true) {
    const deviceToken = readDeviceCredential(compId);
    if (!deviceToken) throw new Error('DEVICE_AUTH_REQUIRED');
    const deviceId = license.checkLicenseStatus(app.getPath('userData')).machineId;
    return new SyncClient({
      token: deviceToken,
      operatorToken: withOperator ? readOperatorSession(compId, { baseDir: operatorSessionDir }) : '',
      deviceId,
      clientVersion: app.getVersion(),
      baseUrl: resolveApiBaseUrl({ allowHttp: !app.isPackaged }),
      allowHttp: !app.isPackaged
    });
  }

  async function deliverAllocationCancellations(db, compId, client) {
    const intents = outboxManager.listPendingAllocationCancellations(db, compId);
    let delivered = 0;
    for (const intent of intents) {
      try {
        const result = await client.cancelAllocationReview({
          companyId: compId, originalOperationId: intent.original_operation_id,
          originalPayloadHash: intent.original_payload_hash, originalPayload: JSON.parse(intent.original_payload_json),
          commandType: intent.command_type, resolutionOperationId: intent.resolution_operation_id,
          reason: intent.reason, previousStatus: 'CONFLICT'
        });
        outboxManager.acknowledgeAllocationCancellation(db, compId, intent.resolution_operation_id, result);
        delivered++;
      } catch (error) {
        if (!(error?.isTransient || error?.code === 'NETWORK_ERROR')) {
          outboxManager.rejectAllocationCancellation(db, compId, intent.resolution_operation_id, error);
        }
      }
    }
    return delivered;
  }

  ipcMain.handle('allocation-review-cancel', async (event, args) => {
    try {
      const ready = assertRuntimeReady(args?.companyId);
      if (typeof args?.operationId !== 'string' || typeof args?.reason !== 'string' || !args.reason.trim()) {
        throw Object.assign(new Error('Sabab va amaliyot raqami talab qilinadi'), { code: 'INVALID_ALLOCATION_CANCELLATION' });
      }
      const intent = outboxManager.queueAllocationCancellation(ready.db, ready.companyId, args.operationId, args.reason.trim());
      try {
        const result = await createSyncClient(ready.companyId).cancelAllocationReview({
          companyId: ready.companyId, originalOperationId: intent.operationId,
          originalPayloadHash: intent.payloadHash, originalPayload: intent.payload,
          commandType: intent.commandType, resolutionOperationId: intent.resolutionOperationId,
          reason: intent.reason, previousStatus: 'CONFLICT'
        });
        outboxManager.acknowledgeAllocationCancellation(ready.db, ready.companyId, intent.resolutionOperationId, result);
        return { success: true, status: 'CANCELLED', result };
      } catch (error) {
        if (error?.isTransient || error?.code === 'NETWORK_ERROR') return { success: true, status: 'PENDING_SERVER_ACK', resolutionOperationId: intent.resolutionOperationId };
        outboxManager.rejectAllocationCancellation(ready.db, ready.companyId, intent.resolutionOperationId, error);
        throw error;
      }
    } catch (err) { return ErrorResponse(err, 'ALLOCATION_CANCELLATION_FAILED'); }
  });

  // Company-wide review list for accountant/admin: items submitted on any PC.
  ipcMain.handle('allocation-review-server-list', async (event, args) => {
    try {
      const ready = assertRuntimeReady(args?.companyId);
      const result = await createSyncClient(ready.companyId).listOpenAllocationReviews();
      return { success: true, reviews: result.reviews || [], unsupported: Boolean(result.unsupported) };
    } catch (err) { return ErrorResponse(err, 'ALLOCATION_REVIEW_LIST_FAILED'); }
  });

  // Cancels an item from the server's own immutable evidence, so a reviewer
  // can resolve work held on another device. That device settles its copy on
  // its next sync through the operation-status CANCELLED receipt.
  ipcMain.handle('allocation-review-server-cancel', async (event, args) => {
    try {
      const ready = assertRuntimeReady(args?.companyId);
      const { operationId, payloadHash, payload, commandType } = args || {};
      const reason = typeof args?.reason === 'string' ? args.reason.trim() : '';
      if (typeof operationId !== 'string' || !operationId || typeof payloadHash !== 'string' || !payload
        || typeof payload !== 'object' || !['SubmitTicket', 'UpdateTicket'].includes(commandType) || !reason) {
        throw Object.assign(new Error('Sabab va ko‘rib chiqish dalili talab qilinadi'), { code: 'INVALID_ALLOCATION_CANCELLATION' });
      }
      const result = await createSyncClient(ready.companyId).cancelAllocationReview({
        companyId: ready.companyId, originalOperationId: operationId, originalPayloadHash: payloadHash,
        originalPayload: payload, commandType, resolutionOperationId: require('crypto').randomUUID(),
        reason, previousStatus: 'CONFLICT'
      });
      if (result?.status !== 'CANCELLED') throw Object.assign(new Error('Server bekor qilishni tasdiqlamadi'), { code: 'ALLOCATION_CANCELLATION_UNCONFIRMED' });
      // If the held operation also lives on this PC, settle it right away.
      outboxManager.settleServerCancelledAllocation(ready.db, ready.companyId, operationId, payloadHash);
      try { rebuildCompanyProjections(app.getPath('userData'), ready.companyId); } catch {}
      return { success: true, status: 'CANCELLED', result };
    } catch (err) { return ErrorResponse(err, 'ALLOCATION_CANCELLATION_FAILED'); }
  });

  ipcMain.handle('allocation-review-history', async (event, args) => {
    try {
      const ready = assertRuntimeReady(args?.companyId);
      const history = await createSyncClient(ready.companyId).getAllocationReviewHistory(args?.operationId);
      return { success: true, history: history.history || [] };
    } catch (err) { return ErrorResponse(err, 'ALLOCATION_REVIEW_HISTORY_FAILED'); }
  });

  ipcMain.handle('staj-debt-history', async (event, args) => {
    try {
      const ready = assertRuntimeReady(args?.companyId);
      const result = await createSyncClient(ready.companyId).getStajDebtHistory(args?.debtId);
      return { success: true, ...result };
    } catch (err) { return ErrorResponse(err, 'STAJ_DEBT_HISTORY_FAILED'); }
  });

  ipcMain.handle('staj-debt-reviews', async (event, args) => {
    try {
      const ready = assertRuntimeReady(args?.companyId);
      const result = await createSyncClient(ready.companyId).getStajDebtReviews();
      return { success: true, reviews: result.reviews || [] };
    } catch (err) { return ErrorResponse(err, 'STAJ_DEBT_REVIEW_FAILED'); }
  });

  ipcMain.handle('operator-login', async (event, args) => {
    try {
      const compId = assertRuntimeReady(args?.companyId).companyId;
      const session = await createSyncClient(compId, false).loginOperator(args?.operatorId, args?.password);
      storeOperatorSession(compId, session.token, { baseDir: operatorSessionDir });
      return { success: true, session: { operatorId: session.operatorId, companyId: session.companyId, expiresAt: session.expiresAt } };
    } catch (err) {
      return ErrorResponse(err, 'OPERATOR_LOGIN_FAILED');
    }
  });

  ipcMain.handle('operator-revoke', async (event, targetCompanyId) => {
    try {
      const compId = assertRuntimeReady(targetCompanyId).companyId;
      await createSyncClient(compId).revokeOperator();
      deleteOperatorSession(compId, { baseDir: operatorSessionDir });
      return { success: true };
    } catch (err) {
      return ErrorResponse(err, 'OPERATOR_REVOKE_FAILED');
    }
  });

  ipcMain.handle('sync-dispatch', async (event, targetCompanyId) => {
    try {
      const ready = assertRuntimeReady(targetCompanyId);
      const compId = ready.companyId;
      const userData = app.getPath('userData');
      const db = ready.db;
      const syncClient = createSyncClient(compId);
      const result = await dispatchOutbox(db, compId, syncClient, { baseUserDataPath: userData });
      return { success: true, result };
    } catch (err) {
      return ErrorResponse(err, 'SYNC_DISPATCH_FAILED');
    }
  });

  ipcMain.handle('sync-bootstrap', async (event, targetCompanyId) => {
    try {
      const ready = assertRuntimeReady(targetCompanyId, { allowUnbootstrapped: true });
      const compId = ready.companyId;
      const syncClient = createSyncClient(compId, false);
      const result = await ensureCompanyBootstrapped(ready.db, compId, syncClient);
      return { success: true, result };
    } catch (error) {
      return ErrorResponse(error, '_BOOTSTRAP_FAILED');
    }
  });

  ipcMain.handle('sync-pull', async (event, targetCompanyId) => {
    try {
      const ready = assertRuntimeReady(targetCompanyId);
      const compId = ready.companyId;
      const syncClient = createSyncClient(compId, false);
       const result = await executePullOnlyProtocol(ready.db, compId, syncClient, { maxPages: 1,
         isContextCurrent: () => { try { return assertRuntimeReady(compId).db === ready.db; } catch { return false; } } });
      return { success: true, result };
    } catch (err) {
      return ErrorResponse(err, 'SYNC_PULL_FAILED');
    }
  });

  ipcMain.handle('sync-reconnect', async (event, targetCompanyId, reconnectOptions) => {
    try {
      const ready = assertRuntimeReady(targetCompanyId);
      const compId = ready.companyId;
      const userData = app.getPath('userData');
      const db = ready.db;
      const syncClient = createSyncClient(compId);
      await deliverAllocationCancellations(db, compId, syncClient);
      const result = await executeReconnectProtocol(db, compId, syncClient, { baseUserDataPath: userData,
        inspectFailed: reconnectOptions?.inspectFailed === true,
        isContextCurrent: () => { try { return assertRuntimeReady(compId).db === db; } catch { return false; } } });
      return { success: true, result };
    } catch (err) {
      return ErrorResponse(err, 'SYNC_RECONNECT_FAILED');
    }
  });

  ipcMain.handle('period-archive-read', async (event, args) => {
    try {
      const ready = assertRuntimeReady(args?.companyId);
      const filename = typeof args?.filename === 'string' ? args.filename : '';
      if (!filename || filename.length > 256) throw Object.assign(new Error('INVALID_PERIOD_ARCHIVE'), { code: 'INVALID_PERIOD_ARCHIVE' });
       const period = ready.db.prepare(`
         SELECT id, close_operation_id, is_closed, server_revision FROM periods WHERE company_id = ? AND (id = ? OR archive_filename = ?) AND is_closed = 1
       `).get(ready.companyId, filename, filename);
       if (!period) throw Object.assign(new Error('PERIOD_ARCHIVE_NOT_FOUND'), { code: 'PERIOD_ARCHIVE_NOT_FOUND' });
        const closeRows = ready.db.prepare(`SELECT operation_id, local_archive_json, status FROM local_outbox WHERE company_id = ? AND entity_id = ?
          AND command_type = 'ClosePeriod' AND local_archive_json IS NOT NULL`).all(ready.companyId, period.id);
       const acceptedArchive = ready.db.prepare('SELECT value FROM local_meta WHERE key = ?')
         .get(`accepted_archive_sha256:${period.id}`)?.value;
       const localArchive = require('./database/readers/projectionReader.cjs').loadPeriodArchiveFromSqlite(
         ready.db, ready.companyId, period.id
       );
       if (acceptedArchive && (localArchive?.sha256 !== acceptedArchive ||
           require('./database/core/canonicalPayload.cjs').computePayloadHash(
             require('./database/core/canonicalPayload.cjs').canonicalStringify(localArchive?.data)) !== acceptedArchive)) {
         throw Object.assign(new Error('PERIOD_ARCHIVE_INTEGRITY_FAILURE'), { code: 'PERIOD_ARCHIVE_INTEGRITY_FAILURE' });
       }
       let archiveData = localArchive?.data || null;
       let archiveSha = localArchive?.sha256 || null;
       if (localArchive && !archiveData) {
         throw Object.assign(new Error('PERIOD_ARCHIVE_INTEGRITY_FAILURE'), { code: 'PERIOD_ARCHIVE_INTEGRITY_FAILURE' });
       }
       const archiveEligibility = require('./database/archive/periodArchiveEligibility.cjs').classifyRetainedPeriodArchive({
         outboxRows: closeRows, period, archiveSha256: localArchive?.sha256, acceptedSha256: acceptedArchive
       });
       if (!archiveEligibility.eligible) {
         throw Object.assign(new Error(archiveEligibility.problem), { code: archiveEligibility.problem });
       }
       if (!localArchive) {
         const remoteArchive = await createSyncClient(ready.companyId, false).getPeriodArchive(period.id);
         if (!remoteArchive || typeof remoteArchive !== 'object') throw Object.assign(new Error('PERIOD_ARCHIVE_NOT_FOUND'), { code: 'PERIOD_ARCHIVE_NOT_FOUND' });
         const rawArchive = remoteArchive.archive_json || remoteArchive.data || remoteArchive;
         archiveData = typeof rawArchive === 'string' ? JSON.parse(rawArchive) : rawArchive;
         const remoteHash = remoteArchive.sha256;
         archiveSha = remoteHash;
         if (!/^[a-f0-9]{64}$/.test(remoteHash || '') || require('./database/core/canonicalPayload.cjs')
           .computePayloadHash(require('./database/core/canonicalPayload.cjs').canonicalStringify(archiveData)) !== remoteHash) {
           throw Object.assign(new Error('PERIOD_ARCHIVE_INTEGRITY_FAILURE'), { code: 'PERIOD_ARCHIVE_INTEGRITY_FAILURE' });
         }
       }
       if (localArchive && (!/^[a-f0-9]{64}$/.test(localArchive.sha256 || '') ||
           require('./database/core/canonicalPayload.cjs').computePayloadHash(
             require('./database/core/canonicalPayload.cjs').canonicalStringify(archiveData)) !== localArchive.sha256)) {
         throw Object.assign(new Error('PERIOD_ARCHIVE_INTEGRITY_FAILURE'), { code: 'PERIOD_ARCHIVE_INTEGRITY_FAILURE' });
       }
        const archiveValidator = require('./database/archive/periodArchiveValidator.cjs');
        const canonicalTickets = archiveValidator.readCanonicalPeriodTickets(ready.db, ready.companyId, period.id);
        const canonicalById = new Map(canonicalTickets.map((ticket) => [ticket.id, ticket]));
       const archiveProblem = archiveValidator.validatePeriodArchive(
         archiveData, archiveSha, ready.companyId, period.id,
         { binding: localArchive ? 'retained-local-owner' : 'authenticated-request-scope', canonicalTickets });
       if (archiveProblem) throw Object.assign(new Error(archiveProblem), { code: archiveProblem,
         ...(archiveProblem === 'ARCHIVE_TICKET_PERIOD_UNKNOWN' ? { details: {
           incomplete: true, factCompleteness: 'UNKNOWN',
            unresolvedTicketIds: (archiveData.submittedTickets || []).filter((ticket) => ticket &&
              archiveValidator.classifyArchiveTicket(ticket, ready.companyId, period.id, canonicalById.get(ticket.id)).problem === 'ARCHIVE_TICKET_PERIOD_UNKNOWN')
              .map((ticket) => ticket.id)
         } } : {}) });
       const archiveTicketFactsById = new Map(archiveData.submittedTickets.map((ticket) => [ticket.id,
         archiveValidator.classifyArchiveTicket(ticket, ready.companyId, period.id, canonicalById.get(ticket.id))]));
       const archiveTicketFacts = Array.from(archiveTicketFactsById.values());
      // Revalidate authorization after any remote archive request. The valuation is read
      // for this exact closed period and uses its archive roster/tariff, never active UI state.
      const current = assertRuntimeReady(ready.companyId);
      if (current.db !== ready.db || current.companyId !== ready.companyId) {
        throw Object.assign(new Error('PERIOD_ARCHIVE_CONTEXT_CHANGED'), { code: 'PERIOD_ARCHIVE_CONTEXT_CHANGED' });
      }
      const payrollValuation = require('./database/readers/workbookPayrollRead.cjs')
        .readPeriodPayrollProjection(ready.db, ready.companyId, period.id, archiveData);
       return { success: true, data: archiveData, archiveTicketFacts, payrollValuation, periodId: period.id, companyId: ready.companyId,
         archiveProvenance: localArchive ? archiveEligibility.provenance : 'AUTHENTICATED_GET_UNVERIFIED',
         closeCertificate: localArchive ? archiveEligibility.closeCertificate : 'UNKNOWN' };
    } catch (error) {
      return ErrorResponse(error, 'PERIOD_ARCHIVE_READ_FAILED');
    }
  });

  ipcMain.handle('patta-journal-read', async (_event, args) => {
    try {
      // Resolve authority from the selected runtime; a renderer-supplied company
      // is only a consistency assertion and can never select another tenant.
      const ready = assertRuntimeReady();
      if (args?.companyId && args.companyId !== ready.companyId) {
        throw Object.assign(new Error('COMPANY_CONTEXT_MISMATCH'), { code: 'COMPANY_CONTEXT_MISMATCH' });
      }
      if (!['current', 'archive', 'all-time'].includes(args?.mode || 'current')) {
        throw Object.assign(new Error('INVALID_JOURNAL_SCOPE'), { code: 'INVALID_JOURNAL_SCOPE' });
      }
      const { readPattaJournalFacts } = require('./database/readers/pattaJournalReader.cjs');
      // The reader uses only mode and archivePeriodId; an unchanged database
      // answers from the change-stamped cache instead of a ~130 ms rebuild.
      const journalOptions = { mode: args?.mode || 'current', archivePeriodId: args?.archivePeriodId || null };
      const { data: facts } = pattaJournalCache.read(ready.db, JSON.stringify([ready.companyId, journalOptions]),
        () => readPattaJournalFacts(ready.db, ready.companyId, journalOptions));
      const current = assertRuntimeReady();
      if (current.db !== ready.db || current.companyId !== ready.companyId) {
        throw Object.assign(new Error('JOURNAL_CONTEXT_CHANGED'), { code: 'JOURNAL_CONTEXT_CHANGED' });
      }
      return { success: true, facts, companyId: ready.companyId };
    } catch (error) {
      return ErrorResponse(error, 'PATTA_JOURNAL_READ_FAILED');
    }
  });

  ipcMain.handle('lease-acquire', async (event, args) => {
    try {
      const ready = assertRuntimeReady(typeof args === 'string' ? args : args?.companyId);
      const compId = ready.companyId;
      const blockSize = typeof args === 'object' && typeof args?.blockSize === 'number' ? args.blockSize : 50;
      const db = ready.db;
      const syncClient = createSyncClient(compId, false);
      const lease = await acquireAndStoreLease(db, compId, syncClient, blockSize);
      return { success: true, lease };
    } catch (err) {
      return ErrorResponse(err, 'LEASE_ACQUIRE_FAILED');
    }
  });

  ipcMain.handle('lease-consume', (event, targetCompanyId) => {
    try {
      const ready = assertRuntimeReady(targetCompanyId);
      const compId = ready.companyId;
      const db = ready.db;
      const nextNum = consumeNextPartyNumber(db, compId);
      return { success: true, number: nextNum };
    } catch (err) {
      return ErrorResponse(err, 'LEASE_CONSUME_FAILED');
    }
  });

  // Fabric warehouse ("Ombor") lives only on the server; this PC is a thin client for it.
  ipcMain.handle('warehouse-request', async (_event, args) => {
    try {
      const ready = assertRuntimeReady(args?.companyId);
      const method = args?.method === 'POST' ? 'POST' : 'GET';
      const result = await createSyncClient(ready.companyId).warehouseRequest(method, args?.path, args?.body);
      return { success: true, data: result };
    } catch (err) {
      const response = ErrorResponse(err, 'WAREHOUSE_REQUEST_FAILED');
      return { ...response, transient: Boolean(err?.isTransient) };
    }
  });

  // The address a cutting scanner (TSD) opens: the same server this PC syncs with.
  ipcMain.handle('warehouse-scanner-url', () => {
    try {
      return { success: true, url: `${resolveApiBaseUrl({ allowHttp: !app.isPackaged })}/cutting/` };
    } catch (err) {
      return ErrorResponse(err, 'WAREHOUSE_SCANNER_URL_FAILED');
    }
  });

  // Salary payout marks ("Oylik berildi") live only on the server.
  ipcMain.handle('payout-request', async (_event, args) => {
    try {
      const ready = assertRuntimeReady(args?.companyId);
      const method = args?.method === 'POST' ? 'POST' : 'GET';
      const result = await createSyncClient(ready.companyId).payoutRequest(method, args?.path, args?.body);
      return { success: true, data: result };
    } catch (err) {
      const response = ErrorResponse(err, 'PAYOUT_REQUEST_FAILED');
      return { ...response, transient: Boolean(err?.isTransient) };
    }
  });

  // Accessories ("Aksesuarlar") live only on the server so Desktop and Telegram Bot stay in sync.
  ipcMain.handle('accessories-request', async (_event, args) => {
    try {
      const ready = assertRuntimeReady(args?.companyId);
      const method = args?.method === 'POST' ? 'POST' : 'GET';
      const result = await createSyncClient(ready.companyId).accessoriesRequest(method, args?.path, args?.body);
      return { success: true, data: result };
    } catch (err) {
      const response = ErrorResponse(err, 'ACCESSORIES_REQUEST_FAILED');
      return { ...response, transient: Boolean(err?.isTransient) };
    }
  });

  // Waybills ("Yuk xati") and Finished Goods Balance ("Jami ish sonlari") live only on the server.
  ipcMain.handle('waybill-request', async (_event, args) => {
    try {
      const ready = assertRuntimeReady(args?.companyId);
      const method = args?.method === 'POST' ? 'POST' : 'GET';
      const result = await createSyncClient(ready.companyId).waybillRequest(method, args?.path, args?.body);
      return { success: true, data: result };
    } catch (err) {
      const response = ErrorResponse(err, 'WAYBILL_REQUEST_FAILED');
      return { ...response, transient: Boolean(err?.isTransient) };
    }
  });

  // Daily worker attendance ("Davomat") lives only on the server.
  ipcMain.handle('attendance-request', async (_event, args) => {
    try {
      const ready = assertRuntimeReady(args?.companyId);
      const method = args?.method === 'POST' ? 'POST' : 'GET';
      const result = await createSyncClient(ready.companyId).attendanceRequest(method, args?.path, args?.body);
      return { success: true, data: result };
    } catch (err) {
      const response = ErrorResponse(err, 'ATTENDANCE_REQUEST_FAILED');
      return { ...response, transient: Boolean(err?.isTransient) };
    }
  });
} else {
  ipcMain.handle('warehouse-scanner-url', () => ({ success: false, code: 'WAREHOUSE_REQUIRES_SERVER', error: 'Server rejimi kerak' }));
  ipcMain.handle('warehouse-request', () => ({
    success: false,
    code: 'WAREHOUSE_REQUIRES_SERVER',
    error: 'Ombor faqat server bilan ishlaydigan rejimda ochiladi'
  }));
  ipcMain.handle('accessories-request', () => ({
    success: false,
    code: 'ACCESSORIES_REQUIRES_SERVER',
    error: 'Aksesuarlar faqat server bilan ishlaydigan rejimda ochiladi'
  }));
  ipcMain.handle('waybill-request', () => ({
    success: false,
    code: 'WAYBILLS_REQUIRES_SERVER',
    error: 'Yuk xati va Jami ish sonlari faqat server bilan ishlaydigan rejimda ochiladi'
  }));
  ipcMain.handle('payout-request', () => ({
    success: false,
    code: 'PAYOUT_REQUIRES_SERVER',
    error: 'Oylik berilganini belgilash faqat server bilan ishlaydigan rejimda mumkin'
  }));
  ipcMain.handle('attendance-request', () => ({
    success: false,
    code: 'ATTENDANCE_REQUIRES_SERVER',
    error: 'Davomat faqat server bilan ishlaydigan rejimda ochiladi'
  }));
}

ipcMain.handle('list-printers', async () => {
  try {
    if (!mainWindow || mainWindow.isDestroyed()) return { success: true, printers: [] };
    const printers = await mainWindow.webContents.getPrintersAsync();
    return { success: true, printers: printers.map((p) => ({ name: p.name, displayName: p.displayName || p.name, isDefault: Boolean(p.isDefault) })) };
  } catch (err) {
    return ErrorResponse(err, 'PRINTER_LIST_FAILED');
  }
});

// Roll stickers print straight to the chosen label printer, without a dialog,
// on a page exactly the size of the sticker.
ipcMain.handle('print-label', async (_event, args) => {
  const html = typeof args?.html === 'string' ? args.html : '';
  const deviceName = typeof args?.deviceName === 'string' ? args.deviceName : '';
  const widthMm = Number(args?.widthMm);
  const heightMm = Number(args?.heightMm);
  const copies = Number.isSafeInteger(args?.copies) && args.copies >= 1 && args.copies <= 50 ? args.copies : 1;
  if (!html || html.length > 512 * 1024 || !deviceName || !(widthMm >= 20 && widthMm <= 150) || !(heightMm >= 15 && heightMm <= 150)) {
    return { success: false, code: 'INVALID_LABEL_PRINT', error: 'Stiker chop etish so‘rovi noto‘g‘ri' };
  }
  const printWin = new BrowserWindow({
    show: false,
    parent: mainWindow || undefined,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, javascript: false }
  });
  const close = () => { try { if (!printWin.isDestroyed()) printWin.close(); } catch {} };
  try {
    await printWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    return await new Promise((resolve) => {
      printWin.webContents.print({
        silent: true,
        deviceName,
        copies,
        printBackground: true,
        color: false,
        margins: { marginType: 'none' },
        pageSize: { width: Math.round(widthMm * 1000), height: Math.round(heightMm * 1000) }
      }, (success, failureReason) => {
        close();
        resolve(success ? { success: true } : { success: false, code: 'LABEL_PRINT_FAILED', error: failureReason || 'Printer javob bermadi' });
      });
    });
  } catch (err) {
    close();
    return ErrorResponse(err, 'LABEL_PRINT_FAILED');
  }
});

function getArchiveIndexPath(companyId) {
  return path.join(getArchivesDir(companyId), 'index.json');
}

function updateArchiveIndex(entry, companyId) {
  try {
    const p = getArchiveIndexPath(companyId);
    let list = [];
    if (fs.existsSync(p)) {
      try { list = JSON.parse(fs.readFileSync(p, 'utf-8')); } catch {}
    }
    list = list.filter(i => i.filename !== entry.filename);
    list.unshift(entry);
    fs.writeFileSync(p, JSON.stringify(list, null, 2), 'utf-8');
  } catch (e) {}
}

function sanitizeArchiveFilename(filename) {
  if (!filename || typeof filename !== 'string') return null;
  const base = path.basename(filename);
  if (!/^[a-zA-Z0-9_\-.]+\.json$/i.test(base)) return null;
  return base;
}

function resolveSecurePath(dir, filename) {
  const safeName = sanitizeArchiveFilename(filename);
  if (!safeName) return null;
  const resolvedDir = path.resolve(dir);
  const target = path.resolve(resolvedDir, safeName);
  if (!target.startsWith(resolvedDir + path.sep) && target !== resolvedDir) {
    return null;
  }
  return target;
}

ipcMain.handle('archives-list-meta', (event, companyId) => {
  if (selectedRuntimeMode === 'sync') return LegacyStorageForbidden();
  try {
    companyId = validateTargetCompanyId(companyId);
    const p = getArchiveIndexPath(companyId);
    if (fs.existsSync(p)) {
      return { success: true, archives: JSON.parse(fs.readFileSync(p, 'utf-8')) };
    }
    return { success: true, archives: [] };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('archives-list', (event, companyId) => {
  if (selectedRuntimeMode === 'sync') return LegacyStorageForbidden();
  try {
    companyId = validateTargetCompanyId(companyId);
    const p = getArchiveIndexPath(companyId);
    if (fs.existsSync(p)) {
      try {
        const cached = JSON.parse(fs.readFileSync(p, 'utf-8'));
        if (Array.isArray(cached) && cached.length > 0) {
          return { success: true, archives: cached };
        }
      } catch {}
    }

    const dir = getArchivesDir(companyId);
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.json') && f !== 'index.json').sort().reverse();
    const list = files.map(filename => {
      try {
        const fullPath = resolveSecurePath(dir, filename);
        if (!fullPath) return { filename };
        const raw = JSON.parse(fs.readFileSync(fullPath, 'utf-8'));
        return {
          filename,
          period: raw.period,
          archivedAt: raw.archivedAt,
          workersCount: (raw.workers || []).length
        };
      } catch { return { filename }; }
    });

    try { fs.writeFileSync(p, JSON.stringify(list, null, 2), 'utf-8'); } catch {}
    return { success: true, archives: list };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('archive-save', (event, args) => {
  if (selectedRuntimeMode === 'sync') return LegacyStorageForbidden();
  try {
    let { filename, data, companyId } = args || {};
    companyId = validateTargetCompanyId(companyId);
    const dir = getArchivesDir(companyId);
    const filepath = resolveSecurePath(dir, filename);
    if (!filepath) {
      return { success: false, error: 'Xavfsizlik xatosi: Noto\'g\'ri fayl nomi' };
    }
    fs.writeFileSync(filepath, JSON.stringify(data, null, 2), 'utf-8');
    updateArchiveIndex({
      filename: path.basename(filepath),
      period: data.period,
      archivedAt: data.archivedAt || new Date().toISOString(),
      workersCount: (data.workers || []).length
    }, companyId);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('archive-read', (event, args) => {
  if (selectedRuntimeMode === 'sync') return LegacyStorageForbidden();
  try {
    const rawFilename = typeof args === 'string' ? args : args?.filename;
    const companyId = validateTargetCompanyId(typeof args === 'object' ? args?.companyId : undefined);
    const aDir = getArchivesDir(companyId);
    const bDir = getBackupsDir(companyId);

    let filepath = resolveSecurePath(aDir, rawFilename);
    if (!filepath || !fs.existsSync(filepath)) {
      filepath = resolveSecurePath(bDir, rawFilename);
    }
    if (!filepath || !fs.existsSync(filepath)) {
      return { success: false, error: 'Fayl topilmadi yoki ruxsat berilmagan' };
    }
    return { success: true, data: JSON.parse(fs.readFileSync(filepath, 'utf-8')) };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('backups-list', (event, companyId) => {
  if (selectedRuntimeMode === 'sync') return LegacyStorageForbidden();
  try {
    companyId = validateTargetCompanyId(companyId);
    const bDir = getBackupsDir(companyId);
    const aDir = getArchivesDir(companyId);

    const bFiles = fs.existsSync(bDir) ? fs.readdirSync(bDir).filter(f => f.endsWith('.json')).map(f => ({ filename: f, dir: bDir, isArchive: false })) : [];
    const aFiles = fs.existsSync(aDir) ? fs.readdirSync(aDir).filter(f => f.endsWith('.json')).map(f => ({ filename: f, dir: aDir, isArchive: true })) : [];

    const all = [...aFiles, ...bFiles];
    const backups = all.map(item => {
      try {
        const fullPath = path.join(item.dir, item.filename);
        const stat = fs.statSync(fullPath);
        const raw = JSON.parse(fs.readFileSync(fullPath, 'utf-8'));

        let filledOpsCount = 0;
        for (const m of (raw.models || [])) {
          for (const wOps of Object.values(m.hisobQuantities || {})) {
            filledOpsCount += Object.keys(wOps || {}).length;
          }
        }

        return {
          filename: item.filename,
          size: stat.size,
          createdAt: stat.mtime.toISOString(),
          isArchive: item.isArchive,
          filledOpsCount,
          workersCount: (raw.workers || []).length,
          modelsCount: (raw.models || []).length
        };
      } catch {
        return {
          filename: item.filename,
          size: 0,
          createdAt: '',
          isArchive: item.isArchive,
          filledOpsCount: 0,
          workersCount: 0,
          modelsCount: 0
        };
      }
    }).sort((a, b) => (b.filename > a.filename ? 1 : -1));

    return { success: true, backups };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('backup-read', (event, args) => {
  if (selectedRuntimeMode === 'sync') return LegacyStorageForbidden();
  try {
    const rawFilename = typeof args === 'string' ? args : args?.filename;
    const companyId = validateTargetCompanyId(typeof args === 'object' ? args?.companyId : undefined);
    const bDir = getBackupsDir(companyId);
    const aDir = getArchivesDir(companyId);

    let filepath = resolveSecurePath(bDir, rawFilename);
    if (!filepath || !fs.existsSync(filepath)) {
      filepath = resolveSecurePath(aDir, rawFilename);
    }
    if (!filepath || !fs.existsSync(filepath)) {
      return { success: false, error: 'Zaxira fayli topilmadi yoki ruxsat berilmagan' };
    }
    return { success: true, data: JSON.parse(fs.readFileSync(filepath, 'utf-8')) };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('backup-restore', async (event, args) => {
  if (selectedRuntimeMode === 'sync') return LegacyStorageForbidden();
  try {
    const rawFilename = typeof args === 'string' ? args : args?.filename;
    const companyId = validateTargetCompanyId(typeof args === 'object' ? args?.companyId : undefined);
    const bDir = getBackupsDir(companyId);
    const aDir = getArchivesDir(companyId);

    let filepath = resolveSecurePath(bDir, rawFilename);
    if (!filepath || !fs.existsSync(filepath)) {
      filepath = resolveSecurePath(aDir, rawFilename);
    }
    if (!filepath || !fs.existsSync(filepath)) {
      return { success: false, error: 'Zaxira fayli topilmadi yoki ruxsat berilmagan' };
    }
    const raw = await fs.promises.readFile(filepath, 'utf-8');
    const data = JSON.parse(raw);
    if (data?.companyId && data.companyId !== companyId) {
      return { success: false, error: 'Zaxira boshqa korxonaga tegishli' };
    }
    await enqueueCompanyWrite(companyId, async () => {
      const current = readDb(companyId);
      await maybeCreateBackup(current, true, companyId);
      await writeDbAsync(data, companyId);
    });
    return { success: true, data };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

registerLicenseIpcHandlers({
  ipcMain,
  app,
  license,
  rejectRendererCompanyAssignment,
  rejectRendererLicenseSettings
});

ipcMain.handle('get-data-dir', () => {
  return getDataDir();
});

ipcMain.handle('print-html', async (event, { html, title }) => {
  return new Promise((resolve) => {
    let printWin = new BrowserWindow({
      show: false,
      parent: mainWindow || undefined,
      title: title || 'Novda-hisob-kitob - Print',
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        javascript: false
      }
    });

    const tempDir = app.getPath('temp');
    const tempFile = path.join(tempDir, `patta_print_${Date.now()}_${Math.random().toString(36).substring(2, 7)}.html`);

    fs.writeFile(tempFile, html, 'utf-8', (writeErr) => {
      if (writeErr) {
        if (printWin && !printWin.isDestroyed()) printWin.close();
        return resolve({ success: false, failureReason: writeErr.message });
      }

      printWin.loadFile(tempFile);

      printWin.webContents.on('did-finish-load', () => {
        setTimeout(() => {
          if (!printWin || printWin.isDestroyed()) {
            return resolve({ success: false, failureReason: 'Window destroyed' });
          }

          printWin.webContents.print(
            {
              silent: false,
              printBackground: true,
              color: true
            },
            (success, failureReason) => {
              try {
                if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
              } catch {}
              try {
                if (printWin && !printWin.isDestroyed()) printWin.close();
              } catch {}
              resolve({ success, failureReason });
            }
          );
        }, 300);
      });

      printWin.webContents.on('did-fail-load', (e, code, desc) => {
        try {
          if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
        } catch {}
        try {
          if (printWin && !printWin.isDestroyed()) printWin.close();
        } catch {}
        resolve({ success: false, failureReason: desc });
      });
    });
  });
});

// ==================== AUTO UPDATER ====================
// Packaged Windows builds check the GitHub release feed, download and verify the
// installer in the background, and install only when the user agrees.
const appUpdater = createAppUpdater({
  currentVersion: app.getVersion(),
  downloadDir: path.join(app.getPath('temp'), 'novda-updates'),
  enabled: app.isPackaged === true && process.platform === 'win32',
  notify: (channel, payload) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
  },
  quit: () => app.quit(),
  log: (message, detail) => console.warn('[Updater]', message, detail ?? '')
});

ipcMain.handle('get-app-version', () => {
  return app.getVersion();
});

ipcMain.handle('app-update-check', () => appUpdater.check());

ipcMain.handle('download-app-update', async () => {
  try {
    await appUpdater.download();
    return { success: true };
  } catch (err) {
    return { success: false, code: err?.code || 'UPDATE_DOWNLOAD_FAILED', error: err?.message };
  }
});

ipcMain.handle('install-app-update', async () => {
  try {
    return await appUpdater.install();
  } catch (err) {
    console.error('Update install error:', err);
    return { success: false, code: err?.code || 'UPDATE_INSTALL_FAILED', error: err?.message };
  }
});

// ==================== WINDOW ====================
let serialPortAccess = null;

ipcMain.handle('serial-port-choose', (_event, portId) => ({
  success: Boolean(serialPortAccess && serialPortAccess.choosePort(typeof portId === 'string' ? portId : ''))
}));

async function createWindow() {
  if (selectedRuntimeMode === 'sync') {
    try {
      assertRuntimeReady(undefined, { allowUnbootstrapped: true });
    } catch (error) {
      if (!canOpenActivationUi(error)) {
        console.error('[Main]  readiness failed before window creation:', error?.code || '_RUNTIME_NOT_READY');
        recordDiagnostic('RUNTIME_NOT_READY', { code: error?.code });
        app.exit(1);
        return;
      }
    }
  }

  const iconPath = path.join(__dirname, '..', 'build', 'icon.png');
  const indexHtml = path.resolve(__dirname, '../../../dist/index.html');
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 680,
    title: 'Novda - Hisob-Kitob Tizimi',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, 'preload.cjs')
    },
    autoHideMenuBar: true,
    show: false,
    backgroundColor: '#0f172a'
  });

  configureSecureWebContents(mainWindow.webContents, {
    appEntryPath: indexHtml,
    openExternal: (url) => shell.openExternal(url)
  });
  if (!serialPortAccess) {
    // Warehouse scale over COM/USB-serial: only this window, port picked in the app's own list.
    serialPortAccess = configureSerialPortAccess(mainWindow.webContents.session, {
      isTrustedContents: (contents) => Boolean(mainWindow) && contents === mainWindow.webContents,
      sendPortList: (contents, ports) => contents.send('serial-port-list', ports)
    });
  }
  mainWindow.loadFile(indexHtml);

  mainWindow.webContents.on('console-message', (event) => {
    if (event.level === 'error') recordDiagnostic('RENDERER_CONSOLE_ERROR');
  });
  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription) => {
    console.error(`did-fail-load: ${errorCode} - ${errorDescription}`);
    recordDiagnostic('RENDERER_LOAD_FAILED', { exitCode: errorCode });
  });
  mainWindow.webContents.on('render-process-gone', (event, details) => {
    console.error('render-process-gone:', details);
    recordDiagnostic('RENDERER_PROCESS_GONE', details);
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    appUpdater.start();
  });

  mainWindow.on('closed', () => { mainWindow = null; });
}

app.on('before-quit', () => {
  try {
    databaseManager.closeAllCompanyDatabases();
  } catch (err) {
    console.warn('[Main] Error closing databases on quit:', err);
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
