'use strict';

// The machine-wide activity ledger (B-112). Storage layout, locking,
// pending-file fallback/compaction, dedupe, appenders, and the bounded
// read/index/lookup API all live here — hooks/state.js keeps only per-repo
// hook state. CommonJS, like activity-events.js and directory-lock.js, so
// the fail-silent hooks can require it and the ESM reporting CLIs can import
// its named exports directly; before this module existed they imported the
// ledger from hooks/state.js, a layering inversion relative to
// docs/ARCHITECTURE.md.
//
// Global, cross-repo, cross-tool — deliberately outside any git repo. Every
// hook-tracked edit, from every tool that has hooks wired, lands in a
// UTC-dated shard here regardless of which repo/branch it's in. Shards are
// the primary ledger and are retained indefinitely. Readers bound their own
// query windows instead of relying on destructive storage cleanup.
//
// The directory is created 0700 and shards 0600 (see appendGlobalActivity):
// they list absolute paths and branch names across every project on the
// machine, tagged by which AI tool touched them — anything else running as
// the same user shouldn't be able to read that for free.

const fs = require('fs');
const { createExclusionFilter } = require('./exclusions.js');
const os = require('os');
const path = require('path');
const { withFileLock } = require('./directory-lock.js');
const { atomicWriteJson } = require('./atomic-write.js');
const { PAUSE_EPOCH_RETENTION_MS } = require('./hook-limits.js');
const { collapseCrossCheckoutCommits, normalizeActivityEntry } = require('./activity-events.js');
const { createGithubShorthandWidening } = require('./github-shorthand.js');
const {
  branchMatchesTaskRef, branchTokenCandidates, branchTokenForTaskRef, githubTaskParts, taskRefsMatch,
  tryCanonicalTaskRef,
} = require('./task-refs.js');

const GLOBAL_ACTIVITY_DIR = process.env.DALE_ACTIVITY_DIR
  || path.join(os.homedir(), '.dale', 'activity');
const GLOBAL_ACTIVITY_DEFAULT_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;
const GLOBAL_ACTIVITY_SESSION_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const GLOBAL_ACTIVITY_DEDUPE_TAIL_BYTES = 256 * 1024;
const GLOBAL_ACTIVITY_WRITE_LOCK = path.join(GLOBAL_ACTIVITY_DIR, '.write.lock');
const GLOBAL_ACTIVITY_PENDING_DIR = path.join(GLOBAL_ACTIVITY_DIR, '.pending');
const SESSION_REPOS_PATH = process.env.DALE_SESSION_REPOS
  || path.join(GLOBAL_ACTIVITY_DIR, '.session-repos.json');
const MAX_REGISTRY_SESSIONS = 64;
const MAX_SESSION_REPOS = 128;
const ACTIVITY_SHARD_PATTERN = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const PENDING_ACTIVITY_PATTERN = /^(\d{4}-\d{2}-\d{2})-[a-z0-9-]+\.json$/;

function activityShardDate(ts) {
  const date = new Date(ts);
  if (!Number.isFinite(date.getTime())) throw new Error('Activity timestamp is invalid');
  return date.toISOString().slice(0, 10);
}

function activityShardPath(ts) {
  return path.join(GLOBAL_ACTIVITY_DIR, `${activityShardDate(ts)}.jsonl`);
}

function listActivityShardPaths({ sinceTs = Number.NEGATIVE_INFINITY, beforeTs = Number.POSITIVE_INFINITY, newestFirst = false } = {}) {
  if (!fs.existsSync(GLOBAL_ACTIVITY_DIR) || beforeTs <= sinceTs) return [];
  const firstDate = Number.isFinite(sinceTs) ? activityShardDate(sinceTs) : null;
  const lastDate = Number.isFinite(beforeTs) ? activityShardDate(beforeTs - 1) : null;
  try {
    const files = fs.readdirSync(GLOBAL_ACTIVITY_DIR, { withFileTypes: true })
      .filter((entry) => entry.isFile() && ACTIVITY_SHARD_PATTERN.test(entry.name))
      .filter((entry) => {
        const date = entry.name.slice(0, 10);
        return (!firstDate || date >= firstDate) && (!lastDate || date <= lastDate);
      })
      .map((entry) => path.join(GLOBAL_ACTIVITY_DIR, entry.name))
      .sort();
    return newestFirst ? files.reverse() : files;
  } catch {
    return [];
  }
}

