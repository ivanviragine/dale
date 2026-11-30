import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveGithubCheckAttempts, resolveGithubCheckAttemptsAsync } from '../scripts/github-check-attempts.mjs';
import { githubRunIdsNeedingAttemptResolution, summarizeGithubChecks } from '../scripts/github-checks.mjs';

// #79 P1-2: this fixture used to assert `passing`, on the theory that the
// higher run ID superseded the lower one. It cannot: a GitHub Actions "re-run
// jobs" creates a new ATTEMPT of the SAME run — run_attempt increments, the
// run ID is unchanged, only the job ID is new. Two distinct run IDs on one
// head commit are therefore two independent runs (dual-trigger
// `on: [push, pull_request]`, a workflow_dispatch, a reopen), never a rerun
// chain, and discarding the lower-numbered one reported green over a visible,
// possibly required, red.
test('two distinct run IDs are two runs, never a rerun chain, and a failure in either counts', () => {
  const distinctRuns = summarizeGithubChecks([
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE',
      detailsUrl: 'https://github.test/actions/runs/7/job/1', startedAt: '2026-08-08T10:00:00Z',
    },
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS',
      detailsUrl: 'https://github.test/actions/runs/8/job/2', startedAt: '2026-08-08T11:00:00Z',
    },
  ]);
  assert.deepEqual(distinctRuns, { status: 'failing', total: 2, passing: 1, failing: 1, pending: 0 });

  const currentFailure = summarizeGithubChecks([
    { __typename: 'StatusContext', context: 'external', state: 'PENDING' },
    { __typename: 'StatusContext', context: 'required', state: 'FAILURE' },
  ]);
  assert.deepEqual(currentFailure, { status: 'failing', total: 2, passing: 0, failing: 1, pending: 1 });
  assert.deepEqual(summarizeGithubChecks([]), { status: 'none', total: 0, passing: 0, failing: 0, pending: 0 });
  assert.equal(summarizeGithubChecks(null), null);
});

test('targeted CI summaries preserve same-named jobs and collapse genuine reruns by attempt', () => {
  const sameNamedJobs = summarizeGithubChecks([
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE',
      detailsUrl: 'https://github.test/actions/runs/8/job/21',
      startedAt: '2026-08-08T11:00:00Z', completedAt: '2026-08-08T11:05:00Z', runAttempt: 1,
    },
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS',
      detailsUrl: 'https://github.test/actions/runs/8/job/22',
      startedAt: '2026-08-08T11:06:00Z', completedAt: '2026-08-08T11:10:00Z', runAttempt: 1,
    },
  ]);
  assert.deepEqual(sameNamedJobs, { status: 'failing', total: 2, passing: 1, failing: 1, pending: 0 });

  // Same correction as above: four checks across two run IDs are four checks,
  // and the one failure among them makes the summary failing.
  const twoRuns = summarizeGithubChecks([
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE',
      detailsUrl: 'https://github.test/actions/runs/7/job/11', startedAt: '2026-08-08T10:00:00Z',
    },
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS',
      detailsUrl: 'https://github.test/actions/runs/7/job/12', startedAt: '2026-08-08T10:01:00Z',
    },
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS',
      detailsUrl: 'https://github.test/actions/runs/8/job/21', startedAt: '2026-08-08T11:00:00Z',
    },
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS',
      detailsUrl: 'https://github.test/actions/runs/8/job/22', startedAt: '2026-08-08T11:01:00Z',
    },
  ]);
  assert.deepEqual(twoRuns, { status: 'failing', total: 4, passing: 3, failing: 1, pending: 0 });

  const repeatedAttempt = summarizeGithubChecks([
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE',
      detailsUrl: 'https://github.test/actions/runs/8/job/21',
      startedAt: '2026-08-08T11:00:00Z', completedAt: '2026-08-08T11:05:00Z', runAttempt: 1,
    },
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS',
      detailsUrl: 'https://github.test/actions/runs/8/job/31',
      startedAt: '2026-08-08T12:00:00Z', completedAt: '2026-08-08T12:05:00Z', runAttempt: 2,
    },
  ]);
  assert.deepEqual(repeatedAttempt, { status: 'passing', total: 1, passing: 1, failing: 0, pending: 0 });

  const unresolvedAttempt = summarizeGithubChecks([
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE',
      detailsUrl: 'https://github.test/actions/runs/8/job/21',
      startedAt: '2026-08-08T11:00:00Z', completedAt: '2026-08-08T11:05:00Z',
    },
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS',
      detailsUrl: 'https://github.test/actions/runs/8/job/31',
      startedAt: '2026-08-08T12:00:00Z', completedAt: '2026-08-08T12:05:00Z',
    },
  ]);
  assert.deepEqual(unresolvedAttempt, { status: 'failing', total: 2, passing: 1, failing: 1, pending: 0 });

  const partialRerun = summarizeGithubChecks([
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE',
      detailsUrl: 'https://github.test/actions/runs/8/job/20', runAttempt: 1,
    },
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE',
      detailsUrl: 'https://github.test/actions/runs/8/job/21', runAttempt: 1,
    },
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS',
      detailsUrl: 'https://github.test/actions/runs/8/job/31', runAttempt: 2,
    },
  ]);
  assert.deepEqual(partialRerun, { status: 'failing', total: 2, passing: 1, failing: 1, pending: 0 });

  const sameNamedPartialRerun = summarizeGithubChecks([
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE',
      detailsUrl: 'https://github.test/actions/runs/8/job/20', runAttempt: 1,
    },
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE',
      detailsUrl: 'https://github.test/actions/runs/8/job/21', runAttempt: 1,
    },
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS',
      detailsUrl: 'https://github.test/actions/runs/8/job/31', runAttempt: 2,
    },
  ]);
  assert.deepEqual(sameNamedPartialRerun, {
    status: 'failing', total: 2, passing: 1, failing: 1, pending: 0,
  });

  const sameNamedFullRerun = summarizeGithubChecks([
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE',
      detailsUrl: 'https://github.test/actions/runs/8/job/20', runAttempt: 1,
    },
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE',
      detailsUrl: 'https://github.test/actions/runs/8/job/21', runAttempt: 1,
    },
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS',
      detailsUrl: 'https://github.test/actions/runs/8/job/30', runAttempt: 2,
    },
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS',
      detailsUrl: 'https://github.test/actions/runs/8/job/31', runAttempt: 2,
    },
  ]);
  assert.deepEqual(sameNamedFullRerun, {
    status: 'passing', total: 2, passing: 2, failing: 0, pending: 0,
  });
});

