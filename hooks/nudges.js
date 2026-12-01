'use strict';

// Explainable nudge model and control ledger.
//
// The ledger is deliberately separate from repository drift state. Snoozing
// or ignoring a workflow finding must never affect deny-destructive.js, and a
// malformed control file must fail toward showing an extra nudge rather than
// suppressing one forever or blocking an edit.

const crypto = require('node:crypto');
const fs = require('node:fs');
const { createExclusionFilter } = require('../scripts/exclusions.js');
const os = require('node:os');
const path = require('node:path');
const { withDirectoryLock } = require('../scripts/directory-lock.js');
const { atomicWriteJson } = require('../scripts/atomic-write.js');
const { isRecord } = require('../scripts/records.js');
const { PROVIDERS } = require('../scripts/task-refs.js');
const { PENDING_NUDGE_COOLDOWN_MS } = require('./state');

const NUDGE_STATE_PATH = process.env.DALE_NUDGE_STATE
  || path.join(os.homedir(), '.dale', 'nudge-state.json');
const SCHEMA_VERSION = 1;
const ACTIVE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const SNOOZE_MIN_MS = 60 * 1000;
const SNOOZE_MAX_MS = 7 * 24 * 60 * 60 * 1000;
const CONTROL_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const LOCK_TIMEOUT_MS = 4_000;

const REASON_DETAILS = Object.freeze({
  'work.uncommitted-files': 'Uncommitted work on an integration branch can be lost or merged without task context.',
  'work.edited-files': 'Material code changes may no longer match the linked task or may have no task at all.',
  'work.reconcile-overdue': 'The cached task and repository context may be too old to reflect current progress.',
  'work.commit-landed': 'Committed progress may not yet be reflected in the linked task.',
  'task.due-overdue': 'The task may need a date, scope, or blocker decision.',
  'task.due-soon': 'The remaining time may be tight relative to the work still in progress.',
  'task.status-not-started': 'The task still appears unstarted even though repository evidence shows progress.',
  'task.link-stale': 'Fresh work should not remain attributed to a task that is already complete.',
  'task.status-transition-pending': 'A pull-request lifecycle change was observed, and the linked task\'s status does not reflect it yet.',
});