function listPendingActivityPaths({
  sinceTs = Number.NEGATIVE_INFINITY,
  beforeTs = Number.POSITIVE_INFINITY,
} = {}) {
  if (beforeTs <= sinceTs) return [];
  const firstDate = Number.isFinite(sinceTs) ? activityShardDate(sinceTs) : null;
  const lastDate = Number.isFinite(beforeTs) ? activityShardDate(beforeTs - 1) : null;
  try {
    return fs.readdirSync(GLOBAL_ACTIVITY_PENDING_DIR, { withFileTypes: true })
      .filter((entry) => {
        if (!entry.isFile()) return false;
        const match = entry.name.match(PENDING_ACTIVITY_PATTERN);
        if (!match) return false;
        const date = match[1];
        return (!firstDate || date >= firstDate) && (!lastDate || date <= lastDate);
      })
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b))
      .map((name) => path.join(GLOBAL_ACTIVITY_PENDING_DIR, name));
  } catch {
    return [];
  }
}

function parseActivityFile(activityPath) {
  let raw;
  try {
    raw = fs.readFileSync(activityPath, 'utf8');
  } catch {
    return [];
  }
  const entries = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      entries.push(normalizeActivityEntry(JSON.parse(line)));
    } catch {
      // Keep valid entries readable. Shards are append-only, so an unknown or
      // invalid line is never rewritten away by an older reader.
    }
  }
  return entries;
}

function readActivityEvents({
  sinceTs = Date.now() - GLOBAL_ACTIVITY_DEFAULT_LOOKBACK_MS,
  beforeTs = Date.now() + 1,
  newestFirst = false,
  limit = Number.POSITIVE_INFINITY,
} = {}) {
  const candidates = [];
  const collect = (activityPath, fromPending) => {
    for (const event of parseActivityFile(activityPath)) {
      if (event.ts >= sinceTs && event.ts < beforeTs) {
        candidates.push({ event, fromPending });
      }
    }
  };
  // Pending files are read before primary shards. A writer can move a
  // pending event into its shard while this function is running; this order
  // guarantees the reader sees it from either source. On exact timestamp ties,
  // pending rows still win over older shard rows (matching post-compaction
  // tail order) without risking missed events during concurrent compaction.
  for (const pendingPath of listPendingActivityPaths({ sinceTs, beforeTs })) collect(pendingPath, true);
  for (const shardPath of listActivityShardPaths({ sinceTs, beforeTs })) collect(shardPath, false);
  const entriesById = new Map();
  for (const item of candidates) {
    const { event, fromPending } = item;
    const existingItem = entriesById.get(event.id);
    const existing = existingItem?.event;
    const observedAt = Number.isFinite(event.evidence?.verifiedAt) ? event.evidence.verifiedAt : event.ts;
    const existingObservedAt = Number.isFinite(existing?.evidence?.verifiedAt)
      ? existing.evidence.verifiedAt
      : existing?.ts;
    if (!existing
      || observedAt > existingObservedAt
      || (observedAt === existingObservedAt && event.ts > existing.ts)
      || (observedAt === existingObservedAt && event.ts === existing.ts
        && (!existingItem.fromPending || fromPending))) {
      entriesById.set(event.id, item);
    }
  }
  const exclusions = createExclusionFilter();
  const entries = [...entriesById.values()]
    .map((item) => item.event)
    .filter((event) => !exclusions.record(event))
    .sort((a, b) => newestFirst
      ? b.ts - a.ts || b.id.localeCompare(a.id)
      : a.ts - b.ts || a.id.localeCompare(b.id));
  return Number.isFinite(limit)
    ? entries.slice(0, Math.max(0, Math.trunc(limit)))
    : entries;
}

function readShardTailSerializedSet(activityPath) {
  const serialized = new Set();
  if (!fs.existsSync(activityPath)) return serialized;
  let descriptor = null;
  try {
    const size = fs.statSync(activityPath).size;
    const length = Math.min(size, GLOBAL_ACTIVITY_DEDUPE_TAIL_BYTES);
    if (length === 0) return serialized;
    const start = size - length;
    const buffer = Buffer.allocUnsafe(length);
    descriptor = fs.openSync(activityPath, 'r');
    const bytesRead = fs.readSync(descriptor, buffer, 0, length, start);
    let raw = buffer.subarray(0, bytesRead).toString('utf8');
    if (start > 0) {
      const firstCompleteLine = raw.indexOf('\n');
      raw = firstCompleteLine === -1 ? '' : raw.slice(firstCompleteLine + 1);
    }
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        serialized.add(JSON.stringify(normalizeActivityEntry(JSON.parse(line))));
      } catch {
        // Invalid evidence never suppresses a valid append.
      }
    }
    return serialized;
  } catch {
    return serialized;
  } finally {
    if (descriptor !== null) {
      try { fs.closeSync(descriptor); } catch { /* best effort */ }
    }
  }
}

