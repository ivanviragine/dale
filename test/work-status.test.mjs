import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { appendActivityLog, PROJECT_ROOT, initRepo, mustRun, parseJsonOutput, run, tempDir, write, writeExecutable } from './helpers.mjs';
import { compileExtraTaskIdPatterns, extractTaskIdCandidatesBatch } from '../scripts/task-ids.mjs';
import {
  collectGithubDelivery,
  collectSharedActivityIndex,
  filterGithubPrsToReportingWindow,
  mapWithConcurrency,
  parseArgs as parseWorkStatusArgs,
  reportingWindow,
  runWorkStatus,
  VERIFICATION_CONCURRENCY,
} from '../scripts/work-status.mjs';

const WORK_STATUS = join(PROJECT_ROOT, 'scripts', 'work-status.mjs');

test('work-status rejects invalid windows and unknown options', () => {
  assert.deepEqual(parseWorkStatusArgs(['--days=7', '--all-open-prs']), { days: 7, allOpenPrs: true, help: false });
  assert.throws(() => parseWorkStatusArgs(['--days', '0']), /integer from 1 to 365/);
  assert.throws(() => parseWorkStatusArgs(['--days']), /integer from 1 to 365/);
  assert.throws(() => parseWorkStatusArgs(['--unknown']), /Unknown option/);
  // --help was accepted by today.mjs and rejected here; the shared parser
  // ends that split.
  assert.deepEqual(parseWorkStatusArgs(['--help']), { days: 3, allOpenPrs: false, help: true });
  const help = run(process.execPath, [WORK_STATUS, '--help'], { cwd: PROJECT_ROOT });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: work-status\.mjs/);

  const invalid = run(process.execPath, [WORK_STATUS, '--days=0'], { cwd: PROJECT_ROOT });
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /--days must be an integer from 1 to 365/);
});

test('work-status distinguishes usable partial results from command failures', async () => {
  const partial = await runWorkStatus([], { collect: () => ({ ok: false, partial: true }) });
  assert.equal(partial.exitCode, 1);
  assert.deepEqual(JSON.parse(partial.stdout), { ok: false, partial: true });

  const invalid = await runWorkStatus(['--days=0']);
  assert.equal(invalid.exitCode, 2);
  assert.match(invalid.stderr, /--days must be an integer from 1 to 365/);

  const failed = await runWorkStatus([], { collect() { throw new Error('collector exploded'); } });
  assert.equal(failed.exitCode, 2);
  assert.match(failed.stderr, /collector exploded/);
});

test('work-status uses reporting-timezone calendar days while keeping an exact UTC interval', () => {
  const window = reportingWindow({
    days: 1,
    now: new Date('2026-08-20T00:00:00.000Z'),
    timeZone: 'America/Sao_Paulo',
  });
  assert.deepEqual(window, {
    reportingTimeZone: 'America/Sao_Paulo',
    sinceDate: '2026-08-19',
    throughDate: '2026-08-19',
    sinceTimestamp: Date.parse('2026-08-19T03:00:00.000Z'),
    throughExclusiveTimestamp: Date.parse('2026-08-20T03:00:00.000Z'),
    githubSinceDate: '2026-08-19',
    githubThroughDate: '2026-08-20',
  });
});

test('work-status excludes GitHub results from UTC hours outside the reporting day', () => {
  const window = reportingWindow({
    days: 1,
    now: new Date('2026-08-20T00:00:00.000Z'),
    timeZone: 'America/Sao_Paulo',
  });
  const result = filterGithubPrsToReportingWindow([
    { number: 1, updatedAt: '2026-08-19T02:59:59.999Z' },
    { number: 2, updatedAt: '2026-08-19T03:00:00.000Z' },
    { number: 3, updatedAt: '2026-08-20T02:59:59.999Z' },
    { number: 4, updatedAt: '2026-08-20T03:00:00.000Z' },
  ], window);
  assert.deepEqual(result.map((pr) => pr.number), [2, 3]);
});

test('dashboard PR filtering preserves all open PRs but bounds merged UTC spillover', () => {
  const window = reportingWindow({
    days: 1,
    now: new Date('2026-08-20T00:00:00.000Z'),
    timeZone: 'America/Sao_Paulo',
  });
  const result = filterGithubPrsToReportingWindow([
    { number: 1, state: 'open', updatedAt: '2026-08-19T02:59:59.999Z' },
    { number: 2, state: 'merged', updatedAt: '2026-08-19T02:59:59.999Z' },
    { number: 3, state: 'merged', updatedAt: '2026-08-19T03:00:00.000Z' },
    { number: 4, state: 'MERGED', updatedAt: '2026-08-20T02:59:59.999Z' },
    { number: 5, state: 'closed', updatedAt: '2026-08-20T03:00:00.000Z' },
  ], { ...window, preserveOpen: true });
  assert.deepEqual(result.map((pr) => pr.number), [1, 3, 4]);
});

function statusFixture(t) {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const bin = join(scratch, 'bin');
  mkdirSync(bin);
  write(join(repo, '.dale.json'), JSON.stringify({ tracker: { provider: 'clickup' }, standup: { timeZone: 'UTC' } }));
  return {
    scratch,
    repo,
    bin,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      DALE_ACTIVITY_DIR: join(scratch, 'activity'),
      CODEX_HOME: join(scratch, 'codex'),
      CLAUDE_CONFIG_DIR: join(scratch, 'claude'),
    },
  };
}

function verification(pr, overrides = {}) {
  return {
    number: pr.number,
    title: pr.title || '',
    body: pr.body || '',
    state: pr.state || 'open',
    isDraft: Boolean(pr.isDraft),
    updatedAt: pr.updatedAt || '2026-08-05T00:00:00Z',
    headRefName: `branch-${pr.number}`,
    headRefOid: '1234567890abcdef1234567890abcdef12345678',
    reviewDecision: '',
    reviewRequests: [],
    statusCheckRollup: [],
    closingIssuesReferences: [],
    ...overrides,
  };
}

function githubScript(prs, verificationOverrides = {}) {
  const cases = prs.map((pr) => {
    const output = verification(pr, verificationOverrides[pr.number] || {});
    return `${pr.number}) printf '%s\\n' '${JSON.stringify(output)}' ;;`;
  }).join('\n');
  return `if [ "$1" = "search" ]; then
  printf '%s\\n' '${JSON.stringify(prs)}'
  exit 0
fi
case "$3" in
${cases}
  *) echo "unexpected PR $3" >&2; exit 2 ;;
esac`;
}

