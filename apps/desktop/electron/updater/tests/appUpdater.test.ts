import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { compareVersions, createAppUpdater, defaultLaunchInstaller, installerUrl, parseLatestYml } from '../appUpdater.cjs';

const installerBytes = Buffer.from('fake NSIS installer payload '.repeat(1000));
const sha512 = crypto.createHash('sha512').update(installerBytes).digest('base64');
const fileName = 'Novda-hisob-kitob-Setup-2.1.4-win10-11-x64.exe';

function latestYml(version = '2.1.4', hash = sha512, size = installerBytes.length) {
  return [
    `version: ${version}`,
    'files:',
    `  - url: ${fileName}`,
    `    sha512: ${hash}`,
    `    size: ${size}`,
    `path: ${fileName}`,
    `sha512: ${hash}`,
    "releaseDate: '2026-12-09T10:00:00.000Z'",
    ''
  ].join('\n');
}

function streamOf(data: Buffer | string) {
  const stream = new PassThrough();
  setImmediate(() => stream.end(data));
  return stream;
}

describe('latest.yml parsing', () => {
  it('reads version, installer name, sha512 and size', () => {
    expect(parseLatestYml(latestYml())).toEqual({ version: '2.1.4', fileName, sha512, size: installerBytes.length });
  });

  it('rejects unsafe installer names and malformed fields', () => {
    expect(() => parseLatestYml(latestYml().replace(`path: ${fileName}`, 'path: ../evil.exe'))).toThrow(/UPDATE_MANIFEST_INVALID/);
    expect(() => parseLatestYml(latestYml('2.1'))).toThrow(/UPDATE_MANIFEST_INVALID/);
    expect(() => parseLatestYml(latestYml('2.1.4', 'abc'))).toThrow(/UPDATE_MANIFEST_INVALID/);
  });

  it('compares versions numerically and builds the tagged asset URL', () => {
    expect(compareVersions('2.1.10', '2.1.9')).toBe(1);
    expect(compareVersions('2.1.3', '2.1.3')).toBe(0);
    expect(compareVersions('2.0.9', '2.1.0')).toBe(-1);
    expect(installerUrl({ version: '2.1.4', fileName })).toBe(
      `https://github.com/Mayestroo/hisob-releases/releases/download/v2.1.4/${fileName}`
    );
  });
});

describe('app updater', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'novda-updater-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  function makeUpdater(overrides: Record<string, unknown> = {}, manifest = latestYml(), payload = installerBytes) {
    const openStream = vi.fn(async (url: string) => (url.endsWith('latest.yml') ? streamOf(manifest) : streamOf(payload)));
    const launchInstaller = vi.fn();
    const quit = vi.fn();
    const notify = vi.fn();
    const updater = createAppUpdater({ currentVersion: '2.1.3', downloadDir: dir, openStream, launchInstaller, quit, notify, ...overrides });
    return { updater, openStream, launchInstaller, quit, notify };
  }

  it('reports a newer version, downloads and verifies it, then installs on request', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const { updater, launchInstaller, quit, notify } = makeUpdater();
      const status = await updater.check();
      expect(status).toMatchObject({ success: true, available: true, version: '2.1.4' });
      expect(notify).toHaveBeenCalledWith('app-update-available', { version: '2.1.4' });

      const installerPath = await updater.download();
      expect(fs.readFileSync(installerPath)).toEqual(installerBytes);
      expect(updater.status().ready).toBe(true);

      await expect(updater.install()).resolves.toEqual({ success: true });
      expect(launchInstaller).toHaveBeenCalledWith(installerPath);
      vi.runAllTimers();
      expect(quit).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the app open when the installer cannot be started', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const launchInstaller = vi.fn(async () => { throw Object.assign(new Error('UPDATE_INSTALL_FAILED: spawn EACCES'), { code: 'UPDATE_INSTALL_FAILED' }); });
      const { updater, quit } = makeUpdater({ launchInstaller });
      await updater.check();
      await expect(updater.install()).rejects.toThrow(/UPDATE_INSTALL_FAILED/);
      vi.runAllTimers();
      expect(quit).not.toHaveBeenCalled();
      launchInstaller.mockResolvedValueOnce(undefined as never);
      await expect(updater.install()).resolves.toEqual({ success: true });
      vi.runAllTimers();
      expect(quit).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does nothing when the feed version is not newer', async () => {
    const { updater, openStream } = makeUpdater({ currentVersion: '2.1.4' });
    expect(await updater.check()).toMatchObject({ success: true, available: false });
    expect(openStream).toHaveBeenCalledTimes(1);
    await expect(updater.install()).rejects.toThrow(/UPDATE_NOT_AVAILABLE/);
  });

  it('refuses an installer whose checksum does not match and leaves no file behind', async () => {
    const tampered = Buffer.from(installerBytes);
    tampered[0] ^= 0xff;
    const { updater, launchInstaller } = makeUpdater({}, latestYml(), tampered);
    await updater.check();
    await expect(updater.download()).rejects.toThrow(/UPDATE_HASH_MISMATCH/);
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(launchInstaller).not.toHaveBeenCalled();
  });

  it('re-verifies the installer on disk before running it', async () => {
    const { updater, launchInstaller } = makeUpdater();
    await updater.check();
    const installerPath = await updater.download();
    fs.writeFileSync(installerPath, 'swapped');
    await expect(updater.install()).rejects.toThrow(/UPDATE_HASH_MISMATCH/);
    expect(launchInstaller).not.toHaveBeenCalled();
  });

  it('reports feed errors without throwing and stays disabled in dev builds', async () => {
    const failing = makeUpdater({ openStream: vi.fn(async () => { throw Object.assign(new Error('offline'), { code: 'ENOTFOUND' }); }) });
    expect(await failing.updater.check()).toMatchObject({ success: false, code: 'ENOTFOUND', available: false });

    const disabled = makeUpdater({ enabled: false });
    expect(await disabled.updater.check()).toMatchObject({ enabled: false, available: false });
    expect(disabled.openStream).not.toHaveBeenCalled();
  });

  describe('defaultLaunchInstaller', () => {
    function fakeChild() {
      const child = new EventEmitter() as EventEmitter & { unref: ReturnType<typeof vi.fn> };
      child.unref = vi.fn();
      return child;
    }

    it('starts the installer itself, detached and silent, with no shell or PowerShell in between', async () => {
      const child = fakeChild();
      const spawn = vi.fn(() => child);
      const launched = defaultLaunchInstaller('C:\\Temp\\novda-updates\\Setup.exe', spawn);
      child.emit('spawn');
      await expect(launched).resolves.toBeUndefined();
      expect(spawn).toHaveBeenCalledWith('C:\\Temp\\novda-updates\\Setup.exe', ['/S', '--updated', '--force-run'],
        { detached: true, stdio: 'ignore' });
      expect(child.unref).toHaveBeenCalled();
    });

    it('rejects when the installer fails to start', async () => {
      const child = fakeChild();
      const launched = defaultLaunchInstaller('C:\\missing.exe', vi.fn(() => child));
      child.emit('error', new Error('spawn ENOENT'));
      await expect(launched).rejects.toThrow(/UPDATE_INSTALL_FAILED: spawn ENOENT/);
    });
  });
});
