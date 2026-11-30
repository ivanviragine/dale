// Session-bounded local Git reconciliation. Each cursor keeps the active
// branch/head plus a stable signature for the HEAD reflog entry observed at
// that checkpoint. Replaying from that signature reconstructs every bounded
// named-branch segment, including a closed segment whose branch was deleted.
// A checkout's target HEAD is the arrival baseline: history already present
// on an existing branch is consequently outside the segment and never
// imported. Detached, ambiguous, truncated, or invalid evidence fails closed.

const { createExclusionPolicy } = require('../scripts/exclusions.js');
const {
  commitIsLocal, gitBranchState, gitHead, localGitIdentity, probeGit, probeGitOutput, tryProbeGit,
} = require('../scripts/git-probe.js');
const {
  readState, updateState, readSessionPauseLifecycle, repairPauseLifecycle, validLiveSessionId,
} = require('./state');
const {
  appendGlobalActivityBatch, registerSessionRepo, markSessionRepoReconciled,
} = require('../scripts/activity-store.js');
const { repoRoot, loadProjectConfig, loadProjectConfigAtRoot } = require('../scripts/project-config.js');
const { githubRepositoryForLocalRepo } = require('../scripts/github-origin.js');
const { tryCanonicalTaskRef } = require('../scripts/task-refs.js');

const { CURSOR_TTL_MS } = require('../scripts/hook-limits.js');
const MAX_SESSION_CURSORS = 32;
const UNBORN_HEAD = ':unborn';

// All hook manifests impose five seconds. Reflog discovery, range validation,
// commit walks, and the ledger share one deadline instead of each receiving a
// fresh timeout. Stop keeps the remainder for drift evaluation; track-edit
// passes its original hook deadline after persisting edit evidence first.
const RECONCILE_BUDGET_MS = 3_500;
const ACTIVITY_LOCK_TIMEOUT_MS = 250;
const MAX_REFLOG_ENTRIES = 128;
const MAX_BRANCH_SEGMENTS = 32;
const MIN_PROBE_ALLOWANCE_MS = 25;
// null remains the proven-invalid/malformed answer used by fail-closed replay.
// This sentinel is exclusively "Git could not answer": callers must retain
// the old checkpoint so a later hook can retry without losing commit evidence.
const RETRYABLE_PROBE_FAILURE = Symbol('retryable-probe-failure');

function deadlineFor(context) {
  const local = Date.now() + RECONCILE_BUDGET_MS;
  return Number.isFinite(context?.deadline) ? Math.min(context.deadline, local) : local;
}

function remainingMs(deadline) {
  const remaining = Math.floor(deadline - Date.now());
  return remaining >= MIN_PROBE_ALLOWANCE_MS ? remaining : null;
}

function probe(root, args, deadline) {
  const timeoutMs = remainingMs(deadline);
  return timeoutMs === null ? null : probeGit(args, { cwd: root, timeoutMs, reconciliation: true });
}

function output(root, args, deadline) {
  const timeoutMs = remainingMs(deadline);
  if (timeoutMs === null) return RETRYABLE_PROBE_FAILURE;
  try {
    return probeGitOutput(args, { cwd: root, timeoutMs, reconciliation: true });
  } catch {
    return RETRYABLE_PROBE_FAILURE;
  }
}

function isUnbornHead(root, deadline) {
  const timeoutMs = remainingMs(deadline);
  if (timeoutMs === null) return false;
  const ref = tryProbeGit(['symbolic-ref', '-q', 'HEAD'], { cwd: root, timeoutMs, reconciliation: true });
  if (!ref) return false;
  const result = probe(root, ['show-ref', '--verify', '--quiet', ref], deadline);
  return result?.status === 1;
}

function pruneCursors(cursors, now) {
  const active = Object.entries(cursors || {})
    .filter(([, value]) => value && typeof value.ts === 'number' && now - value.ts <= CURSOR_TTL_MS)
    .sort(([, a], [, b]) => b.ts - a.ts)
    .slice(0, MAX_SESSION_CURSORS);
  return Object.fromEntries(active);
}