// Appenders suppress only an equivalent observation, not every snapshot that
// shares a stable remote-event ID. Corrected attribution and newly verified
// evidence must remain appendable. Remote snapshots can move to another shard,
// so those low-volume kinds inspect recent shard tails without making edit-hook
// writes scan full files.
function activityFileTailHasEquivalentEvent(activityPath, event, {
  sinceTs = Number.NEGATIVE_INFINITY,
  beforeTs = Number.POSITIVE_INFINITY,
} = {}) {
  if (!fs.existsSync(activityPath)) return false;
  const serialized = JSON.stringify(event);
  let descriptor = null;
  try {
    const size = fs.statSync(activityPath).size;
    const length = Math.min(size, GLOBAL_ACTIVITY_DEDUPE_TAIL_BYTES);
    if (length === 0) return false;
    const start = size - length;
    const buffer = Buffer.allocUnsafe(length);
    descriptor = fs.openSync(activityPath, 'r');
    const bytesRead = fs.readSync(descriptor, buffer, 0, length, start);
    let raw = buffer.subarray(0, bytesRead).toString('utf8');
    if (start > 0) {
      const firstCompleteLine = raw.indexOf('\n');
      raw = firstCompleteLine === -1 ? '' : raw.slice(firstCompleteLine + 1);
    }
    const lines = raw.split('\n');
    for (let index = lines.length - 1; index >= 0; index--) {
      if (!lines[index].trim()) continue;
      try {
        const candidate = normalizeActivityEntry(JSON.parse(lines[index]));
        if (candidate.id === event.id
          && candidate.ts >= sinceTs
          && candidate.ts < beforeTs
          && JSON.stringify(candidate) === serialized) return true;
      } catch {
        // Invalid evidence never suppresses a valid append.
      }
    }
    return false;
  } catch {
    return false;
  } finally {
    if (descriptor !== null) {
      try { fs.closeSync(descriptor); } catch { /* best effort */ }
    }
  }
}

function recentActivityHasEquivalentEvent(event) {
  const target = activityShardPath(event.ts);
  const sinceTs = event.ts - GLOBAL_ACTIVITY_DEFAULT_LOOKBACK_MS;
  const beforeTs = event.ts + 24 * 60 * 60 * 1000;
  if (activityFileTailHasEquivalentEvent(target, event)) return true;
  if (!/^(pr-|review-|ci-)/.test(event.kind)) return false;
  return listActivityShardPaths({ sinceTs, beforeTs, newestFirst: true })
    .some((shardPath) => shardPath !== target && activityFileTailHasEquivalentEvent(
      shardPath,
      event,
      { sinceTs, beforeTs },
    ));
}

function pendingFileHasFutureSchemaRows(pendingPath) {
  let raw;
  try {
    raw = fs.readFileSync(pendingPath, 'utf8');
  } catch {
    return true; // unreadable now may be readable later; never delete blind
  }
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === 'object' && typeof row.schemaVersion === 'number'
        && row.schemaVersion > 1) return true;
    } catch {
      // Unparseable bytes are definitively dead (an interrupted persist).
    }
  }
  return false;
}

function flushPendingActivityForShard(shardPath) {
  const expectedDate = path.basename(shardPath, '.jsonl');
  for (const pendingPath of listPendingActivityPaths()) {
    if (!path.basename(pendingPath).startsWith(`${expectedDate}-`)) continue;
    const events = parseActivityFile(pendingPath)
      .filter((event) => activityShardPath(event.ts) === shardPath);
    try {
      if (events.length === 0) {
        // Nothing valid for this shard. Delete ONLY definitively dead
        // content: unparseable bytes (an interrupted persist) or rows of the
        // removed formats. A parseable row with a NEWER schemaVersion is a
        // future writer's evidence — preserve it for the reader that
        // understands it, exactly as shard reads preserve unknown lines.
        if (!pendingFileHasFutureSchemaRows(pendingPath)) fs.unlinkSync(pendingPath);
        continue;
      }
      for (const event of events) fs.appendFileSync(shardPath, `${JSON.stringify(event)}\n`, { mode: 0o600 });
      fs.unlinkSync(pendingPath);
    } catch {
      // Keep the pending file for a later writer/read. A duplicate caused by
      // an interrupted flush is harmless because readers deduplicate by ID.
    }
  }
}

