'use strict';

// Builds the Windows installer and publishes it, with latest.yml, as a GitHub
// release in the releases repo set in package.json "build.publish". Installed
// apps read latest.yml from there to update themselves.
//
// Usage: bump "version" in package.json and package-lock.json, then
//   npm run release
// GH_TOKEN is taken from the environment, or from `gh auth token`.

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '../..');
const isWin = process.platform === 'win32';

function run(command, args, env = process.env) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', env, shell: isWin });
  if (result.status !== 0) process.exit(result.status || 1);
}

function capture(command, args) {
  const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', shell: isWin });
  return result.status === 0 ? result.stdout.trim() : '';
}

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
if (lock.version !== pkg.version || lock.packages?.['']?.version !== pkg.version) {
  console.error(`RELEASE_VERSION_MISMATCH: package.json is ${pkg.version} but package-lock.json is ${lock.version}. Run: npm version <x.y.z> --no-git-tag-version`);
  process.exit(1);
}

const publish = (pkg.build?.publish || [])[0] || {};
const token = process.env.GH_TOKEN || capture('gh', ['auth', 'token']);
if (!token) {
  console.error('RELEASE_TOKEN_REQUIRED: set GH_TOKEN or log in with `gh auth login`.');
  process.exit(1);
}

const existing = capture('gh', ['release', 'view', `v${pkg.version}`, '-R', `${publish.owner}/${publish.repo}`, '--json', 'tagName']);
if (existing) {
  console.error(`RELEASE_EXISTS: v${pkg.version} is already published in ${publish.owner}/${publish.repo}. Bump the version first.`);
  process.exit(1);
}

console.log(`Releasing v${pkg.version} to ${publish.owner}/${publish.repo}`);
run('npm', ['run', 'build']);
run('npx', ['electron-builder', '--win', 'nsis', '--publish', 'always'], { ...process.env, GH_TOKEN: token });
console.log(`Published v${pkg.version}. Installed apps will offer the update within 6 hours or on next launch.`);
