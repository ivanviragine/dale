#!/usr/bin/env node
// DALE — Stop hook
// Debounced nudge: fires once per drift episode, not on every turn. The
// volume triggers — N+ dirty files, 30+ min since last check, a commit landed
// — only apply while the task still needs linking or flipping off "todo";
// once it's linked AND in progress they're suppressed, so normal active work
// on a healthy tracked task stays silent instead of nagging every commit (the
// due-date trigger and the no-task/status-todo/stale-link paths still fire —
// they're the parts that are actually actionable). Trips on whichever of
// those applies first, or on the cached due date having passed/being within
// 24h. Once one trips, also checks whether the cached task status is still the
// pre-work default despite that real progress — catches
// "start-task's initial in-progress flip never got confirmed" (see
// getCachedStatus in state.js; never fires on its own, only as an add-on
// reason alongside real progress). After nudging, sets a pending flag so it
// doesn't repeat every subsequent Stop — only re-nudges after a 2h cooldown
// if still unresolved. The skill clears the flag when it actually runs a
// progress check (see scripts/mark-checked.mjs).
//
// Two nudge modes, set via .dale.json's "nudgeMode" ("remind" or
// "auto", default "remind"):
//   - "remind" (default): soft suggestion — the model can act on it or not.
//   - "auto": a directive — forces the read-only analysis (task fetch, diff,
//     heuristics) to actually run before responding to the next message.
//     Still never writes to a task provider without confirmation — this only
//     automates the *analysis*, not the write. Costs a real turn's worth of
//     work when it fires, so its default file-count threshold is higher (10
//     vs 5) unless overridden via nudgeDirtyFileThreshold in the config.
//
// Branch-aware: switching branches resets the drift baseline (dirty log,
// last-check markers) since "changed since last check" only means anything
// relative to the branch you're actually on. The resolved task ref is looked
// up per-branch via state.taskRefByBranch (written by the skill on start-task
// or during a progress check) so it doesn't leak from one branch's task onto
// another.
//
// No task resolved for the branch: the nudge is framed around getting one
// created/linked instead of checking an existing one — real work with zero
// ClickUp trace is a distinct, more actionable situation than drift on a
// task that already exists. Applies in both nudge modes. Under the
// Conservative branch-token contract, taskRefByBranch is authoritative and a
// cache-less branch only counts as linked when its provider token is
// statelessly recoverable; opaque ClickUp keys still mint and match literally
// but need cached state. On the default branch (main/master), a landed commit
// is treated as a merge (not nagged) while uncommitted edits are treated as
// real work-on-main and still surfaced.
//
// Cross-repo, session-scoped: track-edit.js attributes each edit to its OWN
// repo, not the session's cwd — a single session can genuinely touch more
// than one repo (e.g. via additionalDirectories/--add-dir, no cd required).
// This hook only ever sees ONE cwd per invocation, so on top of the cwd
// repo's own check, it also asks state.js for every OTHER repo tagged with
// this session's ID in the global activity log and runs the identical
// per-repo check against each. Deliberately session-scoped, not a
// whole-machine scan — a repo some *other* session touched a week ago
// shouldn't nudge this one. Depends on resolveSessionId correctly
// identifying the session across tools (Claude/Codex session_id, Cursor
// conversation_id). Current host schemas document those fields; a wrong or
// missing value still degrades to the cwd-only check and never breaks it.
//
// Pending status transitions (see transitions.js) are surfaced separately
// from drift. track-lifecycle.js records one when a tool call opens, readies,
// drafts, or merges a pull request; this hook keeps raising it as a
// `task.status-transition-pending` finding — regardless of the linked-and-
// started volume suppression below, which exists to silence heuristics, not
// observed facts — until mark-checked records task facts that satisfy it or
// the user's decision resolves it. Each transition carries its own per-session
// resurface interval instead of the drift episode's pending-nudge cooldown, so
// the two never suppress or re-arm each other.
//
// Respects a session-level pause (see detect-pause-command.js).

const { createExclusionPolicy } = require('../scripts/exclusions.js');
const path = require('node:path');
const {
  readState, updateState, currentHead, currentBranch, resolveCwd, resolveSessionId,
  resolveToolArg, isSessionPaused, readDirtyFiles, getCachedDueDate, getCachedStatus, getCachedTaskState,
  countUncommitted, defaultBranchNames,
  PENDING_NUDGE_COOLDOWN_MS, withoutLegacyPendingNudge,
} = require('./state');
const { resolveHost } = require('./host-output');
const {
  readSessionRepoDetails, registerSessionRepo, markSessionRepoAttempted,
} = require('../scripts/activity-store.js');
const { repoRoot, loadProjectConfig, loadProjectConfigAtRoot } = require('../scripts/project-config.js');
const { reconcileSessionCommits } = require('./reconcile-commits');
const {
  MIN_CHECKOUT_RECONCILE_ALLOWANCE_MS, MAX_CHECKOUT_SLICE_MS,
} = require('../scripts/hook-limits.js');
const {
  createReason, createFinding, formatFinding, recordActiveFindings,
  suppressedReasonCodes, isFindingIgnored, sessionControls, branchSnoozeExpiry,
} = require('./nudges');
const {
  normalizeClickupNudgeSuppressStatuses, normalizeNudgeConfig, normalizeWorkflowStatus,
} = require('../scripts/config-validation');
const { normalizedStatusAliasValues, resolveWorkflowStatuses } = require('../scripts/clickup-status-aliases.js');
const { branchTaskRefs } = require('../scripts/task-refs.js');
const { tryProbeGit } = require('../scripts/git-probe.js');
const {
  TRANSITION_REASON, markSurfaced, pendingTransitions, surfacedRecently, transitionGuidance, transitionReason,
} = require('./transitions');