function parseReflog(outputText) {
  if (typeof outputText !== 'string') return null;
  const entries = [];
  for (const line of outputText.split('\n')) {
    if (!line) continue;
    const first = line.indexOf('\0');
    const second = first === -1 ? -1 : line.indexOf('\0', first + 1);
    if (first === -1 || second === -1) return null;
    const head = line.slice(0, first);
    const selector = line.slice(first + 1, second);
    const subject = line.slice(second + 1);
    const selectorMatch = selector.match(/^HEAD@\{(.+)\}$/);
    const at = selectorMatch ? Date.parse(selectorMatch[1]) : NaN;
    if (!/^[0-9a-f]{40,64}$/i.test(head) || !Number.isFinite(at)) return null;
    entries.push({ head, at, subject });
  }
  return entries;
}

function entrySignature(entry) {
  return entry ? { head: entry.head, at: entry.at, subject: entry.subject } : null;
}

function sameEntry(left, right) {
  return !!left && !!right
    && left.head === right.head
    && left.at === right.at
    && left.subject === right.subject;
}

// The older neighbor makes an anchor stable even when two same-second reflog
// entries have identical subjects and heads. Newer entries may prepend, but
// this pair does not shift. If the bounded replay still finds it twice, the
// evidence is ambiguous and reconciliation fails closed.
function anchorFromNewest(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  return {
    entry: entrySignature(entries[0]),
    previous: entrySignature(entries[1] || null),
  };
}

function readNewestAnchor(root, deadline) {
  const raw = output(root, [
    'reflog', 'show', '--date=iso-strict', '--format=%H%x00%gd%x00%gs', '--max-count=2', 'HEAD',
  ], deadline);
  if (raw === RETRYABLE_PROBE_FAILURE) return RETRYABLE_PROBE_FAILURE;
  const entries = parseReflog(raw);
  return entries ? anchorFromNewest(entries) : null;
}

function anchorMatches(left, right) {
  return !!left && !!right
    && sameEntry(left.entry, right.entry)
    && ((!left.previous && !right.previous) || sameEntry(left.previous, right.previous));
}

function readReplayEntries(root, cursor, deadline) {
  const anchorAt = cursor.reflogAnchor?.entry?.at;
  const hasAnchorTime = Number.isFinite(anchorAt);
  const args = [
    'reflog', 'show', '--date=iso-strict', '--format=%H%x00%gd%x00%gs',
    `--max-count=${MAX_REFLOG_ENTRIES + 1}`,
  ];
  // Only bound by --since when we have a real reflog anchor timestamp. For
  // legacy/anchorless cursors, the baseline HEAD reflog entry may be much older
  // than cursor.headObservedAt, so applying --since would exclude it and force
  // locateAnchor to fail closed and skip newly created commits.
  if (hasAnchorTime) {
    args.push(`--since=${new Date(Math.max(0, anchorAt - 1_000)).toISOString()}`);
  }
  args.push('HEAD');
  const raw = output(root, args, deadline);
  if (raw === RETRYABLE_PROBE_FAILURE) return RETRYABLE_PROBE_FAILURE;
  const entries = parseReflog(raw);
  if (!entries) return null;
  // With --since, exceeding MAX_REFLOG_ENTRIES means the post-anchor window
  // itself overflowed. Without --since (anchorless cursor), unrelated history
  // older than the baseline may fill the window, so apply the replay limit
  // after locating the baseline in reconcileTransition.
  if (hasAnchorTime && entries.length > MAX_REFLOG_ENTRIES) return null;
  return entries;
}

