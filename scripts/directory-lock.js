const fs = require('fs');
const path = require('path');

const DEFAULT_WAIT_MS = 5;
const DEFAULT_TIMEOUT_MS = 4_000;
const DEFAULT_STALE_MS = 30_000;
const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
}

function readOwner(ownerPath) {
  try { return fs.readFileSync(ownerPath, 'utf8'); } catch { return null; }
}

function ownerProcessIsAlive(owner) {
  const match = String(owner || '').match(/^(\d+)-(\d+)-/);
  if (!match) return false;
  try {
    process.kill(Number(match[1]), 0);
    return true;
  } catch (error) {
    return error && error.code === 'EPERM';
  }
}

function ownerStartedAt(owner) {
  const match = String(owner || '').match(/^\d+-(\d+)-/);
  return match ? Number(match[1]) : null;
}

// A marker orphaned by a process that died mid-reclaim (SIGKILL from a host
// hard-timeout, OOM, power loss) used to wedge the lock permanently: every
// later contender's mkdirSync hit EEXIST and returned false before any
// cleanup ran, so every withDirectoryLock on that path burned its full
// timeout inside a 5s hook budget, on every hook fire, until someone deleted
// the directory by hand.
//
// Liveness is the primary signal: the marker carries an owner token in the
// same PID-startedAt-random format the lock's own owner file uses, so
// ownerProcessIsAlive is reused unchanged. Age is only a fallback floor, for a
// marker with no token — one left by an older version, or one observed in the
// window between the mkdir and the token write. Age cannot be the primary
// signal: callers legitimately pass a tiny staleMs, and a pure `now - mtime >
// staleMs` rule would evict a marker created microseconds ago.
const MARKER_STALE_FLOOR_MS = 10_000;
const MARKER_NAME = '.reclaiming';
const MARKER_OWNER_NAME = 'owner';

function markerIsAbandoned(reclaimPath, staleMs) {
  const token = readOwner(path.join(reclaimPath, MARKER_OWNER_NAME));
  // Treat an empty token the same as missing (e.g. a 0-byte file observed
  // mid-write or left by a crash) so a fresh live contender falls back to the
  // age floor instead of being treated as immediately dead.
  if (token !== null && token !== '') return !ownerProcessIsAlive(token);
  try {
    return Date.now() - fs.statSync(reclaimPath).mtimeMs > Math.max(staleMs, MARKER_STALE_FLOOR_MS);
  } catch {
    // Vanished or unreadable under us: leave it to the retry, never assume.
    return false;
  }
}

// 'claimed' | 'held' | 'gone'. 'gone' means the lock directory itself
// disappeared, which the caller reports as a successful reclaim exactly as the
// pre-existing ENOENT check did. The token write is best effort: a marker
// without one is still honored, just through the age floor above.
function claimReclaimMarker(reclaimPath, contenderOwner) {
  try {
    fs.mkdirSync(reclaimPath, { mode: 0o700 });
  } catch (error) {
    return error.code === 'ENOENT' ? 'gone' : 'held';
  }
  const ownerFile = path.join(reclaimPath, MARKER_OWNER_NAME);
  const tempFile = path.join(reclaimPath, `.owner-${process.pid}-${Math.random().toString(16).slice(2)}`);
  try {
    fs.writeFileSync(tempFile, String(contenderOwner), { mode: 0o600 });
    fs.renameSync(tempFile, ownerFile);
  } catch {
    try { fs.unlinkSync(tempFile); } catch { /* ignore */ }
    /* fall back to the age floor */
  }
  return 'claimed';
}

function sameLockInode(lockPath, expectedStat) {
  try {
    const current = fs.statSync(lockPath);
    return current.dev === expectedStat.dev && current.ino === expectedStat.ino;
  } catch {
    return false;
  }
}