function finiteTimestamp(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function boundedString(value, maximum = 4096) {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum ? value : null;
}

function validSessionId(value) {
  return boundedString(value) && !['__proto__', 'constructor', 'prototype'].includes(value);
}

function normalizeReason(reason) {
  if (!isRecord(reason)) return null;
  const code = boundedString(reason.code, 100);
  if (!code || !Object.hasOwn(REASON_DETAILS, code)) return null;
  const observed = boundedString(reason.observed, 1000);
  if (!observed || !isRecord(reason.evidence)) return null;
  let serialized;
  try { serialized = JSON.stringify(reason.evidence); } catch { return null; }
  if (serialized.length > 16_000) return null;
  const occurrenceKey = boundedString(reason.occurrenceKey, 2000);
  if (!occurrenceKey) return null;
  return {
    code,
    observed,
    matters: REASON_DETAILS[code],
    evidence: reason.evidence,
    occurrenceKey,
  };
}

function createReason(code, observed, evidence, occurrenceKey) {
  return normalizeReason({ code, observed, evidence, occurrenceKey });
}

// Display-boundary validation, deliberately NOT scripts/task-refs.js
// canonicalization: findings echo the ref as the user/state recorded it, and
// canonicalizing here would change finding output (and therefore finding
// IDs) for cosmetic gain. Matching/grouping call sites use task-refs.
function normalizeTaskRef(taskRef) {
  const key = isRecord(taskRef) ? boundedString(taskRef.key, 1000) : null;
  return isRecord(taskRef)
    && PROVIDERS.includes(taskRef.provider)
    && key && !/[\0\r\n]/.test(key)
    ? { provider: taskRef.provider, key }
    : null;
}

function providerFrom(config, taskRef) {
  if (taskRef && PROVIDERS.includes(taskRef.provider)) return taskRef.provider;
  const configured = config?.tracker?.provider;
  return PROVIDERS.includes(configured) ? configured : null;
}

function supportedActions({ sessionId, repoPath, branch, taskRef, config, id }) {
  const actions = [];
  if (sessionId) {
    actions.push({ id: 'explain', command: 'explain dale', mutation: false });
    actions.push({ id: 'snooze', command: `snooze finding ${id} for 2 hours`, mutation: false });
    actions.push({ id: 'ignore', command: `ignore finding ${id} once`, mutation: false });
  }
  actions.push({ id: 'reconcile', command: 'reconcile now', mutation: false });
  if (!taskRef) {
    actions.push({
      id: 'link', command: 'link this branch to a task', mutation: false,
      resultingMutationRequiresApproval: true,
      payloadRequired: ['provider', 'task reference', 'repository', 'branch'],
    });
    // Every currently implemented provider supports task creation. When no
    // provider is configured, omit the action instead of promising a workflow
    // whose target is unknown.
    if (providerFrom(config, taskRef)) {
      actions.push({
        id: 'draft', command: 'draft a task from this work', mutation: false,
        creationRequiresApproval: true,
      });
    }
  }
  if (sessionId) actions.push({ id: 'pause', command: 'pause dale', mutation: false });
  if (sessionId) {
    actions.push({
      id: 'disable', command: `disable nudges for repository in finding ${id}`, mutation: true,
      approvalRequired: true,
      payload: {
        operation: 'merge-repository-config',
        path: path.join(repoPath, '.dale.json'),
        changes: { nudgesEnabled: false },
      },
    });
  }
  return actions;
}

function findingId({ repoPath, branch, reasons }) {
  const signature = JSON.stringify({
    repository: repoPath,
    branch: branch || null,
    reasons: reasons.map((reason) => [reason.code, reason.occurrenceKey]),
  });
  return `nudge-${crypto.createHash('sha256').update(signature).digest('hex').slice(0, 20)}`;
}

function createFinding({ repoPath, branch, taskRef, reasons, observedAt, sessionId, isCwdRepo, staleLink, nudgeMode, config }) {
  const normalizedReasons = reasons.map(normalizeReason).filter(Boolean);
  if (!boundedString(repoPath) || normalizedReasons.length === 0 || !finiteTimestamp(observedAt)) return null;
  const id = findingId({ repoPath, branch, reasons: normalizedReasons });
  const normalizedSessionId = validSessionId(sessionId) ? sessionId : null;
  const normalizedTaskRef = normalizeTaskRef(taskRef);
  const provider = providerFrom(config, normalizedTaskRef);
  const finding = {
    id,
    observedAt,
    scope: {
      sessionId: normalizedSessionId,
      repository: repoPath,
      branch: boundedString(branch) || null,
    },
    reasons: normalizedReasons,
    provider,
    taskRef: normalizedTaskRef,
    supportedActions: supportedActions({ sessionId: normalizedSessionId, repoPath, branch, taskRef: normalizedTaskRef, config, id }),
    isCwdRepo: !!isCwdRepo,
    staleLink: !!staleLink,
    nudgeMode: nudgeMode === 'auto' ? 'auto' : 'remind',
  };
  return finding;
}

function normalizeFinding(finding, sessionId, now) {
  if (!isRecord(finding)) return null;
  const id = boundedString(finding.id, 100);
  if (!id || !/^nudge-[a-f0-9]{20}$/.test(id)) return null;
  if (!finiteTimestamp(finding.observedAt) || now - finding.observedAt > ACTIVE_MAX_AGE_MS || finding.observedAt > now + 60_000) return null;
  if (!isRecord(finding.scope)) return null;
  const repository = boundedString(finding.scope.repository);
  const branch = finding.scope.branch === null ? null : boundedString(finding.scope.branch, 1000);
  if (!repository || !path.isAbsolute(repository) || (finding.scope.branch !== null && !branch)) return null;
  if (finding.scope.sessionId !== sessionId) return null;
  const reasons = Array.isArray(finding.reasons) ? finding.reasons.map(normalizeReason).filter(Boolean) : [];
  if (reasons.length === 0) return null;
  if (findingId({ repoPath: repository, branch, reasons }) !== id) return null;
  const taskRef = normalizeTaskRef(finding.taskRef);
  if (createExclusionFilter().record({ repo: repository, branch, taskRef })) return null;
  const provider = PROVIDERS.includes(finding.provider)
    ? finding.provider
    : taskRef?.provider || null;
  // Never trust cached action labels or payloads. Rebuild them from validated
  // scope/provider facts so malformed state cannot inject a command or revive
  // a capability this provider does not support.
  const supported = supportedActions({
    sessionId,
    repoPath: repository,
    branch,
    taskRef,
    config: { tracker: { provider } },
    id,
  });
  return {
    id,
    observedAt: finding.observedAt,
    scope: { sessionId, repository, branch },
    reasons,
    provider,
    taskRef,
    supportedActions: supported,
    isCwdRepo: !!finding.isCwdRepo,
    staleLink: !!finding.staleLink,
    nudgeMode: finding.nudgeMode === 'auto' ? 'auto' : 'remind',
  };
}

function emptyState() {
  return { version: SCHEMA_VERSION, sessions: {}, branchSnoozes: [] };
}

function readRawState() {
  if (!fs.existsSync(NUDGE_STATE_PATH)) return emptyState();
  try {
    const parsed = JSON.parse(fs.readFileSync(NUDGE_STATE_PATH, 'utf8'));
    return isRecord(parsed) && parsed.version === SCHEMA_VERSION && isRecord(parsed.sessions)
      ? parsed
      : emptyState();
  } catch {
    return emptyState();
  }
}

function normalizeReasonCodes(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((code) => typeof code === 'string' && Object.hasOwn(REASON_DETAILS, code)))].sort();
}