const DEFAULT_DIRTY_FILE_THRESHOLD = { remind: 5, auto: 10 };
const DEFAULT_MINUTES_THRESHOLD = 30;
// Rare reconcile interval for a task already known to be started. Much longer
// than the normal threshold: the point isn't to watch the work, it's to give
// the agent an occasional chance to notice a stage transition the hook itself
// can't see (a PR opened -> the task should move to review), without the
// per-commit nagging that suppressing the volume triggers was meant to end.
const DEFAULT_STARTED_MINUTES_THRESHOLD = 240;
const COOLDOWN_MS = PENDING_NUDGE_COOLDOWN_MS;
const DUE_SOON_MS = 24 * 60 * 60 * 1000;
// ClickUp due dates without a specific time are date-only — the cached epoch
// is the *start* of that calendar day (typically midnight UTC), not a hard
// deadline instant. Comparing dueDate < now directly means the task reads as
// "overdue" the moment any time on the due date itself has passed — hours
// before the day is actually over in any real timezone. A day of grace
// treats "due date" as "sometime during this day," matching how a human
// would actually read a due date, and only calls it overdue once the whole
// day has elapsed.
const DUE_DATE_GRACE_MS = 24 * 60 * 60 * 1000;

// The cache-less branch -> task recovery path for externally created
// branches, under task-refs.js's Conservative branch-token contract. The
// activity ledger can index every minted ClickUp token, but this fallback
// recognizes only unambiguous ClickUp IDs because a dashed opaque key cannot
// be delimited from the human slug. The earliest recoverable token in the
// branch name wins, so `feat/gh-7-fix-cu-abc123` recovers the GitHub ref the
// branch leads with.
function extractTaskRefFromBranch(branch) {
  return branchTaskRefs(branch)[0]?.taskRef ?? null;
}

function localBranchHead(cwd, branch) {
  return tryProbeGit(['rev-parse', '--verify', `refs/heads/${branch}^{commit}`], { cwd });
}

function isoTimestamp(value) {
  try { return new Date(value).toISOString(); } catch { return String(value); }
}

function visibleFinding({
  repoPath, branch, taskRef, reasons, now, sessionId, isCwdRepo, staleLink, nudgeMode, config,
}) {
  // Controls are a normalized, SHA-validated session ledger. Read it once for
  // this repository's finding instead of independently reloading it for the
  // snooze and ignore checks.
  const controls = sessionControls(sessionId, now);
  const snoozeExpiry = branchSnoozeExpiry(controls, repoPath, branch);
  const suppressed = suppressedReasonCodes(controls, repoPath, branch, now, snoozeExpiry);
  const visibleReasons = reasons.filter((reason) => reason && !suppressed.has(reason.code));
  const finding = createFinding({
    repoPath,
    branch,
    taskRef,
    reasons: visibleReasons,
    observedAt: now,
    sessionId,
    isCwdRepo,
    staleLink,
    nudgeMode,
    config,
  });
  const ignored = finding ? isFindingIgnored(sessionId, finding.id, now, controls) : false;
  return {
    finding: ignored ? null : finding,
    snoozeExpiry,
    // Departed-branch cleanup must not erase evidence hidden only by a
    // temporary control. Keeping the branch-tagged dirty rows lets the work
    // become a new occurrence when the user returns after snooze expiry.
    evidenceSuppressed: reasons.some((reason) => reason && suppressed.has(reason.code)) || ignored,
  };
}

// A pending-nudge cooldown belongs to the session that saw the nudge; other
// sessions never inherit it. A payload with no resolvable session identity
// falls back to one shared anonymous cooldown (pendingNudgeNoSession) so the
// "fires once per drift episode, not on every turn" guarantee holds even
// when a host omits its session field.
function sessionPendingNudge(state, sessionId) {
  let entry = null;
  if (sessionId) {
    const bySession = state.pendingNudgeBySession;
    if (bySession && typeof bySession === 'object' && !Array.isArray(bySession)) {
      entry = bySession[sessionId];
    }
  } else {
    entry = state.pendingNudgeNoSession;
  }
  return entry && typeof entry === 'object'
    && typeof entry.id === 'string'
    && typeof entry.since === 'number'
    && Number.isFinite(entry.since)
    ? entry
    : null;
}

function nextPendingNudges(state, sessionId, findingId, now) {
  const next = {};
  const current = state.pendingNudgeBySession;
  if (current && typeof current === 'object' && !Array.isArray(current)) {
    for (const [id, entry] of Object.entries(current)) {
      if (typeof id !== 'string' || id.length === 0 || id.length > 4096) continue;
      if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string') continue;
      if (typeof entry.since !== 'number' || !Number.isFinite(entry.since)) continue;
      if (now - entry.since < COOLDOWN_MS) next[id] = { id: entry.id, since: entry.since };
    }
  }
  if (typeof sessionId === 'string' && sessionId.length > 0 && sessionId.length <= 4096) {
    next[sessionId] = { id: findingId, since: now };
  }
  return next;
}

// The map is now written on every departure that leaves unresolved evidence,
// not just on a snoozed or ignored finding, so it needs the same bound
// pruneCursors puts on session cursors: newest-baseline-first, capped. An
// uncapped per-branch map lives in state.json, which every hook fire parses.
// Evicting the oldest is the right loss — a branch you have not returned to in
// fifty switches is not the one whose sub-threshold edits you are aggregating.
const MAX_SUPPRESSED_BRANCH_BASELINES = 50;

