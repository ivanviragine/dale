// Shared state helpers for dale hooks.
// Mirrors the existing caveman-hook convention: CommonJS, fail-silent, no throwing.
//
// Scope (B-112): per-repo hook state under the repository's git dir, hook
// payload normalization, session pause, and the primary-write warn debounce.
// The machine-wide activity ledger lives in scripts/activity-store.js;
// layered configuration lives in scripts/project-config.js — reporting CLIs
// import those directly instead of reaching into a hook module.
//
// Dirty-file tracking lives in a separate JSON-lines log (dirty.log), not in
// state.json. track-edit.js can fire multiple times concurrently in one turn
// (Claude Code can issue several Edit/Write calls before a single Stop), so
// appends and baseline resets share one cross-process mutation lock.

const fs = require('fs');
const { createExclusionPolicy } = require('../scripts/exclusions.js');
const { loadProjectConfig } = require('../scripts/project-config.js');
const os = require('os');
const path = require('path');
const { withFileLock } = require('../scripts/directory-lock.js');
const { parsePorcelainZ } = require('../scripts/porcelain.js');
const {
  gitBranch, gitDirectory, gitHead, probeGit, tryProbeGit,
} = require('../scripts/git-probe.js');
const { atomicWriteFile, atomicWriteJson } = require('../scripts/atomic-write.js');
const { isRecord } = require('../scripts/records.js');
const {
  PAUSE_EXPIRY_MS, PAUSE_EPOCH_RETENTION_MS, PAUSE_TRANSITION_LOCK_TIMEOUT_MS,
} = require('../scripts/hook-limits.js');
const { randomUUID } = require('node:crypto');

// One drift episode nudges once; an unresolved finding may resurface only
// after this cooldown. Owned here because both the writer (check-progress)
// and observational readers (work-context) need the same window.
const PENDING_NUDGE_COOLDOWN_MS = 2 * 60 * 60 * 1000;

// The pre-session-scoping cooldown fields (pendingNudge/pendingNudgeId/
// pendingSince) are dead schema. Dropping the keys whenever a writer already
// holds the state lock keeps upgraded state.json files honest without
// translating any data — the no-runtime-migration policy is about not
// reinterpreting old state, not about preserving dead keys forever.
function withoutLegacyPendingNudge(state) {
  const next = { ...state };
  delete next.pendingNudge;
  delete next.pendingNudgeId;
  delete next.pendingSince;
  return next;
}

// Session-scoped pause: lets a user turn off DALE hooks for just the current
// session without touching any config file. A repository-level `enabled:
// false` applies the same boundary for that repository's hook calls.
const PAUSED_SESSIONS_PATH = process.env.DALE_PAUSED_SESSIONS
  || path.join(os.homedir(), '.dale', 'paused-sessions.json');
const PAUSE_METADATA_KEY = '__dale_pause_epochs__';
const PAUSE_SCHEMA_VERSION = 2;
const MAX_PAUSE_EPOCHS_PER_SESSION = 128;
const RESERVED_SESSION_IDS = new Set([
  PAUSE_METADATA_KEY, '__proto__', 'prototype', 'constructor',
]);

function validLiveSessionId(sessionId) {
  return typeof sessionId === 'string'
    && sessionId.length >= 1
    && sessionId.length <= 500
    && sessionId === sessionId.trim()
    && !sessionId.includes('\0')
    && !RESERVED_SESSION_IDS.has(sessionId);
}