function normalizeSnoozeWindow(entry, now, retentionMs = 0) {
  if (!isRecord(entry)) return null;
  if (!finiteTimestamp(entry.createdAt) || !finiteTimestamp(entry.expiresAt)) return null;
  const duration = entry.expiresAt - entry.createdAt;
  if (entry.createdAt > now + 60_000 || entry.expiresAt + retentionMs <= now
    || duration < SNOOZE_MIN_MS || duration > SNOOZE_MAX_MS
    || now - entry.createdAt > CONTROL_MAX_AGE_MS) return null;
  const repository = boundedString(entry.repository);
  const branch = entry.branch === null ? null : boundedString(entry.branch, 1000);
  if (!repository || !path.isAbsolute(repository) || (entry.branch !== null && !branch)) return null;
  return { createdAt: entry.createdAt, expiresAt: entry.expiresAt, repository, branch };
}

function normalizeSnooze(entry, now) {
  const window = normalizeSnoozeWindow(entry, now);
  if (!window || !boundedString(entry.id, 100)) return null;
  const reasonCodes = normalizeReasonCodes(entry.reasonCodes);
  return reasonCodes.length ? { ...window, id: entry.id, reasonCodes } : null;
}

function normalizeBranchSnoozes(entries, now) {
  if (!Array.isArray(entries)) return [];
  // The expiry also ends any preceding nudge cooldown for this branch.
  // Keep it long enough that those cooldowns cannot become active again.
  return entries.map((entry) => normalizeSnoozeWindow(entry, now, PENDING_NUDGE_COOLDOWN_MS))
    .filter((entry) => entry?.branch);
}

function matchesBranch(snooze, repository, branch) {
  return snooze.repository === repository && snooze.branch === branch;
}

function branchSnoozeExpiry(controls, repository, branch) {
  let expiresAt = 0;
  for (const entry of controls.branchSnoozes) {
    if (matchesBranch(entry, repository, branch)) expiresAt = Math.max(expiresAt, entry.expiresAt);
  }
  return expiresAt;
}