function suppressedBranchBaselines(state) {
  const source = state.suppressedNudgeBaselineByBranch;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return {};
  const kept = [];
  for (const [branch, value] of Object.entries(source)) {
    if (typeof branch !== 'string' || branch.length === 0 || branch.length > 1000) continue;
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    if (typeof value.lastSyncTime !== 'number' || !Number.isFinite(value.lastSyncTime) || value.lastSyncTime < 0) continue;
    const lastSyncCommit = value.lastSyncCommit === null
      ? null
      : (typeof value.lastSyncCommit === 'string' && value.lastSyncCommit.length <= 200
        ? value.lastSyncCommit
        : null);
    kept.push([branch, { lastSyncTime: value.lastSyncTime, lastSyncCommit }]);
  }
  return Object.fromEntries(kept
    .sort(([, a], [, b]) => b.lastSyncTime - a.lastSyncTime)
    .slice(0, MAX_SUPPRESSED_BRANCH_BASELINES));
}

// How a branch's cached task link is READ, for both drift paths. The
// departed-branch and active-branch checks are genuinely different about
// VOLUME (a departed branch has no working tree to inspect), but they must
// agree exactly about what the cache means — and they had drifted:
//
//  - "started" accepted an EMPTY cached status on the departed path
//    (`typeof cachedStatus === 'string'`) and rejected it on the active one.
//    Resolved toward the active rule, whose reasoning is the load-bearing
//    one: "started" needs POSITIVE evidence, and an empty status is unknown,
//    not started. An empty string could silence a branch nothing is known
//    about, but only when it was departed.
//  - the departed path read state.taskStatusByBranch / taskStateByBranch /
//    taskDueDateByBranch RAW, so a hand-edited non-string status or
//    non-number due date reached the policy; the active path went through
//    the type-checking getCached* readers. Resolved toward those.
function readTaskLink(repoPath, branch, state, config) {
  const workflow = resolveWorkflowStatuses(config.tracker?.clickup?.statusAliases);
  const aliasValues = (name, dflt) => normalizedStatusAliasValues(workflow[name], dflt);
  const cachedStatus = getCachedStatus(repoPath, branch, state);
  const cachedTaskState = getCachedTaskState(repoPath, branch, state);
  const cachedTaskRef = state.taskRefByBranch && branch ? state.taskRefByBranch[branch] : null;
  const isClickup = cachedTaskRef?.provider === 'clickup';
  const statusMatches = (name, dflt) => {
    const normalized = normalizeWorkflowStatus(cachedStatus);
    return !!normalized && aliasValues(name, dflt).includes(normalized);
  };
  // A link is stale when its task is already done: the taskRefByBranch entry
  // outlived the work (task finished, branch lingered, and now there's fresh
  // activity here). Treat it as "no active task linked" — new work on a
  // done-task branch is untracked work wanting a NEW task, not drift on the
  // closed one. getCachedStatus is only as current as the last fetch, so a
  // false negative just means one more nudge about the old task, never data
  // loss.
  const linkIsStale = !!cachedTaskRef && (cachedTaskState === 'done' || (isClickup && statusMatches('done', 'done')));
  // Conservative cache-less fallback link from the branch name. A branch
  // whose token is statelessly recoverable carries its task ref even when
  // start-task never cached a mapping (the branch/worktree was created
  // another way, or in a session whose state this machine cannot see). Opaque
  // ClickUp keys rely on the authoritative cache instead. Status is unknown
  // without a provider read, so make no status-drift claim on a fallback. A
  // stale (done) cached link wins over the branch token: a finished task's
  // lingering branch is new untracked work.
  const taskRef = linkIsStale ? null : (cachedTaskRef || extractTaskRefFromBranch(branch));
  const statusIsTodo = isClickup && statusMatches('todo', 'to do');
  // Only a task actually IN PROGRESS has a forward transition the hook cannot
  // see for itself ("a PR opened, so this should move to review"). A task at
  // review or later has none — →done is merge-gated and manual.
  const statusIsInProgress = isClickup && statusMatches('inProgress', 'in progress');
  // Work-volume suppression requires a cached status explicitly selected by
  // configuration. A workspace can have several pre-work states, so merely
  // knowing a raw status differs from the todo alias is not evidence that the
  // task is active. When no list is configured, the normal in-progress,
  // review and blocked aliases provide the default policy.
  const suppressStatuses = normalizeClickupNudgeSuppressStatuses(config);
  const statusSuppressesNudges = isClickup && !!cachedStatus
    && suppressStatuses.includes(normalizeWorkflowStatus(cachedStatus));
  const linkedAndStarted = !!taskRef && (taskRef.provider === 'clickup'
    ? statusSuppressesNudges
    : cachedTaskState === 'open'); // taskRef is already null if the link is stale
  return {
    cachedTaskRef,
    cachedStatus,
    cachedTaskState,
    taskRef,
    linkIsStale,
    statusIsTodo,
    statusIsInProgress,
    linkedAndStarted,
    dueDate: getCachedDueDate(repoPath, branch, state),
  };
}

// Cached-due-date reasons, identical on both paths. A completed task's cached
// date is historical, not current date risk: new work on its lingering branch
// can still trigger the stale-link path, but the old due date must not create
// a nudge by itself.
//
// `typeof dueDate === 'number'` rather than a truthy test: the active path
// used truthiness and therefore silently ignored epoch 0, which mark-checked
// accepts and stores like any other timestamp. The departed path already had
// this right.
function dueDateReasons(link, now, departed) {
  if (link.linkIsStale || typeof link.dueDate !== 'number') return [];
  const { dueDate } = link;
  const mark = departed ? { departedBranch: true } : {};
  if (now > dueDate + DUE_DATE_GRACE_MS) {
    return [createReason(
      'task.due-overdue',
      `the cached due date ${isoTimestamp(dueDate)} has passed`,
      { dueAt: dueDate, checkedAt: now, ...mark },
      `due:${dueDate}`,
    )];
  }
  if (dueDate > now && dueDate - now < DUE_SOON_MS) {
    return [createReason(
      'task.due-soon',
      `the cached due date ${isoTimestamp(dueDate)} is within 24h`,
      { dueAt: dueDate, checkedAt: now, windowHours: 24, ...mark },
      `due:${dueDate}`,
    )];
  }
  return [];
}