test('work-status distinguishes a ClickUp failure from a valid empty queue', (t) => {
  const { repo, bin, env } = statusFixture(t);
  writeExecutable(bin, 'cup', 'echo "ClickUp authentication expired" >&2\nexit 4');
  writeExecutable(bin, 'gh', "printf '%s\\n' '[]'");

  const result = run(process.execPath, [WORK_STATUS], { cwd: repo, env });
  assert.equal(result.status, 1);
  const output = parseJsonOutput(result);
  assert.equal(output.ok, false);
  assert.equal(output.transports.taskStore.ok, false);
  assert.equal(output.transports.taskStore.error.exitCode, 4);
  assert.match(output.transports.taskStore.error.message, /authentication expired/i);
  assert.equal(output.transports.github.ok, true);
  assert.deepEqual(output.tasks, []);
  assert.deepEqual(output.prs, []);
});

test('work-status reports successful empty results without an error', (t) => {
  const { repo, bin, env } = statusFixture(t);
  writeExecutable(bin, 'cup', "printf '%s\\n' '{}'");
  writeExecutable(bin, 'gh', "printf '%s\\n' '[]'");

  const result = run(process.execPath, [WORK_STATUS], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  const output = parseJsonOutput(result);
  assert.equal(output.ok, true);
  assert.equal(output.transports.taskStore.ok, true);
  assert.equal(output.transports.github.ok, true);
  assert.deepEqual(output.tasks, []);
  assert.deepEqual(output.prs, []);
});

test('work-status target-verifies each authored PR before exposing review and CI facts', (t) => {
  const { repo, bin, env } = statusFixture(t);
  writeExecutable(bin, 'cup', "printf '%s\\n' '{}'");
  const prs = [{
    number: 8, title: 'Finish DEV-8', body: '', url: 'https://example.test/pr/8', state: 'open',
    isDraft: false, repository: { nameWithOwner: 'acme/app' }, updatedAt: new Date().toISOString(),
  }];
  writeExecutable(bin, 'gh', githubScript(prs, {
    8: {
      headRefName: 'feat/cu-DEV-8-cockpit',
      reviewDecision: 'CHANGES_REQUESTED',
      reviewRequests: [{ login: 'reviewer' }],
      statusCheckRollup: [{
        __typename: 'CheckRun', name: 'test', workflowName: 'CI', status: 'COMPLETED',
        conclusion: 'SUCCESS', detailsUrl: 'https://github.test/actions/runs/8',
      }],
    },
  }));

  const result = run(process.execPath, [WORK_STATUS, '--days', '1'], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  const output = parseJsonOutput(result);
  assert.equal(output.transports.github.verification.attempted, 1);
  assert.equal(output.prs[0].verification.ok, true);
  assert.equal(output.prs[0].verification.reviewDecision, 'CHANGES_REQUESTED');
  assert.deepEqual(output.prs[0].verification.ci, {
    status: 'passing', total: 1, passing: 1, failing: 0, pending: 0,
  });
});

test('work-status derives title and body task refs only from targeted verification', (t) => {
  const { repo, bin, env } = statusFixture(t);
  writeExecutable(bin, 'cup', "printf '%s\\n' '{}'");
  const prs = [{
    number: 10, title: 'Stale DEV-10', body: 'Also stale DEV-11', url: 'https://example.test/pr/10', state: 'open',
    isDraft: false, repository: { nameWithOwner: 'acme/app' }, updatedAt: new Date().toISOString(),
  }];
  writeExecutable(bin, 'gh', githubScript(prs, {
    10: { title: 'Current DEV-12', body: 'Now tracks DEV-13 and gh-42' },
  }));

  const result = run(process.execPath, [WORK_STATUS, '--days', '1'], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  const output = parseJsonOutput(result);
  assert.equal(output.prs[0].title, 'Current DEV-12');
  assert.deepEqual(output.prs[0].taskRefCandidates, [
    { provider: 'github', key: 'acme/app#42' },
    { provider: 'clickup', key: 'DEV-12' },
    { provider: 'clickup', key: 'DEV-13' },
  ]);
  assert.equal(Object.hasOwn(output.prs[0].verification, 'body'), false);
});

test('all-open PR discovery resolves task refs from head branches and closing issues without a date filter', (t) => {
  const { repo, bin, env } = statusFixture(t);
  writeExecutable(bin, 'cup', `printf '%s\\n' '${JSON.stringify({ active: [{
    id: 'DEV-50', name: 'Branch-only task', status: { status: 'open' }, assignees: [], tags: [],
  }] })}'`);
  const prs = [{
    number: 50, title: 'Implementation', body: '', url: 'https://example.test/pr/50', state: 'open',
    isDraft: false, repository: { nameWithOwner: 'acme/app' }, updatedAt: '2025-01-01T00:00:00Z',
  }, {
    number: 51, title: 'Another implementation', body: '', url: 'https://example.test/pr/51', state: 'open',
    isDraft: false, repository: { nameWithOwner: 'acme/app' }, updatedAt: '2025-01-01T00:00:00Z',
  }];
  writeExecutable(bin, 'gh', `if [ "$1" = "search" ]; then
  case " $* " in *" --updated="*) echo "unexpected date filter" >&2; exit 3 ;; esac
  case " $* " in *" --state open "*) ;; *) echo "missing open-state filter" >&2; exit 4 ;; esac
  printf '%s\\n' '${JSON.stringify(prs)}'
  exit 0
fi
case "$3" in
  50) printf '%s\\n' '${JSON.stringify(verification(prs[0], { headRefName: 'feat/cu-DEV-50-implementation' }))}' ;;
  51) printf '%s\\n' '${JSON.stringify(verification(prs[1], {
    headRefName: 'feat/unrelated',
    closingIssuesReferences: [{
      id: 'issue-17', number: 17, url: 'https://github.com/acme/app/issues/17',
      repository: { id: 'repo-1', name: 'app', owner: { id: 'owner-1', login: 'acme' } },
    }],
  }))}' ;;
  *) echo "unexpected PR $3" >&2; exit 2 ;;
esac`);

  const result = run(process.execPath, [WORK_STATUS, '--all-open-prs', '--days', '1'], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  const output = parseJsonOutput(result);
  assert.equal(output.prSearchMode, 'all-open-authored');
  assert.deepEqual(output.prs[0].taskRefCandidates, [{ provider: 'clickup', key: 'DEV-50' }]);
  assert.deepEqual(output.prs[1].taskRefCandidates, [{ provider: 'github', key: 'acme/app#17' }]);
});

test('GitHub head-branch task refs match only PRs from the task repository', (t) => {
  const { repo, bin, env } = statusFixture(t);
  write(join(repo, '.dale.json'), JSON.stringify({
    tracker: { provider: 'github', github: { repository: 'acme/app' } },
  }));
  const issue = {
    number: 42, title: 'Repository-scoped task', body: '', state: 'OPEN', assignees: [], labels: [],
    url: 'https://github.com/acme/app/issues/42', parent: null, updatedAt: '2026-08-09T12:00:00Z',
  };
  const prs = [{
    number: 60, title: 'Same repository', body: '', url: 'https://example.test/pr/60', state: 'open',
    isDraft: false, repository: { nameWithOwner: 'acme/app' }, updatedAt: '2025-01-01T00:00:00Z',
  }, {
    number: 61, title: 'Different repository', body: '', url: 'https://example.test/pr/61', state: 'open',
    isDraft: false, repository: { nameWithOwner: 'other/app' }, updatedAt: '2025-01-01T00:00:00Z',
  }];
  writeExecutable(bin, 'gh', `if [ "$1" = "issue" ] && [ "$2" = "list" ]; then
  printf '%s\\n' '${JSON.stringify([issue])}'
elif [ "$1" = "search" ]; then
  printf '%s\\n' '${JSON.stringify(prs)}'
elif [ "$1" = "pr" ] && [ "$2" = "view" ]; then
  case "$3" in
    60) printf '%s\\n' '${JSON.stringify(verification(prs[0], { headRefName: 'feat/gh-42-fix' }))}' ;;
    61) printf '%s\\n' '${JSON.stringify(verification(prs[1], { headRefName: 'feat/gh-42-fix' }))}' ;;
    *) echo "unexpected PR $3" >&2; exit 2 ;;
  esac
else
  echo "unexpected gh invocation: $*" >&2
  exit 2
fi`);

  const result = run(process.execPath, [WORK_STATUS, '--all-open-prs', '--days', '1'], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  const output = parseJsonOutput(result);
  assert.deepEqual(output.prs[0].taskRefCandidates, [{ provider: 'github', key: 'acme/app#42' }]);
  assert.deepEqual(output.prs[1].taskRefCandidates, []);
  assert.equal(output.taskResultsMayBeTruncated, false);
});

test('work-status marks a saturated task listing instead of presenting it as complete', (t) => {
  const { repo, bin, env } = statusFixture(t);
  write(join(repo, '.dale.json'), JSON.stringify({
    tracker: { provider: 'github', github: { repository: 'acme/app' } },
  }));
  writeExecutable(bin, 'gh', `if [ "$1" = "issue" ] && [ "$2" = "list" ]; then
  node -e 'console.log(JSON.stringify(Array.from({ length: 1000 }, (unused, index) => ({ number: index + 1, title: "Task " + (index + 1), body: "", state: "OPEN", assignees: [], labels: [], url: "https://github.com/acme/app/issues/" + (index + 1) }))))'
elif [ "$1" = "search" ]; then
  printf '%s\\n' '[]'
else
  echo "unexpected gh invocation: $*" >&2
  exit 2
fi`);

  const result = run(process.execPath, [WORK_STATUS, '--days', '1'], {
    cwd: repo,
    env,
    // 1,000 task envelopes exceed spawnSync's 1MB default output buffer.
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  const output = parseJsonOutput(result);
  assert.equal(output.taskCount, 1000);
  assert.equal(output.taskResultsMayBeTruncated, true, 'a full provider page means possibly-more');
  assert.equal(output.prResultsMayBeTruncated, false);
});

test('work-status preserves PR search results when a targeted verification fails', (t) => {
  const { repo, bin, env } = statusFixture(t);
  writeExecutable(bin, 'cup', "printf '%s\\n' '{}'");
  const prs = [{
    number: 9, title: 'Finish DEV-9', body: '', url: 'https://example.test/pr/9', state: 'open',
    isDraft: false, repository: { nameWithOwner: 'acme/app' }, updatedAt: new Date().toISOString(),
  }];
  writeExecutable(bin, 'gh', `if [ "$1" = "search" ]; then\n  printf '%s\\n' '${JSON.stringify(prs)}'\nelse\n  echo 'targeted lookup failed' >&2\n  exit 7\nfi`);

  const result = run(process.execPath, [WORK_STATUS, '--days', '1'], { cwd: repo, env });
  assert.equal(result.status, 1);
  const output = parseJsonOutput(result);
  assert.equal(output.prs.length, 1);
  assert.equal(output.prs[0].verification.ok, false);
  assert.deepEqual(output.prs[0].taskRefCandidates, []);
  assert.match(output.prs[0].verification.error.message, /targeted lookup failed/);
  assert.equal(output.transports.github.verification.failures[0].number, 9);
});

test('work-status emits recent untracked local activity with dirty and session evidence', (t) => {
  const { repo, bin, env } = statusFixture(t);
  writeExecutable(bin, 'cup', "printf '%s\\n' '{}'");
  writeExecutable(bin, 'gh', "printf '%s\\n' '[]'");
  const branch = 'spike/untracked';
  mustRun('git', ['switch', '-qc', branch], { cwd: repo });
  write(join(repo, 'untracked.txt'), 'local work\n');
  appendActivityLog(env.DALE_ACTIVITY_DIR, `${JSON.stringify({
    ts: Date.now(), repo, branch, kind: 'file-edit', evidence: { path: join(repo, 'untracked.txt') }, tool: 'codex', sessionId: 'missing-session',
  })}\n`);

  const result = run(process.execPath, [WORK_STATUS, '--days', '1'], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  const output = parseJsonOutput(result);
  assert.equal(output.localWorkCount, 1);
  assert.equal(output.localWork[0].taskRef, null);
  assert.ok(output.localWork[0].git.changes.untracked >= 1);
  assert.equal(output.localWork[0].session.available, null);
  assert.equal(output.localWork[0].session.status, 'unverified');
});

test('work-status excludes future activity from local work and active task evidence', (t) => {
  const { repo, bin, env } = statusFixture(t);
  writeExecutable(bin, 'cup', `printf '%s\n' '${JSON.stringify({ active: [{
    id: 'DEV-99', name: 'Future evidence', status: { status: 'open' }, assignees: [], tags: [],
  }] })}'`);
  writeExecutable(bin, 'gh', "printf '%s\\n' '[]'");
  const branch = 'feat/cu-DEV-99-future';
  const tomorrow = Date.now() + 2 * 24 * 60 * 60 * 1_000;
  appendActivityLog(env.DALE_ACTIVITY_DIR, `${JSON.stringify({
    ts: tomorrow, repo, branch, kind: 'file-edit', evidence: { path: join(repo, 'README.md') }, tool: 'codex', sessionId: 'future-session',
    taskRef: { provider: 'clickup', key: 'DEV-99' },
  })}\n`);

  const result = run(process.execPath, [WORK_STATUS, '--days', '1'], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  const output = parseJsonOutput(result);
  assert.equal(output.localWorkCount, 0);
  assert.equal(output.tasks[0].localPaths.length, 0);
});

test('work-status task lookup expands beyond its 30-day fallback for long requested windows', (t) => {
  const { repo, bin, env } = statusFixture(t);
  writeExecutable(bin, 'cup', `printf '%s\n' '${JSON.stringify({ active: [
    { id: 'DEV-20', name: 'Recent fallback', status: { status: 'open' }, assignees: [], tags: [] },
    { id: 'DEV-45', name: 'Long window', status: { status: 'open' }, assignees: [], tags: [] },
  ] })}'`);
  writeExecutable(bin, 'gh', "printf '%s\\n' '[]'");
  const dayMs = 24 * 60 * 60 * 1_000;
  appendActivityLog(env.DALE_ACTIVITY_DIR, `${[
    {
      ts: Date.now() - 20 * dayMs, repo, branch: 'feat/cu-DEV-20-recent',
      kind: 'file-edit', evidence: { path: join(repo, 'README.md') }, tool: 'codex', sessionId: 'recent-session',
    },
    {
      ts: Date.now() - 45 * dayMs, repo, branch: 'feat/cu-DEV-45-old',
      kind: 'file-edit', evidence: { path: join(repo, 'README.md') }, tool: 'codex', sessionId: 'old-session',
    },
  ].map(JSON.stringify).join('\n')}\n`);

  const short = parseJsonOutput(mustRun(process.execPath, [WORK_STATUS, '--days', '1'], { cwd: repo, env }));
  const shortByKey = new Map(short.tasks.map((task) => [task.ref.key.toLowerCase(), task]));
  assert.equal(shortByKey.get('dev-20').localPaths.length, 1);
  assert.equal(shortByKey.get('dev-20').localPaths[0].active, false);
  assert.equal(shortByKey.get('dev-45').localPaths.length, 0);

  const long = parseJsonOutput(mustRun(process.execPath, [WORK_STATUS, '--days', '60'], { cwd: repo, env }));
  const longByKey = new Map(long.tasks.map((task) => [task.ref.key.toLowerCase(), task]));
  assert.equal(longByKey.get('dev-20').localPaths[0].active, true);
  assert.equal(longByKey.get('dev-45').localPaths[0].active, true);
  assert.equal(longByKey.get('dev-45').localPaths[0].branch, 'feat/cu-DEV-45-old');
});

test('work-status qualifies shorthand GitHub activity before grouping local work', (t) => {
  const { repo, bin, env } = statusFixture(t);
  write(join(repo, '.dale.json'), JSON.stringify({
    tracker: { provider: 'github', github: { repository: 'acme/app' } },
  }));
  const issue = {
    number: 42,
    title: 'Canonical task',
    body: '',
    state: 'OPEN',
    assignees: [],
    labels: [],
    url: 'https://github.com/acme/app/issues/42',
    parent: null,
    updatedAt: '2026-08-09T12:00:00Z',
  };
  writeExecutable(bin, 'gh', `if [ "$1" = "issue" ] && [ "$2" = "list" ]; then
  printf '%s\\n' '${JSON.stringify([issue])}'
elif [ "$1" = "search" ]; then
  printf '%s\\n' '[]'
else
  echo "unexpected gh invocation: $*" >&2
  exit 2
fi`);
  const branch = 'feat/gh-42-canonical';
  appendActivityLog(env.DALE_ACTIVITY_DIR, `${JSON.stringify({
    ts: Date.now(), repo, branch, kind: 'file-edit', evidence: { path: join(repo, 'README.md') }, tool: 'codex', sessionId: 'session-42',
    taskRef: { provider: 'github', key: '#42' },
  })}\n`);

  const result = run(process.execPath, [WORK_STATUS, '--days', '1'], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  const output = parseJsonOutput(result);
  assert.deepEqual(output.tasks[0].ref, { provider: 'github', key: 'acme/app#42' });
  assert.deepEqual(output.localWork[0].taskRef, { provider: 'github', key: 'acme/app#42' });
  assert.equal(output.tasks[0].localPaths.length, 1);
});

test('work-status uses shared built-in and safe custom task-ID patterns', (t) => {
  const { repo, bin, env } = statusFixture(t);
  const nestedCwd = join(repo, 'src', 'nested');
  mkdirSync(nestedCwd, { recursive: true });
  write(join(repo, '.dale.json'), JSON.stringify({
    tracker: { provider: 'clickup' },
    taskIdPatterns: { extra: ['\\b(TEAM_\\d+)\\b', '^(a+)+$'] },
  }));
  writeExecutable(bin, 'cup', "printf '%s\\n' '{}'");
  const prs = [{
    number: 12,
    title: 'Ship DEV-123',
    body: 'Also tracks TEAM_42',
    url: 'https://example.test/pr/12',
    state: 'open',
    isDraft: false,
    repository: { nameWithOwner: 'example/repo' },
    updatedAt: new Date().toISOString(),
    createdAt: '2026-08-03T00:00:00Z',
  }];
  writeExecutable(bin, 'gh', githubScript(prs));

  const result = run(process.execPath, [WORK_STATUS], { cwd: nestedCwd, env });
  assert.equal(result.status, 0, result.stderr);
  const output = parseJsonOutput(result);
  assert.deepEqual(output.prs[0].taskRefCandidates, [
    { provider: 'clickup', key: 'DEV-123' },
    { provider: 'clickup', key: 'TEAM_42' },
  ]);
  assert.equal(output.taskIdPatternWarnings.length, 1);
  assert.match(output.taskIdPatternWarnings[0], /unsafe/i);
});

test('a custom task-ID pattern in the machine-wide config reaches extraction', (t) => {
  const { scratch, repo, bin, env } = statusFixture(t);
  // taskIdPatterns.extra used to be read straight out of <repo>/.dale.json,
  // so this setting was silently inert in the global layer while every other
  // consumer of the same layered config honored it.
  const globalConfig = join(scratch, 'global-config.json');
  write(globalConfig, JSON.stringify({ taskIdPatterns: { extra: ['\\b(TEAM_\\d+)\\b'] } }));
  write(join(repo, '.dale.json'), JSON.stringify({ tracker: { provider: 'clickup' } }));
  writeExecutable(bin, 'cup', "printf '%s\\n' '{}'");
  writeExecutable(bin, 'gh', githubScript([{
    number: 12,
    title: 'Ship it',
    body: 'Tracks TEAM_42',
    url: 'https://example.test/pr/12',
    state: 'open',
    isDraft: false,
    repository: { nameWithOwner: 'example/repo' },
    updatedAt: new Date().toISOString(),
    createdAt: '2026-08-03T00:00:00Z',
  }]));

  const result = run(process.execPath, [WORK_STATUS], {
    cwd: repo,
    env: { ...env, DALE_GLOBAL_CONFIG: globalConfig },
  });
  assert.equal(result.status, 0, result.stderr);
  const output = parseJsonOutput(result);
  assert.deepEqual(output.prs[0].taskRefCandidates, [{ provider: 'clickup', key: 'TEAM_42' }]);
  assert.deepEqual(output.taskIdPatternWarnings, []);
});

test('prose keeps ClickUp custom-ID prefixes uppercase while branch text stays case-insensitive', () => {
  const texts = [
    'Recruiter install flow: see the faq-website-0 page and scanner-0 notes',
    'Ship AI-03 slot parser (CU-86e2xg6x1)',
    'feat/abc-12-slot-parser',
  ];
  const { candidates } = extractTaskIdCandidatesBatch(texts, [], { freeText: [true, true, false] });
  assert.deepEqual(candidates[0], [], 'lowercase words in PR prose are not custom IDs');
  assert.deepEqual(candidates[1].map((item) => item.id), ['AI-03', '86e2xg6x1']);
  assert.deepEqual(candidates[2].map((item) => item.id), ['abc-12'], 'branch names keep lowercase custom IDs');
  assert.deepEqual(extractTaskIdCandidatesBatch(['Pin SHA-256 digests, UTF-8 output, ISO-8601 dates per RFC-7231 (CVE-2026-1234)'], [], { freeText: true }).candidates[0], [],
    'standard identifiers in prose are not custom IDs');
  assert.deepEqual(extractTaskIdCandidatesBatch([texts[0]], []).candidates[0].map((item) => item.id), ['website-0', 'scanner-0'],
    'the default (non-prose) mode is unchanged');
});

test('built-in prefixed task IDs accept ClickUp underscore prefixes', () => {
  const result = extractTaskIdCandidatesBatch(['Ship TEAM_X-42 and DEV-123']);
  assert.deepEqual(result.candidates[0].map((candidate) => candidate.id), ['TEAM_X-42', 'DEV-123']);
});

test('ClickUp URLs preserve the complete custom task ID', () => {
  const result = extractTaskIdCandidatesBatch(['https://app.clickup.com/t/TEAM_X-42']);
  assert.deepEqual(result.candidates[0], [{ id: 'TEAM_X-42', source: 'url', provider: 'clickup' }]);
});

test('provider-prefixed branch refs do not also become ClickUp candidates', () => {
  const result = extractTaskIdCandidatesBatch(['feat/gh-123-fix', 'feat/todo-0123456789abcdef-fix']);
  assert.deepEqual(result.candidates[0], [{ id: '#123', source: 'github-branch', provider: 'github' }]);
  assert.deepEqual(result.candidates[1], [{ id: '0123456789abcdef', source: 'markdown-branch', provider: 'markdown' }]);
});

test('work-status resolves bare Markdown branch candidates to local activity', (t) => {
  const { repo, bin, env } = statusFixture(t);
  const id = '0123456789abcdef';
  const branch = `feat/todo-${id}-fix`;
  writeExecutable(bin, 'cup', "printf '%s\\n' '{}'");
  const prs = [{
    number: 12,
    title: `Review ${branch}`,
    body: '',
    url: 'https://example.test/pr/12',
    state: 'open',
    isDraft: false,
    repository: { nameWithOwner: 'example/repo' },
    updatedAt: new Date().toISOString(),
    createdAt: '2026-08-05T00:00:00Z',
  }];
  writeExecutable(bin, 'gh', githubScript(prs));
  appendActivityLog(env.DALE_ACTIVITY_DIR, `${JSON.stringify({
    ts: Date.now(), repo, branch, kind: 'file-edit', evidence: { path: join(repo, 'README.md') }, tool: 'codex', sessionId: 'session-1',
  })}\n`);

  const result = run(process.execPath, [WORK_STATUS, '--days', '1'], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  const output = parseJsonOutput(result);
  assert.deepEqual(output.prs[0].taskRefCandidates, [{ provider: 'markdown', key: id }]);
  assert.equal(output.prs[0].localPaths.length, 1);
  const { git, session, ...location } = output.prs[0].localPaths[0];
  assert.deepEqual(
    { ...location, ts: 0 },
    {
      repo, worktree: repo, branch, tool: 'codex', sessionId: 'session-1',
      ts: 0, active: true, repoAvailable: true,
    },
  );
  assert.equal(session.available, null);
  assert.equal(session.status, 'unverified');
  assert.equal(git.ok, true);
  assert.equal(git.checkoutKind, 'primary');
  assert.equal(git.recordedBranchExists, false);
  assert.equal(git.recordedBranchCheckedOut, false);
  assert.equal(typeof git.head, 'string');
  assert.equal(typeof output.prs[0].localPaths[0].ts, 'number');
});

test('Markdown task references that differ only in path case stay separate candidates', (t) => {
  // Candidate identity is the shared canonical one: markdown keys embed a
  // repo-relative path and are byte-exact. Deduplicating them with a blanket
  // lowercase merged a PR's reference to `docs/todo.md#<id>` into the
  // configured `TODO.md#<id>` task and reported one candidate for two tasks.
  const { repo, bin, env } = statusFixture(t);
  const id = '0123456789abcdef0123456789abcdef';
  write(join(repo, '.dale.json'), JSON.stringify({
    tracker: { provider: 'markdown', markdown: { path: 'docs/todo.md' } },
    standup: { timeZone: 'UTC' },
  }));
  write(join(repo, 'docs', 'todo.md'), `- [ ] Configured task <!-- dale:id=${id} -->\n`);
  const prs = [{
    number: 21,
    title: 'Touches two task files',
    body: `Also closes Docs/TODO.md#${id}`,
    url: 'https://example.test/pr/21',
    state: 'open',
    isDraft: false,
    repository: { nameWithOwner: 'example/repo' },
    updatedAt: new Date().toISOString(),
    createdAt: '2026-08-05T00:00:00Z',
  }];
  // The head branch carries the configured task's token, so the task-store
  // ref and the body reference reach candidate deduplication from two
  // different sources — exactly where they used to collapse.
  writeExecutable(bin, 'gh', githubScript(prs, { 21: { headRefName: `feat/todo-${id}-fix` } }));

  const result = run(process.execPath, [WORK_STATUS, '--days', '1'], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  const output = parseJsonOutput(result);
  assert.deepEqual(output.prs[0].taskRefCandidates, [
    { provider: 'markdown', key: `Docs/TODO.md#${id}` },
    { provider: 'markdown', key: `docs/todo.md#${id}` },
  ]);
});

test('custom task-ID regex execution is killed at its hard timeout', () => {
  const source = '^a+a+a+a+a+a+a+a+a+a+b$';
  const compiled = compileExtraTaskIdPatterns([source]);
  assert.equal(compiled.warnings.length, 0, 'pattern intentionally evades the static heuristic');
  const started = Date.now();
  const result = extractTaskIdCandidatesBatch(['a'.repeat(8192)], compiled.patterns);
  assert.ok(Date.now() - started < 2_000, 'isolated regex must not wedge the parent process');
  assert.match(result.warnings.join('\n'), /exceeded 250ms/);
});

test('work-status rejects successful commands with malformed JSON shapes', (t) => {
  const { repo, bin, env } = statusFixture(t);
  writeExecutable(bin, 'cup', `printf '%s\\n' '{"todo":{}}'`);
  writeExecutable(bin, 'gh', `printf '%s\\n' '[null]'`);
  const result = run(process.execPath, [WORK_STATUS], { cwd: repo, env });
  assert.equal(result.status, 1);
  const output = parseJsonOutput(result);
  assert.equal(output.transports.taskStore.error.code, 'INVALID_SHAPE');
  assert.equal(output.transports.github.error.code, 'INVALID_SHAPE');
});

test('work-status bounds a stalled GitHub search with timeout metadata', (t) => {
  const { repo, bin, env } = statusFixture(t);
  write(join(repo, '.dale.json'), JSON.stringify({
    tracker: { provider: 'markdown', markdown: { path: 'TODO.md' } },
  }));
  write(join(repo, 'TODO.md'), '# Tasks\n');
  writeExecutable(bin, 'gh', 'while :; do :; done');
  const started = Date.now();
  const result = run(process.execPath, [WORK_STATUS], {
    cwd: repo,
    env: { ...env, DALE_REMOTE_TIMEOUT_MS: '250' },
  });
  const output = parseJsonOutput(result);
  assert.equal(result.status, 1);
  assert.equal(output.transports.taskStore.ok, true);
  assert.equal(output.transports.github.error.code, 'TRANSPORT_TIMEOUT');
  assert.equal(output.transports.github.error.transport, 'gh');
  assert.equal(output.transports.github.error.timeoutMs, 250);
  assert.ok(Date.now() - started < 2_000, 'GitHub search timeout must bound the stalled process');
});

test('work-status partitions a saturated GitHub query into daily slices', (t) => {
  const { repo, bin, env } = statusFixture(t);
  writeExecutable(bin, 'cup', `printf '%s\\n' '{}'`);
  const firstPrs = [
    { number: 1, title: 'PR one', body: '', url: 'https://example.test/1', state: 'open', repository: { nameWithOwner: 'a/r' }, updatedAt: new Date().toISOString() },
    { number: 2, title: 'PR two', body: '', url: 'https://example.test/2', state: 'open', repository: { nameWithOwner: 'a/r' }, updatedAt: new Date().toISOString() },
  ];
  const dailyPrs = [
    { number: 3, title: 'PR three', body: '', url: 'https://example.test/3', state: 'open', repository: { nameWithOwner: 'a/r' }, updatedAt: new Date().toISOString() },
  ];
  const first = JSON.stringify(firstPrs);
  const daily = JSON.stringify(dailyPrs);
  const views = [...firstPrs, ...dailyPrs].map((pr) => (
    `${pr.number}) printf '%s\\n' '${JSON.stringify(verification(pr))}' ;;`
  )).join('\n');
  writeExecutable(bin, 'gh', `if [ "$1" = "pr" ]; then\n  case "$3" in\n${views}\n  esac\n  exit 0\nfi\ninitial=false\nfor arg in "$@"; do\n  case "$arg" in --updated=\\>=*) initial=true ;; esac\ndone\nif [ "$initial" = true ]; then\n  printf '%s\\n' '${first}'\nelse\n  printf '%s\\n' '${daily}'\nfi`);

  const result = run(process.execPath, [WORK_STATUS, '--days', '1'], {
    cwd: repo,
    env: { ...env, DALE_GH_SEARCH_LIMIT: '2' },
  });
  assert.equal(result.status, 0, result.stderr);
  const output = parseJsonOutput(result);
  assert.equal(output.prCount, 3);
  assert.ok(output.transports.github.queryCount > 1);
  assert.equal(output.prResultsMayBeTruncated, false);
});

test('work-status days window contains exactly N inclusive UTC dates', (t) => {
  const { scratch, repo, bin, env } = statusFixture(t);
  const argsFile = join(scratch, 'gh-args.txt');
  writeExecutable(bin, 'cup', `printf '%s\\n' '{}'`);
  writeExecutable(bin, 'gh', `printf '%s\\n' "$@" > "${argsFile}"\nprintf '%s\\n' '[]'`);

  const result = mustRun(process.execPath, [WORK_STATUS, '--days', '3'], { cwd: repo, env });
  const output = parseJsonOutput(result);
  const expected = new Date();
  expected.setUTCDate(expected.getUTCDate() - 2);
  assert.equal(output.sinceDate, expected.toISOString().slice(0, 10));
});

test('work-status verifies PRs through a bounded concurrent pool', (t) => {
  const { scratch, repo, bin, env } = statusFixture(t);
  writeExecutable(bin, 'cup', "printf '%s\\n' '{}'");
  const timesFile = join(scratch, 'verify-times.log');
  const prs = Array.from({ length: 6 }, (unused, index) => ({
    number: index + 1, title: `PR ${index + 1}`, body: '', url: `https://example.test/pr/${index + 1}`,
    state: 'open', isDraft: false, repository: { nameWithOwner: 'acme/app' }, updatedAt: '2025-01-01T00:00:00Z',
  }));
  const views = prs.map((pr) => (
    `${pr.number}) printf '%s\\n' '${JSON.stringify(verification(pr))}' ;;`
  )).join('\n');
  writeExecutable(bin, 'gh', `if [ "$1" = "search" ]; then\n  printf '%s\\n' '${JSON.stringify(prs)}'\n  exit 0\nfi\nstart=$(node -e 'console.log(Date.now())')\nsleep 0.5\nend=$(node -e 'console.log(Date.now())')\necho "$start $end" >> '${timesFile}'\ncase "$3" in\n${views}\n  *) echo "unexpected PR $3" >&2; exit 2 ;;\nesac`);

  const result = run(process.execPath, [WORK_STATUS, '--all-open-prs', '--days', '1'], {
    cwd: repo, env, timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr);
  const output = parseJsonOutput(result);
  assert.equal(output.transports.github.verification.succeeded, 6);

  const intervals = readFileSync(timesFile, 'utf8').trim().split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number));
  assert.equal(intervals.length, 6);
  const events = intervals.flatMap(([start, end]) => [[start, 1], [end, -1]])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let live = 0;
  let peak = 0;
  for (const [, delta] of events) {
    live += delta;
    peak = Math.max(peak, live);
  }
  assert.ok(peak >= 2, `verifications must overlap (peak concurrency ${peak})`);
  assert.ok(peak <= VERIFICATION_CONCURRENCY, `pool must stay bounded (peak concurrency ${peak})`);
});

test('work-status bounds verification with per-PR timeouts inside one overall deadline', (t) => {
  const { repo, bin, env } = statusFixture(t);
  writeExecutable(bin, 'cup', "printf '%s\\n' '{}'");
  const prs = Array.from({ length: 12 }, (unused, index) => ({
    number: index + 1, title: `PR ${index + 1}`, body: '', url: `https://example.test/pr/${index + 1}`,
    state: 'open', isDraft: false, repository: { nameWithOwner: 'acme/app' }, updatedAt: '2025-01-01T00:00:00Z',
  }));
  writeExecutable(bin, 'gh', `if [ "$1" = "search" ]; then\n  printf '%s\\n' '${JSON.stringify(prs)}'\n  exit 0\nfi\nsleep 30`);

  const started = Date.now();
  const result = run(process.execPath, [WORK_STATUS, '--all-open-prs', '--days', '1'], {
    cwd: repo,
    env: { ...env, DALE_REMOTE_TIMEOUT_MS: '3000' },
    timeout: 30_000,
  });
  assert.ok(Date.now() - started < 15_000, 'the overall deadline must bound the whole phase');
  assert.equal(result.status, 1, result.stderr);
  const output = parseJsonOutput(result);
  const failures = output.transports.github.verification.failures;
  assert.equal(failures.length, 12);
  const codes = failures.map((failure) => failure.error.code);
  assert.ok(codes.every((code) => ['TRANSPORT_TIMEOUT', 'VERIFICATION_BUDGET_EXHAUSTED'].includes(code)), codes.join(','));
  // The per-PR budget genuinely binds: the first worker generation is cut
  // at its own 1000ms slice (overall 3000 / concurrency 3), well before
  // the phase deadline — this is what a single shared budget could never do.
  assert.ok(
    failures.filter((failure) => failure.error.timeoutMs === 1000).length >= 3,
    `expected the first wave at 1000ms per-PR timeouts, got ${JSON.stringify(failures.map((failure) => failure.error.timeoutMs))}`,
  );
  // And the overall deadline still ends the phase: with twelve slow PRs and
  // three workers, the queue depth guarantees pickups after the deadline,
  // which must surface as the explicit exhausted-budget tail. (The exact
  // count at the boundary is timing-dependent by design; the tail's
  // presence is not.)
  assert.ok(
    codes.includes('VERIFICATION_BUDGET_EXHAUSTED'),
    `expected an exhausted-budget tail, got ${codes.join(',')}`,
  );
});

test('a shorthand activity ref falls back to the cached qualified ref without crashing', (t) => {
  const { scratch, repo, bin, env } = statusFixture(t);
  writeExecutable(bin, 'cup', "printf '%s\\n' '{}'");
  writeExecutable(bin, 'gh', "printf '%s\\n' '[]'");
  mustRun('git', ['switch', '-qc', 'feat/gh-7-shorthand'], { cwd: repo });
  const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo }).stdout.trim();
  write(join(gitDir, 'dale', 'state.json'), JSON.stringify({
    taskRefByBranch: { 'feat/gh-7-shorthand': { provider: 'github', key: 'acme/app#7' } },
  }));
  appendActivityLog(env.DALE_ACTIVITY_DIR, `${JSON.stringify({
    ts: Date.now(), repo, branch: 'feat/gh-7-shorthand', kind: 'file-edit', evidence: { path: join(repo, 'work.txt') },
    tool: 'codex', sessionId: 'shorthand-session', taskRef: { provider: 'github', key: '#7' },
  })}\n`);

  const result = run(process.execPath, [WORK_STATUS, '--days', '1'], { cwd: repo, env });
  assert.equal(result.status, 0, result.stderr);
  const output = parseJsonOutput(result);
  assert.deepEqual(output.localWork[0].taskRef, { provider: 'github', key: 'acme/app#7' });
});

test('mapWithConcurrency preserves order under jittered completion and bounds workers', async () => {
  assert.deepEqual(await mapWithConcurrency([], 3, () => { throw new Error('never called'); }), []);

  let live = 0;
  let peak = 0;
  const delays = [50, 5, 30, 1, 20, 10];
  const results = await mapWithConcurrency(delays, 3, async (delay, index) => {
    live++;
    peak = Math.max(peak, live);
    await new Promise((resolve) => setTimeout(resolve, delay));
    live--;
    return `item-${index}`;
  });
  assert.deepEqual(results, ['item-0', 'item-1', 'item-2', 'item-3', 'item-4', 'item-5'],
    'results attach to submission order even when completion order differs');
  assert.ok(peak <= 3, `worker bound exceeded: ${peak}`);

  const single = await mapWithConcurrency(['only'], 8, async (value) => value.toUpperCase());
  assert.deepEqual(single, ['ONLY'], 'limit larger than the item count is safe');
});

test('dashboard PR collection rejects a Markdown path copied from another repository task', async (t) => {
  const scratch = tempDir();
  const bin = join(scratch, 'bin');
  mkdirSync(bin);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const now = new Date('2026-09-09T12:00:00.000Z');
  const ref = { provider: 'markdown', key: `TODO.md#${'a'.repeat(32)}` };
  const searchResult = [{
    number: 7,
    title: `Mobile delivery ${ref.key}`,
    body: '',
    url: 'https://github.test/acme/mobile/pull/7',
    state: 'OPEN',
    isDraft: false,
    repository: { nameWithOwner: 'acme/mobile' },
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  }];
  const verifiedResult = {
    number: 7,
    title: searchResult[0].title,
    body: '',
    state: 'OPEN',
    isDraft: false,
    updatedAt: now.toISOString(),
    headRefName: 'fix/shared-markdown-ref',
    headRefOid: '1234567890abcdef1234567890abcdef12345678',
    reviewDecision: null,
    reviewRequests: [],
    statusCheckRollup: [],
    closingIssuesReferences: [{
      number: 99,
      repository: { owner: { login: 'acme' }, name: 'billing' },
    }],
  };
  writeExecutable(bin, 'gh', `if [ "$1" = "search" ]; then
  printf '%s\\n' '${JSON.stringify(searchResult)}'
else
  printf '%s\\n' '${JSON.stringify(verifiedResult)}'
fi`);

  const billingLocation = {
    repo: '/repos/billing',
    worktree: '/repos/billing',
    branch: verifiedResult.headRefName,
    githubRepository: 'acme/billing',
    tool: 'codex',
    sessionId: 'billing-session',
    ts: now.getTime(),
  };
  const mobileLocation = {
    ...billingLocation,
    repo: '/repos/mobile',
    worktree: '/repos/mobile',
    githubRepository: 'acme/mobile',
    sessionId: 'mobile-session',
  };
  const priorPath = process.env.PATH;
  process.env.PATH = `${bin}:${priorPath}`;
  try {
    const delivery = await collectGithubDelivery({
      cwd: scratch,
      window: {
        sinceTimestamp: now.getTime() - 1,
        throughExclusiveTimestamp: now.getTime() + 1,
        githubSinceDate: '2026-09-09',
        githubThroughDate: '2026-09-09',
      },
      tasks: [{ ref, title: 'Fix billing', localPaths: [billingLocation] }],
      localEvidence: { forTask: () => [billingLocation] },
      scopeMarkdownLocations: true,
      allOpenPrs: true,
      now,
      taskIdPatternEvidence: { patterns: [], warnings: [] },
    });
    assert.deepEqual(delivery.prs[0].taskRefCandidates, [ref, { provider: 'github', key: 'acme/billing#99' }]);
    assert.deepEqual(delivery.prs[0].localPaths.map((location) => location.repo), ['/repos/billing']);
    assert.deepEqual(delivery.prs[0].markdownScopePaths, undefined);

    const scopedDelivery = await collectGithubDelivery({
      cwd: scratch,
      window: {
        sinceTimestamp: now.getTime() - 1,
        throughExclusiveTimestamp: now.getTime() + 1,
        githubSinceDate: '2026-09-09',
        githubThroughDate: '2026-09-09',
      },
      tasks: [{ ref, title: 'Fix billing', localPaths: [billingLocation] }],
      localEvidence: {
        forTask: (taskRef) => taskRef.provider === 'github'
          ? [billingLocation]
          : [billingLocation, mobileLocation],
      },
      scopeMarkdownLocations: true,
      allOpenPrs: true,
      now,
      taskIdPatternEvidence: { patterns: [], warnings: [] },
    });
    assert.deepEqual(scopedDelivery.prs[0].localPaths.map((location) => location.repo), ['/repos/mobile', '/repos/billing']);
    assert.deepEqual(scopedDelivery.prs[0].markdownScopePaths, [{
      ref,
      localPaths: [{ ...mobileLocation, active: true }],
    }]);

    // Repository discovery is deliberately bounded to 30 days, but a longer
    // dashboard window may include activity from an older PR branch. That
    // activity can use scope established by a newer branch in the same
    // canonical worktree without reusing Git inspection evidence for it.
    const olderMobileWorktree = '/repos/child/../mobile';
    const extendedWindowEvidence = collectSharedActivityIndex(now.getTime() - 60 * 86_400_000, now.getTime() + 1, {
      events: [{
        id: 'older-mobile-pr-work',
        kind: 'file-edit',
        ts: now.getTime() - 31 * 86_400_000,
        repo: olderMobileWorktree,
        worktree: olderMobileWorktree,
        branch: verifiedResult.headRefName,
        taskRef: ref,
      }],
      checkoutEvidence: [{
        worktree: mobileLocation.worktree,
        branch: 'main',
        checkout: { ok: true, repoAvailable: true },
        githubRepository: mobileLocation.githubRepository,
      }],
      inspectMissing: false,
    });
    const extendedWindowDelivery = await collectGithubDelivery({
      cwd: scratch,
      window: {
        sinceTimestamp: now.getTime() - 60 * 86_400_000,
        throughExclusiveTimestamp: now.getTime() + 1,
        githubSinceDate: '2026-07-11',
        githubThroughDate: '2026-09-09',
      },
      tasks: [{ ref, title: 'Fix mobile', localPaths: [] }],
      localEvidence: extendedWindowEvidence,
      scopeMarkdownLocations: true,
      allOpenPrs: true,
      now,
      taskIdPatternEvidence: { patterns: [], warnings: [] },
    });
    assert.deepEqual(extendedWindowDelivery.prs[0].localPaths.map((location) => location.repo), [olderMobileWorktree]);
  } finally {
    process.env.PATH = priorPath;
  }
});