test('attempt resolution enriches ambiguous Actions jobs from GitHub metadata', () => {
  const checks = [
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE',
      detailsUrl: 'https://github.test/actions/runs/8/job/21', startedAt: '2026-08-08T11:00:00Z',
    },
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS',
      detailsUrl: 'https://github.test/actions/runs/8/job/31', startedAt: '2026-08-08T12:00:00Z',
    },
  ];
  const calls = [];
  const enriched = resolveGithubCheckAttempts(checks, {
    repository: 'owner/repo',
    run(command, args) {
      calls.push([command, args]);
      return '21\t1\n31\t2\n';
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'gh');
  assert.ok(calls[0][1].includes('repos/owner/repo/actions/runs/8/jobs'));
  assert.deepEqual(summarizeGithubChecks(enriched), {
    status: 'passing', total: 1, passing: 1, failing: 0, pending: 0,
  });

  const unresolved = resolveGithubCheckAttempts(checks, {
    repository: 'owner/repo',
    run() { throw new Error('unavailable'); },
  });
  assert.deepEqual(summarizeGithubChecks(unresolved), {
    status: 'failing', total: 2, passing: 1, failing: 1, pending: 0,
  });
});

test('async attempt resolution mirrors the sync policy for the concurrent pool', async () => {
  const checks = [
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE',
      detailsUrl: 'https://github.test/actions/runs/8/job/21', startedAt: '2026-08-08T11:00:00Z',
    },
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS',
      detailsUrl: 'https://github.test/actions/runs/8/job/31', startedAt: '2026-08-08T12:00:00Z',
    },
  ];
  const calls = [];
  const enriched = await resolveGithubCheckAttemptsAsync(checks, {
    repository: 'owner/repo',
    async run(command, args) {
      calls.push([command, args]);
      return '21\t1\n31\t2\n';
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'gh');
  assert.ok(calls[0][1].includes('repos/owner/repo/actions/runs/8/jobs'));
  assert.deepEqual(summarizeGithubChecks(enriched), {
    status: 'passing', total: 1, passing: 1, failing: 0, pending: 0,
  });

  const unresolved = await resolveGithubCheckAttemptsAsync(checks, {
    repository: 'owner/repo',
    async run() { throw new Error('unavailable'); },
  });
  assert.deepEqual(summarizeGithubChecks(unresolved), {
    status: 'failing', total: 2, passing: 1, failing: 1, pending: 0,
  });
});