// Add-ons that attach to an already-tripped reason, identical on both paths:
// a stale link, or — when the link is live — a status still cached at the
// pre-work default despite real progress ("start-task never got its initial
// in-progress flip confirmed").
function taskLinkAddonReasons(link, state, departed, hasProgress = true) {
  const mark = departed ? { departedBranch: true } : {};
  if (link.linkIsStale) {
    return [createReason(
      'task.link-stale',
      'the branch cache points to a task already marked done',
      {
        cachedTaskRef: link.cachedTaskRef,
        cachedStatus: link.cachedStatus || null,
        cachedState: link.cachedTaskState || null,
        ...mark,
      },
      `task:${JSON.stringify(link.cachedTaskRef)}`,
    )];
  }
  if (link.statusIsTodo && hasProgress) {
    return [createReason(
      'task.status-not-started',
      `status is still cached as ${JSON.stringify(String(link.cachedStatus).slice(0, 120))} despite real progress`,
      { cachedStatus: link.cachedStatus, cachedTaskRef: link.cachedTaskRef, ...mark },
      `baseline:${state.lastSyncTime || 0}:status:${link.cachedStatus}`,
    )];
  }
  return [];
}

// When edits land on branch A and the user switches to B before Stop fires,
// the hook still owes A one reconciliation. Dirty records are branch-tagged,
// so evaluate the departed branch before establishing B's baseline. The task
// link, due-date reasons, and add-ons are now literally the active path's
// (see readTaskLink above); only the volume triggers differ, because A is no
// longer checked out and has no working tree to inspect.
function checkDepartedBranch(repoPath, branch, state, config, now, thresholds, isCwdRepo, sessionId) {
  if (createExclusionPolicy(config, { root: repoPath }).record({ repo: repoPath, branch, taskRef: state.taskRefByBranch?.[branch] })) return null;
  const { dirtyFileThreshold, minutesThreshold } = thresholds;
  const link = readTaskLink(repoPath, branch, state, config);
  const { taskRef, linkIsStale, linkedAndStarted } = link;
  const dirtyFiles = readDirtyFiles(repoPath, branch);
  const dirtyCount = dirtyFiles.length;
  const minutesSinceSync = (now - state.lastSyncTime) / 60000;
  const branchHead = localBranchHead(repoPath, branch);
  const headMoved = state.lastSyncCommit && branchHead && branchHead !== state.lastSyncCommit;
  const isDefaultBranch = defaultBranchNames(repoPath, config).has(branch);
  const reasons = [];

  if (!linkedAndStarted) {
    if (dirtyCount >= dirtyFileThreshold) reasons.push(createReason(
      'work.edited-files',
      `${dirtyCount} files changed before switching branches (threshold ${dirtyFileThreshold})`,
      {
        changedFileCount: dirtyCount,
        threshold: dirtyFileThreshold,
        changedFiles: dirtyFiles.slice(0, 20).map((file) => path.relative(repoPath, file)),
        changedFilesTruncated: dirtyFiles.length > 20,
        departedBranch: true,
        lastCheckedAt: state.lastSyncTime,
      },
      `baseline:${state.lastSyncTime || 0}`,
    ));
    if (!isDefaultBranch && dirtyCount > 0 && minutesSinceSync >= minutesThreshold) reasons.push(createReason(
      'work.reconcile-overdue',
      `${Math.round(minutesSinceSync)}min since the last check (${minutesThreshold}min threshold)`,
      { minutesSinceCheck: Math.round(minutesSinceSync), thresholdMinutes: minutesThreshold, lastCheckedAt: state.lastSyncTime, departedBranch: true },
      `baseline:${state.lastSyncTime || 0}`,
    ));
    if (!isDefaultBranch && headMoved) reasons.push(createReason(
      'work.commit-landed',
      'a commit landed before switching branches',
      { previousHead: state.lastSyncCommit, currentHead: branchHead, departedBranch: true },
      `head:${state.lastSyncCommit || 'none'}->${branchHead || 'none'}`,
    ));
  }
  reasons.push(...dueDateReasons(link, now, true));
  const hasDepartedProgress = dirtyCount > 0 || (!isDefaultBranch && Boolean(headMoved));
  if (reasons.length > 0) reasons.push(...taskLinkAddonReasons(link, state, true, hasDepartedProgress));
  // "Nothing to report" is not "nothing happened". Sub-threshold edits on the
  // departed branch used to be dropped along with its dirty rows and its
  // baseline cursor, so 4 dirty files on A (threshold 5) -> switch to B ->
  // return to A -> 3 more files never became the 7-file drift it actually is.
  // preserveEvidence already exists for the snoozed/ignored case and does
  // exactly the right thing here: keep A's branch-tagged rows and its baseline
  // so the next Stop on A sees the aggregate.
  //
  // Only where those triggers are still LIVE, though. A linked-and-started
  // branch has every file-volume trigger suppressed above, so accumulating
  // more rows can never produce a reason on it — and with no nudge there is no
  // progress check, so no mark-checked ever clears them either. Preserving
  // them would make the branch switch (the one remaining thing that truncates
  // dirty.log) a no-op forever, leaving an unbounded log every subsequent hook
  // fire reads and parses in full. Clear those, as before: evidence nothing
  // can consume is a leak, not a memory. The switch back to reporting is
  // automatic — if the link later goes stale or falls back to `to do`, the
  // triggers re-arm and fresh edits aggregate again from that point.
  if (reasons.length === 0) {
    return { finding: null, preserveEvidence: !linkedAndStarted && dirtyCount > 0 };
  }
  const visibility = visibleFinding({
    repoPath,
    branch,
    taskRef,
    reasons,
    now,
    sessionId,
    isCwdRepo,
    staleLink: linkIsStale,
    nudgeMode: config.nudgeMode === 'auto' ? 'auto' : 'remind',
    config,
  });
  if (visibility.finding) {
    const pending = sessionPendingNudge(state, sessionId);
    if (pending && pending.since >= visibility.snoozeExpiry) {
      const sameOccurrence = !pending.id || pending.id === visibility.finding.id;
      if (sameOccurrence && now - pending.since < COOLDOWN_MS) {
        return { finding: null, preserveEvidence: false };
      }
    }
  }
  return { finding: visibility.finding, preserveEvidence: visibility.evidenceSuppressed };
}

