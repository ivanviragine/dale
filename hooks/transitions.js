'use strict';

// Pending task-status transitions: the per-worktree store that makes a
// pull-request lifecycle change OBSERVED by a tool hook (track-lifecycle.js)
// stay visible until the linked task's status has actually been reconciled
// with it.
//
// Ownership: these are two fields of the hook-owned state.json, so this
// module owns their format, bounds, and policy, exactly as hooks/state.js
// owns the rest of that file and hooks/nudges.js owns the finding ledger.
// Writers go through state.js's locked updateState; scripts/mark-checked.mjs
// imports this module to retire transitions — the same documented
// hook-ownership exception it already uses for those two stores.
//
// state.json fields:
//   pendingTransitionsByBranch: {
//     "<branch>": {
//       id, event, observedAt, source, tool, sessionId,
//       pullRequest: { repository, number, url } | null,
//       surfacedAt: { "<sessionId>": epoch-ms }
//     }
//   }
//   pullRequestByBranch: { "<branch>": { repository, number, url, observedAt } }
//
// Policy, in one place:
//  - One pending transition per branch. A newer lifecycle event supersedes
//    the older one (opened -> merged needs one decision, done, not two).
//  - A transition is SATISFIED — and disappears without anyone resolving it —
//    when the branch's cached task facts (written only by mark-checked from a
//    real provider fetch) already show the workflow state the event implies.
//    A completed task satisfies every event: done is terminal.
//  - Otherwise it stays pending until mark-checked records satisfying facts,
//    or `mark-checked --resolve-transition <id>` records the user's decision
//    (applied on a branch that no longer exists, or explicitly declined), or
//    it ages out after TRANSITION_MAX_AGE_MS.
//  - The hook never decides a status. It records that the PR moved; the
//    agent verifies with `activity reconcile` and every mutation stays
//    approval-gated.

const crypto = require('node:crypto');
const path = require('node:path');
const { isRecord } = require('../scripts/records.js');
const { normalizedStatusAliasValues, primaryStatusAlias, resolveWorkflowStatuses } = require('../scripts/clickup-status-aliases.js');
const { normalizeWorkflowStatus } = require('../scripts/config-validation.js');
const { branchTaskRefs, tryCanonicalTaskRef } = require('../scripts/task-refs.js');

const TRANSITIONS_KEY = 'pendingTransitionsByBranch';
const PULL_REQUESTS_KEY = 'pullRequestByBranch';
const TRANSITION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// Shorter than the two-hour drift cooldown on purpose: a transition is an
// observed fact about this task, not a heuristic that work MAY have drifted,
// so an unanswered one comes back within the working session.
const TRANSITION_RESURFACE_MS = 30 * 60 * 1000;
const MAX_TRANSITION_BRANCHES = 20;
const MAX_PULL_REQUEST_BRANCHES = 50;
const MAX_SURFACED_SESSIONS = 20;

const EVENT_POLICY = Object.freeze({
  'pr-opened': { target: 'review', workflowOnly: true, describe: 'opened for review' },
  // A draft PR means the work is in progress — not yet in review, and no
  // longer to do — so it expects the in-progress status, as going back to
  // draft does. An explicit blocker (the blocked status) stands.
  'pr-opened-draft': { target: 'inProgress', workflowOnly: true, describe: 'opened as a draft' },
  'pr-ready': { target: 'review', workflowOnly: true, describe: 'marked ready for review' },
  'pr-draft': { target: 'inProgress', workflowOnly: true, describe: 'converted back to a draft' },
  'pr-merged': { target: 'done', workflowOnly: false, describe: 'merged' },
});

const WORKFLOW_PROVIDERS = new Set(['clickup']);
const TRANSITION_REASON = 'task.status-transition-pending';

function boundedString(value, maximum) {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum ? value : null;
}

