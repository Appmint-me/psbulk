'use strict';

/**
 * Self-bootstrap: the user asked for a tool that "downloads its tools if not
 * present". We check the pinned runtime deps on every start (a cheap
 * require.resolve) and run `npm install` exactly once when they are missing.
 * Everything is logged and version-pinned via package.json + package-lock.json.
 */

const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');

function missing(top) {
  try {
    require.resolve(top);
    return false;
  } catch {
    return true;
  }
}

function ensureDeps(log = console.log) {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const required = Object.keys(pkg.dependencies || {});
  const missed = required.filter(missing);

  if (!missed.length) return true;

  log(`[psbulk] first run: installing missing dependencies (${missed.join(', ')})…`);
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const res = spawnSync(npm, ['install', '--omit=dev', '--no-audit', '--no-fund'], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  if (res.status !== 0) {
    console.error(`
[psbulk] automatic dependency install failed (exit ${res.status}).
Run it manually and retry:
    npm install
`);
    return false;
  }
  const still = required.filter(missing);
  if (still.length) {
    console.error(`[psbulk] dependencies still missing after install: ${still.join(', ')}`);
    return false;
  }
  log('[psbulk] dependencies ready.');
  return true;
}

module.exports = { ensureDeps };
