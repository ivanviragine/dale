#!/usr/bin/env node
import { createExclusionFilter } from './exclusions.js';
// DALE — run this once a progress check / finish-task
// actually completes, so the Stop hook's drift signal resets in lockstep.
//
// Centralized here instead of the skill hand-editing state.json directly:
// dirty.log is a separate append-only file (see hooks/state.js) that the
// skill has no other reason to know about. Resetting state.json's
// lastSyncCommit/cooldown fields alone leaves dirty.log's accumulated count
// untouched — nothing else clears it outside a branch switch — so the
// dirty-file threshold stays permanently tripped even right after a real
// progress check resolves everything.
//
// Also caches the provider-aware task reference, raw status, normalized state,
// and due date the check just fetched, keyed by the current branch. This keeps
// the Stop hook from re-nudging a task whose real state it can't see: the hook
// never calls a task provider, so it can only reason from this cache. A reconcile that
// reset the baseline WITHOUT recording the fetched status left the hook blind
// — it kept re-nagging healthy in-review tasks because their cached status was
// empty or stale (observed live on 86e25h47a/86e2fnkj8/86e2fqdh5, all "in
// review" while their caches read empty / "in progress"). Resetting the
// baseline and recording what was just fetched are the same event; doing them
// in one call is what stops them drifting apart.

// Two hook-owned stores, both retired by this one command: per-repo state
// (state.json + dirty.log) and the machine-wide nudge finding ledger.
// Importing their owners is the documented hook-ownership exception (see the
// "Per-repo state is hook-owned by design" clause in docs/ARCHITECTURE.md) —
// retiring the drift baseline and retiring the findings raised from it are one
// event, and re-deriving either file's format here is how they drift apart.
import { updateState, readState, currentHead, currentBranch, withoutLegacyPendingNudge } from '../hooks/state.js';
import { loadProjectConfigAtRoot, repoRoot } from './project-config.js';
import { parseCliOptions } from './cli-args.mjs';
import { cliErrorEnvelope, EXIT_FAILURE } from './cli-exit-codes.mjs';
import { PROVIDERS, tryCanonicalTaskRef } from './task-refs.js';
import { compact } from './text.mjs';
import nudges from '../hooks/nudges.js';
// The pending status-transition fields of state.json, retired through their
// owner for the same reason: recording the task facts that satisfy a
// transition and retiring that transition are one event.
import transitions from '../hooks/transitions.js';

const { clearActiveFindings } = nudges;
const {
  readTransitions, removeTransitions, taskLinkForBranch, transitionSatisfied,
} = transitions;
const TRANSITION_REASON = 'task.status-transition-pending';
const TRANSITION_ID = /^tr-[a-f0-9]{20}$/;

// --status is untrusted provider data (a ClickUp custom status name reaches
// it verbatim), it is cached in state.json, and the Stop hook renders the
// cached value. Every other collection module routes provider strings
// through text.mjs before they reach a rendered surface; this one accepted
// any non-empty string of any length, newlines included. The bound is the
// same 240 the reports use.
const STATUS_MAX = 240;

function parseArgs(argv) {
  const { options } = parseCliOptions(argv, {
    '--task': { key: 'task', kind: 'value' },
    '--provider': { key: 'provider', kind: 'value' },
    '--status': { key: 'status', kind: 'value' },
    '--state': { key: 'state', kind: 'value' },
    '--due': { key: 'due', kind: 'value' },
    '--resolve-transition': { key: 'resolveTransition', kind: 'value' },
  });
  return { task: null, provider: null, status: null, state: null, due: undefined, resolveTransition: null, ...options };
}

function parseDue(value) {
  if (value === 'null') return null;
  if (!value.trim()) throw new Error('--due must be a non-negative epoch timestamp or literal null');
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error('--due must be a non-negative epoch timestamp or literal null');
  }
  return parsed;
}

