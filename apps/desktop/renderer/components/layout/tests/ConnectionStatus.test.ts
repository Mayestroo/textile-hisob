import { describe, expect, it } from 'vitest';
import { allowsManualSync, BACKGROUND_CHANGE_POLL_INTERVAL_MS, isEditableInputTarget, reconnectRequiresProjectionReload, resolveManualSyncCompany, shouldRunBackgroundSync, shouldRetryOutboxInBackground, FAILED_ONLY_RETRY_INTERVAL_MS, shouldThrottleBackgroundReload, BACKGROUND_RELOAD_MIN_INTERVAL_MS,isPattaRangeConflict, shouldDeferProjectionReload, summarizeFailedOutboxOperations, summarizeReconnectFailure } from '../ConnectionStatus';

describe('manual sync company authority', () => {
  it('fails closed when auth and licensed companies disagree', () => {
    expect(resolveManualSyncCompany('company-a', 'company-b')).toBeUndefined();
  });

  it('uses the licensed active company when auth agrees', () => {
    expect(resolveManualSyncCompany('company-a', 'company-a')).toBe('company-a');
  });

  it('allows a licensed company when auth has not established a company yet', () => {
    expect(resolveManualSyncCompany(null, 'company-a')).toBe('company-a');
  });

  it('does not sync without an independently established licensed company', () => {
    expect(resolveManualSyncCompany(null, undefined)).toBeUndefined();
  });

  it('allows manual VPS reconnect only in a ready  runtime', () => {
    expect(allowsManualSync({ success: true, mode: 'sync' })).toBe(true);
    expect(allowsManualSync({ success: false, mode: 'sync', code: '_RUNTIME_NOT_READY' })).toBe(false);
    expect(allowsManualSync({ success: true, mode: 'legacy' })).toBe(false);
  });

  it('identifies editable elements so background reconnect can stay idle while typing', () => {
    expect(isEditableInputTarget({ tagName: 'INPUT' })).toBe(true);
    expect(isEditableInputTarget({ tagName: 'textarea' })).toBe(true);
    expect(isEditableInputTarget({ isContentEditable: true })).toBe(true);
    expect(isEditableInputTarget({ tagName: 'BUTTON' })).toBe(false);
    expect(isEditableInputTarget(null)).toBe(false);
  });

  it('polls a visible licensed company even while an input is active', () => {
    expect(shouldRunBackgroundSync(true, true, true)).toBe(true);
    expect(shouldRunBackgroundSync(true, true, false)).toBe(false);
    expect(shouldRunBackgroundSync(false, true, true)).toBe(false);
    expect(shouldRunBackgroundSync(true, false, true)).toBe(false);
  });

  it('uses a two-second foreground change-feed poll interval', () => {
    expect(BACKGROUND_CHANGE_POLL_INTERVAL_MS).toBe(2_000);
  });

  it('skips idle reconnect workbook reads but reloads after feed changes and outbox delivery', () => {
    let reads = 0;
    const maybeReadProjection = (result: unknown) => {
      if (reconnectRequiresProjectionReload(result)) reads += 1;
    };

    maybeReadProjection({ success: true, result: { pulledInitial: 0, pulledFinal: 0, pushed: { synced: 0 } } });
    expect(reads).toBe(0);
    maybeReadProjection({ success: true, result: { pulledInitial: 0, pulledFinal: 0, proofChanged: true, pushed: { synced: 0 } } });
    expect(reads).toBe(0);
    maybeReadProjection({ success: true, result: { pulledInitial: 1, pulledFinal: 0, pushed: { synced: 0 } } });
    maybeReadProjection({ success: true, result: { pulledInitial: 0, pulledFinal: 0, pushed: { synced: 1 } } });
    expect(reads).toBe(2);
  });

  it('summarizes failed outbox commands without exposing their payloads', () => {
    expect(summarizeFailedOutboxOperations([
      { command_type: 'CompletePattaBatch', status: 'DEAD_LETTER', last_error: 'PATTA_NUMBER_OUT_OF_RANGE', payload_json: 'secret' }
    ])).toEqual(['CompletePattaBatch: PATTA_NUMBER_OUT_OF_RANGE']);
    expect(summarizeFailedOutboxOperations(null)).toEqual([]);
  });

  it('surfaces a transient push error even when the reconnect pull succeeded', () => {
    expect(summarizeReconnectFailure({
      success: true,
      result: { pushed: { attempted: 1, synced: 0, transientErrors: 1, error: 'Network request failed: fetch failed' } }
    }, 1)).toContain('Network request failed: fetch failed');
  });

  it('explains when pending commands are blocked by an unsynced dependency', () => {
    expect(summarizeReconnectFailure({
      success: true,
      result: { pushed: { attempted: 0, synced: 0, transientErrors: 0, blockedCount: 3 } }
    }, 3)).toContain('3 ta buyruq oldingi sinxronlanmagan buyruqqa bog‘liq');
  });

  it('reports pending rows that the dispatcher did not attempt', () => {
    expect(summarizeReconnectFailure({
      success: true,
      result: { pushed: { attempted: 0, synced: 0, transientErrors: 0 } }
    }, 2)).toContain('2 ta buyruq lokal navbatda bor');
  });
});