function locateAnchor(entries, cursor) {
  if (cursor.reflogAnchor?.entry) {
    const matches = [];
    const entryMatches = [];
    for (let index = 0; index < entries.length; index++) {
      const candidate = { entry: entries[index], previous: entries[index + 1] || null };
      if (anchorMatches(cursor.reflogAnchor, candidate)) matches.push(index);
      // --since is intentionally rooted at the anchor second. A deliberately
      // old timestamp on the immediately older reflog row can exclude that
      // neighbor and expose some still-older same-second rows. Fall back to
      // the anchor entry alone only when its complete stable signature is
      // unique; repeated/reset heads still fail closed.
      if (sameEntry(cursor.reflogAnchor.entry, candidate.entry)) entryMatches.push(index);
    }
    if (matches.length === 1) return matches[0];
    return matches.length === 0 && entryMatches.length === 1 ? entryMatches[0] : -1;
  }

  // Legacy cursors have no reflog signature. Derive one only when their known
  // head uniquely identifies an entry no newer than the observation boundary;
  // never guess across a repeated/reset head.
  if (typeof cursor.head !== 'string' || cursor.head === UNBORN_HEAD) return -1;
  const observedAt = cursor.headObservedAt ?? cursor.ts;
  const latestAllowed = Number.isFinite(observedAt)
    ? Math.floor(observedAt / 1_000) * 1_000 + 999
    : Number.POSITIVE_INFINITY;
  const matches = [];
  for (let index = 0; index < entries.length; index++) {
    if (entries[index].head === cursor.head && entries[index].at <= latestAllowed) matches.push(index);
  }
  return matches.length === 1 ? matches[0] : -1;
}

function checkoutParts(subject) {
  if (!subject.startsWith('checkout:')) return null;
  const match = subject.match(/^checkout: moving from (.+) to (.+)$/);
  return match ? { from: match[1], to: match[2] } : false;
}

function validLocalBranchName(root, name, deadline, cache) {
  if (cache.has(name)) return cache.get(name);
  if (typeof name !== 'string' || !name || name === 'HEAD' || name.startsWith('refs/')
    || /^[0-9a-f]{7,64}$/i.test(name) || name.includes('\0')) {
    cache.set(name, false);
    return false;
  }
  const result = probe(root, ['check-ref-format', '--branch', name], deadline);
  if (!result || result.error || ![0, 128].includes(result.status)) {
    cache.set(name, RETRYABLE_PROBE_FAILURE);
    return RETRYABLE_PROBE_FAILURE;
  }
  const valid = result.status === 0;
  cache.set(name, valid);
  return valid;
}

function liveLocalBranch(root, name, deadline, cache) {
  if (cache.has(name)) return cache.get(name);
  const result = probe(root, ['show-ref', '--verify', '--quiet', `refs/heads/${name}`], deadline);
  if (!result || result.error || ![0, 1].includes(result.status)) {
    cache.set(name, RETRYABLE_PROBE_FAILURE);
    return RETRYABLE_PROBE_FAILURE;
  }
  const live = result.status === 0;
  cache.set(name, live);
  return live;
}

function reconstructSegments(root, cursor, replay, finalBranch, finalHead, deadline) {
  const checkoutRecords = replay.map((entry) => checkoutParts(entry.subject));
  if (checkoutRecords.some((record) => record === false)) return null;
  const nameCache = new Map();
  const liveCache = new Map();
  const namedTarget = (target, index) => {
    const valid = validLocalBranchName(root, target, deadline, nameCache);
    if (valid === RETRYABLE_PROBE_FAILURE) return RETRYABLE_PROBE_FAILURE;
    if (!valid) return null;
    const closesHonestly = checkoutRecords.slice(index + 1).some((record) => record && record.from === target);
    if (target === finalBranch || closesHonestly) return target;
    const live = liveLocalBranch(root, target, deadline, liveCache);
    if (live === RETRYABLE_PROBE_FAILURE) return RETRYABLE_PROBE_FAILURE;
    if (live) return target;
    return null;
  };

  const baselineIsUnborn = cursor.head === UNBORN_HEAD
    || (cursor.head === null && Object.hasOwn(cursor, 'head'));
  let activeBranch = typeof cursor.branch === 'string' && cursor.branch ? cursor.branch : null;
  let segmentStart = baselineIsUnborn ? null : cursor.head;
  let previousHead = baselineIsUnborn ? null : cursor.head;
  const segments = [];

  const closeSegment = (end) => {
    if (!activeBranch || !end || segmentStart === end) return true;
    if (segments.length >= MAX_BRANCH_SEGMENTS) return false;
    segments.push({ branch: activeBranch, start: segmentStart, end });
    return true;
  };

  for (let index = 0; index < replay.length; index++) {
    const entry = replay[index];
    const checkout = checkoutRecords[index];
    if (checkout) {
      if (activeBranch && checkout.from !== activeBranch) return null;
      if (!closeSegment(previousHead)) return null;
      const target = namedTarget(checkout.to, index);
      if (target === RETRYABLE_PROBE_FAILURE) return RETRYABLE_PROBE_FAILURE;
      activeBranch = target;
      segmentStart = entry.head; // arrival tip: existing history stays before this boundary
    }
    previousHead = entry.head;
  }

  if (previousHead !== finalHead || activeBranch !== finalBranch) return null;
  if (!closeSegment(finalHead)) return null;
  return segments;
}