// Runs the full drift check for one repo and, as a side effect, writes that
// repo's own state.json (baseline establish, branch-switch reset, or
// pendingNudge bookkeeping) exactly like the single-repo version of this hook
// always did — factored out so it can run once for the session's cwd repo
// and again for every other repo this session touched. Returns null when
// there's nothing to report (disabled, first-time baseline, still in
// cooldown, or no trip condition), otherwise the finding.
// `config` is injectable because the Stop path has already resolved this
// repository's root and read its layered configuration; re-reading here cost
// another `rev-parse --show-toplevel` per repo inside a five-second budget.
// Callers that hold no config still get the old behavior.
function checkRepoDrift(repoPath, now, isCwdRepo, sessionId, { config: resolvedConfig = null } = {}) {
  const config = resolvedConfig || loadProjectConfig(repoPath);
  if (config.enabled === false || createExclusionPolicy(config, { root: repoPath }).record({ repo: repoPath }) || config.nudgesEnabled === false) return null; // repo deliberately kept outside workflow nudges

  const { path: p, data: state } = readState(repoPath);
  if (!p) return null; // not (or no longer) a git repo

  const branch = currentBranch(repoPath);
  if (createExclusionPolicy(config, { root: repoPath }).record({ repo: repoPath, branch, taskRef: state.taskRefByBranch?.[branch] })) return null;
  // Detached HEAD is not a drift scope. In particular, never pass its null
  // branch through readDirtyFiles(), where null intentionally means an
  // aggregate/debug read. A detached Stop must leave every named branch's
  // baseline, rows, and cooldown untouched for reattachment.
  if (!branch) return null;
  const normalizedNudges = normalizeNudgeConfig(config, {
    dirtyFileThreshold: DEFAULT_DIRTY_FILE_THRESHOLD,
    minutesThreshold: DEFAULT_MINUTES_THRESHOLD,
    startedMinutesThreshold: DEFAULT_STARTED_MINUTES_THRESHOLD,
  });
  const nudgeMode = normalizedNudges.mode;
  const { dirtyFileThreshold, minutesThreshold, startedMinutesThreshold } = normalizedNudges;

  // Branch switch: reset the drift baseline for the new branch. Doesn't
  // touch taskRefByBranch/taskDueDateByBranch — those caches are legitimately
  // branch-keyed already. First reconcile tracked work on the branch being
  // left; otherwise an edit+switch within one turn silently discards it.
  if (branch && state.lastKnownBranch && state.lastKnownBranch !== branch) {
    const departedBranch = state.lastKnownBranch;
    const departed = checkDepartedBranch(
      repoPath,
      departedBranch,
      state,
      config,
      now,
      { dirtyFileThreshold, minutesThreshold },
      isCwdRepo,
      sessionId,
    );
    updateState(repoPath, (current) => {
      let baselines = suppressedBranchBaselines(current);
      if (departed?.preserveEvidence) {
        baselines = {
          ...baselines,
          [departedBranch]: {
            lastSyncTime: state.lastSyncTime,
            lastSyncCommit: typeof state.lastSyncCommit === 'string' ? state.lastSyncCommit : null,
          },
        };
      } else {
        baselines = Object.fromEntries(Object.entries(baselines).filter(([name]) => name !== departedBranch));
      }
      const incoming = Object.hasOwn(baselines, branch) ? baselines[branch] : null;
      const next = withoutLegacyPendingNudge({
        ...current,
        lastKnownBranch: branch,
        lastSyncTime: incoming ? incoming.lastSyncTime : now,
        lastSyncCommit: incoming ? incoming.lastSyncCommit : currentHead(repoPath),
        suppressedNudgeBaselineByBranch: baselines,
        // A branch switch resets only THIS invocation's cooldown scope —
        // other sessions' cooldowns stay put.
        pendingNudgeBySession: (() => {
          const bySession = current.pendingNudgeBySession && typeof current.pendingNudgeBySession === 'object'
            && !Array.isArray(current.pendingNudgeBySession)
            ? { ...current.pendingNudgeBySession }
            : {};
          if (typeof sessionId === 'string' && sessionId) delete bySession[sessionId];
          return bySession;
        })(),
      });
      if (!(typeof sessionId === 'string' && sessionId)) delete next.pendingNudgeNoSession;
      return next;
    }, { clearDirty: departed?.preserveEvidence ? false : departedBranch });
    return departed?.finding || null;
  }

  // First time we've ever seen this repo: establish a baseline, don't
  // nudge immediately just because there was no prior check.
  if (!state.lastSyncTime) {
    updateState(repoPath, (current) => ({ ...current, lastKnownBranch: branch, lastSyncTime: now, lastSyncCommit: currentHead(repoPath) }));
    return null;
  }

  const dirtyFiles = readDirtyFiles(repoPath, branch);
  const dirtyCount = dirtyFiles.length;
  const minutesSinceSync = (now - state.lastSyncTime) / 60000;
  const head = currentHead(repoPath);
  const headMoved = state.lastSyncCommit && head && head !== state.lastSyncCommit;

  // What this branch's cached task link MEANS — shared verbatim with the
  // departed-branch path, which is the whole point of readTaskLink.
  const link = readTaskLink(repoPath, branch, state, config);
  const { taskRef, linkIsStale, statusIsInProgress, linkedAndStarted } = link;

  // The volume triggers (files changed / commit landed / time since last
  // check) exist to catch a task that was never LINKED or never FLIPPED off
  // its pre-work "todo" status. Once both are resolved — linked AND already in
  // progress — they have nothing actionable left to surface: firing on every
  // commit only forces an expensive scope-creep look that, for a healthy task,
  // finds nothing, so it just nags through normal active work. Observed live:
  // a linked, in-progress task nudged on every burst, each forcing a full
  // (~8min) reconciliation that concluded "no action needed" — because
  // mark-checked re-arms the baseline after each one. So suppress the volume
  // triggers once the task is linked-and-started. Genuine drift still
  // surfaces: the due-date reasons below fire regardless, and the no-task /
  // status-still-todo / stale-link paths keep the volume triggers active
  // exactly when they ARE actionable. Scope creep is caught at finish-task and
  // on-demand ("am I scope creeping?"), not by per-commit nagging.
  // An in-review task stays fully silent — re-nudging it every few hours is
  // pure noise (observed live: 86e25h47a/86e2fnkj8/86e2fqdh5, all in review,
  // nagged purely on elapsed time). A workspace with a differently-named
  // active status can set statusAliases.inProgress.

  // Resolve custom default branches from local remote-HEAD refs, with an
  // explicit config override for repositories whose remote HEAD is absent.
  // This stays network-free while avoiding false no-task nudges on trunk/develop.
  const isDefaultBranch = defaultBranchNames(repoPath, config).has(branch);

  const reasons = [];
  if (isDefaultBranch) {
    // On the default branch, a landed commit alone is almost always a merge,
    // not untracked task work — never nag that (it would fire on every merge to
    // main). But real uncommitted work sitting on the default branch IS someone
    // working directly on main, which this skill's whole model says wants its
    // own branch + task; surface that. Use the actual git uncommitted count,
    // not dirty.log: dirty.log counts tool-edits-since-reconcile and gets zeroed
    // by every reconcile, so it kept undercounting (2 of 10) and staying quiet —
    // observed live, real work on cuernavaca's `main` went un-nudged. Skip
    // entirely if a started task is somehow legitimately cached on main.
    const uncommitted = countUncommitted(repoPath);
    if (!linkedAndStarted && uncommitted >= dirtyFileThreshold) reasons.push(createReason(
      'work.uncommitted-files',
      `${uncommitted} uncommitted files on integration branch ${JSON.stringify(branch)} (threshold ${dirtyFileThreshold})`,
      { uncommittedFileCount: uncommitted, threshold: dirtyFileThreshold, branch, integrationBranch: true, lastCheckedAt: state.lastSyncTime },
      `baseline:${state.lastSyncTime || 0}`,
    ));
  } else if (linkedAndStarted) {
    // Known-started task: no per-edit / per-commit nagging. Keep ONE rare
    // periodic reconcile, but ONLY while in progress — that's the sole state
    // with a forward transition the hook can't see itself ("a PR opened, so
    // this should move to review"). Suppressing that look outright left
    // in-progress tasks with open PRs un-nudged indefinitely (86e2fnkj8);
    // firing it for tasks already at review just nagged healthy work every
    // few hours (86e25h47a et al.). In progress -> silent through bursts, one
    // look every few hours; review or later -> fully silent.
    if (statusIsInProgress && minutesSinceSync >= startedMinutesThreshold) {
      reasons.push(createReason(
        'work.reconcile-overdue',
        `${Math.round(minutesSinceSync)}min since the last check (${startedMinutesThreshold}min threshold for started work)`,
        { minutesSinceCheck: Math.round(minutesSinceSync), thresholdMinutes: startedMinutesThreshold, lastCheckedAt: state.lastSyncTime, linkedAndStarted: true },
        `baseline:${state.lastSyncTime || 0}`,
      ));
    }
  } else {
    if (dirtyCount >= dirtyFileThreshold) reasons.push(createReason(
      'work.edited-files',
      `${dirtyCount} files changed since the last check (threshold ${dirtyFileThreshold})`,
      {
        changedFileCount: dirtyCount,
        threshold: dirtyFileThreshold,
        changedFiles: dirtyFiles.slice(0, 20).map((file) => path.relative(repoPath, file)),
        changedFilesTruncated: dirtyFiles.length > 20,
        lastCheckedAt: state.lastSyncTime,
      },
      `baseline:${state.lastSyncTime || 0}`,
    ));
    if (minutesSinceSync >= minutesThreshold) reasons.push(createReason(
      'work.reconcile-overdue',
      `${Math.round(minutesSinceSync)}min since the last check (${minutesThreshold}min threshold)`,
      { minutesSinceCheck: Math.round(minutesSinceSync), thresholdMinutes: minutesThreshold, lastCheckedAt: state.lastSyncTime },
      `baseline:${state.lastSyncTime || 0}`,
    ));
    if (headMoved) reasons.push(createReason(
      'work.commit-landed',
      `HEAD moved from ${(state.lastSyncCommit || 'unknown').slice(0, 12)} to ${(head || 'unknown').slice(0, 12)}`,
      { previousHead: state.lastSyncCommit, currentHead: head },
      `head:${state.lastSyncCommit || 'none'}->${head || 'none'}`,
    ));
  }
  reasons.push(...dueDateReasons(link, now, false));
  // The add-ons attach to an already-tripped reason, so they only run once
  // something else has fired; "despite real progress" requires actual edits or
  // commits rather than elapsed time alone.
  const hasProgress = dirtyCount > 0 || (!isDefaultBranch && Boolean(headMoved));
  if (reasons.length > 0) reasons.push(...taskLinkAddonReasons(link, state, false, hasProgress));

  if (reasons.length === 0) return null;

  const { finding, snoozeExpiry } = visibleFinding({
    repoPath,
    branch,
    taskRef,
    reasons,
    now,
    sessionId,
    isCwdRepo,
    staleLink: linkIsStale,
    nudgeMode,
    config,
  });
  if (!finding) return null;

  const pending = sessionPendingNudge(state, sessionId);
  if (pending && pending.since >= snoozeExpiry) {
    const sameOccurrence = !pending.id || pending.id === finding.id;
    if (sameOccurrence && now - pending.since < COOLDOWN_MS) return null;
  }

  updateState(repoPath, (current) => {
    const next = withoutLegacyPendingNudge({
      ...current,
      lastKnownBranch: branch,
      pendingNudgeBySession: nextPendingNudges(current, sessionId, finding.id, now),
    });
    if (!(typeof sessionId === 'string' && sessionId)) next.pendingNudgeNoSession = { id: finding.id, since: now };
    return next;
  });

  return finding;
}