// B-101: pending files created on a contended day were only ever flushed by
// a NEW writer targeting the same UTC shard — and no writer targets
// yesterday again, so they persisted (and were re-parsed by every read)
// indefinitely. Every append now compacts stragglers first: each historical
// date's shard lock is taken BEFORE its valid pending events move, files
// whose events all belong elsewhere or parse to nothing are deleted
// deliberately, and an interruption can at worst duplicate an event
// (readers dedupe by ID) — never lose one. No TTL: shards and pending
// evidence are retained until compacted, indefinitely if need be.
function compactPendingActivity(excludeShardPaths = new Set()) {
  const shards = new Set();
  for (const pendingPath of listPendingActivityPaths()) {
    const match = path.basename(pendingPath).match(PENDING_ACTIVITY_PATTERN);
    if (!match) continue;
    const shardPath = path.join(GLOBAL_ACTIVITY_DIR, `${match[1]}.jsonl`);
    // The appender's own target shards are excluded: they flush under the
    // append's shard lock anyway, and compacting them here would make a
    // CONTENDED current-day write wait out the lock twice — blowing the
    // host hook budget the pending-file fallback exists to protect.
    if (excludeShardPaths.has(shardPath)) continue;
    shards.add(shardPath);
  }
  // One overall budget for the whole sweep: compaction is opportunistic
  // cleanup running inside hook invocations, and many stranded dates must
  // never starve the append that triggered it. (If a pending file can be
  // read but never unlinked, its events re-append on later sweeps — readers
  // dedupe by ID, so reports stay correct while the shard grows; that
  // pathological-permissions case is accepted rather than guessed at.)
  const sweepDeadline = Date.now() + 1_000;
  for (const shardPath of shards) {
    if (Date.now() >= sweepDeadline) break;
    try {
      // A short lock timeout on purpose: losing the race means another
      // process is compacting this date right now — yield immediately
      // instead of spending a hook's whole budget queueing behind it.
      withFileLock(`${shardPath}.lock`, () => flushPendingActivityForShard(shardPath), 250);
    } catch {
      // A contended or failed flush leaves the pending files for the next
      // writer; evidence stays readable either way.
    }
  }
}