describe('patta range conflict notice', () => {
  it('turns a refused print into an operator instruction instead of a raw error', () => {
    const operation = { operation_id: 'op1', command_type: 'CompletePattaBatch', status: 'CONFLICT',
      last_error: '{"code":"PATTA_RANGE_CONFLICT","message":"Patta numbers 2741 are already issued"}' };
    expect(isPattaRangeConflict(operation)).toBe(true);
    expect(summarizeFailedOutboxOperations([operation])[0]).toContain('qayta pechat qiling');
    expect(isPattaRangeConflict({ ...operation, command_type: 'SubmitTicket' })).toBe(false);
  });
});

describe('projection reload while typing', () => {
  it('waits until the operator pauses typing before a full reload', () => {
    expect(shouldDeferProjectionReload(0, 10_000)).toBe(false);
    expect(shouldDeferProjectionReload(9_000, 10_000)).toBe(true);
    expect(shouldDeferProjectionReload(8_400, 10_000)).toBe(false);
  });
});

describe('background outbox retry', () => {
  it('retries pending work on every tick', () => {
    expect(shouldRetryOutboxInBackground(1, 0, 0, 1_000)).toBe(true);
    expect(shouldRetryOutboxInBackground(1, 3, 1_000, 1_000)).toBe(true);
  });

  it('does nothing when the outbox is clean', () => {
    expect(shouldRetryOutboxInBackground(0, 0, 0, 10 * FAILED_ONLY_RETRY_INTERVAL_MS)).toBe(false);
  });

  it('retries failed-only rows at most once per interval, not every tick', () => {
    const last = 1_000_000;
    expect(shouldRetryOutboxInBackground(0, 2, 0, last)).toBe(true);
    expect(shouldRetryOutboxInBackground(0, 2, last, last + 15_000)).toBe(false);
    expect(shouldRetryOutboxInBackground(0, 2, last, last + FAILED_ONLY_RETRY_INTERVAL_MS)).toBe(true);
  });
});

describe('background projection reload throttle', () => {
  it('reloads the first time and again once the interval has passed', () => {
    expect(shouldThrottleBackgroundReload(0, 5_000)).toBe(false);
    expect(shouldThrottleBackgroundReload(10_000, 10_000 + BACKGROUND_RELOAD_MIN_INTERVAL_MS)).toBe(false);
  });

  it('coalesces reloads requested by consecutive 2-second polls', () => {
    expect(shouldThrottleBackgroundReload(10_000, 10_000 + BACKGROUND_CHANGE_POLL_INTERVAL_MS)).toBe(true);
  });
});