function ancestorStatus(root, older, newer, deadline) {
  if (!older || !newer) return 'invalid';
  const result = probe(root, ['merge-base', '--is-ancestor', older, newer], deadline);
  if (!result || result.error) return 'retry';
  if (result.status === 0) return 'valid';
  // Exit 1 is a proven non-ancestor. Any other exit is an execution failure:
  // retaining the checkpoint still fails closed, while allowing a later hook
  // to retry if the object store or Git process was only temporarily unavailable.
  return result.status === 1 ? 'invalid' : 'retry';
}

function commitsBetween(root, older, newer, headObservedAt, deadline) {
  const timeoutMs = remainingMs(deadline);
  if (timeoutMs === null) return null;
  try {
    const revision = older ? `${older}..${newer}` : newer;
    // Git timestamps have one-second resolution. Round down and repeat the
    // floor after parsing so same-second session commits remain eligible.
    const notBefore = Number.isFinite(headObservedAt) ? Math.floor(headObservedAt / 1_000) * 1_000 : null;
    const raw = probeGitOutput([
      'log', '--reverse', '--format=%H%x00%cI%x00%ae%x00%ce',
      ...(notBefore === null ? [] : [`--since=${new Date(notBefore).toISOString()}`]),
      revision, '--',
    ], { cwd: root, timeoutMs, reconciliation: true });
    const commits = [];
    for (const line of raw.split('\n')) {
      if (!line) continue;
      const fields = line.split('\0');
      if (fields.length !== 4) return null;
      const [sha, committedAt, authorEmail, committerEmail] = fields;
      const timestamp = Date.parse(committedAt);
      if (!/^[0-9a-f]{40,64}$/i.test(sha) || !Number.isFinite(timestamp)) return null;
      if (notBefore !== null && timestamp < notBefore) continue;
      commits.push({ sha, committedAt, authorEmail, committerEmail });
    }
    return commits;
  } catch {
    return null;
  }
}

function lifecycleFields(lifecycle, eligibleFromSecond = 0) {
  return {
    pauseGeneration: lifecycle?.generation ?? null,
    pauseRevision: Number.isInteger(lifecycle?.revision) ? lifecycle.revision : 0,
    pauseWatermarkAt: Math.max(0, ...((lifecycle?.epochs || []).map((epoch) => epoch.resumedAt))),
    eligibleFromSecond: Number.isInteger(eligibleFromSecond) ? eligibleFromSecond : 0,
  };
}

function cursorValue(branch, head, headObservedAt, now, reflogAnchor, lifecycle, eligibleFromSecond = 0) {
  return {
    branch, head, headObservedAt, ts: now,
    ...lifecycleFields(lifecycle, eligibleFromSecond),
    ...(reflogAnchor ? { reflogAnchor } : {}),
  };
}