// Claim a marker inside the directory before deciding it is stale. A process
// that inspected an old lock but lost the race to another reclaimer will put
// its marker in the replacement lock, then observe the replacement's inode
// and fresh/live owner and leave it alone.
function reclaimStaleLock(lockPath, ownerPath, contenderOwner, staleMs) {
  let before;
  let ownerBefore;
  try {
    before = fs.statSync(lockPath);
    ownerBefore = readOwner(ownerPath);
  } catch {
    return true;
  }

  // Fast fail-closed pre-check before touching `<lock>/.reclaiming`: never
  // place a reclaim marker inside a live or freshly-created lock directory,
  // which would create contention and block the live holder's rmdirSync.
  if (ownerBefore !== null && ownerProcessIsAlive(ownerBefore)) return false;
  const preReferenceTime = ownerStartedAt(ownerBefore) ?? before.mtimeMs;
  if (Date.now() - preReferenceTime <= staleMs) return false;

  // Reclamation fails closed if its process dies during this short synchronous
  // section: leaving a marker may cause a timeout, but cannot evict a live lock.
  const reclaimPath = path.join(lockPath, MARKER_NAME);
  const reclaimOwnerPath = path.join(reclaimPath, MARKER_OWNER_NAME);
  let claim = claimReclaimMarker(reclaimPath, contenderOwner);
  if (claim === 'gone') return true;
  if (claim === 'held') {
    // Bounded recovery: remove ONE abandoned marker and retry the claim once,
    // never in a loop. Two contenders may both observe a dead owner and race
    // the remove-then-retry; the loser gets EEXIST against the winner's live
    // marker and returns false, which is the correct fail-closed outcome.
    if (!markerIsAbandoned(reclaimPath, staleMs)) return false;
    try {
      fs.rmSync(reclaimPath, { recursive: true, force: true });
    } catch {
      return false;
    }
    claim = claimReclaimMarker(reclaimPath, contenderOwner);
    if (claim === 'gone') return true;
    if (claim !== 'claimed') return false;
  }

  let reclaimed = false;
  let observedStat = before;
  let observedOwner = ownerBefore;
  try {
    const after = fs.statSync(lockPath);
    const ownerAfter = readOwner(ownerPath);
    observedStat = after;
    if (ownerAfter !== null) observedOwner = ownerAfter;
    if (before.dev !== after.dev || before.ino !== after.ino) return false;

    const releasedWhileClaiming = ownerBefore !== null && ownerAfter === null;
    if (!releasedWhileClaiming) {
      if (ownerBefore !== ownerAfter) return false;
      if (ownerProcessIsAlive(ownerAfter)) return false;
      const referenceTime = ownerStartedAt(ownerAfter) ?? before.mtimeMs;
      if (Date.now() - referenceTime <= staleMs) return false;
    }

    const verified = fs.statSync(lockPath);
    if (verified.dev !== before.dev || verified.ino !== before.ino || readOwner(ownerPath) !== ownerAfter) return false;
    const stalePath = `${lockPath}.stale-${contenderOwner}`;
    fs.renameSync(lockPath, stalePath);
    reclaimed = true;
    fs.rmSync(stalePath, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  } finally {
    // Once renameSync succeeded, lockPath is gone (and any directory now at
    // lockPath belongs to a new owner). Never touch lockPath or its marker.
    if (!reclaimed) {
      // Only remove the marker if it is still ours — another process may have
      // replaced lockPath and claimed its own marker between our check and now.
      const markerOwner = readOwner(reclaimOwnerPath);
      if (markerOwner === String(contenderOwner) || (markerOwner === null && sameLockInode(lockPath, observedStat))) {
        try { fs.rmSync(reclaimPath, { recursive: true, force: true }); } catch { /* moved, released, or another cleanup won */ }
      }
      // Only remove an ownerless lockPath if it is still the exact inode we
      // observed AND it previously had an owner (meaning that owner released
      // while our marker blocked its rmdirSync — not a brand-new owner that
      // has not written its owner file yet).
      if (observedOwner !== null && sameLockInode(lockPath, observedStat) && readOwner(ownerPath) === null) {
        try { fs.rmdirSync(lockPath); } catch { /* still owned, non-empty, or already gone */ }
      }
    }
  }
}

function withDirectoryLock(lockPath, fn, {
  timeoutMs = DEFAULT_TIMEOUT_MS,
  staleMs = DEFAULT_STALE_MS,
  waitMs = DEFAULT_WAIT_MS,
} = {}) {
  const started = Date.now();
  const owner = `${process.pid}-${started}-${Math.random().toString(16).slice(2)}`;
  const ownerPath = path.join(lockPath, 'owner');
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });

  while (true) {
    try {
      fs.mkdirSync(lockPath, { mode: 0o700 });
      try {
        fs.writeFileSync(ownerPath, owner, { mode: 0o600 });
      } catch (error) {
        try { fs.rmdirSync(lockPath); } catch { /* a reclaimer may be inspecting it */ }
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (reclaimStaleLock(lockPath, ownerPath, owner, staleMs)) continue;
      if (Date.now() - started >= timeoutMs) return { acquired: false, value: undefined };
      sleepSync(waitMs);
    }
  }

  try {
    return { acquired: true, value: fn() };
  } finally {
    try {
      if (readOwner(ownerPath) === owner) {
        fs.unlinkSync(ownerPath);
        fs.rmdirSync(lockPath);
      }
    } catch { /* stale cleanup or a reclaimer completed release */ }
  }
}

// Positional-timeout convenience shared by every DALE writer that can
// replace/truncate a shared file. mkdir is an atomic cross-process primitive
// on the local filesystems this helper supports; all such writers use the
// same adjacent lock directory, closing the read/modify/write and
// append-vs-compaction races without adding a native dependency.
function withFileLock(lockPath, fn, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return withDirectoryLock(lockPath, fn, { timeoutMs });
}

// Exported for tests only in reclaimStaleLock's case: the reclaim race (marker file,
// inode identity, age floor) is asserted directly, never through a lock round
// trip that would hide which branch ran.
module.exports = { withDirectoryLock, withFileLock, reclaimStaleLock };
