import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const databaseManager = require('../../database/core/databaseManager.cjs');
const { insertOutboxOperation } = require('../../database/outbox/outboxManager.cjs');
const { canonicalStringify, computePayloadHash } = require('../../database/core/canonicalPayload.cjs');
const { executeReconnectProtocol } = require('../reconnectManager.cjs');
const { createFailedOperationInspectionSchedule, FAILED_INSPECTION_INTERVAL_MS } = require('../failedOperationInspection.cjs');

describe('failed outbox row inspection schedule', () => {
  let userData: string;
  const companyId = 'company_failed_inspection';
  let clock: number;
  let schedule: any;

  beforeEach(() => {
    userData = fs.mkdtempSync(path.join(os.tmpdir(), 'novda-failed-inspection-'));
    clock = 1_000_000;
    schedule = createFailedOperationInspectionSchedule({ now: () => clock });
  });

  afterEach(() => {
    databaseManager.closeAllCompanyDatabases();
    fs.rmSync(userData, { recursive: true, force: true });
  });

  function insertModelConflict(db: any, operationId: string, causalSequence: number) {
    const payload = { operationId, companyId, modelId: `model-${operationId}`, name: 'Model' };
    const payloadJson = canonicalStringify(payload);
    insertOutboxOperation(db, {
      operation_id: operationId,
      company_id: companyId,
      command_type: 'UpsertModel',
      entity_type: 'model',
      entity_id: payload.modelId,
      base_revision: 1,
      payload_json: payloadJson,
      payload_hash: computePayloadHash(payloadJson),
      causal_sequence: causalSequence,
      status: 'CONFLICT',
      last_error: JSON.stringify({ code: 'REVISION_CONFLICT' })
    });
  }

  function client() {
    return {
      inspectConflicts: vi.fn(async () => ({ success: true, results: [] })),
      getOperationStatuses: vi.fn(async (operations: any[]) => ({
        results: operations.map((operation) => ({ operationId: operation.operationId, status: 'NOT_FOUND' }))
      })),
      pullChanges: async () => ({ items: [], nextCursor: '0', hasMore: false }),
      pushOperations: vi.fn()
    };
  }

  const reconnect = (db: any, syncClient: any, options: Record<string, unknown> = {}) =>
    executeReconnectProtocol(db, companyId, syncClient, { failedInspectionSchedule: schedule, ...options });

  it('asks the server about unchanged failed rows once, not on every reconnect', async () => {
    const db = databaseManager.getCompanyDatabase(userData, companyId);
    insertModelConflict(db, 'conflict-1', 1);
    const syncClient = client();

    expect((await reconnect(db, syncClient)).failedOperationsInspected).toBe(true);
    expect(syncClient.inspectConflicts).toHaveBeenCalledTimes(1);
    expect(syncClient.getOperationStatuses).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 3; i += 1) {
      clock += 10_000;
      expect((await reconnect(db, syncClient)).failedOperationsInspected).toBe(false);
    }
    expect(syncClient.inspectConflicts).toHaveBeenCalledTimes(1);
    expect(syncClient.getOperationStatuses).toHaveBeenCalledTimes(1);
  });

  it('inspects at the next reconnect once a new conflict appears', async () => {
    const db = databaseManager.getCompanyDatabase(userData, companyId);
    insertModelConflict(db, 'conflict-1', 1);
    const syncClient = client();
    await reconnect(db, syncClient);

    insertModelConflict(db, 'conflict-2', 2);
    expect((await reconnect(db, syncClient)).failedOperationsInspected).toBe(true);
    expect(syncClient.inspectConflicts).toHaveBeenCalledTimes(2);
    expect(syncClient.inspectConflicts.mock.calls[1][0].map((item: any) => item.operationId))
      .toEqual(['conflict-1', 'conflict-2']);
  });

  it('re-inspects after the interval and whenever the caller forces it', async () => {
    const db = databaseManager.getCompanyDatabase(userData, companyId);
    insertModelConflict(db, 'conflict-1', 1);
    const syncClient = client();
    await reconnect(db, syncClient);

    expect((await reconnect(db, syncClient, { inspectFailed: true })).failedOperationsInspected).toBe(true);
    clock += FAILED_INSPECTION_INTERVAL_MS - 1;
    expect((await reconnect(db, syncClient)).failedOperationsInspected).toBe(false);
    clock += FAILED_INSPECTION_INTERVAL_MS;
    expect((await reconnect(db, syncClient)).failedOperationsInspected).toBe(true);
    expect(syncClient.inspectConflicts).toHaveBeenCalledTimes(3);
  });

  it('keeps retrying while the inspection itself fails', async () => {
    const db = databaseManager.getCompanyDatabase(userData, companyId);
    insertModelConflict(db, 'conflict-1', 1);
    const syncClient = client();
    syncClient.inspectConflicts.mockRejectedValueOnce(new Error('VPS unavailable'));

    await reconnect(db, syncClient, { onConflictInspectionError: () => {} });
    expect((await reconnect(db, syncClient)).failedOperationsInspected).toBe(true);
    expect((await reconnect(db, syncClient)).failedOperationsInspected).toBe(false);
    expect(syncClient.inspectConflicts).toHaveBeenCalledTimes(2);
  });

  it('still reconciles pending receipts on every reconnect', async () => {
    const db = databaseManager.getCompanyDatabase(userData, companyId);
    insertModelConflict(db, 'conflict-1', 1);
    const syncClient = client();
    await reconnect(db, syncClient);

    const payloadJson = canonicalStringify({ operationId: 'pending-1', companyId });
    insertOutboxOperation(db, {
      operation_id: 'pending-1', company_id: companyId, command_type: 'UpdateBatchSettings',
      entity_type: 'batch_settings', entity_id: companyId, base_revision: 0,
      payload_json: payloadJson, payload_hash: computePayloadHash(payloadJson),
      causal_sequence: 5, status: 'PENDING', depends_on_operation_id: 'missing-parent'
    });
    await reconnect(db, syncClient);
    expect(syncClient.getOperationStatuses).toHaveBeenCalledTimes(2);
    expect(syncClient.getOperationStatuses.mock.calls[1][0].map((item: any) => item.operationId)).toEqual(['pending-1']);
  });
});