function persistPendingActivity(event) {
  try {
    fs.mkdirSync(GLOBAL_ACTIVITY_PENDING_DIR, { recursive: true, mode: 0o700 });
    const date = activityShardDate(event.ts);
    const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const file = path.join(GLOBAL_ACTIVITY_PENDING_DIR, `${date}-${suffix}.json`);
    // Atomic on purpose: the temp name does not match PENDING_ACTIVITY
    // PATTERN, so a concurrently running flusher can never observe a
    // half-written pending file — every matched file is complete by
    // construction, which is what makes the compactor's zero-valid
    // deletion safe against this writer.
    const temporary = `${file}.tmp-${suffix}`;
    fs.writeFileSync(temporary, JSON.stringify(event), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
    try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
    return true;
  } catch {
    return false;
  }
}

// Distinct checkout roots retained for this session, with recent global
// activity as the legacy discovery fallback. The registry keeps commit
// reconciliation complete across a pause even after the ledger's 24-hour
// session lookup expires; recent activity separately controls whether a
// secondary checkout participates in drift evaluation.
function validRegistrySessionId(sessionId) {
  return typeof sessionId === 'string' && sessionId.length >= 1 && sessionId.length <= 500
    && sessionId === sessionId.trim() && !sessionId.includes('\0')
    && !['__dale_pause_epochs__', '__proto__', 'prototype', 'constructor'].includes(sessionId);
}

function validRegistryRepo(repo) {
  return typeof repo === 'string' && repo.length >= 1 && repo.length <= 8_192 && !repo.includes('\0');
}

function readRepoRegistry() {
  try {
    const parsed = JSON.parse(fs.readFileSync(SESSION_REPOS_PATH, 'utf8'));
    return parsed?.version === 1 && parsed.sessions && typeof parsed.sessions === 'object'
      && !Array.isArray(parsed.sessions) ? parsed : { version: 1, sessions: {} };
  } catch {
    return { version: 1, sessions: {} };
  }
}

function pruneRepoRegistry(registry, now) {
  const sessions = Object.entries(registry.sessions || {}).flatMap(([sessionId, record]) => {
    if (!validRegistrySessionId(sessionId) || !record || typeof record !== 'object' || Array.isArray(record)) return [];
    const repos = Object.entries(record.repos || {}).flatMap(([repo, member]) => {
      if (!validRegistryRepo(repo) || !member || typeof member !== 'object'
        || !Number.isFinite(member.lastSeenAt) || now - member.lastSeenAt > PAUSE_EPOCH_RETENTION_MS) return [];
      return [[repo, member]];
    }).sort(([, left], [, right]) => right.lastSeenAt - left.lastSeenAt).slice(0, MAX_SESSION_REPOS);
    if (repos.length === 0) return [];
    return [[sessionId, {
      repos: Object.fromEntries(repos),
      lastSeenAt: Math.max(...repos.map(([, member]) => member.lastSeenAt)),
    }]];
  }).sort(([, left], [, right]) => right.lastSeenAt - left.lastSeenAt).slice(0, MAX_REGISTRY_SESSIONS);
  return { version: 1, sessions: Object.fromEntries(sessions) };
}

function updateSessionRepo(sessionId, repo, now, { reconciled = false, attempted = false } = {}) {
  if (!validRegistrySessionId(sessionId) || !validRegistryRepo(repo) || !Number.isFinite(now)) return false;
  try {
    const locked = withFileLock(`${SESSION_REPOS_PATH}.lock`, () => {
      const registry = pruneRepoRegistry(readRepoRegistry(), now);
      const session = registry.sessions[sessionId] || { repos: {}, lastSeenAt: now };
      const existing = session.repos[repo];
      session.repos[repo] = {
        firstSeenAt: Number.isFinite(existing?.firstSeenAt) ? existing.firstSeenAt : now,
        lastSeenAt: now,
        lastReconciledAt: reconciled ? now : (Number.isFinite(existing?.lastReconciledAt) ? existing.lastReconciledAt : 0),
        lastAttemptedAt: reconciled || attempted
          ? now
          : (Number.isFinite(existing?.lastAttemptedAt) ? existing.lastAttemptedAt : 0),
      };
      session.lastSeenAt = now;
      registry.sessions[sessionId] = session;
      atomicWriteJson(SESSION_REPOS_PATH, registry);
      return true;
    }, 250);
    return locked.acquired && locked.value === true;
  } catch {
    return false;
  }
}

function registerSessionRepo(sessionId, repo, now = Date.now()) {
  if (createExclusionFilter().record({ repo })) return false;
  return updateSessionRepo(sessionId, repo, now);
}

function markSessionRepoReconciled(sessionId, repo, now = Date.now()) {
  return updateSessionRepo(sessionId, repo, now, { reconciled: true });
}

function markSessionRepoAttempted(sessionId, repo, now = Date.now()) {
  return updateSessionRepo(sessionId, repo, now, { attempted: true });
}

function readSessionRepoDetails(sessionId, {
  sinceTs = Date.now() - GLOBAL_ACTIVITY_SESSION_LOOKBACK_MS,
  beforeTs = Date.now() + 1,
} = {}) {
  if (!validRegistrySessionId(sessionId)) return { repos: [], recentRepos: new Set() };
  const repos = new Set();
  const recentRepos = new Set();
  const registry = pruneRepoRegistry(readRepoRegistry(), beforeTs - 1);
  const retained = Object.entries(registry.sessions[sessionId]?.repos || {})
    .sort(([, left], [, right]) => (left.lastAttemptedAt || 0) - (right.lastAttemptedAt || 0)
      || left.firstSeenAt - right.firstSeenAt);
  for (const [repo] of retained) repos.add(repo);
  for (const event of readActivityEvents({ sinceTs, beforeTs })) {
    if (event.sessionId === sessionId && typeof event.repo === 'string') {
      repos.add(event.repo);
      recentRepos.add(event.repo);
    }
  }
  const exclusions = createExclusionFilter();
  return { repos: [...repos].filter((repo) => !exclusions.record({ repo })), recentRepos: new Set([...recentRepos].filter((repo) => !exclusions.record({ repo }))) };
}

function readSessionRepos(sessionId, options = {}) {
  return readSessionRepoDetails(sessionId, options).repos;
}

// Local (repo, branch) pairs whose activity entry carries this canonical task
// reference, or whose legacy branch name contains its provider-prefixed token —
// across the bounded activity query window, any session and any tool, not just
// this one (unlike readSessionRepos above). Backs `review-queue`'s "where does
// this work actually live locally" lookup: branch names already carry the task
// ref by convention (see start-task's <type>/<id>-<slug>), so this reuses data
// track-edit.js already recorded rather than scanning the filesystem fresh.
// Most-recently-touched match first; callers may supply an older sinceTs.
function findLocalReposForTaskRef(taskRef, {
  beforeTs = Number.POSITIVE_INFINITY,
  sinceTs = null,
  events = null,
} = {}) {
  const exclusions = createExclusionFilter();
  if (exclusions.task(taskRef)) return [];
  const taskToken = branchTokenForTaskRef(taskRef);
  if (!taskToken) return [];
  const endExclusive = Number.isFinite(beforeTs) ? beforeTs : Number.POSITIVE_INFINITY;
  const effectiveEnd = Number.isFinite(endExclusive) ? endExclusive : Date.now();
  const readBeforeTs = Number.isFinite(endExclusive) ? endExclusive : effectiveEnd + 1;
  const startInclusive = Number.isFinite(sinceTs)
    ? sinceTs
    : effectiveEnd - GLOBAL_ACTIVITY_DEFAULT_LOOKBACK_MS;
  // Boundary-aware, not a bare substring match: a plain .includes() would
  // false-match a task token that happens to appear as a fragment inside a
  // longer alnum run in an unrelated branch name. Branch names always carry
  // the ID as its own segment (the <type>/<id>-<slug> convention), bounded by
  // "/", "-", or the string edges — require that here too.
  // Preserve distinct tool/session observations for the same checkout. The
  // cockpit can then show parallel Codex/Claude/Cursor work instead of
  // silently replacing all but the newest session.
  const seen = new Map(); // checkout + tool/session -> latest full entry
  const widening = createGithubShorthandWidening(taskRef);
  try {
    const source = Array.isArray(events)
      ? events
      : readActivityEvents({ sinceTs: startInclusive, beforeTs: readBeforeTs, newestFirst: true });
    for (const e of source) {
        if (exclusions.record(e)) continue;
        if (typeof e.repo !== 'string' || typeof e.branch !== 'string') continue;
        const ts = typeof e.ts === 'number' ? e.ts : 0;
        if (ts < startInclusive || ts >= endExclusive) continue;
        const loggedTaskRef = tryCanonicalTaskRef(e.taskRef);
        if (e.taskRef != null && !loggedTaskRef) continue;
        if (loggedTaskRef) {
          if (!taskRefsMatch(loggedTaskRef, taskRef) && !widening.acceptsShorthandRef(loggedTaskRef, [e.repo])) continue;
        } else {
          if (!branchMatchesTaskRef(e.branch, taskRef)) continue;
          // A gh-42 branch contains no repository identity. When the
          // requested ref is owner/repo#42, accept it only if that local
          // checkout's configured repository or GitHub origin agrees.
          if (!widening.acceptsBranchMatch([e.repo])) continue;
        }
        const key = JSON.stringify([e.repo, e.branch, e.tool || null, e.sessionId || null]);
        const prev = seen.get(key);
        // Keep the whole latest entry, not just its timestamp — tool and
        // sessionId are what let `work-status` tell you not just where this
        // work lives, but which tool/session to resume it in (e.g. Claude
        // Code's `--resume <sessionId>` or `--from-pr <number>`).
        if (!prev || ts > prev.ts) seen.set(key, {
          repo: e.repo,
          worktree: typeof e.worktree === 'string' ? e.worktree : e.repo,
          branch: e.branch,
          tool: e.tool || null,
          sessionId: e.sessionId || null,
          ts,
        });
    }
  } catch {
    return [];
  }
  return [...seen.values()].sort((a, b) => b.ts - a.ts);
}

// A work-status invocation asks related questions of the same bounded ledger:
// every task, task refs discovered in PRs, and recent untracked work. Parse
// and validate those files once, then reuse the immutable event array for all
// in-memory lookups. The per-reference cache also avoids duplicate work when
// a task is named by both PR text and a closing issue.
function createActivityIndex({
  sinceTs = Date.now() - GLOBAL_ACTIVITY_DEFAULT_LOOKBACK_MS,
  beforeTs = Date.now() + 1,
  events: suppliedEvents = null,
} = {}) {
  // This index is a REPORT reader (work-status/today build their local
  // evidence from it), so one commit counts once even when the hook and a
  // later `activity sync` recorded it under two checkout paths. The raw
  // ledger read above it stays untouched for `activity` and sync.
  const exclusions = createExclusionFilter();
  const events = collapseCrossCheckoutCommits((suppliedEvents || readActivityEvents({ sinceTs, beforeTs, newestFirst: true })).filter((event) => !exclusions.record(event)));
  const locationsByTaskRef = new Map();
  const eventsByRepoBranch = new Map();
  const branchKeysByToken = new Map();
  const directEventsByRef = new Map();
  const directGithubEventsByNumber = new Map();
  const add = (index, key, value) => {
    if (!index.has(key)) index.set(key, new Set());
    index.get(key).add(value);
  };
  for (const event of events) {
    if (typeof event.repo !== 'string' || typeof event.branch !== 'string') continue;
    const branchKey = JSON.stringify([event.repo, event.branch]);
    if (!eventsByRepoBranch.has(branchKey)) eventsByRepoBranch.set(branchKey, []);
    eventsByRepoBranch.get(branchKey).push(event);

    const direct = tryCanonicalTaskRef(event.taskRef);
    if (direct) {
      add(directEventsByRef, `${direct.provider}\n${direct.key}`, event);
      const github = githubTaskParts(direct);
      if (github) add(directGithubEventsByNumber, github.number, event);
      continue;
    }
    if (event.taskRef != null) continue;

    for (const token of branchTokenCandidates(event.branch)) add(branchKeysByToken, token, branchKey);
  }
  return {
    events,
    findLocalReposForTaskRef(taskRef) {
      const canonical = tryCanonicalTaskRef(taskRef);
      if (!canonical) return [];
      const key = `${canonical.provider}\n${canonical.key}`;
      if (!locationsByTaskRef.has(key)) {
        const candidates = new Set(directEventsByRef.get(key) || []);
        const github = githubTaskParts(canonical);
        if (github) {
          for (const event of directGithubEventsByNumber.get(github.number) || []) candidates.add(event);
        }
        const branchKeys = new Set(branchKeysByToken.get(branchTokenForTaskRef(canonical)?.toLowerCase()) || []);
        for (const branchKey of branchKeys) {
          for (const event of eventsByRepoBranch.get(branchKey) || []) {
            if (event.taskRef == null) candidates.add(event);
          }
        }
        locationsByTaskRef.set(key, findLocalReposForTaskRef(canonical, {
          sinceTs,
          beforeTs,
          events: [...candidates],
        }));
      }
      return locationsByTaskRef.get(key);
    },
  };
}

function appendGlobalActivity(entry) {
  try {
    const event = normalizeActivityEntry(entry);
    if (createExclusionFilter().record(event)) return { event: null, appended: false, excluded: true };
    const shardPath = activityShardPath(event.ts);
    const dir = GLOBAL_ACTIVITY_DIR;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    compactPendingActivity(new Set([shardPath]));
    // Stable remote-event IDs can be observed on different UTC days, so only
    // those low-volume kinds need the machine-wide lock. File edits dedupe in
    // their own shard and must not contend with unrelated repositories.
    const remoteKind = /^(pr-|review-|ci-)/.test(event.kind);
    const shardLockPath = `${shardPath}.lock`;
    const appendInShard = () => {
      flushPendingActivityForShard(shardPath);
      if (recentActivityHasEquivalentEvent(event)) {
        return { event, appended: false };
      }
      fs.appendFileSync(shardPath, `${JSON.stringify(event)}\n`, { mode: 0o600 });
      // appendFileSync's mode option only takes effect when the file is newly
      // created — chmod explicitly too, so a pre-existing shard with looser
      // permissions gets corrected going forward.
      try { fs.chmodSync(shardPath, 0o600); } catch { /* best-effort */ }
      try { fs.chmodSync(dir, 0o700); } catch { /* best-effort */ }
      return { event, appended: true };
    };
    // Every physical shard mutation takes its shard lock. Remote events also
    // retain a ledger-wide outer lock because their stable IDs can be observed
    // on different dates; that lock alone cannot serialize a same-date local
    // file-edit append or pending-file flush.
    const result = remoteKind
      ? withFileLock(GLOBAL_ACTIVITY_WRITE_LOCK, () => {
        const shardResult = withFileLock(shardLockPath, appendInShard);
        return shardResult.acquired ? shardResult.value : null;
      })
      : withFileLock(shardLockPath, appendInShard);
    if (!result.acquired || result.value === null) {
      // Do not silently discard evidence merely because a concurrent writer
      // is holding this shard lock. A unique pending file is independent of
      // the contested lock and is included by readers immediately. This also
      // covers remote snapshots: their outer global lock may be acquired even
      // when a local file-edit writer owns the physical shard lock.
      if (persistPendingActivity(event)) return { event, appended: true, pending: true };
      return null;
    }
    return result.value;
  } catch {
    // fail silent — same contract as every other hook write
    return null;
  }
}

// Append a burst of events under ONE lock acquisition (and one pending-file
// compaction) per UTC shard. Two callers produce such a burst inside a host
// hook's five-second budget: a PostToolUse payload naming several files
// (notably MultiEdit), and a departed-branch commit reconcile. Locking per
// event instead multiplies a contended four-second wait by the burst size, so
// the host kills the hook part-way through.
//
// On contention every event is persisted as a pending file instead —
// independent of the contested lock, and included by readers immediately — so
// bounding the wait via `lockTimeoutMs` costs no evidence.
//
// Remote kinds (pr-/review-/ci-) are skipped by construction: their stable IDs
// can be observed on different UTC dates, so they need the ledger-wide outer
// lock that only appendGlobalActivity takes. `kind` pins a batch to a single
// expected kind, so a mixed payload cannot smuggle events past that rule.
function appendGlobalActivityBatch(entries, { lockTimeoutMs, kind = null } = {}) {
  if (!Array.isArray(entries)) return [];
  const results = Array(entries.length).fill(null);
  const byShard = new Map();
  const exclusions = createExclusionFilter();

  for (let index = 0; index < entries.length; index++) {
    try {
      const event = normalizeActivityEntry(entries[index]);
      if (exclusions.record(event)) { results[index] = { event: null, appended: false, excluded: true }; continue; }
      if (kind !== null && event.kind !== kind) continue;
      if (/^(pr-|review-|ci-)/.test(event.kind)) continue;
      const shardPath = activityShardPath(event.ts);
      if (!byShard.has(shardPath)) byShard.set(shardPath, []);
      byShard.get(shardPath).push({ event, index });
    } catch {
      // Preserve the hook's fail-silent contract while letting valid sibling
      // events in the same tool payload be recorded.
    }
  }

  if (byShard.size > 0) compactPendingActivity(new Set(byShard.keys()));
  for (const [shardPath, records] of byShard) {
    try {
      fs.mkdirSync(GLOBAL_ACTIVITY_DIR, { recursive: true, mode: 0o700 });
      const appendInShard = () => {
        flushPendingActivityForShard(shardPath);
        // Index the shard tail once per lock acquisition instead of re-reading
        // and re-hashing up to 256 KiB per event in the batch.
        const recentSerialized = readShardTailSerializedSet(shardPath);
        const toAppend = [];
        const batchOutcomes = records.map(({ event }) => {
          const serialized = JSON.stringify(event);
          if (recentSerialized.has(serialized)) return { event, appended: false };
          recentSerialized.add(serialized);
          toAppend.push(`${serialized}\n`);
          return { event, appended: true };
        });
        if (toAppend.length > 0) {
          fs.appendFileSync(shardPath, toAppend.join(''), { mode: 0o600 });
        }
        return batchOutcomes;
      };
      const locked = withFileLock(`${shardPath}.lock`, appendInShard, lockTimeoutMs);
      const outcomes = locked.acquired
        ? locked.value
        : records.map(({ event }) => (
          persistPendingActivity(event) ? { event, appended: true, pending: true } : null
        ));
      for (let index = 0; index < records.length; index++) {
        results[records[index].index] = outcomes[index];
      }
      try { fs.chmodSync(shardPath, 0o600); } catch { /* best-effort */ }
      try { fs.chmodSync(GLOBAL_ACTIVITY_DIR, 0o700); } catch { /* best-effort */ }
    } catch {
      // Leave these records null; tracking hooks report no error to the host.
    }
  }
  return results;
}

// A single PostToolUse payload can name several files (notably MultiEdit).
// Those file-edit events normally share a UTC shard, so take that shard's
// lock once for the whole payload. On contention, persist every event as
// pending immediately: retrying the four-second lock for each file could
// exceed the host hook's five-second deadline and lose later edits.
// `lockTimeoutMs` lets the calling hook shrink that wait further when it has
// other work to fund inside the same deadline.
function appendGlobalFileEdits(entries, { lockTimeoutMs } = {}) {
  return appendGlobalActivityBatch(entries, { kind: 'file-edit', lockTimeoutMs });
}

module.exports = {
  GLOBAL_ACTIVITY_DIR, GLOBAL_ACTIVITY_DEFAULT_LOOKBACK_MS,
  activityShardPath,
  appendGlobalActivity, appendGlobalActivityBatch, appendGlobalFileEdits, readActivityEvents, createActivityIndex,
  readSessionRepos, readSessionRepoDetails,
  registerSessionRepo, markSessionRepoReconciled, markSessionRepoAttempted,
  findLocalReposForTaskRef,
};