function writeCursor(root, sessionId, value, now) {
  const result = updateState(root, (state) => {
    const cursors = pruneCursors(state.activityCommitCursorBySession, now);
    cursors[sessionId] = value;
    return { ...state, activityCommitCursorBySession: cursors };
  });
  return result.updated;
}

function installBaseline(root, sessionId, branch, head, now, deadline, lifecycle, eligibleFromSecond = 0) {
  const anchorResult = head === UNBORN_HEAD ? null : readNewestAnchor(root, deadline);
  // Never persist an anchorless cursor on a transient reflog probe failure;
  // defer baseline installation to the next hook invocation instead.
  if (anchorResult === RETRYABLE_PROBE_FAILURE) return false;
  return writeCursor(root, sessionId,
    cursorValue(branch, head, now, now, anchorResult, lifecycle, eligibleFromSecond), now);
}

function refreshCursor(root, sessionId, now, lifecycle = null, eligibleFromSecond = null) {
  const result = updateState(root, (state) => {
    const cursors = pruneCursors(state.activityCommitCursorBySession, now);
    const existing = cursors[sessionId];
    if (existing) cursors[sessionId] = {
      ...existing,
      headObservedAt: existing.headObservedAt ?? existing.ts ?? now,
      ts: now,
      ...(lifecycle ? lifecycleFields(
        lifecycle,
        eligibleFromSecond ?? existing.eligibleFromSecond ?? 0,
      ) : {}),
    };
    return { ...state, activityCommitCursorBySession: cursors };
  });
  return result.updated;
}

function nextStrictCutoff(cursor, lifecycle) {
  return Math.max(
    Number.isInteger(cursor?.eligibleFromSecond) ? cursor.eligibleFromSecond : 0,
    ...((lifecycle?.epochs || []).map((epoch) => epoch.eligibleFromSecond)),
  );
}

function commitSecondIsEligible(commitSecond, cursor, epochs) {
  if (!Number.isInteger(commitSecond)) return false;
  if (Number.isInteger(cursor.eligibleFromSecond) && commitSecond < cursor.eligibleFromSecond) return false;
  for (const epoch of epochs || []) {
    const pausedFromSecond = Math.floor(epoch.pausedAt / 1_000);
    if (commitSecond >= pausedFromSecond && commitSecond < epoch.eligibleFromSecond) return false;
  }
  return true;
}

function commitEligibleForLifecycle(committedAt, cursor, lifecycle) {
  const timestamp = Date.parse(committedAt);
  return Number.isFinite(timestamp)
    && commitSecondIsEligible(Math.floor(timestamp / 1_000), cursor, lifecycle.epochs);
}

function lifecycleForCursor(sessionId, cursor, now) {
  let lifecycle = readSessionPauseLifecycle(sessionId, now);
  const lostCoverage = lifecycle.status === 'unknown';
  if (lifecycle.status === 'unknown') {
    const repaired = repairPauseLifecycle(now);
    if (repaired) lifecycle = readSessionPauseLifecycle(sessionId, now);
  }
  if (lifecycle.status !== 'known' || lifecycle.active) return { lifecycle, covered: false };
  if (lostCoverage) return { lifecycle, covered: false };

  const observedAt = cursor?.headObservedAt ?? cursor?.ts ?? now;
  if (cursor?.pauseGeneration && cursor.pauseGeneration !== lifecycle.generation) {
    return { lifecycle, covered: false };
  }
  if (cursor?.pauseGeneration === lifecycle.generation
    && (cursor.pauseRevision || 0) < lifecycle.revision
    && lifecycle.oldestCoveredAt > (cursor.pauseWatermarkAt || 0)) {
    return { lifecycle, covered: false };
  }
  if (!cursor?.pauseGeneration && lifecycle.oldestCoveredAt > observedAt) {
    return { lifecycle, covered: false };
  }
  return { lifecycle, covered: true };
}

