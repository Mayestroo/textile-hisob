'use strict';

/**
 * Auto-update for the packaged Windows app, without runtime dependencies.
 *
 * Flow: read latest.yml that electron-builder publishes to the GitHub release
 * feed -> if its version is newer, download the NSIS installer in the
 * background and verify its sha512 against the manifest -> when the user
 * agrees, start the installer silently (/S --updated --force-run) and quit;
 * the installer closes the app, installs, and relaunches it.
 *
 * The renderer never supplies a URL or a file path: everything is derived
 * here from the manifest and the fixed release feed.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const https = require('https');
const { isAllowedUpdateUrl, resolveAllowedRedirect } = require('../security/updateSecurity.cjs');

const RELEASE_OWNER = 'Mayestroo';
const RELEASE_REPO = 'hisob-releases';
const RELEASE_BASE_URL = `https://github.com/${RELEASE_OWNER}/${RELEASE_REPO}/releases`;
const FEED_URL = `${RELEASE_BASE_URL}/latest/download/latest.yml`;

const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_INSTALLER_BYTES = 1024 * 1024 * 1024;
const REQUEST_IDLE_TIMEOUT_MS = 60 * 1000;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const INSTALLER_NAME_RE = /^[A-Za-z0-9._-]+\.exe$/;
const SHA512_BASE64_RE = /^[A-Za-z0-9+/]{86}==$/;

function updateError(code, message) {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

function unquote(value) {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && (trimmed[0] === '"' || trimmed[0] === "'") && trimmed[trimmed.length - 1] === trimmed[0]) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** Parses the subset of electron-builder's latest.yml the updater relies on. */
function parseLatestYml(text) {
  if (typeof text !== 'string') throw updateError('UPDATE_MANIFEST_INVALID', 'Manifest is not text');
  const top = {};
  let size = null;
  for (const line of text.split(/\r?\n/)) {
    const topMatch = /^([A-Za-z][A-Za-z0-9]*):\s*(.*)$/.exec(line);
    if (topMatch) {
      top[topMatch[1]] = unquote(topMatch[2]);
      continue;
    }
    const sizeMatch = /^\s+size:\s*(\d+)\s*$/.exec(line);
    if (sizeMatch && size === null) size = Number(sizeMatch[1]);
  }
  const version = top.version;
  const fileName = top.path;
  const sha512 = top.sha512;
  if (!VERSION_RE.test(version || '')) throw updateError('UPDATE_MANIFEST_INVALID', 'Manifest version is missing or malformed');
  if (!INSTALLER_NAME_RE.test(fileName || '')) throw updateError('UPDATE_MANIFEST_INVALID', 'Manifest installer name is missing or unsafe');
  if (!SHA512_BASE64_RE.test(sha512 || '')) throw updateError('UPDATE_MANIFEST_INVALID', 'Manifest sha512 is missing or malformed');
  if (size !== null && (!Number.isSafeInteger(size) || size <= 0 || size > MAX_INSTALLER_BYTES)) {
    throw updateError('UPDATE_MANIFEST_INVALID', 'Manifest size is out of range');
  }
  return { version, fileName, sha512, size };
}

function compareVersions(a, b) {
  const pa = String(a).replace(/^v/i, '').split('.').map((part) => parseInt(part, 10) || 0);
  const pb = String(b).replace(/^v/i, '').split('.').map((part) => parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i += 1) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function installerUrl(manifest) {
  return `${RELEASE_BASE_URL}/download/v${manifest.version}/${encodeURIComponent(manifest.fileName)}`;
}

/** GET over HTTPS to trusted hosts only, following trusted redirects. Resolves with the 200 response. */
function openHttpsStream(url, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    if (!isAllowedUpdateUrl(url)) return reject(updateError('UPDATE_URL_UNTRUSTED', 'Untrusted update URL'));
    const req = https.get(url, { headers: { 'User-Agent': 'Novda-Hisob-Updater', Accept: '*/*' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirectsLeft <= 0) return reject(updateError('UPDATE_REDIRECT_LIMIT', 'Too many redirects'));
        const next = resolveAllowedRedirect(url, res.headers.location);
        if (!next) return reject(updateError('UPDATE_URL_UNTRUSTED', 'Untrusted redirect target'));
        return openHttpsStream(next, redirectsLeft - 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(updateError('UPDATE_HTTP_ERROR', `HTTP ${res.statusCode}`));
      }
      return resolve(res);
    });
    req.setTimeout(REQUEST_IDLE_TIMEOUT_MS, () => req.destroy(updateError('UPDATE_TIMEOUT', 'Update server did not respond')));
    req.on('error', reject);
  });
}