function normalizeIgnore(entry, now) {
  if (!isRecord(entry) || !/^nudge-[a-f0-9]{20}$/.test(entry.findingId || '')) return null;
  const duration = entry.expiresAt - entry.createdAt;
  if (!finiteTimestamp(entry.createdAt) || !finiteTimestamp(entry.expiresAt)
    || entry.createdAt > now + 60_000 || entry.expiresAt <= now
    || duration <= 0 || duration > ACTIVE_MAX_AGE_MS
    || now - entry.createdAt > CONTROL_MAX_AGE_MS) return null;
  return { findingId: entry.findingId, createdAt: entry.createdAt, expiresAt: entry.expiresAt };
}

function normalizeSession(value, sessionId, now) {
  if (!isRecord(value)) return { active: [], snoozes: [], ignores: [] };
  return {
    active: Array.isArray(value.active)
      ? value.active.map((finding) => normalizeFinding(finding, sessionId, now)).filter(Boolean).slice(-20)
      : [],
    snoozes: Array.isArray(value.snoozes)
      ? value.snoozes.map((entry) => normalizeSnooze(entry, now)).filter(Boolean).slice(-100)
      : [],
    ignores: Array.isArray(value.ignores)
      ? value.ignores.map((entry) => normalizeIgnore(entry, now)).filter(Boolean).slice(-100)
      : [],
  };
}

function compactState(state, now) {
  const sessions = Object.create(null);
  const branchSnoozes = normalizeBranchSnoozes(state.branchSnoozes, now);
  for (const [sessionId, value] of Object.entries(isRecord(state.sessions) ? state.sessions : {})) {
    if (!validSessionId(sessionId)) continue;
    const session = normalizeSession(value, sessionId, now);
    session.active = session.active.filter(({ scope }) => !branchSnoozes.some(
      (entry) => entry.expiresAt > now && matchesBranch(entry, scope.repository, scope.branch),
    ));
    if (session.active.length || session.snoozes.length || session.ignores.length) sessions[sessionId] = session;
  }
  return { version: SCHEMA_VERSION, sessions, branchSnoozes };
}

function mutateState(now, mutate) {
  try {
    const result = withDirectoryLock(`${NUDGE_STATE_PATH}.lock`, () => {
      const state = readRawState();
      const next = mutate(state) || state;
      const compacted = compactState(next, now);
      atomicWriteJson(NUDGE_STATE_PATH, compacted);
      return compacted;
    }, { timeoutMs: LOCK_TIMEOUT_MS });
    return result.acquired ? result.value : null;
  } catch {
    return null;
  }
}

function sessionControls(sessionId, now = Date.now()) {
  const state = readRawState();
  const session = normalizeSession(validSessionId(sessionId) ? state.sessions[sessionId] : null, sessionId, now);
  return { ...session, branchSnoozes: normalizeBranchSnoozes(state.branchSnoozes, now) };
}

// A Stop recomputes a repository's findings, so by default this REPLACES the
// session's active findings for each repository in the update. A mid-turn
// writer (the lifecycle hook's immediate notice) passes `replace: false` to
// add its findings without dropping a still-unresolved drift finding there.
function recordActiveFindings(sessionId, findings, now = Date.now(), { replace = true } = {}) {
  if (!validSessionId(sessionId) || !Array.isArray(findings)) return false;
  const incoming = findings.map((finding) => normalizeFinding(finding, sessionId, now)).filter(Boolean);
  if (incoming.length === 0) return false;
  const updatedRepos = new Set(incoming.map((finding) => finding.scope.repository));
  return !!mutateState(now, (state) => {
    const session = normalizeSession(state.sessions[sessionId], sessionId, now);
    // Replace active findings only for repositories represented in this update
    // so multi-repo sessions retain unresolved findings from other repositories.
    const preserved = replace
      ? session.active.filter((finding) => !updatedRepos.has(finding.scope.repository))
      : session.active;
    const mergedById = new Map();
    for (const finding of [...preserved, ...incoming]) mergedById.set(finding.id, finding);
    state.sessions[sessionId] = { ...session, active: [...mergedById.values()].slice(-20) };
    return state;
  });
}

function activeFindings(sessionId, now = Date.now()) {
  return sessionControls(sessionId, now).active;
}