function eventsForSegments(root, sessionId, cursor, segments, tool, state, deadline, lifecycle, identity) {
  const repository = githubRepositoryForLocalRepo(root);
  const entries = [];
  let invalid = false;
  for (const segment of segments) {
    const ancestry = segment.start ? ancestorStatus(root, segment.start, segment.end, deadline) : 'valid';
    if (ancestry === 'retry') return null;
    if (ancestry === 'invalid') {
      invalid = true;
      continue;
    }
    const commits = commitsBetween(root, segment.start, segment.end, cursor.headObservedAt ?? cursor.ts, deadline);
    // A validated range whose walk cannot execute is retryable. Treating a
    // transient Git failure as malformed evidence would advance the cursor
    // and lose commits that a later hook could still read.
    if (!commits) return null;
    const taskRef = tryCanonicalTaskRef(state.taskRefByBranch?.[segment.branch]);
    for (const commit of commits) {
      if (!commitEligibleForLifecycle(commit.committedAt, cursor, lifecycle)) continue;
      if (!commitIsLocal(identity, commit)) continue;
      entries.push({
        kind: 'commit',
        ts: Date.parse(commit.committedAt),
        source: 'git-reconcile',
        tool,
        sessionId,
        repo: root,
        repository,
        branch: segment.branch,
        worktree: root,
        taskRef,
        entity: { type: 'commit', sha: commit.sha },
        evidence: { committedAt: commit.committedAt },
      });
    }
  }
  return { entries, invalid };
}

function reconcileTransition(root, sessionId, cursor, branch, head, tool, state, now, deadline, lifecycle) {
  const entries = readReplayEntries(root, cursor, deadline);
  if (entries === RETRYABLE_PROBE_FAILURE) return { durable: false, events: [], failClosed: false };
  if (!entries) return { durable: true, events: [], failClosed: true };

  let replay;
  if (cursor.head === UNBORN_HEAD || (cursor.head === null && Object.hasOwn(cursor, 'head'))) {
    if (entries.length > MAX_REFLOG_ENTRIES) return { durable: true, events: [], failClosed: true };
    const boundary = Math.floor((cursor.headObservedAt ?? cursor.ts ?? now) / 1_000) * 1_000;
    if (entries.some((entry) => entry.at < boundary)) return { durable: true, events: [], failClosed: true };
    replay = [...entries].reverse();
  } else {
    const anchorIndex = locateAnchor(entries, cursor);
    if (anchorIndex < 0 || anchorIndex >= MAX_REFLOG_ENTRIES) {
      return { durable: true, events: [], failClosed: true };
    }
    replay = entries.slice(0, anchorIndex).reverse();
  }

  const segments = reconstructSegments(root, cursor, replay, branch, head, deadline);
  if (segments === RETRYABLE_PROBE_FAILURE) return { durable: false, events: [], failClosed: false };
  if (!segments) return { durable: true, events: [], failClosed: true };
  const identityTimeoutMs = remainingMs(deadline);
  if (identityTimeoutMs === null) return { durable: false, events: [], failClosed: false };
  const identity = localGitIdentity(root, { timeoutMs: identityTimeoutMs, reconciliation: true });
  if (identity.state === 'unavailable') return { durable: false, events: [], failClosed: false };
  const segmentEvents = eventsForSegments(
    root, sessionId, cursor, segments, tool, state, deadline, lifecycle, identity,
  );
  if (!segmentEvents) return { durable: false, events: [], failClosed: false };
  const { entries: activityEntries, invalid } = segmentEvents;
  if (activityEntries.length === 0) return { durable: true, events: [], failClosed: invalid };

  // A pause/resume that lands after discovery changes the classification of
  // these commits. Leave the old cursor intact and let a later hook rebuild
  // against the new immutable epoch instead of publishing stale decisions.
  const currentLifecycle = readSessionPauseLifecycle(sessionId, Date.now());
  if (currentLifecycle.status !== 'known'
    || currentLifecycle.generation !== lifecycle.generation
    || currentLifecycle.revision !== lifecycle.revision) {
    return { durable: false, events: [], failClosed: false };
  }

  const remaining = remainingMs(deadline);
  if (remaining === null) return { durable: false, events: [], failClosed: false };
  const results = appendGlobalActivityBatch(activityEntries, {
    kind: 'commit',
    lockTimeoutMs: Math.max(1, Math.min(ACTIVITY_LOCK_TIMEOUT_MS, remaining)),
  });
  const recorded = [];
  for (const result of results) {
    // Shard append, duplicate, and pending fallback are all durable. A null
    // result leaves the old transition checkpoint intact for an idempotent
    // retry; stable event IDs dedupe any prefix already written.
    if (!result) return { durable: false, events: recorded, failClosed: false };
    if (!result.excluded) recorded.push(result.event);
  }
  return { durable: true, events: recorded, failClosed: invalid };
}

