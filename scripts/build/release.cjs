'use strict';

// Builds the Windows installer and publishes it, with latest.yml, as a GitHub
// release in the releases repo set in package.json "build.publish". Installed
// apps read latest.yml from there to update themselves.
//
// Usage: bump "version" in package.json and package-lock.json, then
//   npm run release
// GH_TOKEN is taken from the environment, or from `gh auth token`.
//
// Why the draft is created here: electron-builder uploads the installer and its
// blockmap in parallel, and when no release exists each upload creates its own,
// splitting the assets across two releases. Creating one draft up front makes
// both uploads land in it; it is published only once latest.yml and the
// installer are attached, so clients never see a partial feed.

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '../..');
const isWin = process.platform === 'win32';

function fail(message) {
  console.error(message);
  process.exit(1);
}

// npm/npx are .cmd shims on Windows and need a shell.
function runShell(command, args, env = process.env) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', env, shell: isWin });
  if (result.status !== 0) process.exit(result.status || 1);
}

// gh is a real executable: no shell, so jq filters with | and [] pass through intact.
function gh(args, { allowFailure = false, token = null } = {}) {
  const env = token ? { ...process.env, GH_TOKEN: token } : process.env;
  const result = spawnSync('gh', args, { cwd: root, encoding: 'utf8', env });
  if (result.status !== 0) {
    if (allowFailure) return null;
    fail(`gh ${args.slice(0, 2).join(' ')} failed: ${(result.stderr || '').trim()}`);
  }
  return result.stdout.trim();
}

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
if (lock.version !== pkg.version || lock.packages?.['']?.version !== pkg.version) {
  fail(`RELEASE_VERSION_MISMATCH: package.json is ${pkg.version} but package-lock.json is ${lock.version}. Run: npm version <x.y.z> --no-git-tag-version`);
}

const publish = (pkg.build?.publish || [])[0] || {};
if (publish.provider !== 'github' || publish.releaseType !== 'draft') {
  fail('RELEASE_CONFIG: package.json build.publish must be a github provider with "releaseType": "draft".');
}
const repo = `${publish.owner}/${publish.repo}`;
const tag = `v${pkg.version}`;
const token = (process.env.GH_TOKEN || '').trim() || gh(['auth', 'token'], { allowFailure: true });
if (!token) fail('RELEASE_TOKEN_REQUIRED: set GH_TOKEN or log in with `gh auth login`.');

const releases = JSON.parse(gh(['api', `repos/${repo}/releases?per_page=100`], { token }));
const sameTag = releases.filter((release) => release.tag_name === tag);
if (sameTag.some((release) => !release.draft)) fail(`RELEASE_EXISTS: ${tag} is already published in ${repo}. Bump the version first.`);
if (sameTag.length > 1) fail(`RELEASE_AMBIGUOUS: ${repo} has ${sameTag.length} drafts for ${tag}; delete the extra ones first.`);

let releaseId = sameTag[0]?.id;
if (releaseId) {
  console.log(`Reusing draft ${tag} (${releaseId}) in ${repo}`);
} else {
  releaseId = JSON.parse(gh(['api', '-X', 'POST', `repos/${repo}/releases`,
    '-f', `tag_name=${tag}`, '-f', `name=${pkg.version}`, '-f', `body=Novda Hisob-Kitob ${pkg.version}`,
    '-F', 'draft=true'], { token })).id;
  console.log(`Created draft ${tag} (${releaseId}) in ${repo}`);
}

runShell('npm', ['run', 'build']);
runShell('npx', ['electron-builder', '--win', 'nsis', '--publish', 'always'], { ...process.env, GH_TOKEN: token });

const assets = gh(['api', `repos/${repo}/releases/${releaseId}`, '-q', '.assets[].name'], { token }).split(/\r?\n/).filter(Boolean);
if (!assets.includes('latest.yml') || !assets.some((name) => name.endsWith('.exe'))) {
  fail(`RELEASE_INCOMPLETE: draft ${tag} is missing latest.yml or the installer (has: ${assets.join(', ') || 'nothing'}). Re-run npm run release.`);
}
gh(['api', '-X', 'PATCH', `repos/${repo}/releases/${releaseId}`, '-F', 'draft=false', '-f', 'make_latest=true'], { token });
console.log(`Published ${tag} (${assets.join(', ')}). Installed apps will offer the update on next launch or within 6 hours.`);
