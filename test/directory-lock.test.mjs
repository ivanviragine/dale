import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, rmdirSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { tempDir } from './helpers.mjs';

const require = createRequire(import.meta.url);
const fs = require('node:fs');
const { reclaimStaleLock, withDirectoryLock } = require('../scripts/directory-lock.js');

function staleLock(root, owner = `2147483647-${Date.now() - 60_000}-abandoned`) {
  const lock = join(root, 'lock');
  mkdirSync(lock);
  writeFileSync(join(lock, 'owner'), owner);
  return lock;
}

test('stale-lock reclaim refuses a replaced inode after claiming its marker', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const lock = staleLock(scratch);
  const owner = join(lock, 'owner');
  const marker = join(lock, '.reclaiming');
  const originalMkdir = fs.mkdirSync;
  fs.mkdirSync = function patchedMkdir(target, ...args) {
    const result = originalMkdir.call(this, target, ...args);
    if (target === marker) {
      rmSync(lock, { recursive: true, force: true });
      originalMkdir.call(this, lock);
      writeFileSync(owner, `${process.pid}-${Date.now()}-replacement`);
    }
    return result;
  };
  try {
    assert.equal(reclaimStaleLock(lock, owner, 'contender', 1), false);
  } finally {
    fs.mkdirSync = originalMkdir;
  }
  assert.equal(readFileSync(owner, 'utf8').includes('replacement'), true);
});

test('stale-lock reclaim fails closed while another reclaimer owns the marker and on a failed rename', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const lock = staleLock(scratch);
  const owner = join(lock, 'owner');
  const marker = join(lock, '.reclaiming');
  mkdirSync(marker);
  assert.equal(reclaimStaleLock(lock, owner, 'contender-a', 1), false);
  assert.equal(existsSync(lock), true);
  rmdirSync(marker);

  const originalRename = fs.renameSync;
  fs.renameSync = () => { throw new Error('simulated rename failure'); };
  try {
    assert.equal(reclaimStaleLock(lock, owner, 'contender-b', 1), false);
  } finally {
    fs.renameSync = originalRename;
  }
  assert.equal(existsSync(lock), true);
  assert.equal(existsSync(marker), false);
  assert.equal(readFileSync(owner, 'utf8').includes('abandoned'), true);
});

// #79 P2-1: reclaimStaleLock creates <lock>/.reclaiming and removes it only in
// its own finally. A process killed in between (host hard-timeout, OOM, power
// loss) orphaned the marker, and every later contender's mkdirSync hit EEXIST
// and returned false BEFORE any cleanup — the lock became permanently
// unreclaimable, so every withDirectoryLock on that path burned its full 4s
// timeout inside a 5s hook budget, on every hook fire, forever.
const DEAD_PID = 2_147_483_647;

function writeMarker(lock, token = null) {
  const marker = join(lock, '.reclaiming');
  mkdirSync(marker);
  if (token !== null) writeFileSync(join(marker, 'owner'), token);
  return marker;
}

test('an orphaned reclaim marker owned by a dead process is removed and the lock reclaimed', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const lock = staleLock(scratch);
  const owner = join(lock, 'owner');
  const marker = writeMarker(lock, `${DEAD_PID}-${Date.now() - 60_000}-crashed`);

  assert.equal(reclaimStaleLock(lock, owner, 'contender', 1), true);
  assert.equal(existsSync(lock), false, 'the stale lock is gone, not merely unmarked');
  assert.equal(existsSync(marker), false);
});

test('a reclaim marker held by a live process still fails closed', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const lock = staleLock(scratch);
  const owner = join(lock, 'owner');
  // This process is unambiguously alive, so its marker must be respected even
  // though the LOCK's own owner is long dead.
  const marker = writeMarker(lock, `${process.pid}-${Date.now()}-live`);

  assert.equal(reclaimStaleLock(lock, owner, 'contender', 1), false);
  assert.equal(existsSync(lock), true);
  assert.equal(existsSync(marker), true, 'a live reclaimer keeps its marker');
  assert.equal(readFileSync(owner, 'utf8').includes('abandoned'), true);
});

// A marker with no token predates this change (or was observed in the window
// between the mkdir and the token write). Age is the only signal available,
// and it is deliberately floored: the fresh-marker pin above calls this with
// staleMs: 1, and a pure `now - mtime > staleMs` rule would evict a marker
// created microseconds earlier as soon as 2ms elapsed.
test('a token-less reclaim marker ages out against the floor, not against staleMs', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const fresh = staleLock(scratch);
  const freshMarker = writeMarker(fresh);
  assert.equal(reclaimStaleLock(fresh, join(fresh, 'owner'), 'contender', 1), false,
    'a token-less marker created microseconds ago must not age out under staleMs: 1');
  assert.equal(existsSync(freshMarker), true);
  rmSync(fresh, { recursive: true, force: true });

  const aged = staleLock(scratch);
  const agedMarker = writeMarker(aged);
  const longAgo = new Date(Date.now() - 10 * 60_000);
  utimesSync(agedMarker, longAgo, longAgo);
  assert.equal(reclaimStaleLock(aged, join(aged, 'owner'), 'contender', 1), true);
  assert.equal(existsSync(aged), false);
});

// The token lives INSIDE the marker directory, so the release path had to stop
// using rmdirSync — which fails on a non-empty directory and would have leaked
// a marker on every single reclaim, turning a rare crash-only wedge into a
// guaranteed one.
test('a completed reclaim leaves no marker behind and the lock is immediately re-acquirable', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const lock = staleLock(scratch);

  assert.equal(reclaimStaleLock(lock, join(lock, 'owner'), 'contender', 1), true);
  assert.equal(existsSync(lock), false);
  assert.equal(existsSync(join(lock, '.reclaiming')), false);

  // The real proof: the lock path works normally afterwards, twice in a row.
  for (const attempt of ['first', 'second']) {
    const result = withDirectoryLock(lock, () => attempt, { timeoutMs: 500, staleMs: 1 });
    assert.deepEqual(result, { acquired: true, value: attempt }, attempt);
    assert.equal(existsSync(lock), false, `${attempt}: the lock is released cleanly`);
  }
});

test('completed reclaim finally block does not clobber a newly acquired lock or marker', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const lock = staleLock(scratch);
  const owner = join(lock, 'owner');
  const marker = join(lock, '.reclaiming');
  const originalRename = fs.renameSync;
  fs.renameSync = function patchedRename(from, to) {
    const result = originalRename.call(this, from, to);
    if (from === lock) {
      // Simulate Process C acquiring lockPath immediately after renameSync
      // frees it (before writing its owner file) and contender D claiming a
      // marker inside it — finally must leave both untouched.
      mkdirSync(lock);
      mkdirSync(marker);
      writeFileSync(join(marker, 'owner'), `${process.pid}-${Date.now()}-contender-d`);
    }
    return result;
  };
  try {
    assert.equal(reclaimStaleLock(lock, owner, `${process.pid}-${Date.now()}-reclaimer`, 1), true);
  } finally {
    fs.renameSync = originalRename;
  }
  assert.equal(existsSync(lock), true, 'newly acquired lock must not be removed by prior reclaimer');
  assert.equal(existsSync(marker), true, 'new contender marker must not be removed by prior reclaimer');
});

test('an empty 0-byte marker owner file falls back to the age floor instead of evicting immediately', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const lock = staleLock(scratch);
  const marker = writeMarker(lock, '');
  assert.equal(reclaimStaleLock(lock, join(lock, 'owner'), 'contender', 1), false);
  assert.equal(existsSync(marker), true);
});