function finiteTimestamp(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

// Branch names and session IDs both become object keys in state.json.
function validKey(value, maximum = 1000) {
  return boundedString(value, maximum) && !['__proto__', 'constructor', 'prototype'].includes(value);
}

function validBranch(branch) {
  return validKey(branch);
}

function normalizePullRequest(value) {
  if (!isRecord(value)) return null;
  const repository = typeof value.repository === 'string' && /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(value.repository)
    ? value.repository
    : null;
  const number = Number.isInteger(value.number) && value.number > 0 ? value.number : null;
  const url = boundedString(value.url, 500) && /^https?:\/\/\S+\/pull\/\d+$/.test(value.url) ? value.url : null;
  if (!repository && !number) return null;
  return { repository, number, url };
}

function normalizeTransition(branch, value, now) {
  if (!validBranch(branch) || !isRecord(value)) return null;
  const id = typeof value.id === 'string' && /^tr-[a-f0-9]{20}$/.test(value.id) ? value.id : null;
  if (!id || !Object.hasOwn(EVENT_POLICY, value.event)) return null;
  if (!finiteTimestamp(value.observedAt) || value.observedAt > now + 60_000 || now - value.observedAt > TRANSITION_MAX_AGE_MS) return null;
  const surfacedAt = {};
  if (isRecord(value.surfacedAt)) {
    const entries = Object.entries(value.surfacedAt)
      .filter(([session, at]) => validKey(session, 500) && finiteTimestamp(at) && at <= now + 60_000)
      .sort(([, a], [, b]) => b - a)
      .slice(0, MAX_SURFACED_SESSIONS);
    for (const [session, at] of entries) surfacedAt[session] = at;
  }
  return {
    branch,
    id,
    event: value.event,
    observedAt: value.observedAt,
    source: boundedString(value.source, 100) || 'unknown',
    tool: boundedString(value.tool, 200) || 'unknown',
    sessionId: boundedString(value.sessionId, 500),
    pullRequest: normalizePullRequest(value.pullRequest),
    surfacedAt,
  };
}

function serializeTransition(transition) {
  const { branch, ...rest } = transition;
  return rest;
}

// Every valid, unexpired pending transition, newest first. Malformed rows
// read as absent: a corrupt entry costs one missed reminder, never a crash
// in the hook that reads it.
function readTransitions(state, now = Date.now()) {
  const source = isRecord(state) && isRecord(state[TRANSITIONS_KEY]) ? state[TRANSITIONS_KEY] : {};
  return Object.entries(source)
    .map(([branch, value]) => normalizeTransition(branch, value, now))
    .filter(Boolean)
    .sort((a, b) => b.observedAt - a.observedAt);
}

function withTransitions(state, transitions) {
  const next = { ...state };
  const kept = transitions.slice(0, MAX_TRANSITION_BRANCHES);
  if (kept.length === 0) {
    delete next[TRANSITIONS_KEY];
    return next;
  }
  next[TRANSITIONS_KEY] = Object.fromEntries(kept.map((transition) => [transition.branch, serializeTransition(transition)]));
  return next;
}

function transitionId({ repoPath, branch, event, pullRequest, observedAt }) {
  const material = JSON.stringify([repoPath, branch, event, pullRequest?.repository || null, pullRequest?.number || null, observedAt]);
  return `tr-${crypto.createHash('sha256').update(material).digest('hex').slice(0, 20)}`;
}

function readPullRequests(state, now = Date.now()) {
  const source = isRecord(state) && isRecord(state[PULL_REQUESTS_KEY]) ? state[PULL_REQUESTS_KEY] : {};
  const entries = [];
  for (const [branch, value] of Object.entries(source)) {
    if (!validBranch(branch) || !isRecord(value)) continue;
    const pullRequest = normalizePullRequest(value);
    if (!pullRequest?.number || !finiteTimestamp(value.observedAt) || value.observedAt > now + 60_000) continue;
    entries.push({ branch, ...pullRequest, observedAt: value.observedAt });
  }
  return entries.sort((a, b) => b.observedAt - a.observedAt);
}

function recordPullRequest(state, branch, pullRequest, now) {
  const normalized = normalizePullRequest(pullRequest);
  if (!validBranch(branch) || !normalized?.number) return state;
  const entries = readPullRequests(state, now).filter((entry) => entry.branch !== branch
    && !(entry.number === normalized.number && entry.repository === normalized.repository));
  entries.unshift({ branch, ...normalized, observedAt: now });
  return {
    ...state,
    [PULL_REQUESTS_KEY]: Object.fromEntries(entries.slice(0, MAX_PULL_REQUEST_BRANCHES).map(({ branch: name, ...rest }) => [name, rest])),
  };
}

// The branch a PR number was last observed on in this worktree, from the
// PR map or a still-pending transition. Null when this checkout never saw it:
// an unattributed PR event is not guessed onto whatever branch is current.
function branchForPullRequest(state, { repository = null, number }, now = Date.now()) {
  if (!Number.isInteger(number)) return null;
  const sameRepository = (candidate) => !repository || !candidate || candidate === repository;
  const mapped = readPullRequests(state, now).find((entry) => entry.number === number && sameRepository(entry.repository));
  if (mapped) return mapped.branch;
  const pending = readTransitions(state, now).find((transition) => (
    transition.pullRequest?.number === number && sameRepository(transition.pullRequest.repository)
  ));
  return pending ? pending.branch : null;
}

// Supersede the branch's previous transition with this one.
function recordTransition(state, transition, now) {
  const normalized = normalizeTransition(transition.branch, transition, now);
  if (!normalized) return state;
  const others = readTransitions(state, now).filter((entry) => entry.branch !== normalized.branch);
  return withTransitions(state, [normalized, ...others]);
}

function removeTransitions(state, shouldRemove, now = Date.now()) {
  const removed = [];
  const kept = [];
  for (const transition of readTransitions(state, now)) {
    if (shouldRemove(transition)) removed.push(transition);
    else kept.push(transition);
  }
  return { state: removed.length ? withTransitions(state, kept) : state, removed };
}

// A host payload with no resolvable session identity shares one key, the way
// check-progress's pendingNudgeNoSession does, so the resurface interval
// still holds instead of an anonymous Stop re-surfacing on every turn.
const NO_SESSION_KEY = ':no-session';

function surfaceKey(sessionId) {
  return validKey(sessionId, 500) ? sessionId : NO_SESSION_KEY;
}

function markSurfaced(state, ids, sessionId, now) {
  if (ids.length === 0) return state;
  const key = surfaceKey(sessionId);
  const selected = new Set(ids);
  return withTransitions(state, readTransitions(state, now).map((transition) => (
    selected.has(transition.id)
      ? { ...transition, surfacedAt: { ...transition.surfacedAt, [key]: now } }
      : transition
  )));
}

function surfacedRecently(transition, sessionId, now, since = 0) {
  const at = transition.surfacedAt[surfaceKey(sessionId)];
  return finiteTimestamp(at) && at >= since && now - at < TRANSITION_RESURFACE_MS;
}

function workflowStatuses(config) {
  return resolveWorkflowStatuses(config?.tracker?.clickup?.statusAliases);
}

function aliasValues(config, name, fallback) {
  return normalizedStatusAliasValues(workflowStatuses(config)[name], fallback);
}

function aliasLabel(config, name, fallback) {
  return primaryStatusAlias(workflowStatuses(config)[name], fallback) || fallback;
}

// What the branch's task link means for a transition. The same reading rules
// as check-progress's readTaskLink: the authoritative branch cache first, the
// Conservative branch-token fallback second, and a cached done task makes the
// link stale (new work there needs a new task, not a status change).
function taskLinkForBranch(state, branch) {
  const cachedTaskRef = tryCanonicalTaskRef(state?.taskRefByBranch?.[branch]);
  const rawStatus = state?.taskStatusByBranch?.[branch];
  const cachedStatus = typeof rawStatus === 'string' ? rawStatus : null;
  const rawState = state?.taskStateByBranch?.[branch];
  const cachedState = rawState === 'open' || rawState === 'done' ? rawState : null;
  const fallback = cachedTaskRef ? null : (branchTaskRefs(branch)[0]?.taskRef ?? null);
  return {
    taskRef: cachedTaskRef || fallback,
    fromCache: !!cachedTaskRef,
    cachedStatus: cachedTaskRef ? cachedStatus : null,
    cachedState: cachedTaskRef ? cachedState : null,
  };
}

function providerFor(link, config) {
  return link.taskRef?.provider || (typeof config?.tracker?.provider === 'string' ? config.tracker.provider : null);
}

// Whether an event implies a change the provider can even represent. GitHub
// Issues and Markdown are binary (open/done): only a merge moves them.
function eventApplies(event, provider) {
  const policy = EVENT_POLICY[event];
  if (!policy || !provider) return false;
  return !policy.workflowOnly || WORKFLOW_PROVIDERS.has(provider);
}

// True when the cached facts already show the state the event implies.
function transitionSatisfied(event, link, config) {
  const provider = providerFor(link, config);
  if (!eventApplies(event, provider)) return true;
  if (link.cachedState === 'done') return true;
  const status = normalizeWorkflowStatus(link.cachedStatus);
  const is = (name, fallback) => !!status && aliasValues(config, name, fallback).includes(status);
  if (provider === 'clickup' && is('done', 'done')) return true;
  switch (EVENT_POLICY[event].target) {
    case 'review': return is('review', 'in review');
    case 'inProgress': return is('inProgress', 'in progress') || is('blocked', 'blocked');
    default: return false; // done: handled above
  }
}

function expectedStatusLabel(event, provider, config) {
  const target = EVENT_POLICY[event]?.target;
  if (target === 'done') return provider === 'clickup' ? aliasLabel(config, 'done', 'done') : 'done';
  if (target === 'review') return aliasLabel(config, 'review', 'in review');
  return aliasLabel(config, 'inProgress', 'in progress');
}

// Unresolved transitions with their live task link: expired, malformed,
// excluded-by-caller, and already-satisfied rows are filtered out here so the
// Stop hook, mark-checked, and work-context all agree on what is pending.
function pendingTransitions(state, config, now = Date.now()) {
  return readTransitions(state, now)
    .map((transition) => ({ transition, link: taskLinkForBranch(state, transition.branch) }))
    .filter(({ transition, link }) => !transitionSatisfied(transition.event, link, config));
}

function shellQuote(value) {
  const text = String(value);
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`;
}

const SCRIPTS_DIR = path.resolve(__dirname, '..', 'scripts');

// The exact follow-up commands for one transition. Absolute script paths and
// an explicit subshell `cd`, so they are correct from any session cwd and for
// a transition observed in another repository of this session.
function transitionCommands(transition, repoPath, link) {
  const inRepo = (script, args) => `(cd ${shellQuote(repoPath)} && node ${shellQuote(path.join(SCRIPTS_DIR, script))} ${args.map(shellQuote).join(' ')})`;
  const taskArgs = link.taskRef ? ['--provider', link.taskRef.provider, '--task', link.taskRef.key] : [];
  return {
    reconcile: inRepo('activity.mjs', ['reconcile', '--branch', transition.branch, ...taskArgs]),
    resolve: inRepo('mark-checked.mjs', ['--resolve-transition', transition.id]),
  };
}

function clip(text, maximum) {
  const value = String(text);
  return value.length <= maximum ? value : `${value.slice(0, maximum - 1)}…`;
}

function describeTransition(transition) {
  const pr = transition.pullRequest;
  const name = pr?.number ? `${pr.repository || ''}#${pr.number}` : `for branch ${clip(JSON.stringify(transition.branch), 200)}`;
  return `pull request ${name} was ${EVENT_POLICY[transition.event].describe} via \`${transition.source}\``;
}

function cachedTaskPart(link) {
  if (!link.taskRef) return 'no task is linked to this branch yet';
  const ref = `${link.taskRef.provider} task ${clip(link.taskRef.key, 120)}`;
  if (!link.fromCache) return `${ref} (from the branch name; its status has not been fetched)`;
  if (link.cachedStatus) return `${ref} is still cached as ${clip(JSON.stringify(link.cachedStatus), 140)}`;
  return `${ref} is still cached as ${link.cachedState || 'unknown'}`;
}

// One line for a finding's `observed` text (nudges.js bounds it at 1000).
function transitionSummary(transition, link, config) {
  const provider = providerFor(link, config);
  const expected = expectedStatusLabel(transition.event, provider, config);
  return clip(`${describeTransition(transition)} at ${new Date(transition.observedAt).toISOString()}; `
    + `${cachedTaskPart(link)}, and the workflow now expects ${JSON.stringify(expected)}`, 1000);
}

// The `task.status-transition-pending` finding reason for one transition,
// built in ONE place for both surfaces: the Stop hook's finding and the
// lifecycle hook's immediate notice must carry the same occurrence key, and
// therefore the same finding ID, or a snooze or ignore of the notice the
// user just saw would not apply to the reminder that follows it.
function transitionReason(transition, link, repoPath, config) {
  const { createReason } = require('./nudges');
  const commands = transitionCommands(transition, repoPath, link);
  return createReason(
    TRANSITION_REASON,
    transitionSummary(transition, link, config),
    {
      transitionId: transition.id,
      event: transition.event,
      observedAt: transition.observedAt,
      source: transition.source,
      tool: transition.tool,
      branch: transition.branch,
      pullRequest: transition.pullRequest,
      taskRef: link.taskRef,
      taskLinkSource: link.taskRef ? (link.fromCache ? 'branch-cache' : 'branch-name') : null,
      cachedStatus: link.cachedStatus,
      cachedState: link.cachedState,
      expectedStatus: expectedStatusLabel(transition.event, providerFor(link, config), config),
      reconcileCommand: commands.reconcile,
      resolveCommand: commands.resolve,
    },
    `transition:${transition.id}`,
  );
}

// What the agent must do about one transition. Shared verbatim by the
// immediate PostToolUse context and the Stop hook's directive, so the two
// surfaces can never ask for different follow-ups.
function transitionGuidance(transition, link, repoPath) {
  const commands = transitionCommands(transition, repoPath, link);
  const resolveTask = link.taskRef
    ? ''
    : ' If it resolves no task, offer `link this branch to a task` or `draft a task from this work` instead of a status change.';
  return `Transition ${transition.id} (branch ${clip(JSON.stringify(transition.branch), 200)}): run \`${commands.reconcile}\` now — it verifies the pull request remotely — `
    + 'show the user the set-status suggestion it returns, and apply it only after their explicit approval; then refetch the task and record it with mark-checked from that branch, which retires the transition.'
    + resolveTask
    + ` If the user declines, or the change was applied but the branch is gone, run \`${commands.resolve}\` once they have decided.`;
}

module.exports = {
  EVENT_POLICY,
  MAX_TRANSITION_BRANCHES,
  PULL_REQUESTS_KEY,
  TRANSITION_REASON,
  TRANSITIONS_KEY,
  TRANSITION_MAX_AGE_MS,
  TRANSITION_RESURFACE_MS,
  branchForPullRequest,
  describeTransition,
  eventApplies,
  expectedStatusLabel,
  markSurfaced,
  pendingTransitions,
  providerFor,
  readPullRequests,
  readTransitions,
  recordPullRequest,
  recordTransition,
  removeTransitions,
  surfaceKey,
  surfacedRecently,
  taskLinkForBranch,
  transitionCommands,
  transitionGuidance,
  transitionId,
  transitionReason,
  transitionSatisfied,
  transitionSummary,
};
