import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { appendActivityLog, PROJECT_ROOT, initRepo, mustRun, run, tempDir, write, writeExecutable } from './helpers.mjs';
import { buildTodayDocument, renderToday } from '../scripts/today-core.mjs';
import { collectTodayCalendarContext, parseArgs, runToday } from '../scripts/today.mjs';

const TODAY = join(PROJECT_ROOT, 'scripts', 'today.mjs');

function baseStatus(overrides = {}) {
  return {
    ok: true,
    partial: false,
    transports: { taskStore: { ok: true }, github: { ok: true, queryCount: 1 } },
    sinceDays: 3,
    sinceDate: '2026-08-05',
    throughDate: '2026-08-07',
    prResultsMayBeTruncated: false,
    taskIdPatternWarnings: [],
    tasks: [],
    prs: [],
    localWork: [],
    ...overrides,
  };
}

function gitEvidence(overrides = {}) {
  return {
    ok: true,
    repoAvailable: true,
    repoRoot: '/workspace/app',
    checkoutKind: 'primary',
    checkedOutBranch: 'feat/work',
    detachedHead: false,
    recordedBranch: 'feat/work',
    recordedBranchExists: true,
    recordedBranchCheckedOut: true,
    head: '1234567890abcdef1234567890abcdef12345678',
    latestCommit: {
      sha: '1234567890abcdef1234567890abcdef12345678',
      subject: 'Implement local facts',
      committedAt: '2026-08-07T12:00:00Z',
    },
    changes: { staged: 1, unstaged: 2, untracked: 3, files: 6, dirty: true },
    error: null,
    ...overrides,
  };
}