function observedHead(root, context, deadline) {
  const timeoutMs = remainingMs(deadline);
  if (context?.head === undefined && timeoutMs === null) return null;
  const head = context?.head === undefined
    ? gitHead(root, { timeoutMs, reconciliation: true })
    : context.head;
  if (head) return head;
  return isUnbornHead(root, deadline) ? UNBORN_HEAD : null;
}

function observedBranch(root, context, deadline) {
  if (context?.branch !== undefined) return { ok: true, branch: context.branch };
  const timeoutMs = remainingMs(deadline);
  if (timeoutMs === null) return { ok: false, branch: null };
  return gitBranchState(root, { timeoutMs, reconciliation: true });
}

function lifecycleSnapshotMatches(sessionId, lifecycle) {
  const current = readSessionPauseLifecycle(sessionId, Date.now());
  return current.status === 'known' && !current.active
    && current.generation === lifecycle.generation
    && current.revision === lifecycle.revision;
}

function ensureSessionCommitBaseline(cwd, sessionId, now = Date.now(), {
  reset = false, context = null, tool = 'unknown',
} = {}) {
  if (!validLiveSessionId(sessionId)) return null;
  const root = context?.root || repoRoot(cwd);
  if (!root) return null;
  const config = context?.config || loadProjectConfigAtRoot(root);
  if (config.enabled === false || createExclusionPolicy(config, { root }).record({ repo: root })) return null;
  registerSessionRepo(sessionId, root, now);
  const deadline = deadlineFor(context);
  const branchState = observedBranch(root, context, deadline);
  if (!branchState.ok) return null;
  const branch = branchState.branch;
  const head = observedHead(root, context, deadline);
  if (!head) return null;
  const state = context?.state ?? readState(root).data;
  const cursor = state.activityCommitCursorBySession?.[sessionId];
  const coverage = lifecycleForCursor(sessionId, cursor, now);
  if (coverage.lifecycle.status !== 'known' || coverage.lifecycle.active) return null;

  if (reset || !cursor) {
    if (installBaseline(root, sessionId, branch, head, now, deadline, coverage.lifecycle,
      reset ? (cursor?.eligibleFromSecond || 0) : 0)) {
      markSessionRepoReconciled(sessionId, root, now);
    }
    return { repo: root, branch, head: head === UNBORN_HEAD ? null : head };
  }

  if (!coverage.covered) {
    const cutoff = Math.floor(now / 1_000) + 1;
    if (installBaseline(root, sessionId, branch, head, now, deadline, coverage.lifecycle, cutoff)) {
      markSessionRepoReconciled(sessionId, root, now);
    }
    return { repo: root, branch, head: head === UNBORN_HEAD ? null : head };
  }

  // Post-edit and prompt hooks keep the routine same-branch path cheap. Stop
  // performs the reflog comparison/replay, including switch-away-and-back.
  if (cursor.branch === branch) {
    refreshCursor(root, sessionId, now);
    return { repo: root, branch, head: head === UNBORN_HEAD ? null : head };
  }

  const reconciled = reconcileTransition(
    root, sessionId, cursor, branch, head, tool, state, now, deadline, coverage.lifecycle,
  );
  if (reconciled.durable) {
    const anchor = head === UNBORN_HEAD ? null : readNewestAnchor(root, deadline);
    if (anchor === RETRYABLE_PROBE_FAILURE) return { repo: root, branch, head };
    if (head !== UNBORN_HEAD && !anchor && !reconciled.failClosed) {
      return { repo: root, branch, head };
    }
    if (lifecycleSnapshotMatches(sessionId, coverage.lifecycle)
      && writeCursor(root, sessionId, cursorValue(
        branch, head, now, now, anchor, coverage.lifecycle, nextStrictCutoff(cursor, coverage.lifecycle),
      ), now)) {
      markSessionRepoReconciled(sessionId, root, now);
    }
  }
  return { repo: root, branch, head: head === UNBORN_HEAD ? null : head };
}

