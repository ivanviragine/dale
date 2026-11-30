import { execFileSync } from 'node:child_process';
import { runBoundedSubprocess } from './exec-async.mjs';
import { githubActionsIdentity, githubRunIdsNeedingAttemptResolution } from './github-checks.mjs';
import { remoteTimeoutMs } from './remote-timeout.mjs';

function jobAttemptRows(output, runId) {
  const attempts = new Map();
  for (const line of String(output || '').split('\n')) {
    const [jobValue, attemptValue] = line.trim().split('\t');
    const jobId = Number(jobValue);
    const runAttempt = Number(attemptValue);
    if (!Number.isSafeInteger(jobId) || !Number.isSafeInteger(runAttempt) || runAttempt < 1) continue;
    attempts.set(jobId, { runId, runAttempt });
  }
  return attempts;
}

function attemptRequestArgs(repositoryPath, runId) {
  return [
    'api', '--paginate', '--method', 'GET',
    `${repositoryPath}/actions/runs/${runId}/jobs`,
    '-f', 'filter=all', '-f', 'per_page=100',
    '--jq', '.jobs[] | [.id, .run_attempt] | @tsv',
  ];
}

function applyAttempts(checks, attemptsByJob) {
  if (attemptsByJob.size === 0) return checks;
  return checks.map((check) => {
    if (!check || typeof check !== 'object') return check;
    const { runId, jobId } = githubActionsIdentity(check.detailsUrl);
    const attempt = attemptsByJob.get(jobId);
    return attempt?.runId === runId ? { ...check, runAttempt: attempt.runAttempt } : check;
  });
}

async function execFileAsync(command, args, { cwd, timeoutMs }) {
  const result = await runBoundedSubprocess(command, args, { cwd, timeoutMs });
  if (result.error) throw result.error;
  return result.stdout;
}

// The resolution itself — which runs to ask about, the shared deadline, how a
// response is folded in, and what a failure means — lives here, so the sync
// and async entry points below differ only in the two things that cannot be
// shared: the `await`, and the spawn option bag their runners take. That
// difference is irreducible in JavaScript; everything around it used to be a
// near-verbatim 30-line copy whose own comment asserted the two were
// identical.
function beginResolution(checks, repository, timeoutMs) {
  if (!Array.isArray(checks)) return null;
  const runIds = githubRunIdsNeedingAttemptResolution(checks);
  if (runIds.length === 0) return null;
  return {
    pending: [...runIds],
    deadline: Date.now() + timeoutMs,
    repositoryPath: repository ? `repos/${repository}` : 'repos/{owner}/{repo}',
    attemptsByJob: new Map(),
  };
}

// The next request to make, or null once the run list or the shared deadline
// is exhausted. Advances the plan, so a caller's loop cannot forget to.
function nextRequest(plan) {
  const runId = plan.pending.shift();
  if (runId === undefined) return null;
  const remainingMs = plan.deadline - Date.now();
  if (remainingMs < 1) return null;
  return { runId, remainingMs, args: attemptRequestArgs(plan.repositoryPath, runId) };
}

function recordAttempts(plan, runId, output) {
  for (const [jobId, attempt] of jobAttemptRows(output, runId)) plan.attemptsByJob.set(jobId, attempt);
}

// Async entry point, for the concurrent work-status verification pool.
export async function resolveGithubCheckAttemptsAsync(checks, {
  repository = null,
  cwd = process.cwd(),
  run = execFileAsync,
  timeoutMs = remoteTimeoutMs(),
} = {}) {
  const plan = beginResolution(checks, repository, timeoutMs);
  if (!plan) return checks;
  for (let request = nextRequest(plan); request; request = nextRequest(plan)) {
    try {
      recordAttempts(plan, request.runId, await run('gh', request.args, { cwd, timeoutMs: request.remainingMs }));
    } catch {
      // Keep unresolved entries; summarizeGithubChecks treats them
      // conservatively instead of guessing from execution order or timing.
    }
  }
  return applyAttempts(checks, plan.attemptsByJob);
}

// `gh pr view --json statusCheckRollup` exposes Actions run/job IDs but not
// workflow attempt numbers. Resolve those only when one run contains repeated
// same-named jobs, where an attempt boundary is required to distinguish a
// rerun from legitimate sequential or matrix jobs. API failures preserve every
// check so missing metadata can cause a conservative false red, never false green.
export function resolveGithubCheckAttempts(checks, {
  repository = null,
  cwd = process.cwd(),
  run = execFileSync,
  timeoutMs = remoteTimeoutMs(),
} = {}) {
  const plan = beginResolution(checks, repository, timeoutMs);
  if (!plan) return checks;
  for (let request = nextRequest(plan); request; request = nextRequest(plan)) {
    try {
      recordAttempts(plan, request.runId, run('gh', request.args, {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: request.remainingMs,
        killSignal: 'SIGTERM',
        maxBuffer: 25 * 1024 * 1024,
      }));
    } catch {
      // Keep unresolved entries; summarizeGithubChecks treats them
      // conservatively instead of guessing from execution order or timing.
    }
  }
  return applyAttempts(checks, plan.attemptsByJob);
}