function readLimited(stream, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    stream.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        stream.destroy();
        reject(updateError('UPDATE_MANIFEST_TOO_LARGE', 'Manifest is too large'));
        return;
      }
      chunks.push(chunk);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.on('error', reject);
  });
}

function sha512OfFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha512');
    fs.createReadStream(filePath)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('base64')))
      .on('error', reject);
  });
}

/** Streams the installer to disk, rejecting on oversize or sha512/size mismatch. */
function downloadVerified(stream, manifest, destPath, onProgress) {
  const partialPath = `${destPath}.partial`;
  return new Promise((resolve, reject) => {
    const totalBytes = manifest.size || parseInt(stream.headers?.['content-length'] || '0', 10) || 0;
    const hash = crypto.createHash('sha512');
    const out = fs.createWriteStream(partialPath);
    let received = 0;
    let lastPercent = -1;
    let failed = false;
    const fail = (error) => {
      if (failed) return;
      failed = true;
      stream.destroy();
      out.destroy();
      fs.rm(partialPath, { force: true }, () => reject(error));
    };
    stream.on('data', (chunk) => {
      received += chunk.length;
      if (received > MAX_INSTALLER_BYTES || (manifest.size && received > manifest.size)) {
        fail(updateError('UPDATE_SIZE_MISMATCH', 'Installer is larger than the manifest says'));
        return;
      }
      hash.update(chunk);
      const percent = totalBytes > 0 ? Math.min(100, Math.floor((received / totalBytes) * 100)) : 0;
      if (onProgress && percent !== lastPercent) {
        lastPercent = percent;
        onProgress({ percent, downloadedBytes: received, totalBytes });
      }
    });
    stream.on('error', fail);
    stream.on('aborted', () => fail(updateError('UPDATE_DOWNLOAD_ABORTED', 'Download was interrupted')));
    out.on('error', fail);
    stream.pipe(out);
    out.on('finish', () => {
      if (failed) return;
      if (manifest.size && received !== manifest.size) {
        fail(updateError('UPDATE_SIZE_MISMATCH', 'Installer size does not match the manifest'));
        return;
      }
      if (hash.digest('base64') !== manifest.sha512) {
        fail(updateError('UPDATE_HASH_MISMATCH', 'Installer checksum does not match the manifest'));
        return;
      }
      fs.rename(partialPath, destPath, (error) => (error ? fail(error) : resolve(destPath)));
    });
  });
}

/**
 * Starts the NSIS installer as its own detached process and resolves once it is
 * running. With /S --updated it closes what is left of the app, installs
 * silently, and --force-run relaunches the new version.
 *
 * The installer is spawned directly: a detached powershell.exe (no console)
 * exits 0 without running its -Command script, so a PowerShell launcher
 * quit the app without ever starting the installer.
 */
function defaultLaunchInstaller(installerPath, spawn) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(installerPath, ['/S', '--updated', '--force-run'], { detached: true, stdio: 'ignore' });
    } catch (error) {
      reject(updateError('UPDATE_INSTALL_FAILED', error?.message || 'Installer could not be started'));
      return;
    }
    child.once('error', (error) => reject(updateError('UPDATE_INSTALL_FAILED', error?.message || 'Installer could not be started')));
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

