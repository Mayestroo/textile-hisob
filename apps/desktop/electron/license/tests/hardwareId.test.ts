import { describe, expect, it, vi } from 'vitest';

const { createHardwareIdProvider, getHardwareId } = require('../license.cjs');

const REG_OUTPUT = '\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\r\n    MachineGuid    REG_SZ    1234abcd-0000-1111-2222-333344445555\r\n';
const WMIC_OUTPUT = 'SerialNumber  \r\nABC123  \r\n';

function timeout() {
  return Object.assign(new Error('spawnSync cmd.exe ETIMEDOUT'), { code: 'ETIMEDOUT' });
}

describe('hardware id provider', () => {
  it('runs the blocking system commands once per process, not on every license check', () => {
    const run = vi.fn((command: string) => command.startsWith('reg') ? REG_OUTPUT : WMIC_OUTPUT);
    const provider = createHardwareIdProvider({ run, platform: 'win32' });
    const first = provider();
    for (let i = 0; i < 50; i += 1) expect(provider()).toBe(first);
    expect(run).toHaveBeenCalledTimes(2);
    expect(first).toMatch(/^[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}$/);
  });

  it('keeps the id when a command is simply unavailable (wmic removed from Windows)', () => {
    const run = vi.fn((command: string) => {
      if (command.startsWith('wmic')) throw Object.assign(new Error("'wmic' is not recognized"), { status: 1 });
      return REG_OUTPUT;
    });
    const provider = createHardwareIdProvider({ run, platform: 'win32' });
    const first = provider();
    expect(provider()).toBe(first);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('does not keep an id that a timed-out command left incomplete', () => {
    let wmicTimesOut = true;
    const run = vi.fn((command: string) => {
      if (command.startsWith('reg')) return REG_OUTPUT;
      if (wmicTimesOut) throw timeout();
      return WMIC_OUTPUT;
    });
    const provider = createHardwareIdProvider({ run, platform: 'win32' });
    const incomplete = provider();
    wmicTimesOut = false;
    const complete = provider();
    expect(complete).not.toBe(incomplete);
    expect(provider()).toBe(complete);
    expect(run).toHaveBeenCalledTimes(4);
  });

  it('produces the same id as before for the same inputs', () => {
    const run = (command: string) => command.startsWith('reg') ? REG_OUTPUT : WMIC_OUTPUT;
    expect(createHardwareIdProvider({ run, platform: 'win32' })())
      .toBe(createHardwareIdProvider({ run, platform: 'win32' })());
    expect(getHardwareId()).toBe(getHardwareId());
  });

  it('does not cache an id when MachineGuid is missing on Windows', () => {
    let regReady = false;
    const run = vi.fn((command: string) => {
      if (command.startsWith('reg')) return regReady ? REG_OUTPUT : '';
      return WMIC_OUTPUT;
    });
    const provider = createHardwareIdProvider({ run, platform: 'win32' });
    const first = provider.resolve();
    expect(first.complete).toBe(false);
    regReady = true;
    const second = provider.resolve();
    expect(second.complete).toBe(true);
    expect(second.id).not.toBe(first.id);
    expect(provider.resolve().id).toBe(second.id);
    expect(run).toHaveBeenCalledTimes(4);
  });

  it('does not cache an id when wmic fails with a transient non-timeout error status', () => {
    let wmicReady = false;
    const run = vi.fn((command: string) => {
      if (command.startsWith('reg')) return REG_OUTPUT;
      if (!wmicReady) throw Object.assign(new Error('WMI service starting'), { status: 0x80041002 });
      return WMIC_OUTPUT;
    });
    const provider = createHardwareIdProvider({ run, platform: 'win32' });
    const first = provider.resolve();
    expect(first.complete).toBe(false);
    wmicReady = true;
    const second = provider.resolve();
    expect(second.complete).toBe(true);
    expect(second.id).not.toBe(first.id);
    expect(provider.resolve().id).toBe(second.id);
    expect(run).toHaveBeenCalledTimes(4);
  });
});