// Unresolved pending transitions in one repository, as findings. Separate
// from checkRepoDrift on purpose: a transition is scoped to the branch it was
// observed on — which may no longer be checked out, or may no longer exist
// after `gh pr merge --delete-branch` — and it must surface even when the
// branch's task is linked and started, where every drift volume trigger is
// deliberately silent. `ownOnly` limits a repository this session reached only
// through the registry (no recent activity) to the transitions this session
// itself observed, matching the drift rule that such a repository receives
// commit reconciliation without manufacturing a new nudge scope.
function checkPendingTransitions(repoPath, config, now, isCwdRepo, sessionId, { ownOnly = false } = {}) {
  if (config.enabled === false || config.nudgesEnabled === false) return [];
  const exclusions = createExclusionPolicy(config, { root: repoPath });
  if (exclusions.record({ repo: repoPath })) return [];
  const { path: p, data: state } = readState(repoPath);
  if (!p) return [];
  const results = [];
  for (const { transition, link } of pendingTransitions(state, config, now)) {
    if (ownOnly && transition.sessionId !== sessionId) continue;
    if (exclusions.record({ repo: repoPath, branch: transition.branch, taskRef: link.taskRef })) continue;
    // A transition inside its resurface interval is not delivered again, but
    // it is still an OUTSTANDING finding: the Stop's ledger write replaces
    // this repository's active findings, so leaving it out would silently
    // drop the finding the user was just shown (and its advertised ID).
    const reason = transitionReason(transition, link, repoPath, config);
    const { finding, snoozeExpiry } = visibleFinding({
      repoPath,
      branch: transition.branch,
      taskRef: link.taskRef,
      reasons: [reason],
      now,
      sessionId,
      isCwdRepo,
      staleLink: false,
      nudgeMode: config.nudgeMode === 'auto' ? 'auto' : 'remind',
      config,
    });
    if (finding) {
      const deliver = !surfacedRecently(transition, sessionId, now, snoozeExpiry);
      results.push({ finding, guidance: transitionGuidance(transition, link, repoPath), id: transition.id, deliver });
    }
  }
  const delivered = results.filter((result) => result.deliver).map((result) => result.id);
  if (delivered.length > 0) {
    updateState(repoPath, (current) => markSurfaced(current, delivered, sessionId, now));
  }
  return results;
}