// The shared structured failure body on stdout with the rest of this
// command's JSON, and EXIT_FAILURE rather than 1 (which means "partial":
// nothing here half-succeeds — the state write is one locked update).
function fail(error, code) {
  console.log(JSON.stringify(cliErrorEnvelope(error, { code })));
  process.exitCode = EXIT_FAILURE;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    fail(error, 'INVALID_INPUT');
    return;
  }

  const { task, provider, state: taskState, due, resolveTransition } = args;
  if (resolveTransition !== null && !TRANSITION_ID.test(resolveTransition)) {
    fail('--resolve-transition requires a transition ID of the form tr-<20 hex characters>', 'INVALID_INPUT');
    return;
  }
  // Whether the flag was SUPPLIED is read from the raw argument; whether it
  // is usable is read from the normalized one, so `--status "\n"` fails as a
  // bad value instead of quietly turning a task reconciliation into a bare
  // mark-checked.
  const status = args.status === null ? null : compact(args.status, STATUS_MAX, { ellipsis: true });
  const suppliedTaskFact = task !== null || [provider, args.status, taskState].some((value) => value !== null) || due !== undefined;
  const providerIsValid = PROVIDERS.includes(provider);
  if (suppliedTaskFact && (!task || !providerIsValid || !['open', 'done'].includes(taskState) || !status || due === undefined)) {
    fail('--task requires --provider <clickup|github|markdown>, --status, --state <open|done>, and --due <epoch-ms-or-null>', 'INVALID_INPUT');
    return;
  }
  const canonicalTask = task !== null ? tryCanonicalTaskRef({ provider, key: task }) : null;
  if (suppliedTaskFact && !canonicalTask) {
    fail(`--task must be a valid ${provider} task reference`, 'INVALID_INPUT');
    return;
  }
  const normalizedTask = canonicalTask?.key ?? null;

  let normalizedDue;
  if (normalizedTask) {
    try {
      normalizedDue = parseDue(due);
    } catch (error) {
      fail(error, 'INVALID_INPUT');
      return;
    }
  }

  const cwd = process.cwd();
  const branch = currentBranch(cwd);
  const head = currentHead(cwd);
  // `--resolve-transition` alone records a decision about ONE transition —
  // typically on a branch that is no longer checked out, or no longer exists.
  // It is not a progress check of the current branch, so it must not reset
  // that branch's baseline, dirty evidence, or findings: doing so silently
  // marked unrelated work on the new branch as checked.
  const resolutionOnly = resolveTransition !== null && !suppliedTaskFact;

  if (!head) {
    fail('not a git repository', 'GIT_WORKTREE_REQUIRED');
    return;
  }
  if (!branch && !resolutionOnly) {
    fail('cannot mark-checked on a detached HEAD; check out a branch first', 'DETACHED_HEAD');
    return;
  }

  const root = repoRoot(cwd) || cwd;
  const config = loadProjectConfigAtRoot(root);
  if (createExclusionFilter({ root, config }).record({ repo: root, path: cwd, branch, taskRef: normalizedTask ? { provider, key: normalizedTask } : null })) {
    fail('This work is excluded from DALE', 'EXCLUDED');
    return;
  }
  const now = Date.now();
  // An unknown transition ID is refused before anything is written: it is a
  // typo, or a transition something else already retired, and either way the
  // caller asked to record a decision about a transition that is not here.
  if (resolveTransition !== null
    && !readTransitions(readState(cwd).data, now).some((transition) => transition.id === resolveTransition)) {
    fail(`no pending transition ${resolveTransition} in this worktree`, 'TRANSITION_NOT_FOUND');
    return;
  }
  let retiredTransitions = [];
  let remainingTransitions = [];
  const describe = (transition, outcome) => ({
    id: transition.id, branch: transition.branch, event: transition.event, outcome,
  });
  const remaining = (state) => readTransitions(state, now).map((transition) => ({
    id: transition.id, branch: transition.branch, event: transition.event,
  }));

  if (resolutionOnly) {
    const resolved = updateState(cwd, (state) => {
      const { state: next, removed } = removeTransitions(state, (transition) => transition.id === resolveTransition, now);
      retiredTransitions = removed.map((transition) => describe(transition, 'resolved'));
      remainingTransitions = remaining(next);
      return next;
    });
    if (!resolved.updated) {
      fail('could not acquire the repository state lock', 'STATE_LOCK_UNAVAILABLE');
      return;
    }
    const repository = repoRoot(cwd) || cwd;
    for (const branchName of new Set(retiredTransitions.map((transition) => transition.branch))) {
      clearActiveFindings(repository, branchName, now, { reasonCode: TRANSITION_REASON });
    }
    console.log(JSON.stringify({
      ok: true,
      resolutionOnly: true,
      branch: branch || null,
      retiredTransitions,
      pendingTransitions: remainingTransitions,
    }));
    return;
  }

  const result = updateState(cwd, (state) => {
    const suppressedBaselines = state.suppressedNudgeBaselineByBranch
      && typeof state.suppressedNudgeBaselineByBranch === 'object'
      && !Array.isArray(state.suppressedNudgeBaselineByBranch)
      ? Object.fromEntries(Object.entries(state.suppressedNudgeBaselineByBranch)
        .filter(([candidate]) => candidate !== branch))
      : {};
    const next = withoutLegacyPendingNudge({
      ...state,
      lastKnownBranch: branch,
      lastSyncTime: now,
      lastSyncCommit: head,
      // mark-checked runs outside the hook protocol and has no trustworthy
      // session ID. Preserve session-scoped cooldowns rather than clearing
      // unrelated active sessions in this worktree; only the anonymous
      // (no-session) cooldown resets along with the baseline.
      pendingNudgeBySession: state.pendingNudgeBySession && typeof state.pendingNudgeBySession === 'object'
        && !Array.isArray(state.pendingNudgeBySession)
        ? { ...state.pendingNudgeBySession }
        : {},
      suppressedNudgeBaselineByBranch: suppressedBaselines,
    });
    delete next.pendingNudgeNoSession;

    // A task reconciliation is accepted only as a complete fact set. A bare
    // mark-checked call therefore preserves the cached provider, task
    // reference, status, state, and due date.
    if (normalizedTask) {
      next.taskRefByBranch = {
        ...(state.taskRefByBranch || {}),
        [branch]: { provider, key: normalizedTask },
      };
    }
    if (status) next.taskStatusByBranch = { ...(state.taskStatusByBranch || {}), [branch]: status };
    if (taskState) next.taskStateByBranch = { ...(state.taskStateByBranch || {}), [branch]: taskState };
    if (due !== undefined) {
      next.taskDueDateByBranch = {
        ...(state.taskDueDateByBranch || {}),
        [branch]: normalizedDue,
      };
    }
    // Retire every transition the cached facts now satisfy (on any branch —
    // a satisfied row anywhere is dead weight), plus the one whose decision
    // the caller is recording. Unsatisfied transitions stay pending: a check
    // that merely looked at the task, without moving it or recording the
    // user's decision, has not resolved the lifecycle change.
    const { state: retired, removed } = removeTransitions(next, (transition) => (
      transition.id === resolveTransition
      || transitionSatisfied(transition.event, taskLinkForBranch(next, transition.branch), config)
    ), now);
    retiredTransitions = removed.map((transition) => describe(transition, transition.id === resolveTransition ? 'resolved' : 'satisfied'));
    remainingTransitions = remaining(retired);
    return retired;
  }, { clearDirty: branch });

  if (!result.updated) {
    fail('could not acquire the repository state lock', 'STATE_LOCK_UNAVAILABLE');
  } else {
    const repository = repoRoot(cwd) || cwd;
    clearActiveFindings(repository, branch, now);
    for (const branchName of new Set(retiredTransitions.map((transition) => transition.branch))) {
      if (branchName !== branch) clearActiveFindings(repository, branchName, now, { reasonCode: TRANSITION_REASON });
    }
    console.log(JSON.stringify({
      ok: true,
      branch,
      lastSyncTime: now,
      lastSyncCommit: head,
      cachedTask: normalizedTask || undefined,
      cachedProvider: provider || undefined,
      cachedStatus: status || undefined,
      cachedState: taskState || undefined,
      retiredTransitions,
      pendingTransitions: remainingTransitions,
    }));
  }
}

main();