function snoozeBranch(repository, branch, durationMs, now = Date.now()) {
  const entry = normalizeSnoozeWindow({ repository, branch, createdAt: now, expiresAt: now + durationMs }, now);
  if (!entry?.branch) return null;
  const result = mutateState(now, (state) => {
    state.branchSnoozes = [
      ...normalizeBranchSnoozes(state.branchSnoozes, now).filter((snooze) => !matchesBranch(snooze, repository, branch)),
      entry,
    ];
    return state;
  });
  return result ? entry : null;
}

function snoozeActiveFindings(sessionId, durationMs, now = Date.now(), findingId = null) {
  if (!validSessionId(sessionId) || !Number.isFinite(durationMs) || durationMs < SNOOZE_MIN_MS || durationMs > SNOOZE_MAX_MS) {
    return { ok: false, findings: [] };
  }
  let applied = [];
  let ambiguous = false;
  const result = mutateState(now, (state) => {
    const session = normalizeSession(state.sessions[sessionId], sessionId, now);
    ambiguous = !findingId && session.active.length > 1;
    applied = ambiguous
      ? []
      : session.active.filter((finding) => !findingId || finding.id === findingId);
    if (applied.length === 0) return state;
    const expiresAt = now + durationMs;
    const additions = applied.map((finding) => ({
      id: `snooze-${crypto.randomBytes(8).toString('hex')}`,
      createdAt: now,
      expiresAt,
      repository: finding.scope.repository,
      branch: finding.scope.branch,
      reasonCodes: finding.reasons.map((reason) => reason.code).sort(),
    }));
    state.sessions[sessionId] = {
      ...session,
      active: session.active.filter((finding) => !applied.some((selected) => selected.id === finding.id)),
      snoozes: [...session.snoozes, ...additions].slice(-100),
    };
    return state;
  });
  if (result && applied.length > 0) {
    // Clear this session's pending-nudge cooldown for each affected
    // repository so snooze expiry, rather than the two-hour debounce,
    // controls when an unresolved finding may surface again. Other sessions'
    // cooldowns (and the anonymous no-session one) are not this snooze's to
    // clear.
    try {
      const { updateState, withoutLegacyPendingNudge } = require('./state');
      for (const finding of applied) {
        updateState(finding.scope.repository, (state) => {
          const bySession = state.pendingNudgeBySession && typeof state.pendingNudgeBySession === 'object'
            && !Array.isArray(state.pendingNudgeBySession)
            ? { ...state.pendingNudgeBySession }
            : {};
          delete bySession[sessionId];
          return withoutLegacyPendingNudge({ ...state, pendingNudgeBySession: bySession });
        });
      }
    } catch {
      // A lost cooldown reset can cause a delayed repeat, never unsafe work.
    }
  }
  return {
    ok: !!result && applied.length > 0,
    ambiguous: !!result && ambiguous,
    findings: applied,
    expiresAt: now + durationMs,
  };
}

function ignoreActiveFindings(sessionId, now = Date.now(), findingId = null) {
  if (!validSessionId(sessionId)) return { ok: false, findings: [] };
  let applied = [];
  let ambiguous = false;
  const result = mutateState(now, (state) => {
    const session = normalizeSession(state.sessions[sessionId], sessionId, now);
    ambiguous = !findingId && session.active.length > 1;
    applied = ambiguous
      ? []
      : session.active.filter((finding) => !findingId || finding.id === findingId);
    if (applied.length === 0) return state;
    const additions = applied.map((finding) => ({
      findingId: finding.id,
      createdAt: now,
      expiresAt: now + ACTIVE_MAX_AGE_MS,
    }));
    state.sessions[sessionId] = {
      ...session,
      active: session.active.filter((finding) => !applied.some((selected) => selected.id === finding.id)),
      ignores: [...session.ignores, ...additions].slice(-100),
    };
    return state;
  });
  return { ok: !!result && applied.length > 0, ambiguous: !!result && ambiguous, findings: applied };
}