// Codex's Stop event is the one hook type across all three tools that
// requires JSON on stdout for every exit-0 run, no-op included — "Plain text
// output is invalid for this event" (developers.openai.com/codex/hooks,
// confirmed live: an empty-stdout no-op here surfaced to the user verbatim
// as "hook returned invalid stop hook JSON output"). Claude Code and Cursor
// don't require this, but `{ continue: true }` is a harmless no-op for both
// of them too — safe to always emit it instead of truly silent-returning.
function noop() {
  process.stdout.write(JSON.stringify({ continue: true }));
}

// Cursor stop hooks understand followup_message; Claude Code and Codex use
// decision/reason. Codex's Stop schema is strict (deny_unknown_fields) —
// followup_message is rejected as "invalid stop hook JSON" even when the
// payload is otherwise valid JSON (confirmed live Jul 2026). The output
// shape follows the explicit --host argument (B-99): this hook was the last
// one inferring its host from stdin fields, and wrong detection here is
// user-visible as that exact Codex error.
function writeDriftNudge(message) {
  if (resolveHost() === 'cursor') {
    process.stdout.write(JSON.stringify({ followup_message: message }));
  } else {
    process.stdout.write(JSON.stringify({ decision: 'block', reason: message }));
  }
}

let input = '';
// Decode as UTF-8 across chunk boundaries. Concatenating raw Buffers
// stringifies each chunk independently, so a multi-byte codepoint split
// across a pipe boundary (routine for a tool_input larger than ~64KiB)
// becomes U+FFFD. The JSON structure is ASCII, so the parse still
// succeeds and the corruption lands silently inside the values.
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  try {
    const data = JSON.parse(input);
    const sessionId = resolveSessionId(data);
    if (isSessionPaused(sessionId)) return noop();
    const cwd = resolveCwd(data);
    const now = Date.now();
    const hookDeadline = now + 4_500;
    const hookTool = resolveToolArg(process.argv.slice(2));

    const findings = [];
    // Outstanding findings kept in the ledger without being delivered again
    // (transitions inside their resurface interval).
    const quietFindings = [];
    const transitionGuidanceLines = [];
    const seenRepoPaths = new Set();

    // One `rev-parse --show-toplevel` and one layered config read PER REPO,
    // reused by the disabled check, the commit reconciler, and the drift
    // check. Each of those used to resolve both for itself: a single Stop
    // spent five root resolutions per session repo, inside the same
    // five-second budget as every other probe below.
    const checkRepo = (root, config, isCwdRepo, shouldCheckDrift) => {
      const checkoutDeadline = Math.min(hookDeadline, Date.now() + MAX_CHECKOUT_SLICE_MS);
      reconcileSessionCommits(root, sessionId, hookTool, now, {
        context: { root, config, deadline: checkoutDeadline },
      });
      const finding = shouldCheckDrift
        ? checkRepoDrift(root, now, isCwdRepo, sessionId, { config })
        : null;
      if (finding) findings.push(finding);
      for (const transition of checkPendingTransitions(root, config, now, isCwdRepo, sessionId, { ownOnly: !shouldCheckDrift })) {
        if (!transition.deliver) {
          quietFindings.push(transition.finding);
          continue;
        }
        findings.push(transition.finding);
        transitionGuidanceLines.push(transition.guidance);
      }
    };

    const cwdRepoRoot = repoRoot(cwd);
    if (sessionId && cwdRepoRoot) registerSessionRepo(sessionId, cwdRepoRoot, now);
    const repoDetails = sessionId
      ? readSessionRepoDetails(sessionId)
      : { repos: [], recentRepos: new Set() };
    const candidates = repoDetails.repos;
    if (cwdRepoRoot && !candidates.includes(cwdRepoRoot)) candidates.unshift(cwdRepoRoot);

    // Registry order is least-recently-attempted first. Updating an attempt
    // even when a checkout is missing or slow moves the durable rotation to
    // its successor, while its untouched cursor remains available next cycle.
    for (const recordedRepoPath of candidates) {
      if (hookDeadline - Date.now() < MIN_CHECKOUT_RECONCILE_ALLOWANCE_MS) break;
      const isCwdRepo = recordedRepoPath === cwdRepoRoot;
      const resolved = isCwdRepo ? cwdRepoRoot : repoRoot(recordedRepoPath, {
        timeoutMs: Math.max(1, Math.min(MAX_CHECKOUT_SLICE_MS, hookDeadline - Date.now())),
      });
      if (sessionId) markSessionRepoAttempted(sessionId, recordedRepoPath, Date.now());
      if (!resolved || seenRepoPaths.has(resolved)) continue;
      seenRepoPaths.add(resolved);
      const config = loadProjectConfigAtRoot(resolved);
      if (config.enabled === false || createExclusionPolicy(config, { root: resolved }).record({ repo: resolved })) continue;
      checkRepo(resolved, config, isCwdRepo,
        isCwdRepo || repoDetails.recentRepos.has(recordedRepoPath) || repoDetails.recentRepos.has(resolved));
    }

    // Nothing to deliver means no ledger write either, so a quiet finding
    // recorded earlier simply stays where it is.
    if (findings.length === 0) return noop();

    recordActiveFindings(sessionId, [...findings, ...quietFindings], now);

    const driftFindings = findings.filter((f) => !f.reasons.some((reason) => reason.code === TRANSITION_REASON));
    const anyAuto = driftFindings.some((f) => f.nudgeMode === 'auto');
    const anyMissingTask = driftFindings.some((f) => !f.taskRef);

    const lines = findings.map(formatFinding).join('\n');
    // Actionable-only output contract. The trip reasons above decide when to
    // LOOK, not what to SAY — a trigger firing (files changed, time elapsed, a
    // commit landed) is just a cue to reconcile the task against reality, most
    // often silently. The check may reason over the heuristics internally, but
    // must surface output ONLY when it finds something the user needs to act on
    // (a follow-up ticket worth filing, a status/date change to propose, real
    // work with no ticket). A clean check is silence, or one line at most —
    // never a narrated bill of health ("not scope creep", "status looks fine",
    // "no date risk"). This is the fix for the hook feeling verbose/disruptive:
    // it speaks only when someone needs to listen. Restated here at the point
    // the nudge fires; the canonical version lives in SKILL.md's "Progress
    // checks" section.
    const SILENCE_CLAUSE = ' Surface ONLY findings that need the user to act. If nothing does, stay silent or say so in a single line — never narrate a clean check or list what you ruled out ("not scope creep", "status looks fine").'
      + ' Brevity governs what you SAY, never what you CHECK: do not assert a task\'s status you have not fetched this turn (no "likely still to do" — look it up or don\'t claim it), and when proposing a status apply the full heuristics — a non-draft open PR means review, not in progress.';
    let directive = '';
    if (driftFindings.length > 0 && anyAuto) {
      directive = 'Before responding to the user\'s next message, run a DALE progress check now for each flagged repo above — fetch the task where one exists, diff since last check, apply the heuristics doc (including the date-risk section for any due-date reason listed)'
        + (anyMissingTask ? '. For any repo with no task linked, draft a proposed task (title + description) from the actual diff/commits and work it through with the user' : '')
        + '. Do not apply any status/date/comment/task-creation change without the user\'s explicit approval, same as always — this only automates the analysis, not the write.'
        + SILENCE_CLAUSE;
    } else if (driftFindings.length > 0) {
      directive = 'Consider a quick progress check on the flagged repo(s) above.' + SILENCE_CLAUSE;
    }
    // Transitions are observed facts, not drift heuristics, so their
    // directive is never the soft "consider" wording and never says "stay
    // silent": the user has to see the proposed change to decide it.
    if (transitionGuidanceLines.length > 0) {
      directive += `${directive ? '\n' : ''}Pending task-status transitions — surface each to the user now, whatever the nudge mode:\n`
        + transitionGuidanceLines.map((line) => `- ${line}`).join('\n')
        + '\nNever apply a status change without the user\'s explicit approval. If you already proposed exactly this change in this turn and are waiting for the user\'s answer, say so in one line and stop.';
    }

    const message = `DALE: ${findings.length} actionable workflow finding${findings.length > 1 ? 's' : ''} detected at ${new Date(now).toISOString()}:\n${lines}\n${directive}`;

    writeDriftNudge(message);
  } catch {
    // Malformed stdin or an unexpected throw — still fail silent in the
    // sense of never surfacing an error to the user, but Codex's Stop event
    // needs valid JSON regardless, so noop() rather than truly nothing.
    noop();
  }
});