// Pre-write and post-write hooks can describe a path whose parent has not
// been created yet. Git cannot use a nonexistent path as cwd, so resolve
// repository/config context from the closest existing directory while still
// recording and enforcing policy against the original target path.
function nearestExistingDirectory(dir) {
  let current = path.resolve(dir);
  while (true) {
    try {
      if (fs.statSync(current).isDirectory()) return current;
    } catch {
      // A missing target parent is normal for a create-file hook.
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

// Git facts come from the shared probe leaf: bounded, and with the
// repository-local GIT_* variables stripped. These probes used to run with
// NO timeout and the host hook's AMBIENT environment — the least-protected
// probers in the codebase, inside a five-second hook budget, and the path
// #79's P1-5 GIT_DIR poisoning reached through readState.
//
// currentBranch answers null for a detached HEAD (see gitBranchState).
// `rev-parse --abbrev-ref HEAD` used to answer the literal string "HEAD"
// there, which then keyed state and dirty-log rows under a name every
// detached checkout shares. null was already in this function's range (a
// failed probe), so every caller already handles it.
const currentHead = (cwd) => gitHead(cwd);
const currentBranch = (cwd) => gitBranch(cwd);

function defaultBranchNames(cwd, config = {}) {
  const names = new Set(['main', 'master']);
  const configured = [
    ...(typeof config.defaultBranch === 'string' ? [config.defaultBranch] : []),
    ...(Array.isArray(config.defaultBranches) ? config.defaultBranches : []),
  ];
  for (const name of configured) {
    if (typeof name === 'string' && name.trim()) names.add(name.trim());
  }
  // A repository without a remote HEAD still gets config + main/master.
  const refs = tryProbeGit(['for-each-ref', '--format=%(symref:short)', 'refs/remotes/*/HEAD'], { cwd });
  for (const ref of String(refs || '').split('\n')) {
    const trimmed = ref.trim();
    const slash = trimmed.indexOf('/');
    if (slash !== -1 && trimmed.slice(slash + 1)) names.add(trimmed.slice(slash + 1));
  }
  return names;
}

// Count of actually-uncommitted paths (staged + modified + untracked), via
// `git status --porcelain` — which already respects .gitignore, so build junk
// doesn't inflate it. Distinct from dirty.log (tool-tracked edits since the
// last reconcile, which resets): this reflects the real working-tree state and
// so is the right signal for "there's untracked work sitting on the default
// branch" that a reconcile hasn't zeroed away.
function countUncommitted(cwd) {
  // A Stop hook is observational: the shared probe never refreshes the
  // caller's index, never starts a repository-configured filesystem monitor,
  // and stays inside the five-second host hook budget.
  const result = probeGit(['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd });
  if (result.error || result.status !== 0) return 0;
  const policy = createExclusionPolicy(loadProjectConfig(cwd), { root: cwd });
  return parsePorcelainZ(String(result.stdout ?? '')).entries.filter((entry) => !policy.folder(path.resolve(cwd, entry.file))).length;
}

// Claude Code and Codex both give a `cwd` field. Cursor's `stop` and
// `afterFileEdit` hooks don't — only `beforeShellExecution` documents one —
// Cursor gives `workspace_roots` (an array) instead. Fall back through both
// before resorting to this process's own cwd, which is almost certainly
// wrong (wherever the hook happened to be spawned from, not the project).
function resolveCwd(data) {
  if (typeof data.cwd === 'string') return data.cwd;
  if (Array.isArray(data.workspace_roots) && data.workspace_roots[0]) return data.workspace_roots[0];
  return process.cwd();
}

// The ledger `tool` attribution is baked into each manifest's command string
// (--tool=claude-code|codex|cursor) — hooks never guess which host invoked
// them from payload shape (B-99). Shared by track-edit.js and
// check-progress.js so the two writers of tool-attributed activity events
// parse identically; an absent argument stays an honest 'unknown'.
function resolveToolArg(argv) {
  const arg = argv.find((a) => a.startsWith('--tool='));
  return arg ? arg.slice('--tool='.length) : 'unknown';
}

// Claude Code and Codex give session_id. Cursor gives conversation_id
// instead (confirmed from Cursor's documented hook payloads). No match at
// all means we can't scope a pause to "this session" reliably — callers
// should treat that as "never paused" rather than guess.
function resolveSessionId(data) {
  if (validLiveSessionId(data.session_id)) return data.session_id;
  if (validLiveSessionId(data.conversation_id)) return data.conversation_id;
  return null;
}

// Every file path a single hook payload can name, across all three hosts.
// Claude Code/Cursor use tool_input.file_path (plus path/target_file
// variants and MultiEdit's edits array); Codex's apply_patch carries a
// unified-diff-style patch under tool_input.command — the same field Bash
// uses, per developers.openai.com/codex/hooks — with headers of the form
// "*** Add/Update/Delete File: path" and "*** Move to: path", possibly
// several per call. track-edit.js (what got touched) and
// guard-primary-writes.js (what may be touched) must agree on this
// extraction exactly: a header-format fix applied to one but not the other
// silently drops tracking or guard coverage.
const PATCH_HEADER_RE = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm;
const PATCH_MOVE_RE = /^\*\*\* Move to: (.+)$/gm;

function collectTouchedFiles(data) {
  const toolInput = data.tool_input || {};
  const files = new Set();
  if (typeof toolInput.file_path === 'string') files.add(toolInput.file_path);
  if (typeof toolInput.path === 'string') files.add(toolInput.path);
  if (typeof toolInput.target_file === 'string') files.add(toolInput.target_file);
  if (typeof data.file_path === 'string') files.add(data.file_path);
  if (Array.isArray(toolInput.edits)) {
    for (const edit of toolInput.edits) {
      if (edit && typeof edit.file_path === 'string') files.add(edit.file_path);
    }
  }
  const patch = toolInput.command || toolInput.patch || toolInput.input || data.command || data.patch || '';
  if (typeof patch === 'string' && patch) {
    for (const match of patch.matchAll(PATCH_HEADER_RE)) files.add(match[1].trim());
    for (const match of patch.matchAll(PATCH_MOVE_RE)) files.add(match[1].trim());
  }
  return [...files];
}

function readPauseStore() {
  if (!fs.existsSync(PAUSED_SESSIONS_PATH)) return { exists: false, valid: true, value: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(PAUSED_SESSIONS_PATH, 'utf8'));
    if (!isRecord(parsed)) return { exists: true, valid: false, value: {} };
    return { exists: true, valid: true, value: parsed };
  } catch {
    return { exists: true, valid: false, value: {} };
  }
}

function readPausedSessions() {
  const store = readPauseStore();
  if (!store.valid) return {};
  return Object.fromEntries(Object.entries(store.value).filter(([id, pausedAt]) => (
    id !== PAUSE_METADATA_KEY
    && validLiveSessionId(id)
    && typeof pausedAt === 'number' && Number.isFinite(pausedAt)
  )));
}

function newPauseMetadata() {
  return {
    schemaVersion: PAUSE_SCHEMA_VERSION,
    generation: randomUUID(),
    revision: 0,
    oldestCoveredAt: 0,
    sessions: {},
  };
}

function validPauseEpoch(epoch) {
  return isRecord(epoch)
    && typeof epoch.token === 'string' && epoch.token.length > 0
    && Number.isFinite(epoch.pausedAt)
    && Number.isFinite(epoch.resumedAt)
    && epoch.resumedAt >= epoch.pausedAt
    && Number.isInteger(epoch.eligibleFromSecond)
    && epoch.eligibleFromSecond >= Math.ceil(epoch.resumedAt / 1_000)
    && Number.isInteger(epoch.revision) && epoch.revision >= 1;
}

function normalizePauseMetadata(value) {
  if (!isRecord(value)
    || value.schemaVersion !== PAUSE_SCHEMA_VERSION
    || typeof value.generation !== 'string' || !value.generation
    || !Number.isInteger(value.revision) || value.revision < 0
    || !Number.isFinite(value.oldestCoveredAt) || value.oldestCoveredAt < 0
    || !isRecord(value.sessions)) return null;

  const sessions = Object.create(null);
  for (const [sessionId, record] of Object.entries(value.sessions)) {
    if (!validLiveSessionId(sessionId) || !isRecord(record) || !Array.isArray(record.epochs)) return null;
    if (!record.epochs.every(validPauseEpoch)
      || record.epochs.some((epoch) => epoch.revision > value.revision)) return null;
    for (let index = 1; index < record.epochs.length; index++) {
      if (record.epochs[index - 1].resumedAt > record.epochs[index].pausedAt) return null;
    }
    let active = null;
    if (record.active != null) {
      if (!isRecord(record.active)
        || typeof record.active.token !== 'string' || !record.active.token
        || !Number.isFinite(record.active.pausedAt)
        || !Number.isInteger(record.active.revision) || record.active.revision < 1
        || record.active.revision > value.revision
        || (record.epochs.at(-1)?.resumedAt ?? 0) > record.active.pausedAt) return null;
      active = { ...record.active };
    }
    sessions[sessionId] = { epochs: record.epochs.map((epoch) => ({ ...epoch })), active };
  }
  return { ...value, sessions };
}

function pauseMetadataForWrite(store) {
  return normalizePauseMetadata(store[PAUSE_METADATA_KEY]) || newPauseMetadata();
}

function sessionPauseRecord(metadata, sessionId) {
  return metadata.sessions[sessionId] || { epochs: [], active: null };
}

function prunePauseEpochs(metadata, now) {
  let oldestCoveredAt = metadata.oldestCoveredAt;
  const sessions = Object.create(null);
  for (const [sessionId, record] of Object.entries(metadata.sessions)) {
    const sorted = record.epochs
      .filter(validPauseEpoch)
      .sort((left, right) => left.pausedAt - right.pausedAt || left.revision - right.revision);
    const retainedByAge = sorted.filter((epoch) => now - epoch.resumedAt <= PAUSE_EPOCH_RETENTION_MS);
    const retained = retainedByAge.slice(-MAX_PAUSE_EPOCHS_PER_SESSION);
    const removed = sorted.slice(0, sorted.length - retained.length);
    if (removed.length > 0) oldestCoveredAt = Math.max(oldestCoveredAt, removed.at(-1).resumedAt);
    if (retained.length > 0 || record.active) sessions[sessionId] = { epochs: retained, active: record.active };
  }
  metadata.sessions = sessions;
  metadata.oldestCoveredAt = oldestCoveredAt;
  return metadata;
}

function completedEpoch(pausedAt, resumedAt, revision, token = null) {
  return {
    token: token || randomUUID(),
    pausedAt,
    resumedAt,
    eligibleFromSecond: Math.ceil(resumedAt / 1_000),
    revision,
  };
}

// Reconciliation needs validity as well as the guard's boolean answer. A bad
// pause file must not bypass the destructive-command guard by looking paused,
// but it must make commit import fail closed until a fresh baseline is bound.
function readSessionPauseLifecycle(sessionId, now = Date.now()) {
  if (!validLiveSessionId(sessionId)) return { status: 'unknown', reason: 'invalid-session' };
  const store = readPauseStore();
  if (!store.valid) return { status: 'unknown', reason: 'malformed-store' };
  const rawMetadata = store.value[PAUSE_METADATA_KEY];
  const metadata = rawMetadata === undefined ? null : normalizePauseMetadata(rawMetadata);
  if (rawMetadata !== undefined && !metadata) return { status: 'unknown', reason: 'malformed-metadata' };

  const hasPauseKey = Object.hasOwn(store.value, sessionId);
  if (hasPauseKey && (typeof store.value[sessionId] !== 'number' || !Number.isFinite(store.value[sessionId]))) {
    return { status: 'unknown', reason: 'malformed-active-marker' };
  }
  const pausedAt = typeof store.value[sessionId] === 'number' && Number.isFinite(store.value[sessionId])
    ? store.value[sessionId]
    : null;
  if (!metadata) {
    const expired = pausedAt !== null && now - pausedAt >= PAUSE_EXPIRY_MS;
    return {
      status: 'known', generation: null, revision: 0, oldestCoveredAt: 0,
      active: pausedAt !== null && !expired ? { pausedAt, expiresAt: pausedAt + PAUSE_EXPIRY_MS } : null,
      epochs: expired ? [completedEpoch(pausedAt, pausedAt + PAUSE_EXPIRY_MS, 0, 'legacy-expiry')] : [],
    };
  }

  const record = metadata.sessions[sessionId] || { epochs: [], active: null };
  const epochs = record.epochs.map((epoch) => ({ ...epoch }));
  let active = null;
  if (pausedAt !== null) {
    if (!record.active || record.active.pausedAt !== pausedAt) {
      return { status: 'unknown', reason: 'active-boundary-mismatch' };
    }
    if (now - pausedAt >= PAUSE_EXPIRY_MS) {
      epochs.push(completedEpoch(pausedAt, pausedAt + PAUSE_EXPIRY_MS,
        Math.max(metadata.revision, record.active?.revision || 0), record.active?.token || 'legacy-expiry'));
    } else {
      active = { pausedAt, expiresAt: pausedAt + PAUSE_EXPIRY_MS };
    }
  } else if (record.active) {
    return { status: 'unknown', reason: 'missing-active-marker' };
  }
  return {
    status: 'known', generation: metadata.generation, revision: metadata.revision,
    oldestCoveredAt: metadata.oldestCoveredAt, active, epochs,
  };
}

function pauseStoreMatchesMetadata(storeValue, metadata) {
  if (!isRecord(storeValue) || !metadata) return false;
  for (const [key, value] of Object.entries(storeValue)) {
    if (key === PAUSE_METADATA_KEY) continue;
    if (!validLiveSessionId(key) || typeof value !== 'number' || !Number.isFinite(value)) return false;
    if (metadata.sessions[key]?.active?.pausedAt !== value) return false;
  }
  for (const [sessionId, record] of Object.entries(metadata.sessions)) {
    if (record.active != null) {
      if (!Object.hasOwn(storeValue, sessionId) || storeValue[sessionId] !== record.active.pausedAt) return false;
    }
  }
  return true;
}

// Coverage loss (malformed/erased lifecycle state after a cursor was bound)
// is repaired to a fresh generation. Reconciliation still skips the entire
// uncertain gap and installs a forward baseline before using this generation.
function repairPauseLifecycle(now = Date.now()) {
  try {
    const locked = withFileLock(`${PAUSED_SESSIONS_PATH}.lock`, () => {
      const read = readPauseStore();
      const existing = read.valid ? normalizePauseMetadata(read.value[PAUSE_METADATA_KEY]) : null;
      if (existing && pauseStoreMatchesMetadata(read.value, existing)) return existing;
      const all = {};
      const metadata = newPauseMetadata();
      if (read.valid) {
        for (const [sessionId, pausedAt] of Object.entries(read.value)) {
          if (sessionId === PAUSE_METADATA_KEY) continue;
          if (!validLiveSessionId(sessionId) || typeof pausedAt !== 'number' || !Number.isFinite(pausedAt)) continue;
          all[sessionId] = pausedAt;
          metadata.revision += 1;
          metadata.sessions[sessionId] = {
            epochs: [],
            active: { token: randomUUID(), pausedAt, revision: metadata.revision },
          };
        }
      }
      all[PAUSE_METADATA_KEY] = metadata;
      atomicWriteJson(PAUSED_SESSIONS_PATH, all);
      return metadata;
    }, PAUSE_TRANSITION_LOCK_TIMEOUT_MS);
    return locked.acquired ? locked.value : null;
  } catch {
    return null;
  }
}

function isSessionPaused(sessionId) {
  if (!validLiveSessionId(sessionId)) return false;
  const paused = readPausedSessions();
  const pausedAt = paused[sessionId];
  if (pausedAt === undefined) return false;
  if (Date.now() - pausedAt >= PAUSE_EXPIRY_MS) return false; // stale, treat as expired
  return true;
}

// Toggles a session's paused state. Also opportunistically drops expired
// entries so the file doesn't grow forever across every session ever opened.
function setSessionPaused(sessionId, paused, { now = Date.now(), lockTimeoutMs = PAUSE_TRANSITION_LOCK_TIMEOUT_MS } = {}) {
  if (!validLiveSessionId(sessionId)) return { ok: false, changed: false };
  try {
    const locked = withFileLock(`${PAUSED_SESSIONS_PATH}.lock`, () => {
      const read = readPauseStore();
      const all = read.valid ? { ...read.value } : {};
      const metadata = pauseMetadataForWrite(all);

      // Materialize expired active pauses before applying the requested
      // transition. Expiry is a real lifecycle end, not merely a guard read.
      for (const [id, startedAt] of Object.entries(all)) {
        if (!validLiveSessionId(id) || typeof startedAt !== 'number' || !Number.isFinite(startedAt)) {
          if (id !== PAUSE_METADATA_KEY) delete all[id];
          continue;
        }
        if (now - startedAt < PAUSE_EXPIRY_MS) continue;
        const record = sessionPauseRecord(metadata, id);
        metadata.revision += 1;
        record.epochs.push(completedEpoch(
          startedAt, startedAt + PAUSE_EXPIRY_MS, metadata.revision, record.active?.token,
        ));
        record.active = null;
        metadata.sessions[id] = record;
        delete all[id];
      }

      const existing = typeof all[sessionId] === 'number' ? all[sessionId] : null;
      const record = sessionPauseRecord(metadata, sessionId);
      let result;
      if (paused) {
        if (existing !== null) {
          if (!record.active) {
            metadata.revision += 1;
            record.active = { token: randomUUID(), pausedAt: existing, revision: metadata.revision };
          }
          result = { ok: true, changed: false, pausedAt: existing };
        } else {
          // A prior resume freezes its boundary at the next whole second; clamp
          // a same-second (or clock-skewed) re-pause to that floor so epochs
          // stay monotonic and normalizePauseMetadata never rejects the store.
          const floor = record.epochs.at(-1)?.resumedAt ?? 0;
          const pausedAt = Math.max(now, floor);
          metadata.revision += 1;
          record.active = { token: randomUUID(), pausedAt, revision: metadata.revision };
          all[sessionId] = pausedAt;
          result = { ok: true, changed: true, pausedAt };
        }
        metadata.sessions[sessionId] = record;
      } else if (existing !== null) {
        // Freeze the explicit end at the next whole second. The prompt does
        // not report success until that second begins, so every commit made
        // after the response satisfies the strict Git predicate.
        const explicitEnd = (Math.floor(now / 1_000) + 1) * 1_000;
        const resumedAt = Math.min(existing + PAUSE_EXPIRY_MS, Math.max(existing, explicitEnd));
        metadata.revision += 1;
        const epoch = completedEpoch(existing, resumedAt, metadata.revision, record.active?.token);
        record.epochs.push(epoch);
        record.active = null;
        metadata.sessions[sessionId] = record;
        delete all[sessionId];
        result = { ok: true, changed: true, resumedAt, eligibleFromSecond: epoch.eligibleFromSecond };
      } else {
        result = { ok: true, changed: false, eligibleFromSecond: null };
      }

      prunePauseEpochs(metadata, now);
      all[PAUSE_METADATA_KEY] = metadata;
      atomicWriteJson(PAUSED_SESSIONS_PATH, all);
      return result;
    }, lockTimeoutMs);
    return locked.acquired ? locked.value : { ok: false, changed: false };
  } catch {
    return { ok: false, changed: false };
  }
}

// The real git directory for `cwd`, via `git rev-parse --absolute-git-dir`.
// This is deliberately NOT `<toplevel>/.git`: in a linked worktree that path
// is a FILE (a `gitdir:` pointer), not a directory — so the old
// `path.join(repoRoot, '.git', 'dale')` produced a path *under a
// file*, every mkdir/write hit ENOTDIR, and (per the fail-silent contract)
// worktree tasks got zero state: no status/due-date cache, no dirty log, no
// drift nudge — confirmed live (a worktree task tracked as "no task on main"
// because the hook was reading the wrong tree's absent state). `--absolute-
// git-dir` returns the actual per-worktree git dir (`<main>/.git/worktrees/
// <name>`), a genuine directory, so state persists per-worktree with no
// cross-worktree bleed. For a normal checkout it returns `<toplevel>/.git`,
// byte-identical to the old location — so existing state is found in place,
// no migration.
const gitDir = (cwd) => gitDirectory(cwd);

// gitDir() above runs git with the AMBIENT environment, and git honors GIT_DIR
// over cwd — so a caller that promises repository-local GIT_* isolation cannot
// get it by passing a cwd alone (#79 P1-5: an ambient GIT_DIR=/decoy/.git made
// park-work record a taskRef read from the decoy repository's state.json,
// while every other field came from the real target). Such a caller passes its
// own already-sanitized git dir through `options.gitDir` instead. The override
// is honored STRICTLY: supplying it as null means "no git dir could be
// resolved safely", never "fall back to the ambient probe".
function resolveGitDir(cwd, options) {
  return Object.hasOwn(options, 'gitDir') ? options.gitDir : gitDir(cwd);
}

function stateDir(cwd, options = {}) {
  const gd = resolveGitDir(cwd, options);
  if (!gd) return null;
  return path.join(gd, 'dale');
}

function statePath(cwd, options = {}) {
  const dir = stateDir(cwd, options);
  return dir ? path.join(dir, 'state.json') : null;
}

function dirtyLogPath(cwd) {
  const dir = stateDir(cwd);
  return dir ? path.join(dir, 'dirty.log') : null;
}

function readState(cwd, options = {}) {
  const p = statePath(cwd, options);
  if (!p || !fs.existsSync(p)) return { path: p, data: {} };
  try {
    return { path: p, data: JSON.parse(fs.readFileSync(p, 'utf8')) };
  } catch {
    return { path: p, data: {} };
  }
}

// Durably atomic via the shared atomic-write leaf: fsynced temp file in the
// same directory, rename, fsynced directory. A crash mid-write leaves the
// real file at its previous contents, never truncated. 0600/0700, same as the
// global log — these files carry task refs and repo file paths, no reason to
// leave them at the default umask on a multi-user machine.
function writeStateUnlocked(p, data) {
  if (!p) return;
  atomicWriteJson(p, data);
}

// Merge state while holding the same lock used by dirty.log. The updater is
// given the freshest on-disk object, not a snapshot a caller may have read
// before another hook completed. `clearDirty` therefore cannot erase an edit
// appended concurrently with the baseline update.
function updateState(cwd, updater, { clearDirty = false } = {}) {
  const p = statePath(cwd);
  if (!p) return { path: null, data: {}, updated: false };
  const dirty = path.join(path.dirname(p), 'dirty.log');
  try {
    const result = withFileLock(path.join(path.dirname(p), 'mutation.lock'), () => {
      let current = {};
      try {
        if (fs.existsSync(p)) current = JSON.parse(fs.readFileSync(p, 'utf8')) || {};
      } catch { current = {}; }
      const next = updater(current);
      const data = next && typeof next === 'object' ? next : current;
      writeStateUnlocked(p, data);
      if (clearDirty && dirty) {
        let retained = '';
        if (typeof clearDirty === 'string' && fs.existsSync(dirty)) {
          retained = fs.readFileSync(dirty, 'utf8').split('\n').filter((line) => {
            if (!line) return false;
            try {
              const decoded = JSON.parse(line);
              // Preserve only rows positively tagged to another branch.
              return decoded && typeof decoded === 'object' && decoded.branch !== clearDirty;
            } catch {
              return false;
            }
          }).join('\n');
          if (retained) retained += '\n';
        }
        atomicWriteFile(dirty, retained, 0o600);
      }
      return { path: p, data, updated: true };
    });
    return result.acquired ? result.value : { path: p, data: readState(cwd).data, updated: false };
  } catch {
    return { path: p, data: readState(cwd).data, updated: false };
  }
}

function appendDirtyFile(cwd, filePath, branch = null) {
  appendDirtyFiles(cwd, [filePath], branch);
}

function appendDirtyFiles(cwd, filePaths, branch = null) {
  const p = dirtyLogPath(cwd);
  if (!p || !Array.isArray(filePaths) || filePaths.length === 0) return;
  try {
    withFileLock(path.join(path.dirname(p), 'mutation.lock'), () => {
      const lines = filePaths
        .filter((filePath) => typeof filePath === 'string' && filePath)
        .map((filePath) => JSON.stringify({ file: filePath, branch }))
        .join('\n');
      if (!lines) return;
      fs.appendFileSync(p, `${lines}\n`, { mode: 0o600 });
      try { fs.chmodSync(p, 0o600); } catch { /* best-effort */ }
    });
  } catch {
    // fail silent
  }
}

// A null branch is an intentional aggregate/debug query, not an active branch
// scope. Drift callers must first prove currentBranch() returned a name; this
// contract lets diagnostics retain the aggregate view without making detached
// HEAD look like one synthetic branch.
function readDirtyFiles(cwd, branch = null) {
  const p = dirtyLogPath(cwd);
  if (!p || !fs.existsSync(p)) return [];
  try {
    const files = [];
    for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
      if (!line) continue;
      try {
        const decoded = JSON.parse(line);
        // Branch-tagged JSONL rows are the only dirty-log form; anything
        // else is skipped rather than guessed at.
        if (decoded && typeof decoded.file === 'string' && (!branch || decoded.branch === branch)) files.push(decoded.file);
      } catch {
        // Not a JSON row: ignore.
      }
    }
    const policy = createExclusionPolicy(loadProjectConfig(cwd), { root: cwd });
    return [...new Set(files)].filter((file) => !policy.folder(file));
  } catch {
    return [];
  }
}

// Due date is cached in state.json (taskDueDateByBranch[branch], epoch ms)
// whenever the skill actually fetches the task — hooks never call a provider
// themselves, so this can only ever be as fresh as the last real fetch.
// Read-only helper; the write side is the agent editing state.json directly,
// the same way it already does for taskRefByBranch.
function getCachedDueDate(cwd, branch, cachedState = null) {
  const data = cachedState || readState(cwd).data;
  if (!branch || !data.taskDueDateByBranch) return null;
  const v = data.taskDueDateByBranch[branch];
  return typeof v === 'number' ? v : null;
}

// Cached at the same time as taskDueDateByBranch (see SKILL.md's "Resolving
// the active task" and start-task). Rich workflow statuses are currently a
// ClickUp-only capability; binary providers use taskStateByBranch instead.
function getCachedStatus(cwd, branch, cachedState = null) {
  const data = cachedState || readState(cwd).data;
  if (!branch || !data.taskStatusByBranch) return null;
  const v = data.taskStatusByBranch[branch];
  return typeof v === 'string' ? v : null;
}

function getCachedTaskState(cwd, branch, cachedState = null) {
  const data = cachedState || readState(cwd).data;
  if (!branch || !data.taskStateByBranch) return null;
  const value = data.taskStateByBranch[branch];
  return value === 'open' || value === 'done' ? value : null;
}

// Debounce ledger for guard-primary-writes.js's WARN (never the block — a
// block is not debounced). Keyed by session+repo so it's "once per repo per
// session," then re-warns after `reeditCount` more edits or `rewarnMs`,
// whichever comes first. Same global-file + atomic-write + 24h-expiry pattern
// as paused-sessions. Side-effecting: records the decision as it makes it, so
// each warn-eligible edit calls this exactly once. A false key (no session or
// repo to debounce against) returns true — better a visible extra warn than a
// silently-swallowed one.
const PRIMARY_WRITE_WARN_PATH = process.env.DALE_WRITE_WARNS
  || path.join(os.homedir(), '.dale', 'primary-write-warns.json');
const WRITE_WARN_EXPIRY_MS = 24 * 60 * 60 * 1000;

function primaryWriteShouldWarn(sessionId, repo, { reeditCount, rewarnMs, now }) {
  if (!sessionId || !repo) return true;
  try {
    const result = withFileLock(`${PRIMARY_WRITE_WARN_PATH}.lock`, () => {
      let all = {};
      try {
        if (fs.existsSync(PRIMARY_WRITE_WARN_PATH)) all = JSON.parse(fs.readFileSync(PRIMARY_WRITE_WARN_PATH, 'utf8')) || {};
      } catch { all = {}; }
      for (const [k, v] of Object.entries(all)) {
        if (!v || typeof v.ts !== 'number' || now - v.ts > WRITE_WARN_EXPIRY_MS) delete all[k];
      }
      const key = `${sessionId}\n${repo}`;
      const e = all[key];
      let warn;
      if (!e) {
        warn = true;
        all[key] = { ts: now, n: 0 };
      } else {
        const n = (e.n || 0) + 1;
        if (n >= reeditCount || now - (e.ts || 0) >= rewarnMs) {
          warn = true;
          all[key] = { ts: now, n: 0 };
        } else {
          warn = false;
          all[key] = { ts: e.ts || now, n };
        }
      }
      atomicWriteJson(PRIMARY_WRITE_WARN_PATH, all);
      return warn;
    });
    return result.acquired ? result.value : true;
  } catch {
    return true; // a lost warn ledger should cost one extra warning, not silence it
  }
}

module.exports = {
  nearestExistingDirectory, currentHead, currentBranch, defaultBranchNames, countUncommitted, resolveCwd, resolveSessionId, resolveToolArg, collectTouchedFiles, gitDir, stateDir, statePath, readState, updateState,
  appendDirtyFiles, readDirtyFiles, getCachedDueDate, getCachedStatus, getCachedTaskState,
  isSessionPaused, setSessionPaused, readSessionPauseLifecycle, repairPauseLifecycle, validLiveSessionId,
  PENDING_NUDGE_COOLDOWN_MS, withoutLegacyPendingNudge,
  primaryWriteShouldWarn,
  // Test-only: appendDirtyFile is the single-path spelling of appendDirtyFiles,
  // kept exported so the dirty-log tests can build a branch-tagged log one row
  // at a time. No production caller — do not "clean it up" as dead.
  appendDirtyFile,
};