function suppressedReasonCodes(controls, repository, branch, now, expiresAt = branchSnoozeExpiry(controls, repository, branch)) {
  if (expiresAt > now) {
    return new Set(Object.keys(REASON_DETAILS));
  }
  const codes = new Set();
  for (const snooze of controls.snoozes) {
    if (snooze.repository !== repository || snooze.branch !== (branch || null)) continue;
    for (const code of snooze.reasonCodes) codes.add(code);
  }
  return codes;
}

function isFindingIgnored(sessionId, findingId, now = Date.now(), controls = null) {
  return (controls || sessionControls(sessionId, now)).ignores.some((entry) => entry.findingId === findingId);
}

// `reasonCode` narrows the retirement to findings that carry that reason —
// resolving one branch's status transition must not also retire an unrelated
// drift finding on the same branch.
function clearActiveFindings(repository, branch = null, now = Date.now(), { reasonCode = null } = {}) {
  if (!boundedString(repository) || !fs.existsSync(NUDGE_STATE_PATH)) return false;
  return !!mutateState(now, (state) => {
    for (const [sessionId, value] of Object.entries(state.sessions)) {
      const session = normalizeSession(value, sessionId, now);
      session.active = session.active.filter((finding) => (
        finding.scope.repository !== repository || (branch !== null && finding.scope.branch !== branch)
        || (reasonCode !== null && !finding.reasons.some((reason) => reason.code === reasonCode))
      ));
      state.sessions[sessionId] = session;
    }
    return state;
  });
}

function parseSnoozeDuration(text) {
  const match = String(text || '').trim().replace(/[.!?]+$/, '').trim().match(/^(\d+(?:\.\d+)?)\s*(minutes?|mins?|m|hours?|hrs?|h|days?|d)$/i);
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const multiplier = unit.startsWith('d') ? 86_400_000 : (unit.startsWith('h') ? 3_600_000 : 60_000);
  const milliseconds = amount * multiplier;
  if (!Number.isFinite(milliseconds) || milliseconds < SNOOZE_MIN_MS || milliseconds > SNOOZE_MAX_MS) return null;
  return milliseconds;
}

function formatDuration(milliseconds) {
  if (milliseconds % 86_400_000 === 0) return `${milliseconds / 86_400_000} day${milliseconds === 86_400_000 ? '' : 's'}`;
  if (milliseconds % 3_600_000 === 0) return `${milliseconds / 3_600_000} hour${milliseconds === 3_600_000 ? '' : 's'}`;
  return `${milliseconds / 60_000} minute${milliseconds === 60_000 ? '' : 's'}`;
}

function formatFinding(finding) {
  const where = finding.isCwdRepo
    ? `branch "${finding.scope.branch || 'this branch'}"`
    : `${JSON.stringify(path.basename(finding.scope.repository))} (branch "${finding.scope.branch || 'unknown'}")`;
  const taskPart = finding.taskRef
    ? `${finding.taskRef.provider} task ${finding.taskRef.key}`
    : (finding.staleLink ? 'previously-linked task is done — no active task' : 'no task linked');
  const reasonLines = finding.reasons.map((reason) => (
    `  [${reason.code}] Observed: ${reason.observed} Why it matters: ${reason.matters}`
  ));
  const actionLabels = finding.supportedActions.map((action) => `\`${action.command}\``);
  const mutationPayloads = finding.supportedActions
    .filter((action) => action.approvalRequired && isRecord(action.payload))
    .map((action) => `  Approval-gated ${action.id} payload: ${JSON.stringify(action.payload)}`);
  return [
    `- ${where} — ${taskPart} (finding ${finding.id})`,
    ...reasonLines,
    `  Available actions: ${actionLabels.join('; ')}`,
    ...mutationPayloads,
  ].join('\n');
}

module.exports = {
  createReason,
  createFinding,
  formatFinding,
  recordActiveFindings,
  activeFindings,
  sessionControls,
  branchSnoozeExpiry,
  snoozeBranch,
  snoozeActiveFindings,
  ignoreActiveFindings,
  suppressedReasonCodes,
  isFindingIgnored,
  clearActiveFindings,
  parseSnoozeDuration,
  formatDuration,
};