function reconcileSessionCommits(cwd, sessionId, tool = 'unknown', now = Date.now(), { context = null } = {}) {
  if (!validLiveSessionId(sessionId)) return [];
  const root = context?.root || repoRoot(cwd);
  if (!root) return [];
  const config = context?.config || loadProjectConfig(root);
  if (config.enabled === false || createExclusionPolicy(config, { root }).record({ repo: root })) return [];
  registerSessionRepo(sessionId, root, now);
  const deadline = deadlineFor(context);
  const branchState = observedBranch(root, null, deadline);
  if (!branchState.ok) return [];
  const branch = branchState.branch;
  const head = observedHead(root, null, deadline);
  if (!head) return [];
  const state = readState(root).data;
  const cursor = state.activityCommitCursorBySession?.[sessionId];
  const coverage = lifecycleForCursor(sessionId, cursor, now);
  if (coverage.lifecycle.status !== 'known' || coverage.lifecycle.active) return [];
  if (!cursor) {
    if (installBaseline(root, sessionId, branch, head, now, deadline, coverage.lifecycle)) {
      markSessionRepoReconciled(sessionId, root, now);
    }
    return [];
  }
  if (!coverage.covered) {
    const cutoff = Math.floor(now / 1_000) + 1;
    if (installBaseline(root, sessionId, branch, head, now, deadline, coverage.lifecycle, cutoff)) {
      markSessionRepoReconciled(sessionId, root, now);
    }
    return [];
  }

  // A matching stable reflog anchor proves no switch/reset/commit occurred,
  // even if the branch and HEAD happen to match after switching away and back.
  const newestAnchorResult = head === UNBORN_HEAD ? null : readNewestAnchor(root, deadline);
  const newestAnchor = newestAnchorResult === RETRYABLE_PROBE_FAILURE ? null : newestAnchorResult;
  if (cursor.branch === branch && cursor.head === head
    && ((head === UNBORN_HEAD && !cursor.reflogAnchor)
      || (cursor.reflogAnchor && anchorMatches(cursor.reflogAnchor, newestAnchor)))) {
    if (lifecycleSnapshotMatches(sessionId, coverage.lifecycle)
      && refreshCursor(root, sessionId, now, coverage.lifecycle, nextStrictCutoff(cursor, coverage.lifecycle))) {
      markSessionRepoReconciled(sessionId, root, now);
    }
    return [];
  }

  const reconciled = reconcileTransition(
    root, sessionId, cursor, branch, head, tool, state, now, deadline, coverage.lifecycle,
  );
  if (!reconciled.durable) return reconciled.events;
  const anchor = newestAnchor || (head === UNBORN_HEAD ? null : readNewestAnchor(root, deadline));
  if (anchor === RETRYABLE_PROBE_FAILURE) return reconciled.events;
  if (lifecycleSnapshotMatches(sessionId, coverage.lifecycle)
    && writeCursor(root, sessionId, cursorValue(
      branch, head, now, now, anchor, coverage.lifecycle, nextStrictCutoff(cursor, coverage.lifecycle),
    ), now)) {
    markSessionRepoReconciled(sessionId, root, now);
  }
  return reconciled.events;
}

module.exports = { ensureSessionCommitBaseline, reconcileSessionCommits, commitSecondIsEligible };