function createAppUpdater(options) {
  const {
    currentVersion,
    downloadDir,
    enabled = true,
    feedUrl = FEED_URL,
    openStream = openHttpsStream,
    launchInstaller = (installerPath) => defaultLaunchInstaller(installerPath, require('child_process').spawn),
    quit = () => {},
    notify = () => {},
    log = () => {}
  } = options;

  let manifest = null;
  let readyPath = null;
  let checking = null;
  let downloading = null;
  let installing = false;
  let timer = null;

  function status() {
    return {
      success: true,
      enabled,
      currentVersion,
      available: Boolean(manifest),
      version: manifest?.version || null,
      ready: Boolean(readyPath)
    };
  }

  async function fetchManifest() {
    const stream = await openStream(feedUrl);
    return parseLatestYml(await readLimited(stream, MAX_MANIFEST_BYTES));
  }

  async function check() {
    if (!enabled) return status();
    if (checking) return checking;
    checking = (async () => {
      try {
        const latest = await fetchManifest();
        if (compareVersions(latest.version, currentVersion) > 0) {
          const changed = !manifest || manifest.version !== latest.version || manifest.sha512 !== latest.sha512;
          if (changed) {
            manifest = latest;
            readyPath = null;
            notify('app-update-available', { version: latest.version });
          }
          download().catch((error) => log('background download failed', error?.code || error?.message));
        }
        return status();
      } catch (error) {
        log('update check failed', error?.code || error?.message);
        return { ...status(), success: false, code: error?.code || 'UPDATE_CHECK_FAILED', error: error?.message };
      } finally {
        checking = null;
      }
    })();
    return checking;
  }

  function download() {
    if (!enabled) return Promise.reject(updateError('UPDATE_DISABLED', 'Updates are disabled in this build'));
    if (!manifest) return Promise.reject(updateError('UPDATE_NOT_AVAILABLE', 'No newer version is available'));
    if (readyPath) return Promise.resolve(readyPath);
    if (downloading) return downloading;
    const target = manifest;
    downloading = (async () => {
      fs.mkdirSync(downloadDir, { recursive: true });
      const destPath = path.join(downloadDir, target.fileName);
      for (const name of fs.readdirSync(downloadDir)) {
        if (name !== target.fileName) fs.rmSync(path.join(downloadDir, name), { force: true, recursive: true });
      }
      if (fs.existsSync(destPath) && (await sha512OfFile(destPath)) === target.sha512) {
        log('installer already downloaded', target.version);
      } else {
        fs.rmSync(destPath, { force: true });
        const stream = await openStream(installerUrl(target));
        await downloadVerified(stream, target, destPath, (progress) => notify('app-update-progress', progress));
      }
      if (manifest !== target) throw updateError('UPDATE_SUPERSEDED', 'A newer release appeared during download');
      readyPath = destPath;
      notify('app-update-progress', { percent: 100, downloadedBytes: target.size || 0, totalBytes: target.size || 0 });
      return destPath;
    })().finally(() => { downloading = null; });
    return downloading;
  }

  async function install() {
    if (installing) return { success: true };
    const installerPath = await download();
    // Re-verify right before running: the file sat in a user-writable temp folder.
    if ((await sha512OfFile(installerPath)) !== manifest.sha512) {
      readyPath = null;
      fs.rmSync(installerPath, { force: true });
      throw updateError('UPDATE_HASH_MISMATCH', 'Downloaded installer changed on disk');
    }
    installing = true;
    try {
      await launchInstaller(installerPath);
    } catch (error) {
      // Nothing was started: keep the app open so the user can retry.
      installing = false;
      throw error;
    }
    setTimeout(quit, 300);
    return { success: true };
  }

  function start({ initialDelayMs = 15 * 1000, intervalMs = CHECK_INTERVAL_MS } = {}) {
    if (!enabled || timer) return;
    const first = setTimeout(() => { check(); }, initialDelayMs);
    timer = setInterval(() => { check(); }, intervalMs);
    first.unref?.();
    timer.unref?.();
  }

  return { check, download, install, start, status };
}

module.exports = {
  FEED_URL,
  RELEASE_OWNER,
  RELEASE_REPO,
  compareVersions,
  createAppUpdater,
  defaultLaunchInstaller,
  downloadVerified,
  installerUrl,
  parseLatestYml
};