test('async attempt resolution stops issuing requests once its budget is exhausted', async () => {
  const checks = [
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE',
      detailsUrl: 'https://github.test/actions/runs/8/job/21', startedAt: '2026-08-08T11:00:00Z',
    },
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS',
      detailsUrl: 'https://github.test/actions/runs/8/job/31', startedAt: '2026-08-08T12:00:00Z',
    },
  ];
  const untouched = await resolveGithubCheckAttemptsAsync(checks, {
    repository: 'owner/repo',
    timeoutMs: 0,
    async run() { throw new Error('must not be called with an exhausted budget'); },
  });
  assert.deepEqual(untouched, checks);
});

// #79 P1-2, the concrete report: a repository with `on: [push, pull_request]`
// produces two runs on one head commit, seconds apart. Both key to
// check:CI:test. Under the old newest-run filter the failing push run was
// discarded and DALE reported `passing` over a red, possibly required, check;
// with the arrival order mirrored the same rule produced a false red instead.
// Neither ordering may summarize as passing.
test('a dual-trigger push failure plus a newer pull_request success never summarizes as passing', () => {
  const pushRun = {
    __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE',
    detailsUrl: 'https://github.test/actions/runs/100/job/1000',
    startedAt: '2026-08-08T10:00:00Z', completedAt: '2026-08-08T10:05:00Z', runAttempt: 1,
  };
  const pullRequestRun = {
    __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS',
    detailsUrl: 'https://github.test/actions/runs/101/job/1010',
    startedAt: '2026-08-08T10:00:30Z', completedAt: '2026-08-08T10:05:30Z', runAttempt: 1,
  };
  const expected = { status: 'failing', total: 2, passing: 1, failing: 1, pending: 0 };
  assert.deepEqual(summarizeGithubChecks([pushRun, pullRequestRun]), expected, 'failure first');
  assert.deepEqual(summarizeGithubChecks([pullRequestRun, pushRun]), expected, 'success first');
});

// Accepted trade-off, documented so it reads as intentional rather than as a
// new bug: the removed filter also hid a run CANCELLED on the same head SHA —
// typically a `concurrency: cancel-in-progress` group killing the push run as
// the pull_request run starts. normalizedCheck classifies CANCELLED as
// failing, so such a PR now summarizes failing instead of passing. That is a
// conservative false red, which this module's policy explicitly prefers over
// the false green it replaces. The narrow follow-up, if the noise proves
// unacceptable, is to treat CANCELLED on a non-maximal runId as superseded —
// never to widen that back into general runId supersession.
test('an older cancelled run on the same head SHA now counts as failing, by design', () => {
  const summary = summarizeGithubChecks([
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'CANCELLED',
      detailsUrl: 'https://github.test/actions/runs/100/job/1000',
      startedAt: '2026-08-08T10:00:00Z', runAttempt: 1,
    },
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS',
      detailsUrl: 'https://github.test/actions/runs/101/job/1010',
      startedAt: '2026-08-08T10:00:30Z', runAttempt: 1,
    },
  ]);
  assert.deepEqual(summary, { status: 'failing', total: 2, passing: 1, failing: 1, pending: 0 });
});

// Dropping the newest-run filter from githubRunIdsNeedingAttemptResolution too
// means ambiguity is resolved for EVERY run, not only the highest-numbered
// one — otherwise the lower run's jobs stay unresolved and its genuine rerun
// never collapses. The extra requests stay inside the shared deadline loop.
test('attempt resolution is requested for every ambiguous run, not just the newest', async () => {
  const checks = [100, 101].flatMap((runId) => [
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE',
      detailsUrl: `https://github.test/actions/runs/${runId}/job/${runId}1`, startedAt: '2026-08-08T10:00:00Z',
    },
    {
      __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS',
      detailsUrl: `https://github.test/actions/runs/${runId}/job/${runId}2`, startedAt: '2026-08-08T11:00:00Z',
    },
  ]);
  assert.deepEqual(githubRunIdsNeedingAttemptResolution(checks), [100, 101]);

  const requested = [];
  const enriched = await resolveGithubCheckAttemptsAsync(checks, {
    repository: 'owner/repo',
    async run(command, args) {
      const runId = args.find((arg) => String(arg).includes('/actions/runs/')).match(/runs\/(\d+)/)[1];
      requested.push(Number(runId));
      return `${runId}1\t1\n${runId}2\t2\n`;
    },
  });
  assert.deepEqual(requested.sort((a, b) => a - b), [100, 101]);
  // Each run's own rerun collapses to its attempt 2 success, and the two runs
  // remain two independent checks.
  assert.deepEqual(summarizeGithubChecks(enriched), {
    status: 'passing', total: 2, passing: 2, failing: 0, pending: 0,
  });
});