test('today groups pull requests by task and ranks recent local work first', () => {
  const activeRef = { provider: 'clickup', key: 'DEV-8' };
  const status = baseStatus({
    tasks: [
      {
        ref: { provider: 'github', key: 'acme/app#41' }, title: 'Ready task', status: 'open', state: 'open',
        labels: [], localPaths: [],
      },
      {
        ref: { provider: 'clickup', key: 'DEV-7' }, title: 'Blocked task', status: 'blocked', state: 'open',
        labels: [], localPaths: [],
      },
      {
        ref: activeRef, title: 'Active\nwork', status: 'in progress', state: 'open', assignee: 'ivan',
        dueDate: '2026-08-09T00:00:00.000Z', labels: ['backend'],
        localPaths: [{
          repo: "/workspace/team's app", branch: 'feat/cu-DEV-8-today', tool: 'codex',
          sessionId: 'session-8', ts: Date.parse('2026-08-07T12:00:00Z'),
        }],
      },
    ],
    prs: [
      {
        number: 18, repository: { nameWithOwner: 'acme/app' }, title: 'Ship\u001b[31m cockpit',
        url: 'https://github.test/acme/app/pull/18', state: 'open', isDraft: false,
        updatedAt: '2026-08-07T13:00:00Z', taskRefCandidates: [activeRef], localPaths: [],
      },
      {
        number: 19, repository: { nameWithOwner: 'acme/docs' }, title: 'Update docs',
        url: 'https://github.test/acme/docs/pull/19', state: 'merged', isDraft: false,
        updatedAt: '2026-08-06T13:00:00Z', taskRefCandidates: [], localPaths: [],
      },
    ],
  });
  const document = buildTodayDocument(status);

  assert.deepEqual(document.taskGroups.map((group) => group.title), ['Active work', 'Blocked task', 'Ready task']);
  assert.equal(document.taskGroups[0].pullRequests[0].number, 18);
  assert.equal(document.taskGroups[1].blocker, 'status: blocked');
  assert.equal(document.untrackedPullRequests[0].number, 19);

  const rendered = renderToday(document);
  assert.match(rendered, /1\. Active work \(clickup:DEV-8\)/);
  assert.match(rendered, /Pull requests:\n   - acme\/app#18: Ship cockpit — open/);
  assert.match(rendered, /codex resume 'session-8' --cd '\/workspace\/team'"'"'s app'/);
  assert.match(rendered, /Authored pull requests without a recognized task/);
  assert.doesNotMatch(rendered, /\u001b/);
  assert.equal(renderToday(buildTodayDocument(status)), rendered);
});

test('today uses the work-status reporting timezone when Calendar planning is unavailable', () => {
  const document = buildTodayDocument(baseStatus({
    sinceDays: 1,
    sinceDate: '2026-08-19',
    throughDate: '2026-08-19',
    reportingTimeZone: 'America/Sao_Paulo',
  }));
  assert.equal(document.date, '2026-08-19');
  assert.equal(document.timeZone, 'America/Sao_Paulo');
  assert.match(renderToday(document), /Today — work cockpit \(2026-08-19 America\/Sao_Paulo\)/);
});

test('today renders review and CI only from a targeted pull-request verification', () => {
  const document = buildTodayDocument(baseStatus({
    tasks: [{
      ref: { provider: 'clickup', key: 'DEV-20' }, title: 'Needs review', status: 'in review',
      state: 'open', labels: [], localPaths: [],
    }],
    prs: [{
      number: 20, repository: { nameWithOwner: 'acme/app' }, title: 'Review DEV-20', state: 'open',
      isDraft: false, taskRefCandidates: [{ provider: 'clickup', key: 'DEV-20' }], localPaths: [],
      verification: {
        ok: true,
        verifiedAt: 1,
        reviewDecision: 'CHANGES_REQUESTED',
        reviewRequestCount: 0,
        ci: { status: 'failing', total: 3, passing: 2, failing: 1, pending: 0 },
      },
    }, {
      number: 21, repository: { nameWithOwner: 'acme/app' }, title: 'Unverified DEV-21', state: 'open',
      isDraft: false, taskRefCandidates: [{ provider: 'clickup', key: 'DEV-21' }], localPaths: [],
      verification: { ok: false, error: { code: 'TRANSPORT_TIMEOUT', message: 'targeted lookup timed out' } },
    }],
  }));
  const rendered = renderToday(document);
  assert.match(rendered, /review changes requested — CI failing \(3 targeted checks\)/);
  assert.match(rendered, /Unverified DEV-21.*review\/CI verification unavailable/);
  assert.match(rendered, /github:acme\/app#21 \[TRANSPORT_TIMEOUT\] — targeted lookup timed out/);
  assert.equal(document.partial, true);
});

test('today keeps untracked dirty work actionable and rejects a stale session resume', () => {
  const document = buildTodayDocument(baseStatus({
    localWork: [{
      repo: '/workspace/untracked', worktree: '/workspace/untracked', branch: 'spike/cache',
      tool: 'codex', sessionId: 'stale-session', ts: Date.parse('2026-08-07T12:00:00Z'), active: true,
      session: { ok: true, available: false, status: 'unavailable', reason: 'session was not found' },
      git: gitEvidence({
        repoRoot: '/workspace/untracked', checkedOutBranch: 'spike/cache', recordedBranch: 'spike/cache',
        changes: { staged: 0, unstaged: 1, untracked: 2, files: 3, dirty: true },
      }),
    }],
  }));
  assert.equal(document.untrackedLocalWork.length, 1);
  const rendered = renderToday(document);
  assert.match(rendered, /Untracked local work/);
  assert.match(rendered, /1 unstaged, 2 untracked/);
  assert.match(rendered, /stale-session — unavailable — session was not found/);
  assert.match(rendered, /Recorded codex session stale-session is unavailable; cd '\/workspace\/untracked' && git status/);
  assert.match(rendered, /choose or create a task/);
  assert.doesNotMatch(rendered, /codex resume 'stale-session'/);
});

test('today preserves newer taskless evidence when the checkout also has older task-linked activity', () => {
  const document = buildTodayDocument(baseStatus({
    tasks: [{
      ref: { provider: 'clickup', key: 'DEV-23' }, title: 'Previously tracked', status: 'open',
      state: 'open', labels: [], localPaths: [{
        repo: '/workspace/reused', branch: 'feat/reused', tool: 'codex', sessionId: 'old-session',
        ts: 1, active: true, git: gitEvidence({ changes: { staged: 0, unstaged: 0, untracked: 0, files: 0, dirty: false } }),
      }],
    }],
    localWork: [{
      repo: '/workspace/reused', branch: 'feat/reused', tool: 'claude-code', sessionId: 'new-session',
      ts: 2, active: true, session: { available: true, status: 'available' },
      git: gitEvidence({ changes: { staged: 0, unstaged: 2, untracked: 1, files: 3, dirty: true } }),
    }],
  }));

  assert.equal(document.taskGroups[0].localPaths[0].ts, 1);
  assert.equal(document.untrackedLocalWork.length, 1);
  assert.equal(document.untrackedLocalWork[0].ts, 2);
  assert.equal(document.untrackedLocalWork[0].sessions[0].sessionId, 'new-session');
  assert.match(renderToday(document), /Untracked local work[\s\S]*2 unstaged, 1 untracked/);
});

test('today preserves multiple tools and sessions for one worktree and resumes an available one', () => {
  const document = buildTodayDocument(baseStatus({
    tasks: [{
      ref: { provider: 'clickup', key: 'DEV-22' }, title: 'Parallel work', status: 'in progress',
      state: 'open', labels: [], localPaths: [],
    }],
    localWork: [{
      taskRef: { provider: 'clickup', key: 'DEV-22' }, repo: '/workspace/app', branch: 'feat/parallel',
      tool: 'claude-code', sessionId: 'old-session', ts: 1, active: true,
      session: { available: false, status: 'unavailable', reason: 'not found' },
      git: gitEvidence({ checkedOutBranch: 'feat/parallel', recordedBranch: 'feat/parallel' }),
    }, {
      taskRef: { provider: 'clickup', key: 'DEV-22' }, repo: '/workspace/app', branch: 'feat/parallel',
      tool: 'codex', sessionId: 'live-session', ts: 2, active: true,
      session: { available: true, status: 'available' },
      git: gitEvidence({ checkedOutBranch: 'feat/parallel', recordedBranch: 'feat/parallel' }),
    }],
  }));
  assert.deepEqual(document.taskGroups[0].localPaths[0].sessions.map((session) => session.sessionId), [
    'live-session', 'old-session',
  ]);
  const rendered = renderToday(document);
  assert.match(rendered, /codex live-session — available/);
  assert.match(rendered, /claude-code old-session — unavailable/);
  assert.match(rendered, /Resume: codex resume 'live-session'/);
});

test('today uses a safe checkout fallback when no session ID was recorded', () => {
  const document = buildTodayDocument(baseStatus({
    localWork: [{
      repo: '/workspace/no-session', branch: 'feat/no-session', tool: 'codex', sessionId: null,
      ts: 1, active: true, session: { available: null, status: 'missing', reason: 'No session ID was recorded.' },
      git: gitEvidence({ checkedOutBranch: 'feat/no-session', recordedBranch: 'feat/no-session' }),
    }],
  }));
  const rendered = renderToday(document);
  assert.match(rendered, /codex — no recorded session ID/);
  assert.match(rendered, /Resume: cd '\/workspace\/no-session' && git status --short --branch/);
});

test('today keeps partial results visible with bounded transport limitations', () => {
  const document = buildTodayDocument(baseStatus({
    ok: false,
    partial: true,
    transports: {
      taskStore: { ok: false, error: { code: 'AUTH', message: 'ClickUp\nlogin expired' } },
      github: { ok: false, error: { code: 'TRANSPORT_TIMEOUT', message: 'GitHub timed out' }, queryCount: 1 },
    },
    tasks: [],
    prs: [{
      number: 7, repository: { nameWithOwner: 'acme/app' }, title: 'Known partial PR', state: 'open',
      taskRefCandidates: [], localPaths: [],
    }],
  }));

  assert.equal(document.partial, true);
  assert.deepEqual(document.limitations.map(({ scope, code }) => ({ scope, code })), [
    { scope: 'github', code: 'TRANSPORT_TIMEOUT' },
    { scope: 'task-store', code: 'AUTH' },
  ]);
  const rendered = renderToday(document);
  assert.match(rendered, /Results are partial/);
  assert.match(rendered, /Known partial PR/);
  assert.match(rendered, /task-store \[AUTH\] — ClickUp login expired/);
});

test('today surfaces truncated task and PR listings as explicit limitations', () => {
  const document = buildTodayDocument(baseStatus({
    prResultsMayBeTruncated: true,
    taskResultsMayBeTruncated: true,
  }));
  assert.deepEqual(document.limitations.map(({ scope, code }) => ({ scope, code })), [
    { scope: 'github', code: 'TRUNCATED_RESULTS' },
    { scope: 'task-store', code: 'TRUNCATED_RESULTS' },
  ]);
});

test('today degrades malformed records into deterministic limitations', () => {
  const document = buildTodayDocument(baseStatus({
    tasks: [null, { title: 'missing ref' }],
    prs: [{ number: 0, repository: {}, title: '' }],
    taskIdPatternWarnings: ['unsafe\npattern ignored'],
  }));
  assert.deepEqual(document.taskGroups, []);
  assert.equal(document.partial, true);
  assert.deepEqual(document.limitations.map((item) => item.code), [
    'INVALID_PR_SHAPE', 'PATTERN_WARNING', 'INVALID_TASK_SHAPE', 'INVALID_TASK_SHAPE',
  ]);
  assert.match(renderToday(document), /No open tasks or recently updated authored pull requests found/);
});

test('today keeps Markdown tasks whose paths differ only in case as distinct groups', () => {
  // Markdown keys embed a repo-relative path and are byte-exact. Grouping
  // used to lowercase the whole key, so the second task's title, status, due
  // date, and labels vanished with no limitation naming the loss.
  const document = buildTodayDocument(baseStatus({
    tasks: [
      {
        ref: { provider: 'markdown', key: 'Docs/TODO.md#abcd1234' },
        title: 'Uppercase path task', status: 'open', state: 'open', labels: ['alpha'], localPaths: [],
      },
      {
        ref: { provider: 'markdown', key: 'docs/todo.md#abcd1234' },
        title: 'Lowercase path task', status: 'in review', state: 'open',
        dueDate: '2026-08-09', labels: ['beta'], localPaths: [],
      },
    ],
  }));
  assert.deepEqual(document.taskGroups.map((group) => group.taskRef.key), [
    'docs/todo.md#abcd1234', 'Docs/TODO.md#abcd1234',
  ]);
  const rendered = renderToday(document);
  assert.match(rendered, /Lowercase path task/);
  assert.match(rendered, /status in review/);
  assert.match(rendered, /labels beta/);
  assert.match(rendered, /Uppercase path task/);

  // Case-insensitive providers still collapse, from the same shared rule.
  const clickup = buildTodayDocument(baseStatus({
    tasks: [
      { ref: { provider: 'clickup', key: 'DEV-8' }, title: 'First', status: 'open', state: 'open', labels: [], localPaths: [] },
      { ref: { provider: 'clickup', key: 'dev-8' }, title: 'Second', status: 'open', state: 'open', labels: [], localPaths: [] },
    ],
  }));
  assert.equal(clickup.taskGroups.length, 1);

  // Relative Markdown task refs in different repositories must never merge.
  const crossRepo = buildTodayDocument(baseStatus({
    repositoryRoot: '/ws/repo-a',
    tasks: [{
      ref: { provider: 'markdown', key: 'TODO.md#abcd1234' },
      title: 'Repo A task', status: 'open', state: 'open', labels: [],
      localPaths: [{ repo: '/ws/repo-a', branch: 'feat/a', ts: 100, active: true, git: { repoAvailable: true } }],
    }],
    localWork: [{
      repo: '/ws/repo-b', branch: 'feat/b', ts: 200, active: true,
      taskRef: { provider: 'markdown', key: 'TODO.md#abcd1234' },
      git: { repoAvailable: true },
    }],
  }));
  assert.equal(crossRepo.taskGroups.length, 2, 'equal relative Markdown refs in distinct repos must stay separate');
  const repoAGroup = crossRepo.taskGroups.find((group) => group.title === 'Repo A task');
  assert.deepEqual(repoAGroup.localPaths.map((loc) => loc.repo), ['/ws/repo-a']);
});

test('today honors the configured blocked-status alias exactly as standup does', () => {
  const tasks = [{
    ref: { provider: 'clickup', key: 'DEV-11' }, title: 'Aliased blocker',
    status: 'waiting on review', state: 'open', labels: [], localPaths: [],
  }, {
    ref: { provider: 'clickup', key: 'DEV-12' }, title: 'Merely due',
    status: 'open', state: 'open', dueDate: '2026-08-08', labels: [], localPaths: [],
  }];
  const withoutAlias = buildTodayDocument(baseStatus({ tasks }));
  assert.equal(withoutAlias.taskGroups[0].blocker, null);

  const withAlias = buildTodayDocument(baseStatus({ tasks, blockedStatusAlias: 'Waiting on review' }));
  const aliased = withAlias.taskGroups.find((group) => group.taskRef.key === 'DEV-11');
  assert.equal(aliased.blocker, 'status: waiting on review');
  // Blocker evidence is rank 2 and a due date is rank 3, so recognizing the
  // alias also moves the blocked task above the merely-due one.
  assert.equal(withAlias.taskGroups[0].taskRef.key, 'DEV-11');
  assert.match(renderToday(withAlias), /Blocker evidence: status: waiting on review/);

  // A label matching the alias is not blocker evidence: the alias configures
  // a workflow status, not a label vocabulary.
  const labelled = buildTodayDocument(baseStatus({
    tasks: [{
      ref: { provider: 'clickup', key: 'DEV-13' }, title: 'Labelled',
      status: 'open', state: 'open', labels: ['waiting on review'], localPaths: [],
    }],
    blockedStatusAlias: 'waiting on review',
  }));
  assert.equal(labelled.taskGroups[0].blocker, null);

  // A multi-status alias reaches today as an array; each entry is evidence.
  const multi = buildTodayDocument(baseStatus({
    tasks: [{
      ref: { provider: 'clickup', key: 'DEV-14' }, title: 'Vendor',
      status: 'waiting on vendor', state: 'open', labels: [], localPaths: [],
    }],
    blockedStatusAlias: ['blocked', 'waiting on vendor'],
  }));
  assert.equal(multi.taskGroups[0].blocker, 'status: waiting on vendor');
});

test('today reports partial when malformed local work is discarded', () => {
  const document = buildTodayDocument(baseStatus({ localWork: [null, { branch: 'x' }] }));
  assert.deepEqual(document.limitations.map((item) => item.code), [
    'INVALID_LOCAL_WORK_SHAPE', 'INVALID_LOCAL_WORK_SHAPE',
  ]);
  assert.equal(document.partial, true, 'discarded evidence is a degradation, like INVALID_TASK_SHAPE');
  assert.match(renderToday(document), /Results are partial; see Limitations\./);
});

test('today reports an absent verification timestamp as absent, not as epoch zero', () => {
  const withPr = (verification) => buildTodayDocument(baseStatus({
    prs: [{
      number: 5, repository: 'acme/app', title: 'PR', state: 'open', isDraft: false,
      taskRefCandidates: [], localPaths: [], verification,
    }],
  })).untrackedPullRequests[0].verification;
  assert.equal(withPr({ ok: true }).verifiedAt, null);
  assert.equal(withPr({ ok: true, verifiedAt: null }).verifiedAt, null);
  assert.equal(withPr({ ok: true, verifiedAt: '' }).verifiedAt, null);
  assert.equal(withPr({ ok: true, verifiedAt: 1_754_000_000_000 }).verifiedAt, 1_754_000_000_000);
});

test('today retains stale checkout evidence without suggesting an unusable command', async () => {
  const status = baseStatus({
    tasks: [{
      ref: { provider: 'clickup', key: 'DEV-9' }, title: 'Moved work', status: 'open', state: 'open',
      labels: [], localPaths: [{
        repo: '/workspace/deleted', branch: 'feat/cu-DEV-9-moved', tool: 'codex',
        sessionId: 'gone-session', ts: Date.parse('2026-08-06T12:00:00Z'), repoAvailable: false,
        git: {
          ok: false,
          repoAvailable: false,
          error: { code: 'PATH_UNAVAILABLE', message: 'Recorded checkout path is unavailable' },
        },
      }],
    }],
  });
  const document = buildTodayDocument(status);
  const rendered = renderToday(document);
  assert.equal(document.partial, false);
  assert.deepEqual(document.limitations, []);
  assert.match(rendered, /\/workspace\/deleted — feat\/cu-DEV-9-moved.*— unavailable/);
  assert.match(rendered, /Git: unavailable \[PATH_UNAVAILABLE\]/);
  assert.match(rendered, /Recorded checkout \/workspace\/deleted is unavailable/);
  assert.doesNotMatch(rendered, /Results are partial/);
  assert.doesNotMatch(rendered, /codex resume 'gone-session'/);
  assert.equal((await runToday([], { collect: () => status })).exitCode, 0);
});

test('today prefers the newest available checkout over newer stale evidence', () => {
  const document = buildTodayDocument(baseStatus({
    tasks: [{
      ref: { provider: 'clickup', key: 'DEV-10' }, title: 'Resume work', status: 'open', state: 'open',
      labels: [], localPaths: [
        {
          repo: '/workspace/deleted', branch: 'old', tool: 'codex', sessionId: 'stale-session',
          ts: Date.parse('2026-08-07T13:00:00Z'), repoAvailable: false,
        },
        {
          repo: '/workspace/available', branch: 'current', tool: 'codex', sessionId: 'live-session',
          ts: Date.parse('2026-08-07T12:00:00Z'), repoAvailable: true,
        },
      ],
    }],
  }));
  const rendered = renderToday(document);
  assert.match(rendered, /\/workspace\/deleted.*— unavailable/);
  assert.match(rendered, /Resume: codex resume 'live-session' --cd '\/workspace\/available'/);
  assert.doesNotMatch(rendered, /Resume: Recorded checkout \/workspace\/deleted is unavailable/);
});

test('today renders verified worktree, HEAD, commit, and dirty evidence', () => {
  const document = buildTodayDocument(baseStatus({
    tasks: [{
      ref: { provider: 'clickup', key: 'DEV-12' }, title: 'Inspect worktree', status: 'in progress', state: 'open',
      labels: [], localPaths: [{
        repo: '/workspace/app', branch: 'feat/work', tool: 'codex', sessionId: 'verified-session', ts: 1,
        repoAvailable: true, git: gitEvidence({ checkoutKind: 'linked-worktree' }),
      }],
    }],
  }));
  const rendered = renderToday(document);
  assert.match(rendered, /Git: linked worktree — checked out feat\/work — HEAD 1234567890ab — 1 staged, 2 unstaged, 3 untracked/);
  assert.match(rendered, /Latest commit: 1234567890ab Implement local facts — 2026-08-07T12:00:00Z/);
  assert.match(rendered, /Resume: codex resume 'verified-session' --cd '\/workspace\/app'/);
});

test('today prefers a verified matching checkout over newer branch-mismatch evidence', () => {
  const document = buildTodayDocument(baseStatus({
    tasks: [{
      ref: { provider: 'clickup', key: 'DEV-13' }, title: 'Choose checkout', status: 'open', state: 'open',
      labels: [], localPaths: [
        {
          repo: '/workspace/mismatch', branch: 'feat/work', tool: 'codex', sessionId: 'wrong-session', ts: 2,
          repoAvailable: true,
          git: gitEvidence({ repoRoot: '/workspace/mismatch', checkedOutBranch: 'main', recordedBranchCheckedOut: false }),
        },
        {
          repo: '/workspace/matching', branch: 'feat/work', tool: 'codex', sessionId: 'right-session', ts: 1,
          repoAvailable: true,
          git: gitEvidence({ repoRoot: '/workspace/matching' }),
        },
      ],
    }],
  }));
  const rendered = renderToday(document);
  assert.match(rendered, /recorded branch is not checked out/);
  assert.match(rendered, /Resume: codex resume 'right-session' --cd '\/workspace\/matching'/);
  assert.doesNotMatch(rendered, /Resume: codex resume 'wrong-session'/);
});

test('today exposes local Git failures as partial evidence', async () => {
  const status = baseStatus({
    tasks: [{
      ref: { provider: 'clickup', key: 'DEV-14' }, title: 'Unavailable Git', status: 'open', state: 'open',
      labels: [], localPaths: [{
        repo: '/workspace/broken', branch: 'feat/work', tool: 'codex', sessionId: 'broken-session', ts: 1,
        repoAvailable: true,
        git: { ok: false, repoAvailable: true, error: { code: 'GIT_TIMEOUT', message: 'inspection timed out' } },
      }],
    }],
  });
  const result = await runToday([], { collect: () => status });
  assert.equal(result.exitCode, 1);
  assert.match(result.stdout, /Results are partial/);
  assert.match(result.stdout, /Git: unavailable \[GIT_TIMEOUT\] — inspection timed out/);
  assert.match(result.stdout, /local-git:\/workspace\/broken \[GIT_TIMEOUT\] — inspection timed out/);
  assert.match(result.stdout, /Open \/workspace\/broken manually; Git inspection failed/);
});

test('today degrades detached HEAD and deleted recorded branches explicitly', () => {
  const document = buildTodayDocument(baseStatus({
    tasks: [{
      ref: { provider: 'clickup', key: 'DEV-15' }, title: 'Detached work', status: 'open', state: 'open',
      labels: [], localPaths: [{
        repo: '/workspace/detached', branch: 'feat/deleted', tool: 'codex', sessionId: 'detached-session', ts: 1,
        repoAvailable: true,
        git: gitEvidence({
          repoRoot: '/workspace/detached', checkedOutBranch: null, detachedHead: true,
          recordedBranch: 'feat/deleted', recordedBranchExists: false, recordedBranchCheckedOut: false,
        }),
      }],
    }],
  }));
  const rendered = renderToday(document);
  assert.match(rendered, /Git: primary checkout — detached HEAD — HEAD 1234567890ab.*— recorded branch unavailable/);
  assert.match(rendered, /Resume: Recorded branch feat\/deleted is unavailable/);
  assert.doesNotMatch(rendered, /codex resume 'detached-session'/);
});

test('today does not repeat a synthetic referenced-task label as its title', () => {
  const document = buildTodayDocument(baseStatus({
    prs: [{
      number: 31, repository: { nameWithOwner: 'acme/app' }, title: 'Referenced task', state: 'open',
      taskRefCandidates: [{ provider: 'clickup', key: 'DEV-11' }], localPaths: [],
    }],
  }));
  const rendered = renderToday(document);
  assert.match(rendered, /1\. clickup:DEV-11\n/);
  assert.doesNotMatch(rendered, /clickup:DEV-11 \(clickup:DEV-11\)/);
});

test('today CLI renders task-first live work-status evidence without mutations', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const branch = 'feat/cu-DEV-8-today';
  mustRun('git', ['switch', '-qc', branch], { cwd: repo });
  const bin = join(scratch, 'bin');
  mkdirSync(bin);
  write(join(repo, '.dale.json'), JSON.stringify({ tracker: { provider: 'clickup' } }));
  writeExecutable(bin, 'cup', `printf '%s\n' '${JSON.stringify({ active: [{
    id: 'DEV-8', name: 'Build the today cockpit', status: { status: 'in progress' },
    assignees: [{ username: 'ivan' }], tags: [{ name: 'workflow' }],
  }] })}'`);
  const updatedAt = new Date().toISOString();
  const prs = [{
    number: 28,
    title: 'Finish DEV-8 cockpit',
    body: '',
    url: 'https://example.test/pr/28',
    state: 'open',
    isDraft: false,
    repository: { nameWithOwner: 'acme/app' },
    updatedAt,
    createdAt: '2026-08-07T11:00:00Z',
  }];
  const verifiedPr = {
    number: 28, state: 'open', isDraft: false, updatedAt,
    title: prs[0].title, body: prs[0].body,
    headRefName: branch, headRefOid: '1234567890abcdef1234567890abcdef12345678',
    reviewDecision: 'REVIEW_REQUIRED', reviewRequests: [{ login: 'reviewer' }], statusCheckRollup: [],
    closingIssuesReferences: [],
  };
  writeExecutable(bin, 'gh', `if [ "$1" = "search" ]; then\n  printf '%s\\n' '${JSON.stringify(prs)}'\nelse\n  printf '%s\\n' '${JSON.stringify(verifiedPr)}'\nfi`);
  const activityLog = join(scratch, 'activity');
  const codexHome = join(scratch, 'codex');
  write(join(codexHome, 'sessions', '2026', 'rollout-session-live.jsonl'), '');
  appendActivityLog(activityLog, `${JSON.stringify({
    ts: Date.now(), repo, branch, kind: 'file-edit', evidence: { path: join(repo, 'README.md') },
    tool: 'codex', sessionId: 'session-live', taskRef: { provider: 'clickup', key: 'DEV-8' },
  })}\n`);

  const result = run(process.execPath, [TODAY, '--days', '1'], {
    cwd: repo,
    env: { PATH: `${bin}:${process.env.PATH}`, DALE_ACTIVITY_DIR: activityLog, CODEX_HOME: codexHome },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Today — work cockpit/);
  assert.match(result.stdout, /Build the today cockpit \(clickup:DEV-8\)/);
  assert.match(result.stdout, /feat\/cu-DEV-8-today/);
  assert.match(result.stdout, /Git: primary checkout — checked out feat\/cu-DEV-8-today — HEAD [0-9a-f]{12}/);
  assert.match(result.stdout, /Latest commit: [0-9a-f]{12} initial/);
  assert.match(result.stdout, /codex resume 'session-live'/);
  assert.match(result.stdout, /acme\/app#28: Finish DEV-8 cockpit — open/);
});

test('today CLI returns human-readable partial output and validates arguments', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const bin = join(scratch, 'bin');
  mkdirSync(bin);
  write(join(repo, '.dale.json'), JSON.stringify({ tracker: { provider: 'clickup' } }));
  writeExecutable(bin, 'cup', 'echo "authentication expired" >&2\nexit 4');
  writeExecutable(bin, 'gh', "printf '%s\\n' '[]'");
  const env = { PATH: `${bin}:${process.env.PATH}`, DALE_ACTIVITY_DIR: join(scratch, 'activity') };

  const partial = run(process.execPath, [TODAY], { cwd: repo, env });
  assert.equal(partial.status, 1);
  assert.match(partial.stdout, /Results are partial/);
  assert.match(partial.stdout, /authentication expired/);

  const invalid = run(process.execPath, [TODAY, '--days', '0'], { cwd: repo, env });
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /--days must be an integer from 1 to 365/);
  assert.match(invalid.stderr, /Usage: today\.mjs/);
  assert.deepEqual(parseArgs(['--days', '7']), { days: 7, noCalendar: false, help: false });
  assert.deepEqual(parseArgs(['--days=7', '--no-calendar']), { days: 7, noCalendar: true, help: false });
  assert.throws(() => parseArgs(['--unknown']), /Unknown option/);
});

test('today runtime failures omit argument usage while parse failures include it', async () => {
  const runtime = await runToday([], { collect() { throw new Error('collector exploded'); } });
  assert.deepEqual(runtime, { stdout: '', stderr: 'today: collector exploded\n', exitCode: 2 });

  const argument = await runToday(['--days=invalid']);
  assert.equal(argument.exitCode, 2);
  assert.match(argument.stderr, /--days must be an integer from 1 to 365/);
  assert.match(argument.stderr, /Usage: today\.mjs/);
});

test('today calendar collection is a direct import guarded into partial evidence', async () => {
  assert.equal(await collectTodayCalendarContext({ loadConfig: () => ({ enabled: false }) }), null);

  const document = { schemaVersion: 1, enabled: true, ok: true, partial: false, days: [], limitations: [] };
  assert.equal(await collectTodayCalendarContext({
    loadConfig: () => ({ enabled: true, planning: { timeZone: 'UTC' } }),
    collect: async () => document,
  }), document);

  // A calendar BUG must degrade the cockpit to partial, never kill it.
  const failed = await collectTodayCalendarContext({
    loadConfig: () => ({ enabled: true, planning: { timeZone: 'UTC' } }),
    collect: async () => { throw new Error('collector blew up'); },
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.partial, true);
  assert.deepEqual(failed.limitations.map((item) => item.code), ['COLLECTOR_FAILED']);
  assert.match(failed.limitations[0].message, /collector blew up/);
});
