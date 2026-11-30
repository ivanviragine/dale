// Pure normalization of GitHub's heterogeneous statusCheckRollup entries.
// Callers must obtain the array through a targeted PR read before using this
// result as CI evidence.

function timestamp(value) {
  const parsed = Date.parse(value || '');
  return Number.isFinite(parsed) ? parsed : null;
}

export function githubActionsIdentity(value) {
  const match = String(value || '').match(/\/actions\/runs\/(\d+)(?:\/job\/(\d+))?(?:[/?#]|$)/);
  const runId = Number(match?.[1]);
  const jobId = Number(match?.[2]);
  return {
    runId: Number.isSafeInteger(runId) ? runId : null,
    jobId: Number.isSafeInteger(jobId) ? jobId : null,
  };
}

function normalizedCheck(check, order) {
  if (!check || typeof check !== 'object') return null;
  const statusContext = check.__typename === 'StatusContext'
    || (typeof check.context === 'string' && typeof check.state === 'string');
  if (statusContext) {
    const state = String(check.state || '').toUpperCase();
    return {
      key: `status:${check.context || order}`,
      order,
      runId: null,
      timestamp: timestamp(check.startedAt || check.createdAt || check.completedAt),
      pending: !['SUCCESS', 'FAILURE', 'ERROR'].includes(state),
      failing: ['FAILURE', 'ERROR'].includes(state),
    };
  }
  const status = String(check.status || '').toUpperCase();
  const conclusion = String(check.conclusion || '').toUpperCase();
  const workflow = String(check.workflowName || '');
  const name = String(check.name || order);
  const { runId, jobId } = githubActionsIdentity(check.detailsUrl);
  const parsedRunAttempt = Number(check.runAttempt ?? check.checkSuite?.workflowRun?.runAttempt);
  const runAttempt = Number.isSafeInteger(parsedRunAttempt) && parsedRunAttempt > 0
    ? parsedRunAttempt
    : null;
  const detailsIdentity = String(check.detailsUrl || '').replace(
    /(\/actions\/runs\/)\d+(?:\/job\/\d+)?(?:[/?#].*)?$/i,
    '$1:run',
  );
  const startedAt = timestamp(check.startedAt);
  const completedAt = timestamp(check.completedAt);
  return {
    key: workflow ? `check:${workflow}:${name}` : `check:${detailsIdentity || order}:${name}`,
    order,
    runId,
    jobId,
    runAttempt,
    timestamp: startedAt ?? completedAt,
    pending: status !== 'COMPLETED',
    failing: status === 'COMPLETED' && !['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(conclusion),
  };
}

export function githubRunIdsNeedingAttemptResolution(checks) {
  if (!Array.isArray(checks)) return [];
  const normalized = checks.map((raw, order) => normalizedCheck(raw, order)).filter(Boolean);
  // Attempt resolution is requested for EVERY run with ambiguous same-key
  // jobs, not just the highest-numbered one — see the note on rerun identity
  // in summarizeGithubChecks below. The extra run IDs are already bounded:
  // both resolveGithubCheckAttempts and resolveGithubCheckAttemptsAsync share
  // one deadline/remainingMs loop and break on exhaustion, so this costs
  // latency up to remoteTimeoutMs(), never an unbounded fan-out.
  const groups = new Map();
  for (const check of normalized) {
    if (check.runId === null || check.jobId === null) continue;
    const groupKey = `${check.key}:run:${check.runId}`;
    const group = groups.get(groupKey) || { runId: check.runId, jobIds: new Set(), unresolved: false };
    group.jobIds.add(check.jobId);
    if (check.runAttempt === null) group.unresolved = true;
    groups.set(groupKey, group);
  }
  return [...new Set([...groups.values()]
    .filter((group) => group.jobIds.size > 1 && group.unresolved)
    .map((group) => group.runId))];
}

// Deliberately has no runId comparison. Two checks only reach this function
// when they share an identity, and identities are partitioned by job — so a
// runId branch here could only ever rank checks ACROSS runs, which is the
// false-green rule this module no longer applies.
function isNewer(check, previous) {
  if (check.timestamp !== null && previous.timestamp !== null && check.timestamp !== previous.timestamp) {
    return check.timestamp > previous.timestamp;
  }
  return check.order > previous.order;
}

function currentAttemptChecks(checks) {
  const unresolved = [];
  const groups = new Map();
  for (const check of checks) {
    if (check.runId === null || check.runAttempt === null) {
      unresolved.push(check);
      continue;
    }
    const groupKey = `${check.key}:run:${check.runId}`;
    const attempts = groups.get(groupKey) || new Map();
    const entries = attempts.get(check.runAttempt) || [];
    entries.push(check);
    attempts.set(check.runAttempt, entries);
    groups.set(groupKey, attempts);
  }

  const current = [...unresolved];
  for (const attempts of groups.values()) {
    let effective = [];
    for (const attempt of [...attempts.keys()].sort((a, b) => a - b)) {
      const replacements = attempts.get(attempt);
      // A full rerun replaces every peer. A single-job rerun replaces only
      // one, even when several distinct jobs share a display name. GitHub
      // exposes no stable cross-attempt job ID, so discard the lowest-risk
      // prior peers first and retain unmatched failures conservatively.
      const replaced = new Set([...effective]
        .sort((a, b) => Number(a.failing) - Number(b.failing)
          || Number(a.pending) - Number(b.pending)
          || a.order - b.order)
        .slice(0, replacements.length));
      effective = [...effective.filter((check) => !replaced.has(check)), ...replacements];
    }
    current.push(...effective);
  }
  return current;
}

// runAttempt is the ONLY rerun signal. "Re-run jobs" creates a new ATTEMPT of
// the same run: run_attempt increments, the run ID is unchanged, and only the
// job ID is new. So two distinct run IDs sharing workflow+job name on one head
// commit are never a rerun chain — they are independent runs (a dual-trigger
// `on: [push, pull_request]`, a workflow_dispatch, a reopen). The old
// "highest runId wins" filter discarded the loser, which reported `passing`
// while a failing, possibly required, check sat on the head commit; mirrored
// ordering produced a false red. currentAttemptChecks already collapses
// genuine reruns via runAttempt, so that filter had no valid case left to
// serve and is gone. This module's policy is conservative false red, never
// false green.
//
// Accepted trade-off: the old filter also hid a run CANCELLED on the same head
// SHA (a `concurrency: cancel-in-progress` group killing the push run when the
// pull_request run starts). normalizedCheck classifies CANCELLED as failing,
// so such a PR now summarizes failing rather than passing. That is a
// conservative false red — exactly what the policy prefers over the false
// green being fixed.
export function summarizeGithubChecks(checks) {
  if (!Array.isArray(checks)) return null;
  const normalized = checks.map((raw, order) => normalizedCheck(raw, order)).filter(Boolean);
  const attemptChecks = currentAttemptChecks(normalized);
  const latest = new Map();
  for (const check of attemptChecks) {
    // A workflow may contain multiple jobs with the same display name, and a
    // job ID is unique across runs — so keying on it keeps same-named jobs
    // distinct within a run AND keeps two independent runs as two entries.
    const identity = check.runId === null
      ? check.key
      : `${check.key}:job:${check.jobId ?? `entry-${check.order}`}`;
    const previous = latest.get(identity);
    if (!previous || isNewer(check, previous)) latest.set(identity, check);
  }
  const current = [...latest.values()];
  const failing = current.filter((check) => check.failing).length;
  const pending = current.filter((check) => check.pending && !check.failing).length;
  const passing = current.length - failing - pending;
  return {
    status: current.length === 0 ? 'none' : failing ? 'failing' : pending ? 'pending' : 'passing',
    total: current.length,
    passing,
    failing,
    pending,
  };
}
