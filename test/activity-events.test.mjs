import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { activityShardPath, appendActivityLog, PROJECT_ROOT, initRepo, mustRun, parseJsonOutput, readActivityLog, run, tempDir, write, writeExecutable } from './helpers.mjs';
import { eventsFromPullRequest, reconcileRemoteActivity, resolvePullRequestTaskRef } from '../scripts/activity-reconcile.mjs';
import { readActivityPayload } from '../scripts/activity.mjs';
import { summarizeActivity } from '../scripts/activity-summary.mjs';
import { buildStandupDocument, renderStandup } from '../scripts/standup-core.mjs';
import { deriveWorkflowSuggestions, refMatches } from '../scripts/workflow-suggestions.mjs';

const require = createRequire(import.meta.url);
const {
  ActivityEventError,
  EVENT_KINDS,
  collapseCrossCheckoutCommits,
  createActivityEvent,
  deduplicateActivityEvents,
  normalizeActivityEntry,
  validateActivityEvent,
} = require('../scripts/activity-events.js');

const ACTIVITY = join(PROJECT_ROOT, 'scripts', 'activity.mjs');
const ACTIVITY_SUMMARY = join(PROJECT_ROOT, 'scripts', 'activity-summary.mjs');
const STORE_MODULE = join(PROJECT_ROOT, 'scripts', 'activity-store.js');
const PROMPT_HOOK = join(PROJECT_ROOT, 'hooks', 'detect-pause-command.js');
const STOP_HOOK = join(PROJECT_ROOT, 'hooks', 'check-progress.js');
const RECONCILE_COMMITS = join(PROJECT_ROOT, 'hooks', 'reconcile-commits.js');
const SHA = '0123456789abcdef0123456789abcdef01234567';

function commitRows(ledger) {
  const raw = readActivityLog(ledger).trim();
  return raw ? raw.split('\n').map(JSON.parse).filter((event) => event.kind === 'commit') : [];
}

function common(kind, overrides = {}) {
  return {
    kind,
    ts: 1_786_000_000_000,
    source: 'manual',
    tool: 'test',
    sessionId: 'session-1',
    repo: '/work/repo',
    repository: 'owner/repo',
    branch: 'feat/cu-dev-13-events',
    worktree: '/work/repo',
    taskRef: { provider: 'clickup', key: 'DEV-13' },
    ...overrides,
  };
}

function pullRequestEvent(kind, overrides = {}) {
  const evidenceByKind = {
    'pr-opened': { state: 'OPEN', draft: true, relationship: 'task-work', verifiedAt: 1_786_000_000_000 },
    'pr-ready': { state: 'OPEN', draft: false, relationship: 'task-work', verifiedAt: 1_786_000_000_000 },
    'pr-merged': { state: 'MERGED', draft: false, relationship: 'task-work', verifiedAt: 1_786_000_000_000 },
    'review-requested': { state: 'REQUESTED', actor: 'reviewer', relationship: 'task-review', verifiedAt: 1_786_000_000_000 },
    'review-submitted': { state: 'COMMENTED', actor: 'reviewer', relationship: 'task-review', verifiedAt: 1_786_000_000_000 },
    'review-changes-requested': { state: 'CHANGES_REQUESTED', actor: 'reviewer', relationship: 'task-review', verifiedAt: 1_786_000_000_000 },
    'review-approved': { state: 'APPROVED', actor: 'reviewer', relationship: 'task-review', verifiedAt: 1_786_000_000_000 },
    'ci-passed': { result: 'passed', relationship: 'task-work', verifiedAt: 1_786_000_000_000 },
    'ci-failed': { result: 'failed', relationship: 'task-work', verifiedAt: 1_786_000_000_000 },
  };
  return createActivityEvent(common(kind, {
    source: 'github-reconcile',
    entity: {
      type: 'pull-request', repository: 'owner/repo', number: 13, headSha: SHA,
      ...(kind.startsWith('review-') ? { reviewId: `review:${kind}` } : {}),
    },
    evidence: evidenceByKind[kind],
    ...overrides,
  }));
}

function resolutionFixture(t, provider = 'github') {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  write(join(repo, '.dale.json'), JSON.stringify({ tracker: { provider } }));
  return {
    repo,
    resolve(overrides = {}) {
      return resolvePullRequestTaskRef({
        explicitTaskRef: null,
        state: {},
        branch: 'feat/no-task-token',
        pr: { title: '', body: '', closingIssuesReferences: [] },
        repository: 'acme/app',
        cwd: repo,
        ...overrides,
      });
    },
  };
}

function remoteReconcileFixture(t, pr, { provider = 'github' } = {}) {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['remote', 'add', 'origin', 'https://github.com/acme/app.git'], { cwd: repo });
  write(join(repo, '.dale.json'), JSON.stringify({ tracker: { provider } }));
  const bin = join(scratch, 'bin');
  mkdirSync(bin);
  writeExecutable(bin, 'gh', [
    `if [ "$1" = "pr" ]; then printf '%s\\n' '${JSON.stringify(pr)}'; exit 0; fi`,
    'if [ "$1" = "api" ]; then printf \'%s\\n\' me; exit 0; fi',
    'if [ "$1" = "issue" ]; then printf \'{"number":%s,"title":"Task","body":"","state":"OPEN","url":"https://github.com/acme/app/issues/%s","assignees":[{"login":"me"}],"labels":[],"updatedAt":"2026-08-07T12:00:00Z"}\\n\' "$3" "$3"; exit 0; fi',
    'exit 2',
  ].join('\n'));
  return {
    scratch,
    repo,
    ledger: join(scratch, 'activity'),
    bin,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      DALE_ACTIVITY_DIR: join(scratch, 'activity'),
      DALE_GLOBAL_CONFIG: join(scratch, 'global-config.json'),
    },
  };
}

function clickupRemoteReconcileFixture(t, pr, {
  task = {
    id: '86abc1234', custom_id: 'DEV-13', name: 'Canonical ClickUp task',
    status: { status: 'in progress' }, assignees: [], tags: [],
  },
  cupFailure = null,
} = {}) {
  const fixture = remoteReconcileFixture(t, pr, { provider: 'clickup' });
  const cupCalls = join(fixture.scratch, 'cup-calls.log');
  fixture.env.DALE_TEST_CUP_CALLS = cupCalls;
  writeExecutable(fixture.bin, 'cup', cupFailure
    ? [
      'printf "%s\\n" "$*" >> "$DALE_TEST_CUP_CALLS"',
      `echo '${cupFailure}' >&2`,
      'exit 4',
    ].join('\n')
    : [
      'printf "%s\\n" "$*" >> "$DALE_TEST_CUP_CALLS"',
      `printf '%s\\n' '${JSON.stringify(task)}'`,
    ].join('\n'));
  return { ...fixture, cupCalls };
}

function mergedClickupPullRequest(number = 114) {
  const now = Date.now();
  return {
    number, title: 'Use canonical ClickUp task identity', body: '', closingIssuesReferences: [],
    url: `https://github.com/acme/app/pull/${number}`,
    state: 'MERGED', isDraft: false,
    createdAt: new Date(now - 120_000).toISOString(), updatedAt: new Date(now - 60_000).toISOString(),
    mergedAt: new Date(now - 60_000).toISOString(), headRefOid: SHA,
    author: { login: 'me' }, reviewDecision: 'APPROVED', reviewRequests: [], reviews: [], statusCheckRollup: [],
  };
}

test('all declared activity kinds have strict validated v1 schemas', () => {
  const fixtures = {
    'file-edit': common('file-edit', { source: 'hook', evidence: { path: '/work/repo/src/a.js' } }),
    commit: common('commit', { source: 'git-reconcile', entity: { type: 'commit', sha: SHA }, evidence: { committedAt: '2026-08-07T12:00:00Z' } }),
    'test-run': common('test-run', { evidence: { outcome: 'passed', name: 'unit', durationMs: 42 } }),
    'blocker-recorded': common('blocker-recorded', { evidence: { note: 'Waiting on an external API', category: 'blocker' } }),
    'work-note': common('work-note', { evidence: { note: 'Researched cache behavior', category: 'research' } }),
  };
  for (const kind of EVENT_KINDS) {
    const event = fixtures[kind] ? createActivityEvent(fixtures[kind]) : pullRequestEvent(kind);
    assert.equal(event.schemaVersion, 1);
    assert.match(event.id, /^ev1_[a-f0-9]{32}$/);
    assert.equal(validateActivityEvent(event).id, event.id);
  }

  assert.throws(
    () => createActivityEvent(common('test-run', { evidence: { outcome: 'passed', rawOutput: 'secret' } })),
    (error) => error instanceof ActivityEventError && error.code === 'UNKNOWN_FIELD',
  );
  assert.throws(
    () => createActivityEvent(common('blocker-recorded', { evidence: {} })),
    (error) => error instanceof ActivityEventError
      && error.code === 'INVALID_EVIDENCE'
      && /require a non-empty evidence\.note/.test(error.message),
  );
  assert.throws(
    () => createActivityEvent(common('ci-passed', {
      source: 'github-reconcile',
      entity: { type: 'pull-request', repository: 'owner/repo', number: 13 },
      evidence: { result: 'passed', relationship: 'task-work', verifiedAt: 1_786_000_000_000 },
    })),
    (error) => error.code === 'INVALID_ENTITY',
  );
  const valid = pullRequestEvent('pr-ready');
  assert.throws(
    () => validateActivityEvent({ ...valid, id: 'ev1_00000000000000000000000000000000' }),
    (error) => error.code === 'INVALID_EVENT_ID',
  );
});

test('activity reconcile reports a non-worktree with a stable structured error', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const result = run(process.execPath, [ACTIVITY, 'reconcile'], { cwd: scratch });
  // The shared CLI contract: a failure is exit 2 with the structured envelope
  // on stdout. This used to exit 1 (which means "partial") and print the
  // envelope to stderr, the only command in the codebase that did.
  assert.equal(result.status, 2);
  const output = parseJsonOutput(result);
  assert.equal(output.ok, false);
  assert.equal(output.error.code, 'GIT_WORKTREE_REQUIRED');
  assert.match(output.error.message, /must be run from a Git worktree/);
  assert.equal(output.error.details.cause.transport, 'git');
});

test('PR text ambiguity is deterministic instead of selecting by mention order', (t) => {
  const { resolve } = resolutionFixture(t);
  const first = resolve({ pr: {
    title: 'Follow-up to acme/app#42', body: 'Fixes acme/app#43', closingIssuesReferences: [],
  } });
  const swapped = resolve({ pr: {
    title: 'Fixes acme/app#43', body: 'Follow-up to acme/app#42', closingIssuesReferences: [],
  } });
  assert.deepEqual(first, {
    taskRef: null,
    source: 'ambiguous',
    candidates: [
      { provider: 'github', key: 'acme/app#42' },
      { provider: 'github', key: 'acme/app#43' },
    ],
    warnings: [],
  });
  assert.deepEqual(swapped, first);
});

test('single and duplicate PR text references resolve within their precision class', (t) => {
  const { resolve } = resolutionFixture(t);
  assert.deepEqual(resolve({ pr: {
    title: 'Fix acme/app#42', body: '', closingIssuesReferences: [],
  } }), {
    taskRef: { provider: 'github', key: 'acme/app#42' },
    source: 'pr-text',
    candidates: [{ provider: 'github', key: 'acme/app#42' }],
    warnings: [],
  });
  const duplicate = resolve({ pr: {
    title: 'https://github.com/Acme/App/issues/42', body: 'acme/app#42', closingIssuesReferences: [],
  } });
  assert.deepEqual(duplicate.candidates, [{ provider: 'github', key: 'acme/app#42' }]);
  assert.equal(duplicate.source, 'pr-text');

  const clickup = resolutionFixture(t, 'clickup').resolve({ pr: {
    title: 'DEV-13 and dev-13', body: '', closingIssuesReferences: [],
  } });
  assert.deepEqual(clickup.candidates, [{ provider: 'clickup', key: 'dev-13' }]);

  const markdown = resolutionFixture(t, 'markdown').resolve({ pr: {
    title: 'Docs/TODO.md#0123456789abcdef0123456789abcdef',
    body: 'docs/todo.md#0123456789abcdef0123456789abcdef',
    closingIssuesReferences: [],
  } });
  assert.equal(markdown.source, 'ambiguous');
  assert.equal(markdown.candidates.length, 2);
});

test('free-text precision keeps qualified task IDs above incidental short-ID words', (t) => {
  const { resolve } = resolutionFixture(t, 'clickup');
  const resolved = resolve({ pr: {
    title: '', body: 'Fixes DEV-13. Switch hashing to sha256 and bump node20.', closingIssuesReferences: [],
  } });
  assert.equal(resolved.source, 'pr-text');
  assert.deepEqual(resolved.taskRef, { provider: 'clickup', key: 'dev-13' });

  const tied = resolve({ pr: {
    title: '', body: 'Fixes DEV-13 and OPS-14 while bumping node20.', closingIssuesReferences: [],
  } });
  assert.equal(tied.source, 'ambiguous');
  assert.deepEqual(tied.candidates, [
    { provider: 'clickup', key: 'dev-13' },
    { provider: 'clickup', key: 'ops-14' },
  ]);
});

test('qualified PR text outranks an incidental short ID in branch text', (t) => {
  const { resolve } = resolutionFixture(t, 'clickup');
  const resolved = resolve({
    branch: 'feat/node20-upgrade',
    pr: { title: 'Fixes DEV-13', body: '', closingIssuesReferences: [] },
  });
  assert.equal(resolved.source, 'pr-text');
  assert.deepEqual(resolved.taskRef, { provider: 'clickup', key: 'dev-13' });

  const ambiguous = resolve({
    branch: 'feat/node20-upgrade',
    pr: { title: 'Fixes DEV-13 and OPS-14', body: '', closingIssuesReferences: [] },
  });
  assert.equal(ambiguous.source, 'ambiguous');
  assert.deepEqual(ambiguous.candidates, [
    { provider: 'clickup', key: 'dev-13' },
    { provider: 'clickup', key: 'ops-14' },
  ]);
});

test('the resolution ladder ranks closing issues, branch tokens, and text without breaking ties', (t) => {
  const { resolve } = resolutionFixture(t);
  const closing = { number: 43, repository: { owner: { login: 'Acme' }, name: 'App' } };
  assert.deepEqual(resolve({
    branch: 'fix/gh-42-work',
    pr: { title: 'Mentions acme/app#42', body: '', closingIssuesReferences: [closing] },
  }), {
    taskRef: { provider: 'github', key: 'acme/app#43' },
    source: 'closing-issue',
    candidates: [{ provider: 'github', key: 'acme/app#43' }],
    warnings: [],
  });

  const branch = resolve({
    branch: 'fix/gh-42-work',
    pr: { title: 'Mentions acme/app#43', body: '', closingIssuesReferences: [] },
  });
  assert.equal(branch.source, 'branch-token');
  assert.deepEqual(branch.taskRef, { provider: 'github', key: 'acme/app#42' });

  const multiClosing = resolve({
    branch: 'fix/gh-42-work',
    pr: { title: '', body: '', closingIssuesReferences: [
      closing,
      { number: 42, repository: { owner: { login: 'acme' }, name: 'app' } },
    ] },
  });
  assert.equal(multiClosing.source, 'ambiguous');
  assert.equal(multiClosing.taskRef, null);

  const multiBranch = resolve({
    branch: 'fix/gh-42-and-gh-43-x',
    pr: { title: '', body: '', closingIssuesReferences: [] },
  });
  assert.equal(multiBranch.source, 'ambiguous');
  assert.deepEqual(multiBranch.candidates, [
    { provider: 'github', key: 'acme/app#42' },
    { provider: 'github', key: 'acme/app#43' },
  ]);
});

test('provider filtering and cross-provider ties are explicit', (t) => {
  const github = resolutionFixture(t, 'github').resolve({ pr: {
    title: 'DEV-13 and acme/app#42', body: '', closingIssuesReferences: [],
  } });
  assert.deepEqual(github.taskRef, { provider: 'github', key: 'acme/app#42' });

  const unsetFixture = resolutionFixture(t, null);
  const crossProvider = unsetFixture.resolve({ pr: {
    title: 'DEV-13 and acme/app#42', body: '', closingIssuesReferences: [],
  } });
  assert.equal(crossProvider.source, 'ambiguous');
  assert.deepEqual(crossProvider.candidates, [
    { provider: 'clickup', key: 'dev-13' },
    { provider: 'github', key: 'acme/app#42' },
  ]);
});

test('conservative branch tokens short-circuit noisy branch text', (t) => {
  for (const provider of ['clickup', null]) {
    const result = resolutionFixture(t, provider).resolve({
      branch: 'feat/cu-abc1234-add-oauth2-login',
      pr: { title: '', body: '', closingIssuesReferences: [] },
    });
    assert.equal(result.source, 'branch-token');
    assert.deepEqual(result.taskRef, { provider: 'clickup', key: 'abc1234' });
  }
});

test('branch text keeps custom-pattern recovery and drops uncanonicalizable matches', (t) => {
  const fixture = resolutionFixture(t, 'clickup');
  write(join(fixture.repo, '.dale.json'), JSON.stringify({
    tracker: { provider: 'clickup' },
    taskIdPatterns: { extra: ['ticket-([a-z0-9_]+)', 'nul:([^ ]+)'] },
  }));
  const custom = fixture.resolve({
    branch: 'feat/ticket-special_work/item',
    pr: { title: '', body: '', closingIssuesReferences: [] },
  });
  assert.equal(custom.source, 'branch-text');
  assert.deepEqual(custom.taskRef, { provider: 'clickup', key: 'special_work' });

  const tooLong = 'x'.repeat(501);
  const degraded = fixture.resolve({
    branch: 'plain',
    pr: { title: `ticket-${tooLong} nul:bad\0key ticket-valid_1`, body: '', closingIssuesReferences: [] },
  });
  assert.equal(degraded.source, 'pr-text');
  assert.deepEqual(degraded.taskRef, { provider: 'clickup', key: 'valid_1' });
});

test('malformed closing issues refuse GitHub inference but not other providers', (t) => {
  const malformed = [{ number: 42, repository: { owner: { login: 'acme/extra' }, name: 'app' } }];
  for (const closingIssuesReferences of [undefined, 'not-an-array']) {
    const pr = { title: 'acme/app#42', body: '', ...(closingIssuesReferences === undefined ? {} : { closingIssuesReferences }) };
    assert.equal(resolutionFixture(t).resolve({ pr }).source, 'pr-text');
  }
  const github = resolutionFixture(t).resolve({
    branch: 'fix/gh-42-work',
    pr: { title: 'acme/app#42', body: '', closingIssuesReferences: malformed },
  });
  assert.deepEqual(github, {
    taskRef: null, source: 'unverified-closing-issue', candidates: [], warnings: [],
  });
  const clickup = resolutionFixture(t, 'clickup').resolve({
    branch: 'fix/cu-abc1234-work',
    pr: { title: '', body: '', closingIssuesReferences: malformed },
  });
  assert.equal(clickup.source, 'branch-token');
});

test('explicit and cached refs retain precedence while stale closing conflicts stay visible', (t) => {
  const { resolve } = resolutionFixture(t);
  const pr = { title: '', body: '', closingIssuesReferences: [
    { number: 43, repository: { owner: { login: 'acme' }, name: 'app' } },
  ] };
  const explicit = resolve({ explicitTaskRef: { provider: 'github', key: '42' }, pr });
  assert.equal(explicit.source, 'explicit');
  assert.deepEqual(explicit.taskRef, { provider: 'github', key: 'acme/app#42' });
  assert.equal('conflictingClosingRefs' in explicit, false);

  const cached = resolve({
    state: { taskRefByBranch: { 'feat/no-task-token': { provider: 'github', key: 'acme/app#42' } } },
    pr,
  });
  assert.equal(cached.source, 'cached');
  assert.deepEqual(cached.conflictingClosingRefs, [{ provider: 'github', key: 'acme/app#43' }]);
  const agreeing = resolve({
    state: { taskRefByBranch: { 'feat/no-task-token': { provider: 'github', key: 'acme/app#43' } } },
    pr,
  });
  assert.equal('conflictingClosingRefs' in agreeing, false);

  const malformedCache = resolve({
    state: { taskRefByBranch: { 'feat/no-task-token': { provider: 'github', key: 'invalid' } } },
    pr: { title: 'acme/app#42', body: '', closingIssuesReferences: [] },
  });
  assert.equal(malformedCache.source, 'pr-text');
});

test('cached refs compare closing issues in the cached provider namespace', (t) => {
  const pr = { title: '', body: '', closingIssuesReferences: [
    { number: 43, repository: { owner: { login: 'acme' }, name: 'app' } },
  ] };
  const githubCachedWithClickupDefault = resolutionFixture(t, 'clickup').resolve({
    state: { taskRefByBranch: { 'feat/no-task-token': { provider: 'github', key: 'acme/app#42' } } },
    pr,
  });
  assert.deepEqual(githubCachedWithClickupDefault.conflictingClosingRefs, [
    { provider: 'github', key: 'acme/app#43' },
  ]);

  const clickupCachedWithGithubDefault = resolutionFixture(t).resolve({
    state: { taskRefByBranch: { 'feat/no-task-token': { provider: 'clickup', key: 'DEV-42' } } },
    pr,
  });
  assert.equal('conflictingClosingRefs' in clickupCachedWithGithubDefault, false);
});

test('custom-pattern warnings surface only when extraction is evaluated', (t) => {
  const fixture = resolutionFixture(t, 'clickup');
  write(join(fixture.repo, '.dale.json'), JSON.stringify({
    tracker: { provider: 'clickup' },
    taskIdPatterns: { extra: ['(a+)+'] },
  }));
  const inferred = fixture.resolve({ branch: 'plain', pr: { title: '', body: '', closingIssuesReferences: [] } });
  assert.equal(inferred.source, 'none');
  assert.match(inferred.warnings[0], /Skipped unsafe custom task-ID pattern/);
  const explicit = fixture.resolve({ explicitTaskRef: { provider: 'clickup', key: 'DEV-13' } });
  assert.deepEqual(explicit.warnings, []);
});

test('activity reconcile refuses an ambiguous merged PR end to end with dry-run and append parity', (t) => {
  const pr = {
    number: 17,
    title: 'Follow-up to acme/app#42',
    body: 'Fixes acme/app#43',
    closingIssuesReferences: [],
    url: 'https://github.com/acme/app/pull/17',
    state: 'MERGED', isDraft: false,
    createdAt: '2026-08-07T10:00:00Z', updatedAt: '2026-08-07T12:00:00Z',
    mergedAt: '2026-08-07T12:00:00Z', headRefOid: SHA,
    author: { login: 'me' }, reviewDecision: 'APPROVED', reviewRequests: [], reviews: [], statusCheckRollup: [],
  };
  const fixture = remoteReconcileFixture(t, pr);
  const args = [ACTIVITY, 'reconcile', '--provider', 'github'];
  const dryRun = run(process.execPath, [...args, '--dry-run'], { cwd: fixture.repo, env: fixture.env });
  assert.equal(dryRun.status, 1, dryRun.stderr);
  const preview = parseJsonOutput(dryRun);
  assert.equal(preview.partial, true);
  assert.equal(preview.taskRef, null);
  assert.deepEqual(preview.taskRefResolution, {
    source: 'ambiguous',
    candidates: [
      { provider: 'github', key: 'acme/app#42' },
      { provider: 'github', key: 'acme/app#43' },
    ],
  });
  assert.equal(preview.limitations[0].code, 'AMBIGUOUS_TASK_REFERENCE');
  assert.match(preview.limitations[0].message, /github:acme\/app#42, github:acme\/app#43/);
  assert.equal(preview.limitations[1].code, 'TASK_UNRESOLVED');
  assert.deepEqual(preview.suggestions, []);
  assert.equal(preview.events.every((event) => event.taskRef === null), true);
  assert.equal(preview.eventWrites.every((writeResult) => writeResult.appended === false), true);
  assert.equal(preview.activityLedgerUpdated, false);
  assert.equal(preview.providerMutationPerformed, false);
  assert.equal(preview.mutationPerformed, false);
  assert.equal(readActivityLog(fixture.ledger), '');

  const recordedRun = run(process.execPath, args, { cwd: fixture.repo, env: fixture.env });
  assert.equal(recordedRun.status, 1, recordedRun.stderr);
  const recorded = parseJsonOutput(recordedRun);
  assert.deepEqual(recorded.taskRefResolution, preview.taskRefResolution);
  assert.deepEqual(recorded.limitations, preview.limitations);
  assert.deepEqual(recorded.events.map((event) => ({ id: event.id, kind: event.kind, taskRef: event.taskRef, entity: event.entity })),
    preview.events.map((event) => ({ id: event.id, kind: event.kind, taskRef: event.taskRef, entity: event.entity })));
  assert.equal(recorded.activityLedgerUpdated, true);
  const persisted = readActivityLog(fixture.ledger).trim().split('\n').map(JSON.parse);
  assert.equal(persisted.length, recorded.events.length);
  assert.equal(persisted.every((event) => event.taskRef === null), true);
  assert.equal(persisted.every((event) => event.entity.repository === 'acme/app' && event.entity.number === 17), true);

  // Stable IDs are refreshed append-only when attribution changes. The fresh
  // in-memory events support the right suggestion and readers select them.
  const repairedRun = run(process.execPath, [...args, '--task', 'acme/app#43'], { cwd: fixture.repo, env: fixture.env });
  assert.equal(repairedRun.status, 0, repairedRun.stderr);
  const repaired = parseJsonOutput(repairedRun);
  assert.equal(repaired.taskRefResolution.source, 'explicit');
  assert.equal(repaired.eventWrites.every((writeResult) => writeResult.appended === true), true);
  assert.equal(repaired.suggestions[0].reasonCode, 'VERIFIED_PR_MERGED');
  assert.deepEqual(repaired.suggestions[0].canonicalRef, { provider: 'github', key: 'acme/app#43' });
  assert.deepEqual(repaired.suggestions[0].payload, { ref: 'acme/app#43', status: 'done' });
  const afterRepair = readActivityLog(fixture.ledger).trim().split('\n').map(JSON.parse);
  assert.equal(afterRepair.length, persisted.length * 2);
  // Keep the historical fixture inside the query window as wall-clock time advances.
  const lookbackHours = Math.max(1, Math.ceil((Date.now() - Date.parse(pr.createdAt)) / 3_600_000) + 24);
  const listed = parseJsonOutput(mustRun(process.execPath, [ACTIVITY, 'list', '--since', String(lookbackHours)], {
    env: fixture.env,
  }));
  assert.equal(listed.events.length, persisted.length);
  assert.equal(listed.events.every((event) => event.taskRef?.key === 'acme/app#43'), true);
});

test('a verified closing issue is the task used for a merged-PR suggestion', (t) => {
  const pr = {
    number: 18,
    title: 'Mentions acme/app#42', body: '',
    closingIssuesReferences: [
      { number: 43, repository: { owner: { login: 'Acme' }, name: 'App' } },
    ],
    url: 'https://github.com/acme/app/pull/18', state: 'MERGED', isDraft: false,
    createdAt: '2026-08-07T10:00:00Z', updatedAt: '2026-08-07T12:00:00Z',
    mergedAt: '2026-08-07T12:00:00Z', headRefOid: SHA,
    author: { login: 'me' }, reviewDecision: 'APPROVED', reviewRequests: [], reviews: [], statusCheckRollup: [],
  };
  const fixture = remoteReconcileFixture(t, pr);
  const completed = run(process.execPath, [
    ACTIVITY, 'reconcile', '--provider', 'github', '--dry-run',
  ], { cwd: fixture.repo, env: fixture.env });
  assert.equal(completed.status, 0, completed.stderr);
  const result = parseJsonOutput(completed);
  assert.equal(result.partial, false);
  assert.deepEqual(result.taskRef, { provider: 'github', key: 'acme/app#43' });
  assert.deepEqual(result.taskRefResolution, {
    source: 'closing-issue', candidates: [{ provider: 'github', key: 'acme/app#43' }],
  });
  assert.equal(result.suggestions[0].reasonCode, 'VERIFIED_PR_MERGED');
  assert.deepEqual(result.suggestions[0].canonicalRef, { provider: 'github', key: 'acme/app#43' });
  assert.deepEqual(result.suggestions[0].payload, { ref: 'acme/app#43', status: 'done' });
});

test('ClickUp alias and native task reads reconcile under the verified native reference', (t) => {
  const fixture = clickupRemoteReconcileFixture(t, mergedClickupPullRequest());
  const args = [ACTIVITY, 'reconcile', '--provider', 'clickup'];
  const canonicalRef = { provider: 'clickup', key: '86abc1234' };
  const preview = (key) => {
    const result = run(process.execPath, [...args, '--task', key, '--dry-run'], {
      cwd: fixture.repo, env: fixture.env,
    });
    assert.equal(result.status, 0, result.stderr);
    return parseJsonOutput(result);
  };

  const aliasPreview = preview('DEV-13');
  const nativePreview = preview('86abc1234');
  for (const result of [aliasPreview, nativePreview]) {
    assert.equal(result.partial, false);
    assert.deepEqual(result.taskRef, canonicalRef);
    assert.deepEqual(result.task.ref, canonicalRef);
    assert.equal(result.events.every((event) => (
      event.taskRef?.provider === canonicalRef.provider && event.taskRef?.key === canonicalRef.key
    )), true);
    assert.equal(result.suggestions.length, 1);
    assert.equal(result.suggestions[0].reasonCode, 'VERIFIED_PR_MERGED');
    assert.deepEqual(result.suggestions[0].canonicalRef, canonicalRef);
    assert.deepEqual(result.suggestions[0].payload, { ref: '86abc1234', status: 'done' });
  }
  // Resolution remains lookup provenance even after the top-level linkage
  // switches to the verified provider-native identity.
  assert.deepEqual(aliasPreview.taskRefResolution, {
    source: 'explicit', candidates: [{ provider: 'clickup', key: 'dev-13' }],
  });
  assert.deepEqual(nativePreview.taskRefResolution, {
    source: 'explicit', candidates: [canonicalRef],
  });
  assert.deepEqual(aliasPreview.events.map((event) => ({ id: event.id, taskRef: event.taskRef })),
    nativePreview.events.map((event) => ({ id: event.id, taskRef: event.taskRef })));
  assert.deepEqual(
    aliasPreview.suggestions.map(({ reasonCode, provider, canonicalRef: ref, operation, payload }) => ({ reasonCode, provider, canonicalRef: ref, operation, payload })),
    nativePreview.suggestions.map(({ reasonCode, provider, canonicalRef: ref, operation, payload }) => ({ reasonCode, provider, canonicalRef: ref, operation, payload })),
  );

  const aliasRecorded = run(process.execPath, [...args, '--task', 'DEV-13'], { cwd: fixture.repo, env: fixture.env });
  assert.equal(aliasRecorded.status, 0, aliasRecorded.stderr);
  const nativeRecorded = run(process.execPath, [...args, '--task', '86abc1234'], { cwd: fixture.repo, env: fixture.env });
  assert.equal(nativeRecorded.status, 0, nativeRecorded.stderr);
  const persisted = parseJsonOutput(mustRun(process.execPath, [ACTIVITY, 'list', '--since', '1'], {
    cwd: fixture.repo, env: fixture.env,
  }));
  assert.equal(persisted.eventCount, aliasPreview.events.length);
  assert.equal(persisted.events.every((event) => event.taskRef?.key === canonicalRef.key), true);
  assert.equal(new Set(persisted.events.map((event) => event.id)).size, persisted.eventCount);
});

test('ClickUp task-read failures remain partial and do not manufacture a native reference', (t) => {
  const fixture = clickupRemoteReconcileFixture(t, mergedClickupPullRequest(115), {
    cupFailure: 'ClickUp provider unavailable',
  });
  const reconciled = run(process.execPath, [
    ACTIVITY, 'reconcile', '--provider', 'clickup', '--task', 'DEV-13', '--dry-run',
  ], { cwd: fixture.repo, env: fixture.env });
  assert.equal(reconciled.status, 1, reconciled.stderr);
  const result = parseJsonOutput(reconciled);
  assert.equal(result.partial, true);
  assert.equal(result.task, null);
  assert.equal(result.taskError.code, 'TRANSPORT_ERROR');
  assert.equal(result.limitations.some(({ code }) => code === 'TASK_UNRESOLVED'), true);
  assert.deepEqual(result.suggestions, []);
  assert.equal(result.events.every((event) => event.taskRef?.key === 'dev-13'), true);
  assert.equal(JSON.stringify(result).includes('86abc1234'), false);
});

test('ambiguous ClickUp inference leaves remote events unlinked without querying the provider', (t) => {
  const pr = mergedClickupPullRequest(116);
  pr.title = 'Complete DEV-13 alongside https://app.clickup.com/t/86abc1234';
  const fixture = clickupRemoteReconcileFixture(t, pr);
  const reconciled = run(process.execPath, [
    ACTIVITY, 'reconcile', '--provider', 'clickup', '--dry-run',
  ], { cwd: fixture.repo, env: fixture.env });
  assert.equal(reconciled.status, 1, reconciled.stderr);
  const result = parseJsonOutput(reconciled);
  assert.equal(result.partial, true);
  assert.equal(result.taskRef, null);
  assert.equal(result.taskError, null);
  assert.deepEqual(result.taskRefResolution, {
    source: 'ambiguous',
    candidates: [
      { provider: 'clickup', key: '86abc1234' },
      { provider: 'clickup', key: 'dev-13' },
    ],
  });
  assert.deepEqual(result.suggestions, []);
  assert.equal(result.limitations.some(({ code }) => code === 'AMBIGUOUS_TASK_REFERENCE'), true);
  assert.equal(result.limitations.some(({ code }) => code === 'TASK_UNRESOLVED'), true);
  assert.equal(result.events.every((event) => event.taskRef === null), true);
  assert.equal(existsSync(fixture.cupCalls), false);
});

test('reconcile reports cached-closing conflicts as partial while preserving the cached task', (t) => {
  const pr = {
    number: 19, title: '', body: '',
    closingIssuesReferences: [
      { number: 43, repository: { owner: { login: 'acme' }, name: 'app' } },
    ],
    url: 'https://github.com/acme/app/pull/19', state: 'MERGED', isDraft: false,
    createdAt: '2026-08-07T10:00:00Z', updatedAt: '2026-08-07T12:00:00Z',
    mergedAt: '2026-08-07T12:00:00Z', headRefOid: SHA,
    author: { login: 'me' }, reviewDecision: 'APPROVED', reviewRequests: [], reviews: [], statusCheckRollup: [],
  };
  const fixture = remoteReconcileFixture(t, pr);
  const branch = mustRun('git', ['branch', '--show-current'], { cwd: fixture.repo }).stdout.trim();
  const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: fixture.repo }).stdout.trim();
  write(join(gitDir, 'dale', 'state.json'), JSON.stringify({
    taskRefByBranch: { [branch]: { provider: 'github', key: 'acme/app#42' } },
  }));
  const reconciled = run(process.execPath, [
    ACTIVITY, 'reconcile', '--provider', 'github', '--dry-run',
  ], { cwd: fixture.repo, env: fixture.env });
  assert.equal(reconciled.status, 1, reconciled.stderr);
  const result = parseJsonOutput(reconciled);
  assert.equal(result.partial, true);
  assert.deepEqual(result.taskRef, { provider: 'github', key: 'acme/app#42' });
  assert.deepEqual(result.taskRefResolution, {
    source: 'cached',
    candidates: [{ provider: 'github', key: 'acme/app#42' }],
    conflictingClosingRefs: [{ provider: 'github', key: 'acme/app#43' }],
  });
  assert.equal(result.limitations[0].code, 'CLOSING_ISSUE_CONFLICT');
  assert.match(result.limitations[0].message, /github:acme\/app#42.*github:acme\/app#43/);
  assert.equal(result.suggestions[0].reasonCode, 'VERIFIED_PR_MERGED');
  assert.deepEqual(result.suggestions[0].canonicalRef, { provider: 'github', key: 'acme/app#42' });
});

test('reconcile marks malformed closing evidence as partial while preserving a cached task', (t) => {
  const pr = {
    number: 20, title: '', body: '',
    closingIssuesReferences: [{ number: 42, repository: { owner: {}, name: 'app' } }],
    url: 'https://github.com/acme/app/pull/20', state: 'MERGED', isDraft: false,
    createdAt: '2026-08-07T10:00:00Z', updatedAt: '2026-08-07T12:00:00Z',
    mergedAt: '2026-08-07T12:00:00Z', headRefOid: SHA,
    author: { login: 'me' }, reviewDecision: 'APPROVED', reviewRequests: [], reviews: [], statusCheckRollup: [],
  };
  const fixture = remoteReconcileFixture(t, pr);
  const branch = mustRun('git', ['branch', '--show-current'], { cwd: fixture.repo }).stdout.trim();
  const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: fixture.repo }).stdout.trim();
  write(join(gitDir, 'dale', 'state.json'), JSON.stringify({
    taskRefByBranch: { [branch]: { provider: 'github', key: 'acme/app#42' } },
  }));
  const reconciled = run(process.execPath, [
    ACTIVITY, 'reconcile', '--provider', 'github', '--dry-run',
  ], { cwd: fixture.repo, env: fixture.env });
  assert.equal(reconciled.status, 1, reconciled.stderr);
  const result = parseJsonOutput(reconciled);
  assert.equal(result.partial, true);
  assert.deepEqual(result.taskRef, { provider: 'github', key: 'acme/app#42' });
  assert.deepEqual(result.taskRefResolution, {
    source: 'cached',
    candidates: [{ provider: 'github', key: 'acme/app#42' }],
    unverifiedClosingIssue: true,
  });
  assert.deepEqual(result.limitations.map(({ code }) => code), ['UNVERIFIED_CLOSING_ISSUE']);
  assert.equal(result.suggestions[0].reasonCode, 'VERIFIED_PR_MERGED');
  assert.deepEqual(result.suggestions[0].canonicalRef, { provider: 'github', key: 'acme/app#42' });
});

test('reconcile fails closed on malformed GitHub closing evidence and surfaces extraction warnings', (t) => {
  const malformedPr = {
    number: 20, title: 'acme/app#42', body: '',
    closingIssuesReferences: [{ number: 42, repository: { owner: {}, name: 'app' } }],
    url: 'https://github.com/acme/app/pull/20', state: 'OPEN', isDraft: false,
    createdAt: '2026-08-07T10:00:00Z', updatedAt: '2026-08-07T12:00:00Z',
    mergedAt: null, headRefOid: SHA,
    author: { login: 'me' }, reviewDecision: '', reviewRequests: [], reviews: [], statusCheckRollup: [],
  };
  const malformedFixture = remoteReconcileFixture(t, malformedPr);
  const malformedRun = run(process.execPath, [
    ACTIVITY, 'reconcile', '--provider', 'github', '--dry-run',
  ], { cwd: malformedFixture.repo, env: malformedFixture.env });
  assert.equal(malformedRun.status, 1, malformedRun.stderr);
  const malformed = parseJsonOutput(malformedRun);
  assert.equal(malformed.partial, true);
  assert.deepEqual(malformed.taskRefResolution, { source: 'unverified-closing-issue', candidates: [] });
  assert.deepEqual(malformed.limitations.map(({ code }) => code), [
    'UNVERIFIED_CLOSING_ISSUE', 'TASK_UNRESOLVED',
  ]);
  assert.equal(malformed.events.every((event) => event.taskRef === null), true);

  const warningPr = { ...malformedPr, number: 21, title: '', closingIssuesReferences: [] };
  const warningFixture = remoteReconcileFixture(t, warningPr, { provider: 'clickup' });
  write(join(warningFixture.repo, '.dale.json'), JSON.stringify({
    tracker: { provider: 'clickup' }, taskIdPatterns: { extra: ['(a+)+'] },
  }));
  const warningRun = run(process.execPath, [
    ACTIVITY, 'reconcile', '--provider', 'clickup', '--dry-run',
  ], { cwd: warningFixture.repo, env: warningFixture.env });
  assert.equal(warningRun.status, 0, warningRun.stderr);
  const warning = parseJsonOutput(warningRun);
  assert.equal(warning.partial, false);
  assert.equal(warning.taskRefResolution.source, 'none');
  assert.deepEqual(warning.limitations.map(({ code }) => code), [
    'TASK_ID_PATTERN_WARNINGS', 'TASK_UNRESOLVED',
  ]);

  const explicitRun = run(process.execPath, [
    ACTIVITY, 'reconcile', '--provider', 'clickup', '--task', 'DEV-13', '--dry-run',
  ], { cwd: warningFixture.repo, env: warningFixture.env });
  const explicit = parseJsonOutput(explicitRun);
  assert.equal(explicit.taskRefResolution.source, 'explicit');
  assert.equal(explicit.limitations.some(({ code }) => code === 'TASK_ID_PATTERN_WARNINGS'), false);
});

test('kind-less pre-schema rows and the file alias are no longer readable', () => {
  const legacyRow = {
    ts: 1_786_000_000_000,
    repo: '/work/repo',
    branch: 'feat/cu-dev-13-events',
    file: '/work/repo/src/a.js',
    tool: 'codex',
  };
  assert.throws(() => normalizeActivityEntry(legacyRow), /require a kind or schemaVersion/);
  assert.throws(
    () => createActivityEvent({ kind: 'file-edit', ts: legacyRow.ts, source: 'hook', repo: legacyRow.repo, file: legacyRow.file }),
    /evidence\.path/,
    'the top-level file alias is not an evidence source',
  );
  const typed = createActivityEvent({
    kind: 'file-edit', ts: legacyRow.ts, source: 'hook', tool: legacyRow.tool,
    repo: legacyRow.repo, branch: legacyRow.branch, worktree: legacyRow.repo,
    evidence: { path: legacyRow.file },
  });
  assert.equal(Object.hasOwn(typed, 'file'), false, 'events no longer emit the alias');
  assert.equal(deduplicateActivityEvents([typed, typed]).length, 1);
  // Byte-exact paths still round-trip through evidence.path.
  const unusual = createActivityEvent({ ...typed, id: null, evidence: { path: '/work/repo/line\nbreak ' } });
  assert.equal(unusual.evidence.path, '/work/repo/line\nbreak ');
});

test('task-linked non-file events remain visible and task-grouped in standups', () => {
  const now = Date.parse('2026-08-07T12:00:00Z');
  const event = createActivityEvent(common('work-note', {
    ts: now,
    evidence: { note: 'Reviewed the rollout plan', category: 'meeting' },
  }));
  const summary = summarizeActivity([event], { now, timeZone: 'UTC' });
  assert.deepEqual(summary.repos[0].resolvedTaskRef, { provider: 'clickup', key: 'dev-13' });
  assert.equal(summary.repos[0].fileCount, 0);
  assert.deepEqual(summary.repos[0].eventKinds, ['work-note']);
  const document = buildStandupDocument({
    summary,
    records: [{
      repo: event.repo,
      branch: event.branch,
      activityByDate: summary.repos[0].activityByDate,
      taskRef: event.taskRef,
      task: { ref: event.taskRef, title: 'Typed events', status: 'in progress', labels: [] },
    }],
  });
  assert.match(renderStandup(document, 'plain'), /1 event \(work-note\)/);
  assert.match(renderStandup(document, 'plain'), /Typed events \(clickup:dev-13\)/);
});

test('activity summaries preserve explicit task attribution on a cached branch', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const branch = mustRun('git', ['branch', '--show-current'], { cwd: repo }).stdout.trim();
  const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo }).stdout.trim();
  write(join(gitDir, 'dale', 'state.json'), JSON.stringify({
    taskRefByBranch: { [branch]: { provider: 'clickup', key: 'DEV-A' } },
  }));
  const now = Date.parse('2026-08-08T12:00:00Z');
  const events = [
    createActivityEvent(common('work-note', {
      ts: now - 3_000, repo, worktree: repo, branch,
      taskRef: { provider: 'clickup', key: 'DEV-B' },
      evidence: { note: 'Explicit task B work', category: 'note' },
    })),
    createActivityEvent(common('work-note', {
      ts: now - 2_000, repo, worktree: repo, branch,
      taskRef: { provider: 'clickup', key: 'DEV-C' },
      evidence: { note: 'Explicit task C work', category: 'note' },
    })),
    createActivityEvent(common('file-edit', {
      ts: now - 1_000, repo, worktree: repo, branch, taskRef: null, source: 'hook',
      evidence: { path: join(repo, 'README.md') },
    })),
  ];
  const summary = summarizeActivity(events, { now, timeZone: 'UTC' });
  assert.equal(summary.repos.length, 3);
  assert.deepEqual(summary.repos.map((item) => item.resolvedTaskRef).sort((a, b) => a.key.localeCompare(b.key)), [
    { provider: 'clickup', key: 'dev-a' },
    { provider: 'clickup', key: 'dev-b' },
    { provider: 'clickup', key: 'dev-c' },
  ]);
  assert.equal(summary.repos.every((item) => item.eventCount === 1), true);
});

test('an older reader never rewrites away an unknown future event schema', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const ledger = join(scratch, 'activity');
  const future = { schemaVersion: 2, id: 'future-event', kind: 'future-kind', ts: Date.now() };
  const typed = createActivityEvent({
    kind: 'file-edit', ts: Date.now(), source: 'hook', repo: '/work/repo', branch: 'main',
    worktree: '/work/repo', tool: 'test', evidence: { path: '/work/repo/a.js' },
  });
  appendActivityLog(ledger, `${JSON.stringify(future)}\n${JSON.stringify(typed)}\n`);
  const listed = parseJsonOutput(mustRun(process.execPath, [ACTIVITY, 'list'], {
    env: { DALE_ACTIVITY_DIR: ledger },
  }));
  assert.equal(listed.eventCount, 1);
  assert.equal(readActivityLog(ledger).includes('"schemaVersion":2'), true);
});

test('append-only shard reads never drop an invalid line they cannot preserve', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const ledger = join(scratch, 'activity');
  const invalid = { ...pullRequestEvent('pr-ready'), unexpectedEvidence: 'keep me' };
  const typed = createActivityEvent({
    kind: 'file-edit', ts: Date.now(), source: 'hook', repo: '/work/repo', branch: 'main',
    worktree: '/work/repo', tool: 'test', evidence: { path: '/work/repo/a.js' },
  });
  const original = `${JSON.stringify(invalid)}\n${JSON.stringify(typed)}\n`;
  appendActivityLog(ledger, original);
  const listed = parseJsonOutput(mustRun(process.execPath, [ACTIVITY, 'list'], {
    env: { DALE_ACTIVITY_DIR: ledger },
  }));
  assert.equal(listed.eventCount, 1);
  assert.equal(readActivityLog(ledger), original);
});

test('activity list bounds its default query without deleting older shards', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const ledger = join(scratch, 'activity');
  const now = Date.now();
  const recent = createActivityEvent(common('file-edit', {
    ts: now - 2_000,
    source: 'hook',
    evidence: { path: '/work/repo/recent.js' },
  }));
  const historicalEvent = createActivityEvent(common('file-edit', {
    ts: now - 31 * 24 * 60 * 60 * 1_000,
    source: 'hook',
    evidence: { path: '/work/repo/historical.js' },
  }));
  const extra = createActivityEvent(common('file-edit', {
    ts: now - 1_000,
    source: 'hook',
    evidence: { path: '/work/repo/extra.js' },
  }));
  const original = [historicalEvent, recent, recent, extra].map((entry) => JSON.stringify(entry)).join('\n') + '\n';
  appendActivityLog(ledger, original);

  const listed = parseJsonOutput(mustRun(process.execPath, [ACTIVITY, 'list'], {
    env: { DALE_ACTIVITY_DIR: ledger },
  }));
  assert.equal(listed.activityLedgerUpdated, false);
  assert.equal(listed.eventCount, 2);
  assert.deepEqual(listed.events.map((event) => event.evidence.path), [recent.evidence.path, extra.evidence.path]);
  assert.equal(readActivityLog(ledger), original);

  const historical = parseJsonOutput(mustRun(process.execPath, [ACTIVITY, 'list', '--since', '800'], {
    env: { DALE_ACTIVITY_DIR: ledger },
  }));
  assert.equal(historical.eventCount, 3);
  assert.equal(historical.events.some((event) => event.evidence.path === historicalEvent.evidence.path), true);
  assert.equal(readActivityLog(ledger), original);
});

test('long-window reads keep the newest snapshot for a retained stable event ID', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const ledger = join(scratch, 'activity');
  const now = Date.now();
  const oldTimestamp = now - 31 * 24 * 60 * 60 * 1_000;
  const newTimestamp = now - 1_000;
  const oldSnapshot = pullRequestEvent('pr-ready', {
    ts: oldTimestamp,
    evidence: { state: 'OPEN', draft: false, relationship: 'unknown', verifiedAt: oldTimestamp },
  });
  const newSnapshot = pullRequestEvent('pr-ready', {
    ts: newTimestamp,
    evidence: { state: 'OPEN', draft: false, relationship: 'task-work', verifiedAt: newTimestamp },
  });
  assert.equal(oldSnapshot.id, newSnapshot.id);
  appendActivityLog(ledger, `${JSON.stringify(oldSnapshot)}\n${JSON.stringify(newSnapshot)}\n`);

  const listed = parseJsonOutput(mustRun(process.execPath, [ACTIVITY, 'list', '--since', '800'], {
    env: { DALE_ACTIVITY_DIR: ledger },
  }));
  assert.equal(listed.eventCount, 1);
  assert.equal(listed.events[0].ts, newTimestamp);
  assert.equal(listed.events[0].evidence.verifiedAt, newTimestamp);
  assert.equal(listed.events[0].evidence.relationship, 'task-work');
});

test('a stable event before the exact cutoff does not suppress a fresh event from its boundary shard', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const ledger = join(scratch, 'activity');
  const freshTimestamp = Date.parse('2026-08-16T12:00:00.000Z');
  const dayMs = 24 * 60 * 60 * 1_000;
  const cutoff = freshTimestamp - 30 * dayMs;
  const staleTimestamp = cutoff - 60 * 60 * 1_000;
  assert.equal(
    new Date(staleTimestamp).toISOString().slice(0, 10),
    new Date(cutoff).toISOString().slice(0, 10),
  );
  const staleSnapshot = pullRequestEvent('pr-ready', {
    ts: staleTimestamp,
    evidence: { state: 'OPEN', draft: false, relationship: 'unknown', verifiedAt: staleTimestamp },
  });
  const freshSnapshot = pullRequestEvent('pr-ready', {
    ts: freshTimestamp,
    evidence: { state: 'OPEN', draft: false, relationship: 'task-work', verifiedAt: freshTimestamp },
  });
  assert.equal(staleSnapshot.id, freshSnapshot.id);
  appendActivityLog(ledger, `${JSON.stringify(staleSnapshot)}\n`);
  const appendScript = [
    'const state = require(process.argv[1]);',
    'const event = JSON.parse(process.argv[2]);',
    'const appended = state.appendGlobalActivity(event);',
    'const visible = state.readActivityEvents({ sinceTs: event.ts - 30 * 24 * 60 * 60 * 1000, beforeTs: event.ts + 1 });',
    'process.stdout.write(JSON.stringify({ appended, visible }));',
  ].join('\n');
  const result = parseJsonOutput(mustRun(process.execPath, [
    '-e', appendScript, STORE_MODULE, JSON.stringify(freshSnapshot),
  ], { env: { DALE_ACTIVITY_DIR: ledger } }));

  assert.equal(result.appended.appended, true);
  assert.equal(readActivityLog(ledger).trim().split('\n').length, 2);
  assert.equal(result.visible.length, 1);
  assert.equal(result.visible[0].ts, freshTimestamp);
});

test('UTC shards remain distinct from named-timezone reporting dates', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const ledger = join(scratch, 'activity');
  const timestamp = Date.parse('2026-08-07T02:30:00Z');
  const logged = parseJsonOutput(mustRun(process.execPath, [
    ACTIVITY, 'log', 'work-note', '--provider', 'clickup', '--task', 'DEV-13',
  ], {
    cwd: repo,
    env: { DALE_ACTIVITY_DIR: ledger },
    input: JSON.stringify({ ts: timestamp, note: 'Late local work' }),
  }));
  assert.equal(logged.appended, true);
  assert.equal(existsSync(activityShardPath(ledger, timestamp)), true);
  assert.equal(activityShardPath(ledger, timestamp).endsWith('/2026-08-07.jsonl'), true);

  const sinceHours = Math.ceil((Date.now() - timestamp) / (60 * 60 * 1000)) + 1;
  const summary = parseJsonOutput(mustRun(process.execPath, [
    ACTIVITY_SUMMARY, '--since', String(sinceHours), '--timezone', 'America/Sao_Paulo',
  ], { env: { DALE_ACTIVITY_DIR: ledger } }));
  assert.equal(summary.reportingTimeZone, 'America/Sao_Paulo');
  assert.deepEqual(summary.repos[0].activityByDate.map((day) => day.date), ['2026-08-06']);
});

test('manual activity CLI validates input, deduplicates stable events, and never performs a provider mutation', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const ledger = join(scratch, 'activity');
  const env = { DALE_ACTIVITY_DIR: ledger };
  const payload = JSON.stringify({ ts: Date.now(), note: 'Waiting on staging access' });
  const args = [ACTIVITY, 'log', 'blocker-recorded', '--provider', 'clickup', '--task', 'DEV-13'];
  const first = parseJsonOutput(mustRun(process.execPath, args, { cwd: repo, env, input: payload }));
  const second = parseJsonOutput(mustRun(process.execPath, args, { cwd: repo, env, input: payload }));
  assert.equal(first.appended, true);
  assert.equal(second.appended, false);
  assert.equal(first.mutationPerformed, false);
  assert.equal(first.providerMutationPerformed, false);
  assert.equal(first.activityLedgerUpdated, true);
  assert.deepEqual(first.event.taskRef, { provider: 'clickup', key: 'dev-13' });
  assert.equal(readActivityLog(ledger).trim().split('\n').length, 1);

  const emptyBlocker = run(process.execPath, args, { cwd: repo, env, input: '{}' });
  assert.equal(emptyBlocker.status, 2);
  assert.match(parseJsonOutput(emptyBlocker).error.message, /require a non-empty evidence\.note/);

  const rejected = run(process.execPath, [ACTIVITY, 'log', 'work-note'], {
    cwd: repo,
    env,
    input: JSON.stringify({ note: 'Useful note', rawOutput: 'must not be stored' }),
  });
  assert.equal(rejected.status, 2);
  assert.match(parseJsonOutput(rejected).error.message, /unsupported field: rawOutput/);
});

test('manual activity input fails fast when invoked from an interactive terminal', async () => {
  let read = false;
  await assert.rejects(
    () => readActivityPayload({ isTTY: true, read: () => { read = true; return '{}'; } }),
    /requires a JSON object on stdin/,
  );
  assert.equal(read, false);
});

test('reconciliation treats a missing PR as verified negative evidence and respects binary provider limits', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['remote', 'add', 'origin', 'https://github.com/owner/repo.git'], { cwd: repo });
  const bin = join(scratch, 'bin');
  mkdirSync(bin);
  writeExecutable(bin, 'gh', [
    'if [ "$1" = "pr" ]; then echo "no pull requests found for branch" >&2; exit 1; fi',
    `printf '%s\\n' '${JSON.stringify({
      number: 13, title: 'Typed events', body: '', state: 'OPEN', url: 'https://github.com/owner/repo/issues/13',
      assignees: [{ login: 'me' }], labels: [], updatedAt: '2026-08-07T12:00:00Z',
    })}'`,
  ].join('\n'));
  const ledger = join(scratch, 'activity');
  const event = createActivityEvent({
    ...common('file-edit', {
      ts: Date.now(), repo, worktree: repo, repository: 'owner/repo',
      branch: mustRun('git', ['branch', '--show-current'], { cwd: repo }).stdout.trim(),
      taskRef: { provider: 'github', key: 'owner/repo#13' },
      source: 'hook', evidence: { path: join(repo, 'README.md') },
    }),
  });
  appendActivityLog(ledger, `${JSON.stringify(event)}\n`);
  const result = parseJsonOutput(mustRun(process.execPath, [
    ACTIVITY, 'reconcile', '--provider', 'github', '--task', 'owner/repo#13', '--dry-run',
  ], {
    cwd: repo,
    env: { PATH: `${bin}:${process.env.PATH}`, DALE_ACTIVITY_DIR: ledger },
  }));
  assert.equal(result.noPullRequest, true);
  assert.equal(result.pullRequest, null);
  assert.deepEqual(result.eventWrites, []);
  // Binary providers do not invent an in-progress state even with linked work.
  assert.deepEqual(result.suggestions, []);
  assert.equal(result.mutationPerformed, false);
  assert.equal(result.providerMutationPerformed, false);
  assert.equal(result.activityLedgerUpdated, false);
});

test('reconciliation prefers the configured upstream repository over a fork origin', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['remote', 'add', 'origin', 'https://github.com/fork-owner/repo.git'], { cwd: repo });
  write(join(repo, '.dale.json'), JSON.stringify({
    tracker: { github: { repository: 'upstream-owner/repo' } },
  }));
  const bin = join(scratch, 'bin');
  mkdirSync(bin);
  writeExecutable(bin, 'gh', [
    'if [ "$1" = "pr" ]; then echo "no pull requests found for branch" >&2; exit 1; fi',
    `printf '%s\\n' '${JSON.stringify({
      number: 13, title: 'Typed events', body: '', state: 'OPEN', url: 'https://github.com/upstream-owner/repo/issues/13',
      assignees: [{ login: 'me' }], labels: [], updatedAt: '2026-08-08T12:00:00Z',
    })}'`,
  ].join('\n'));
  const result = parseJsonOutput(mustRun(process.execPath, [
    ACTIVITY, 'reconcile', '--provider', 'github', '--task', 'upstream-owner/repo#13', '--dry-run',
  ], {
    cwd: repo,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      DALE_ACTIVITY_DIR: join(scratch, 'activity'),
      DALE_GLOBAL_CONFIG: join(scratch, 'config.json'),
    },
  }));
  assert.equal(result.repository, 'upstream-owner/repo');
  assert.equal(result.noPullRequest, true);
});

test('fresh remote attribution persists over a stable historical event ID', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['remote', 'add', 'origin', 'https://github.com/owner/repo.git'], { cwd: repo });
  const now = Date.now();
  const oldMerge = pullRequestEvent('pr-merged', {
    ts: now - 60_000,
    repo,
    worktree: repo,
    taskRef: { provider: 'github', key: 'owner/repo#13' },
    evidence: { state: 'MERGED', draft: false, relationship: 'unknown', verifiedAt: now - 60_000 },
  });
  const ledger = join(scratch, 'activity');
  appendActivityLog(ledger, `${JSON.stringify(oldMerge)}\n`);
  const bin = join(scratch, 'bin');
  mkdirSync(bin);
  const pr = {
    number: 13, title: 'Typed events', body: '', url: 'https://github.com/owner/repo/pull/13',
    state: 'MERGED', isDraft: false, createdAt: new Date(now - 120_000).toISOString(),
    updatedAt: new Date(now - 30_000).toISOString(), mergedAt: new Date(now - 30_000).toISOString(), headRefOid: SHA,
    author: { login: 'other-dev' }, reviewDecision: 'APPROVED', reviewRequests: [], reviews: [], statusCheckRollup: [],
  };
  writeExecutable(bin, 'gh', [
    `if [ "$1" = "pr" ]; then printf '%s\\n' '${JSON.stringify(pr)}'; exit 0; fi`,
    'if [ "$1" = "api" ]; then printf \'%s\\n\' me; exit 0; fi',
    `if [ "$1" = "issue" ]; then printf '%s\\n' '${JSON.stringify({
      number: 13, title: 'Typed events', body: '', state: 'OPEN', url: 'https://github.com/owner/repo/issues/13',
      assignees: [{ login: 'me' }], labels: [], updatedAt: new Date(now).toISOString(),
    })}'; exit 0; fi`,
    'exit 2',
  ].join('\n'));
  const result = parseJsonOutput(mustRun(process.execPath, [
    ACTIVITY, 'reconcile', '--provider', 'github', '--task', 'owner/repo#13',
  ], {
    cwd: repo,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      DALE_ACTIVITY_DIR: ledger,
      DALE_GLOBAL_CONFIG: join(scratch, 'config.json'),
    },
  }));
  assert.equal(result.events.find((event) => event.kind === 'pr-merged').evidence.relationship, 'external');
  assert.equal(result.eventWrites.find((write) => write.kind === 'pr-merged').appended, true);
  assert.deepEqual(result.suggestions, []);
  const listed = parseJsonOutput(mustRun(process.execPath, [ACTIVITY, 'list', '--since', '1'], {
    env: { DALE_ACTIVITY_DIR: ledger },
  }));
  const persisted = listed.events.find((event) => event.kind === 'pr-merged');
  assert.equal(persisted.evidence.relationship, 'external');
  assert.equal(persisted.evidence.verifiedAt, result.events.find((event) => event.kind === 'pr-merged').evidence.verifiedAt);
});

test('reconciliation returns verified PR events when task lookup fails', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['remote', 'add', 'origin', 'https://github.com/owner/repo.git'], { cwd: repo });
  const bin = join(scratch, 'bin');
  mkdirSync(bin);
  const pr = {
    number: 19, title: 'Typed events', body: '', url: 'https://github.com/owner/repo/pull/19',
    state: 'OPEN', isDraft: false, createdAt: '2026-08-07T10:00:00Z',
    updatedAt: '2026-08-07T12:00:00Z', mergedAt: null, headRefOid: SHA,
    author: { login: 'me' }, reviewDecision: '', reviewRequests: [], reviews: [], statusCheckRollup: [],
  };
  writeExecutable(bin, 'gh', [
    `if [ "$1" = "pr" ]; then printf '%s\\n' '${JSON.stringify(pr)}'; exit 0; fi`,
    'if [ "$1" = "api" ]; then printf \'%s\\n\' me; exit 0; fi',
    'if [ "$1" = "issue" ]; then echo "provider unavailable" >&2; exit 4; fi',
    'exit 2',
  ].join('\n'));
  // `partial: true` is exit 1 (partial evidence), not exit 0: reconcile
  // results carry no `counts`, so the old check looked only at counts.failed
  // and presented an unverified task or pull request as a complete result.
  const reconciled = run(process.execPath, [
    ACTIVITY, 'reconcile', '--provider', 'github', '--task', 'owner/repo#13', '--dry-run',
  ], {
    cwd: repo,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      DALE_ACTIVITY_DIR: join(scratch, 'activity'),
      DALE_GLOBAL_CONFIG: join(scratch, 'config.json'),
    },
  });
  assert.equal(reconciled.status, 1, reconciled.stderr);
  const result = parseJsonOutput(reconciled);
  assert.equal(result.ok, true);
  assert.equal(result.partial, true);
  assert.equal(result.task, null);
  // The child's own structured code, read from its {ok:false,error} envelope
  // rather than flattened into a generic TASK_FETCH_FAILED: the reply used to
  // be thrown away because task-store exits nonzero alongside it.
  assert.equal(result.taskError.code, 'TRANSPORT_ERROR');
  assert.equal(result.limitations[0].code, 'TASK_UNRESOLVED');
  assert.equal(result.limitations[0].cause, 'TRANSPORT_ERROR');
  assert.deepEqual(result.events.map((event) => event.kind), ['pr-opened', 'pr-ready']);
  assert.deepEqual(result.suggestions, []);
  assert.equal(result.providerMutationPerformed, false);
});

test('reconciliation reports PR transport failures without claiming the branch has no PR', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['remote', 'add', 'origin', 'https://github.com/owner/repo.git'], { cwd: repo });
  const bin = join(scratch, 'bin');
  mkdirSync(bin);
  writeExecutable(bin, 'gh', [
    'if [ "$1" = "pr" ]; then echo "authentication expired" >&2; exit 2; fi',
    `if [ "$1" = "issue" ]; then printf '%s\\n' '${JSON.stringify({
      number: 13, title: 'Typed events', body: '', state: 'OPEN', url: 'https://github.com/owner/repo/issues/13',
      assignees: [{ login: 'me' }], labels: [], updatedAt: '2026-08-07T12:00:00Z',
    })}'; exit 0; fi`,
    'exit 3',
  ].join('\n'));
  // `partial: true` is exit 1 (partial evidence), not exit 0: reconcile
  // results carry no `counts`, so the old check looked only at counts.failed
  // and presented an unverified task or pull request as a complete result.
  const reconciled = run(process.execPath, [
    ACTIVITY, 'reconcile', '--provider', 'github', '--task', 'owner/repo#13', '--dry-run',
  ], {
    cwd: repo,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      DALE_ACTIVITY_DIR: join(scratch, 'activity'),
      DALE_GLOBAL_CONFIG: join(scratch, 'config.json'),
    },
  });
  assert.equal(reconciled.status, 1, reconciled.stderr);
  const result = parseJsonOutput(reconciled);
  assert.equal(result.ok, true);
  assert.equal(result.partial, true);
  assert.equal(result.noPullRequest, false);
  assert.equal(result.pullRequest, null);
  assert.equal(result.pullRequestError.code, 'TRANSPORT_ERROR');
  assert.match(result.pullRequestError.message, /authentication expired/);
  assert.deepEqual(result.events, []);
  assert.deepEqual(result.suggestions, []);
  assert.equal(result.limitations[0].code, 'PULL_REQUEST_UNRESOLVED');
  assert.equal(result.limitations[0].cause, 'TRANSPORT_ERROR');
  assert.equal(result.providerMutationPerformed, false);
});

test('Stop reconciliation records only commits made after the session baseline', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['remote', 'add', 'origin', 'https://github.com/fork-owner/repo.git'], { cwd: repo });
  write(join(repo, '.dale.json'), JSON.stringify({
    tracker: { github: { repository: 'upstream-owner/repo' } },
  }));
  const ledger = join(scratch, 'activity');
  const env = {
    DALE_ACTIVITY_DIR: ledger,
    DALE_GLOBAL_CONFIG: join(scratch, 'config.json'),
    DALE_PAUSED_SESSIONS: join(scratch, 'paused.json'),
  };
  write(join(repo, 'before.txt'), 'pre-existing\n');
  mustRun('git', ['add', 'before.txt'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'before session'], { cwd: repo });

  const hookInput = JSON.stringify({ session_id: 'commit-session', cwd: repo, model: 'test', prompt: 'continue the task' });
  mustRun(process.execPath, [PROMPT_HOOK], { cwd: repo, env, input: hookInput });
  write(join(repo, 'after.txt'), 'session work\n');
  mustRun('git', ['add', 'after.txt'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'after baseline'], { cwd: repo });
  const afterSha = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();

  const stopInput = JSON.stringify({ session_id: 'commit-session', cwd: repo, model: 'test' });
  mustRun(process.execPath, [STOP_HOOK], { cwd: repo, env, input: stopInput });
  mustRun(process.execPath, [STOP_HOOK], { cwd: repo, env, input: stopInput });
  const events = readActivityLog(ledger).trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.map((event) => event.kind), ['commit']);
  assert.equal(events[0].entity.sha, afterSha);
  assert.equal(events[0].sessionId, 'commit-session');
  assert.equal(events[0].repository, 'upstream-owner/repo');
  assert.doesNotMatch(JSON.stringify(events[0]), /before session|after baseline/);
});

test('Stop reconciliation excludes pre-existing commits made reachable during the session', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const baseBranch = mustRun('git', ['branch', '--show-current'], { cwd: repo }).stdout.trim();
  mustRun('git', ['checkout', '-qb', 'imported-history'], { cwd: repo });
  write(join(repo, 'imported.txt'), 'pre-existing history\n');
  mustRun('git', ['add', 'imported.txt'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'pre-existing imported commit'], {
    cwd: repo,
    env: { GIT_AUTHOR_DATE: '2001-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2001-01-01T00:00:00Z' },
  });
  const importedSha = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  mustRun('git', ['checkout', '-q', baseBranch], { cwd: repo });

  const ledger = join(scratch, 'activity');
  const env = {
    DALE_ACTIVITY_DIR: ledger,
    DALE_GLOBAL_CONFIG: join(scratch, 'config.json'),
    DALE_PAUSED_SESSIONS: join(scratch, 'paused.json'),
  };
  const hookInput = JSON.stringify({ session_id: 'import-session', cwd: repo, model: 'test', prompt: 'continue the task' });
  mustRun(process.execPath, [PROMPT_HOOK], { cwd: repo, env, input: hookInput });
  mustRun('git', ['merge', '--ff-only', 'imported-history'], { cwd: repo });
  write(join(repo, 'local.txt'), 'session work\n');
  mustRun('git', ['add', 'local.txt'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'session commit'], { cwd: repo });
  const localSha = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();

  const stopInput = JSON.stringify({ session_id: 'import-session', cwd: repo, model: 'test' });
  mustRun(process.execPath, [STOP_HOOK], { cwd: repo, env, input: stopInput });
  const events = readActivityLog(ledger).trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.map((event) => event.entity.sha), [localSha]);
  assert.equal(events.some((event) => event.entity.sha === importedSha), false);
});

test('Stop reconciliation omits pulled colleague commits while retaining local commits and merges', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const remote = join(scratch, 'remote.git');
  mustRun('git', ['init', '--bare', '-q', remote]);
  const personal = initRepo(scratch, 'personal');
  const branch = mustRun('git', ['branch', '--show-current'], { cwd: personal }).stdout.trim();
  mustRun('git', ['remote', 'add', 'origin', remote], { cwd: personal });
  mustRun('git', ['push', '-q', '-u', 'origin', branch], { cwd: personal });

  const colleague = join(scratch, 'colleague');
  mustRun('git', ['clone', '-q', remote, colleague]);
  mustRun('git', ['config', 'user.name', 'Colleague'], { cwd: colleague });
  mustRun('git', ['config', 'user.email', 'colleague@example.com'], { cwd: colleague });

  const ledger = join(scratch, 'activity');
  const env = {
    DALE_ACTIVITY_DIR: ledger,
    DALE_GLOBAL_CONFIG: join(scratch, 'config.json'),
    DALE_PAUSED_SESSIONS: join(scratch, 'paused.json'),
  };
  const sessionId = 'pulled-colleague';
  const input = JSON.stringify({ session_id: sessionId, cwd: personal, prompt: 'continue' });
  mustRun(process.execPath, [PROMPT_HOOK, '--tool=codex'], { cwd: personal, env, input });

  // The task cache is normally populated by start-task.  Set it explicitly
  // here so every assertion covers the dangerous task-attribution path.
  const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: personal }).stdout.trim();
  const statePath = join(gitDir, 'dale', 'state.json');
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  state.taskRefByBranch = {
    ...state.taskRefByBranch,
    [branch]: { provider: 'github', key: 'acme/app#42' },
  };
  write(statePath, JSON.stringify(state));
  const baselineAt = state.activityCommitCursorBySession[sessionId].headObservedAt;
  const at = (seconds) => new Date(Math.floor(baselineAt / 1_000) * 1_000 + seconds * 1_000).toISOString();

  // Make the colleague's commit later than the baseline second, then use a
  // real fast-forward pull.  Timestamp floors alone must not attribute it.
  write(join(colleague, 'colleague-one.txt'), 'their first change\n');
  mustRun('git', ['add', '-A'], { cwd: colleague });
  mustRun('git', ['commit', '-qm', 'colleague first'], {
    cwd: colleague,
    env: { GIT_AUTHOR_DATE: at(2), GIT_COMMITTER_DATE: at(2) },
  });
  mustRun('git', ['push', '-q'], { cwd: colleague });
  mustRun('git', ['pull', '--ff-only', '-q'], { cwd: personal });
  const colleagueFirstSha = mustRun('git', ['rev-parse', 'HEAD'], { cwd: personal }).stdout.trim();

  mustRun(process.execPath, [STOP_HOOK, '--tool=codex'], { cwd: personal, env, input });
  mustRun(process.execPath, [STOP_HOOK, '--tool=codex'], { cwd: personal, env, input });
  assert.deepEqual(commitRows(ledger), [], 'repeated Stop must never append a pulled colleague commit');
  const afterPull = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.equal(afterPull.activityCommitCursorBySession[sessionId].head, colleagueFirstSha,
    'a successfully inspected nonlocal range advances the cursor');

  // A commit made locally with a colleague author but the checkout's local
  // committer still belongs to this user: either Git identity field qualifies.
  write(join(personal, 'local.txt'), 'my change\n');
  mustRun('git', ['add', '-A'], { cwd: personal });
  mustRun('git', ['commit', '-qm', 'local work'], {
    cwd: personal,
    env: {
      GIT_AUTHOR_NAME: 'Colleague', GIT_AUTHOR_EMAIL: 'colleague@example.com', GIT_AUTHOR_DATE: at(4),
      GIT_COMMITTER_NAME: 'Test User', GIT_COMMITTER_EMAIL: 'test@example.com', GIT_COMMITTER_DATE: at(4),
    },
  });
  const localSha = mustRun('git', ['rev-parse', 'HEAD'], { cwd: personal }).stdout.trim();

  // A second colleague commit becomes reachable through a non-fast-forward
  // merge.  The locally created merge itself is evidence; its imported parent
  // is not.
  write(join(colleague, 'colleague-two.txt'), 'their second change\n');
  mustRun('git', ['add', '-A'], { cwd: colleague });
  mustRun('git', ['commit', '-qm', 'colleague second'], {
    cwd: colleague,
    env: { GIT_AUTHOR_DATE: at(6), GIT_COMMITTER_DATE: at(6) },
  });
  const colleagueSecondSha = mustRun('git', ['rev-parse', 'HEAD'], { cwd: colleague }).stdout.trim();
  mustRun('git', ['push', '-q'], { cwd: colleague });
  mustRun('git', ['fetch', '-q', 'origin'], { cwd: personal });
  mustRun('git', ['merge', '--no-ff', '-qm', 'merge colleague work', `origin/${branch}`], {
    cwd: personal,
    env: { GIT_AUTHOR_DATE: at(8), GIT_COMMITTER_DATE: at(8) },
  });
  const mergeSha = mustRun('git', ['rev-parse', 'HEAD'], { cwd: personal }).stdout.trim();

  mustRun(process.execPath, [STOP_HOOK, '--tool=codex'], { cwd: personal, env, input });
  const rows = commitRows(ledger);
  assert.deepEqual(rows.map((row) => row.entity.sha), [localSha, mergeSha]);
  for (const row of rows) {
    assert.equal(row.sessionId, sessionId);
    assert.equal(row.tool, 'codex');
    assert.deepEqual(row.taskRef, { provider: 'github', key: 'acme/app#42' });
  }
  assert.equal(rows.some((row) => row.entity.sha === colleagueFirstSha), false);
  assert.equal(rows.some((row) => row.entity.sha === colleagueSecondSha), false);
});

test('Stop reconciliation conservatively omits commits when user.email is unconfigured', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['config', '--unset-all', 'user.email'], { cwd: repo });
  const emptyHome = join(scratch, 'empty-home');
  mkdirSync(emptyHome);
  const ledger = join(scratch, 'activity');
  const env = {
    DALE_ACTIVITY_DIR: ledger,
    DALE_GLOBAL_CONFIG: join(scratch, 'config.json'),
    DALE_PAUSED_SESSIONS: join(scratch, 'paused.json'),
    HOME: emptyHome,
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const sessionId = 'unconfigured-identity';
  const input = JSON.stringify({ session_id: sessionId, cwd: repo, prompt: 'continue' });
  mustRun(process.execPath, [PROMPT_HOOK, '--tool=codex'], { cwd: repo, env, input });
  write(join(repo, 'unattributed.txt'), 'commit without a checkout identity\n');
  mustRun('git', ['add', '-A'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'unattributed commit'], {
    cwd: repo,
    env: {
      GIT_AUTHOR_NAME: 'Author', GIT_AUTHOR_EMAIL: 'author@example.com',
      GIT_COMMITTER_NAME: 'Committer', GIT_COMMITTER_EMAIL: 'committer@example.com',
    },
  });
  const sha = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();

  mustRun(process.execPath, [STOP_HOOK, '--tool=codex'], { cwd: repo, env, input });
  mustRun(process.execPath, [STOP_HOOK, '--tool=codex'], { cwd: repo, env, input });
  assert.deepEqual(commitRows(ledger), []);
  const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo }).stdout.trim();
  const state = JSON.parse(readFileSync(join(gitDir, 'dale', 'state.json'), 'utf8'));
  assert.equal(state.activityCommitCursorBySession[sessionId].head, sha,
    'known absence of identity is durable, unlike a failed probe');
});

test('Stop reconciliation records commits on the departed session branch before resetting', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['checkout', '-qb', 'session-a'], { cwd: repo });
  const ledger = join(scratch, 'activity');
  const env = {
    DALE_ACTIVITY_DIR: ledger,
    DALE_GLOBAL_CONFIG: join(scratch, 'config.json'),
    DALE_PAUSED_SESSIONS: join(scratch, 'paused.json'),
  };
  const hookInput = JSON.stringify({ session_id: 'branch-session', cwd: repo, model: 'test', prompt: 'continue the task' });
  mustRun(process.execPath, [PROMPT_HOOK], { cwd: repo, env, input: hookInput });
  write(join(repo, 'branch-a.txt'), 'session work on A\n');
  mustRun('git', ['add', 'branch-a.txt'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'work on branch A'], { cwd: repo });
  const branchASha = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  mustRun('git', ['checkout', '-qb', 'session-b'], { cwd: repo });

  const stopInput = JSON.stringify({ session_id: 'branch-session', cwd: repo, model: 'test' });
  mustRun(process.execPath, [STOP_HOOK], { cwd: repo, env, input: stopInput });
  mustRun(process.execPath, [STOP_HOOK], { cwd: repo, env, input: stopInput });
  const events = readActivityLog(ledger).trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.map((event) => event.entity.sha), [branchASha]);
  assert.equal(events[0].branch, 'session-a');

  const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo }).stdout.trim();
  const state = JSON.parse(readFileSync(join(gitDir, 'dale', 'state.json'), 'utf8'));
  assert.equal(state.activityCommitCursorBySession['branch-session'].branch, 'session-b');
  assert.equal(state.activityCommitCursorBySession['branch-session'].head, branchASha);
});

test('Stop reconciliation records the initial commit after an unborn session baseline', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = join(scratch, 'unborn');
  mkdirSync(repo);
  mustRun('git', ['init', '-q'], { cwd: repo });
  mustRun('git', ['config', 'user.name', 'Test User'], { cwd: repo });
  mustRun('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  const ledger = join(scratch, 'activity');
  const env = {
    DALE_ACTIVITY_DIR: ledger,
    DALE_GLOBAL_CONFIG: join(scratch, 'config.json'),
    DALE_PAUSED_SESSIONS: join(scratch, 'paused.json'),
  };
  const hookInput = JSON.stringify({ session_id: 'unborn-session', cwd: repo, model: 'test', prompt: 'start the task' });
  mustRun(process.execPath, [PROMPT_HOOK], { cwd: repo, env, input: hookInput });
  write(join(repo, 'first.txt'), 'initial work\n');
  mustRun('git', ['add', 'first.txt'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'initial session commit'], { cwd: repo });
  const firstSha = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();

  const stopInput = JSON.stringify({ session_id: 'unborn-session', cwd: repo, model: 'test' });
  mustRun(process.execPath, [STOP_HOOK], { cwd: repo, env, input: stopInput });
  mustRun(process.execPath, [STOP_HOOK], { cwd: repo, env, input: stopInput });
  const events = readActivityLog(ledger).trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.map((event) => event.kind), ['commit']);
  assert.equal(events[0].entity.sha, firstSha);
  assert.equal(events[0].sessionId, 'unborn-session');
});

test('active session baselines refresh their expiry without advancing the commit cursor', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const baselineHead = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  const hour = 60 * 60 * 1_000;
  const baselineTime = 1_000;
  const firstRefresh = baselineTime + 23 * hour;
  const secondRefresh = firstRefresh + 23 * hour;
  const invoke = (timestamp) => mustRun(process.execPath, [
    '-e',
    "require(process.argv[1]).ensureSessionCommitBaseline(process.argv[2], 'long-session', Number(process.argv[3]));",
    RECONCILE_COMMITS, repo, String(timestamp),
  ], { env: { DALE_GLOBAL_CONFIG: join(scratch, 'config.json') } });
  invoke(baselineTime);
  invoke(firstRefresh);
  write(join(repo, 'later.txt'), 'later work\n');
  mustRun('git', ['add', 'later.txt'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'later work'], { cwd: repo });
  invoke(secondRefresh);

  const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo }).stdout.trim();
  const state = JSON.parse(readFileSync(join(gitDir, 'dale', 'state.json'), 'utf8'));
  assert.equal(state.activityCommitCursorBySession['long-session'].head, baselineHead);
  assert.equal(state.activityCommitCursorBySession['long-session'].ts, secondRefresh);
});

test('Stop reconstructs commits across every unobserved named branch segment', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const ledger = join(scratch, 'activity');
  const env = {
    DALE_ACTIVITY_DIR: ledger,
    DALE_GLOBAL_CONFIG: join(scratch, 'config.json'),
    DALE_PAUSED_SESSIONS: join(scratch, 'paused.json'),
  };
  const sessionId = 'transition-matrix';
  const input = JSON.stringify({ session_id: sessionId, cwd: repo, prompt: 'continue' });
  const stop = () => mustRun(process.execPath, [STOP_HOOK, '--tool=codex'], {
    cwd: repo, env, input,
  });

  mustRun('git', ['switch', '-qc', 'feat/a'], { cwd: repo });
  mustRun(process.execPath, [PROMPT_HOOK, '--tool=codex'], { cwd: repo, env, input });
  write(join(repo, 'a.txt'), 'A\n');
  mustRun('git', ['add', 'a.txt'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'session A'], { cwd: repo });
  const shaA = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();

  mustRun('git', ['switch', '-qc', 'feat/b'], { cwd: repo });
  write(join(repo, 'b.txt'), 'B\n');
  mustRun('git', ['add', 'b.txt'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'session B'], { cwd: repo });
  const shaB = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();

  mustRun('git', ['switch', '-qc', 'feat/c'], { cwd: repo });
  write(join(repo, 'c.txt'), 'C\n');
  mustRun('git', ['add', 'c.txt'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'session C'], { cwd: repo });
  const shaC = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();

  stop();
  stop();
  mustRun(process.execPath, [PROMPT_HOOK, '--tool=codex'], { cwd: repo, env, input });
  const rows = commitRows(ledger);
  assert.deepEqual(rows.map((row) => ({
    sha: row.entity.sha, branch: row.branch, sessionId: row.sessionId, tool: row.tool,
  })), [
    { sha: shaA, branch: 'feat/a', sessionId, tool: 'codex' },
    { sha: shaB, branch: 'feat/b', sessionId, tool: 'codex' },
    { sha: shaC, branch: 'feat/c', sessionId, tool: 'codex' },
  ]);
});

test('an edit on A followed by creating and committing B records B once', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const ledger = join(scratch, 'activity');
  const env = {
    DALE_ACTIVITY_DIR: ledger,
    DALE_GLOBAL_CONFIG: join(scratch, 'config.json'),
    DALE_PAUSED_SESSIONS: join(scratch, 'paused.json'),
  };
  const sessionId = 'edit-a-create-b';
  const input = JSON.stringify({ session_id: sessionId, cwd: repo, prompt: 'continue' });
  mustRun('git', ['switch', '-qc', 'feat/edit-a'], { cwd: repo });
  mustRun(process.execPath, [PROMPT_HOOK, '--tool=cursor'], { cwd: repo, env, input });
  const edited = join(repo, 'edited-on-a.txt');
  write(edited, 'edited before switch\n');
  mustRun(process.execPath, [join(PROJECT_ROOT, 'hooks', 'track-edit.js'), '--tool=cursor'], {
    cwd: repo,
    env,
    input: JSON.stringify({ session_id: sessionId, cwd: repo, tool_input: { file_path: edited } }),
  });
  mustRun('git', ['switch', '-qc', 'feat/create-b'], { cwd: repo });
  write(join(repo, 'b.txt'), 'committed on B\n');
  mustRun('git', ['add', 'b.txt'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'commit B'], { cwd: repo });
  const shaB = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  mustRun(process.execPath, [STOP_HOOK, '--tool=cursor'], { cwd: repo, env, input });
  mustRun(process.execPath, [STOP_HOOK, '--tool=cursor'], { cwd: repo, env, input });

  const rows = commitRows(ledger).filter((row) => row.entity.sha === shaB);
  assert.equal(rows.length, 1);
  assert.deepEqual({ branch: rows[0].branch, sessionId: rows[0].sessionId, tool: rows[0].tool }, {
    branch: 'feat/create-b', sessionId, tool: 'cursor',
  });
});

test('switch arrival baselines exclude an existing branch history but retain its new commit', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const base = mustRun('git', ['branch', '--show-current'], { cwd: repo }).stdout.trim();
  mustRun('git', ['switch', '-qc', 'feat/existing'], { cwd: repo });
  write(join(repo, 'old.txt'), 'old\n');
  mustRun('git', ['add', 'old.txt'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'existing history'], { cwd: repo });
  const oldSha = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  mustRun('git', ['switch', '-q', base], { cwd: repo });

  const ledger = join(scratch, 'activity');
  const env = {
    DALE_ACTIVITY_DIR: ledger,
    DALE_GLOBAL_CONFIG: join(scratch, 'config.json'),
    DALE_PAUSED_SESSIONS: join(scratch, 'paused.json'),
  };
  const sessionId = 'existing-arrival';
  const input = JSON.stringify({ session_id: sessionId, cwd: repo, prompt: 'continue' });
  mustRun(process.execPath, [PROMPT_HOOK, '--tool=claude-code'], { cwd: repo, env, input });
  mustRun('git', ['switch', '-q', 'feat/existing'], { cwd: repo });
  write(join(repo, 'new.txt'), 'new\n');
  mustRun('git', ['add', 'new.txt'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'session history'], { cwd: repo });
  const newSha = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  mustRun(process.execPath, [STOP_HOOK, '--tool=claude-code'], { cwd: repo, env, input });

  const rows = commitRows(ledger);
  assert.deepEqual(rows.map((row) => row.entity.sha), [newSha]);
  assert.equal(rows[0].branch, 'feat/existing');
  assert.equal(rows[0].sessionId, sessionId);
  assert.equal(rows[0].tool, 'claude-code');
  assert.equal(rows.some((row) => row.entity.sha === oldSha), false);
});

test('a deleted closed middle branch is recoverable, while detached and rewritten ranges fail closed', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const ledger = join(scratch, 'activity');
  const env = {
    DALE_ACTIVITY_DIR: ledger,
    DALE_GLOBAL_CONFIG: join(scratch, 'config.json'),
    DALE_PAUSED_SESSIONS: join(scratch, 'paused.json'),
  };
  const runHook = (script, sessionId) => mustRun(process.execPath, [script, '--tool=cursor'], {
    cwd: repo,
    env,
    input: JSON.stringify({ session_id: sessionId, cwd: repo, prompt: 'continue' }),
  });

  mustRun('git', ['switch', '-qc', 'feat/delete-a'], { cwd: repo });
  runHook(PROMPT_HOOK, 'deleted-middle');
  mustRun('git', ['switch', '-qc', 'feat/delete-b'], { cwd: repo });
  write(join(repo, 'middle.txt'), 'middle\n');
  mustRun('git', ['add', 'middle.txt'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'deleted middle work'], { cwd: repo });
  const middleSha = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  mustRun('git', ['switch', '-qc', 'feat/delete-c'], { cwd: repo });
  mustRun('git', ['branch', '-D', 'feat/delete-b'], { cwd: repo });
  runHook(STOP_HOOK, 'deleted-middle');

  const recovered = commitRows(ledger).find((row) => row.entity.sha === middleSha);
  assert.ok(recovered);
  assert.deepEqual({ branch: recovered.branch, sessionId: recovered.sessionId, tool: recovered.tool }, {
    branch: 'feat/delete-b', sessionId: 'deleted-middle', tool: 'cursor',
  });

  runHook(PROMPT_HOOK, 'detached-range');
  mustRun('git', ['checkout', '--detach', '-q'], { cwd: repo });
  mustRun('git', ['commit', '--allow-empty', '-qm', 'detached work'], { cwd: repo });
  const detachedSha = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  mustRun('git', ['switch', '-qc', 'feat/after-detached'], { cwd: repo });
  runHook(STOP_HOOK, 'detached-range');
  assert.equal(commitRows(ledger).some((row) => row.entity.sha === detachedSha), false);

  runHook(PROMPT_HOOK, 'rewritten-range');
  const beforeRewrite = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  mustRun('git', ['commit', '--allow-empty', '-qm', 'discarded work'], { cwd: repo });
  const discardedSha = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  mustRun('git', ['reset', '--hard', '-q', `${beforeRewrite}^`], { cwd: repo });
  runHook(STOP_HOOK, 'rewritten-range');
  assert.equal(commitRows(ledger).some((row) => row.entity.sha === discardedSha), false);
});

test('one rewritten segment does not discard valid sibling branch segments', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const initial = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  const ledger = join(scratch, 'activity');
  const env = {
    DALE_ACTIVITY_DIR: ledger,
    DALE_GLOBAL_CONFIG: join(scratch, 'config.json'),
    DALE_PAUSED_SESSIONS: join(scratch, 'paused.json'),
  };
  const sessionId = 'partially-rewritten';
  const input = JSON.stringify({ session_id: sessionId, cwd: repo, prompt: 'continue' });
  mustRun('git', ['switch', '-qc', 'feat/valid-a'], { cwd: repo });
  mustRun(process.execPath, [PROMPT_HOOK, '--tool=codex'], { cwd: repo, env, input });
  mustRun('git', ['commit', '--allow-empty', '-qm', 'valid A'], { cwd: repo });
  const shaA = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();

  mustRun('git', ['switch', '-qc', 'feat/rewritten-b'], { cwd: repo });
  mustRun('git', ['commit', '--allow-empty', '-qm', 'discarded B'], { cwd: repo });
  const discardedB = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  mustRun('git', ['reset', '--hard', '-q', initial], { cwd: repo });

  mustRun('git', ['switch', '-qc', 'feat/valid-c'], { cwd: repo });
  mustRun('git', ['commit', '--allow-empty', '-qm', 'valid C'], { cwd: repo });
  const shaC = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  mustRun(process.execPath, [STOP_HOOK, '--tool=codex'], { cwd: repo, env, input });

  const rows = commitRows(ledger);
  assert.deepEqual(rows.map((row) => ({ sha: row.entity.sha, branch: row.branch })), [
    { sha: shaA, branch: 'feat/valid-a' },
    { sha: shaC, branch: 'feat/valid-c' },
  ]);
  assert.equal(rows.some((row) => row.entity.sha === discardedB), false);
});

test('advancing a checkpoint narrows the import-protection timestamp floor', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const ledger = join(scratch, 'activity');
  const env = {
    DALE_ACTIVITY_DIR: ledger,
    DALE_GLOBAL_CONFIG: join(scratch, 'config.json'),
  };
  const base = Math.floor(Date.now() / 1_000) * 1_000;
  const iso = (offset) => new Date(base + offset).toISOString();
  const main = mustRun('git', ['branch', '--show-current'], { cwd: repo }).stdout.trim();
  mustRun('git', ['switch', '-qc', 'feat/preexisting-import'], { cwd: repo });
  mustRun('git', ['commit', '--allow-empty', '-qm', 'preexisting side commit'], {
    cwd: repo,
    env: { GIT_AUTHOR_DATE: iso(5_000), GIT_COMMITTER_DATE: iso(5_000) },
  });
  const importedSha = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  mustRun('git', ['switch', '-q', main], { cwd: repo });

  const ensureSource = [
    'require(process.argv[1]).ensureSessionCommitBaseline(',
    '  process.argv[2], "checkpoint-floor", Number(process.argv[3]), { reset: true },',
    ');',
  ].join('\n');
  const reconcileSource = [
    'require(process.argv[1]).reconcileSessionCommits(',
    '  process.argv[2], "checkpoint-floor", "codex", Number(process.argv[3]),',
    ');',
  ].join('\n');
  mustRun(process.execPath, ['-e', ensureSource, RECONCILE_COMMITS, repo, String(base)], { env });
  mustRun('git', ['commit', '--allow-empty', '-qm', 'first session commit'], {
    cwd: repo,
    env: { GIT_AUTHOR_DATE: iso(2_000), GIT_COMMITTER_DATE: iso(2_000) },
  });
  const firstSha = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  mustRun(process.execPath, ['-e', reconcileSource, RECONCILE_COMMITS, repo, String(base + 10_000)], { env });

  mustRun('git', ['merge', '--no-ff', '-m', 'import preexisting side', 'feat/preexisting-import'], {
    cwd: repo,
    env: { GIT_AUTHOR_DATE: iso(12_000), GIT_COMMITTER_DATE: iso(12_000) },
  });
  const mergeSha = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  mustRun(process.execPath, ['-e', reconcileSource, RECONCILE_COMMITS, repo, String(base + 15_000)], { env });

  const rows = commitRows(ledger);
  assert.deepEqual(rows.map((row) => row.entity.sha), [firstSha, mergeSha]);
  assert.equal(rows.some((row) => row.entity.sha === importedSha), false,
    'a newly reachable commit before the latest checkpoint stays excluded');
});

test('transition discovery and range probes consume one shared reconciliation deadline', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const env = {
    DALE_ACTIVITY_DIR: join(scratch, 'activity'),
    DALE_GLOBAL_CONFIG: join(scratch, 'config.json'),
    DALE_PAUSED_SESSIONS: join(scratch, 'paused.json'),
  };
  const input = JSON.stringify({ session_id: 'shared-deadline', cwd: repo, prompt: 'continue' });
  mustRun(process.execPath, [PROMPT_HOOK, '--tool=codex'], { cwd: repo, env, input });
  const baseline = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  mustRun('git', ['commit', '--allow-empty', '-qm', 'after baseline'], { cwd: repo });

  const bin = join(scratch, 'bin');
  mkdirSync(bin);
  writeExecutable(bin, 'git', [
    'case " $* " in',
    '  *" reflog "*) while :; do :; done ;;',
    'esac',
    'exec /usr/bin/git "$@"',
  ].join('\n'));
  const source = [
    'const reconcile = require(process.argv[1]);',
    'reconcile.reconcileSessionCommits(process.argv[2], "shared-deadline", "codex", Date.now(), {',
    '  context: { root: process.argv[2], config: {}, deadline: Date.now() + 300 },',
    '});',
  ].join('\n');
  const started = Date.now();
  mustRun(process.execPath, ['-e', source, RECONCILE_COMMITS, repo], {
    env: { ...env, PATH: `${bin}:${process.env.PATH}` },
    timeout: 2_000,
  });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1_500, `shared deadline took ${elapsed}ms`);

  const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo }).stdout.trim();
  const state = JSON.parse(readFileSync(join(gitDir, 'dale', 'state.json'), 'utf8'));
  assert.equal(state.activityCommitCursorBySession['shared-deadline'].head, baseline,
    'a deadline overrun retains the retryable checkpoint');
});

test('a transient commit-walk failure retains the retryable transition checkpoint', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const env = {
    DALE_ACTIVITY_DIR: join(scratch, 'activity'),
    DALE_GLOBAL_CONFIG: join(scratch, 'config.json'),
    DALE_PAUSED_SESSIONS: join(scratch, 'paused.json'),
  };
  const input = JSON.stringify({ session_id: 'walk-retry', cwd: repo, prompt: 'continue' });
  mustRun(process.execPath, [PROMPT_HOOK, '--tool=codex'], { cwd: repo, env, input });
  const baseline = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  mustRun('git', ['commit', '--allow-empty', '-qm', 'after baseline'], { cwd: repo });

  const bin = join(scratch, 'bin');
  mkdirSync(bin);
  writeExecutable(bin, 'git', [
    'case " $* " in',
    '  *" log "*) exit 2 ;;',
    'esac',
    'exec /usr/bin/git "$@"',
  ].join('\n'));
  const source = [
    'require(process.argv[1]).reconcileSessionCommits(',
    '  process.argv[2], "walk-retry", "codex", Date.now(),',
    ');',
  ].join('\n');
  mustRun(process.execPath, ['-e', source, RECONCILE_COMMITS, repo], {
    env: { ...env, PATH: `${bin}:${process.env.PATH}` },
  });

  const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo }).stdout.trim();
  const state = JSON.parse(readFileSync(join(gitDir, 'dale', 'state.json'), 'utf8'));
  assert.equal(state.activityCommitCursorBySession['walk-retry'].head, baseline);
  assert.deepEqual(commitRows(env.DALE_ACTIVITY_DIR), []);
});

test('transient transition-discovery probe failures retain the checkpoint for a healthy retry', (t) => {
  const cases = [
    { command: 'reflog', switchBranch: false },
    { command: 'symbolic-ref', switchBranch: false },
    { command: 'check-ref-format', switchBranch: true },
    { command: 'merge-base', switchBranch: false },
    { command: 'config', switchBranch: false },
  ];

  for (const probeFailure of cases) {
    const scratch = tempDir();
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    const repo = initRepo(scratch);
    const ledger = join(scratch, 'activity');
    const env = {
      DALE_ACTIVITY_DIR: ledger,
      DALE_GLOBAL_CONFIG: join(scratch, 'config.json'),
      DALE_PAUSED_SESSIONS: join(scratch, 'paused.json'),
    };
    const sessionId = `probe-retry-${probeFailure.command}`;
    const input = JSON.stringify({ session_id: sessionId, cwd: repo, prompt: 'continue' });
    mustRun(process.execPath, [PROMPT_HOOK, '--tool=codex'], { cwd: repo, env, input });
    const baselineBranch = mustRun('git', ['branch', '--show-current'], { cwd: repo }).stdout.trim();
    const baseline = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
    if (probeFailure.switchBranch) {
      mustRun('git', ['switch', '-qc', `feat/${sessionId}`], { cwd: repo });
    }
    mustRun('git', ['commit', '--allow-empty', '-qm', `after ${probeFailure.command} baseline`], { cwd: repo });
    const committed = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();

    const bin = join(scratch, 'bin');
    mkdirSync(bin);
    writeExecutable(bin, 'git', [
      'case " $* " in',
      `  *" ${probeFailure.command} "*) exit 2 ;;`,
      'esac',
      'exec /usr/bin/git "$@"',
    ].join('\n'));
    const source = [
      'require(process.argv[1]).reconcileSessionCommits(',
      `  process.argv[2], ${JSON.stringify(sessionId)}, "codex", Date.now(),`,
      ');',
    ].join('\n');
    mustRun(process.execPath, ['-e', source, RECONCILE_COMMITS, repo], {
      env: { ...env, PATH: `${bin}:${process.env.PATH}` },
    });

    const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo }).stdout.trim();
    const stateAfterFailure = JSON.parse(readFileSync(join(gitDir, 'dale', 'state.json'), 'utf8'));
    assert.equal(stateAfterFailure.activityCommitCursorBySession[sessionId].head, baseline,
      `${probeFailure.command} failure advanced the checkpoint`);
    assert.deepEqual(commitRows(ledger), [], `${probeFailure.command} failure recorded partial evidence`);

    mustRun(process.execPath, ['-e', source, RECONCILE_COMMITS, repo], { env });
    mustRun(process.execPath, ['-e', source, RECONCILE_COMMITS, repo], { env });
    const rows = commitRows(ledger).filter((row) => row.entity.sha === committed);
    assert.equal(rows.length, 1, `${probeFailure.command} retry did not record the commit exactly once`);
    assert.equal(rows[0].branch, probeFailure.switchBranch ? `feat/${sessionId}` : baselineBranch);
  }
});

test('provider-aware suggestions deduplicate out-of-order events and enforce current verification', () => {
  const now = 1_786_000_000_000;
  const file = createActivityEvent(common('file-edit', {
    ts: now - 2_000,
    source: 'hook',
    evidence: { path: '/work/repo/src/a.js' },
  }));
  const clickup = {
    ref: { provider: 'clickup', key: 'dev-13' }, status: 'to do', state: 'open',
    capabilities: { workflowStatus: true }, verifiedAt: now,
  };
  const started = deriveWorkflowSuggestions({ events: [file, file], task: clickup, now });
  assert.equal(started.suggestions.length, 1);
  assert.equal(started.suggestions[0].reasonCode, 'MEANINGFUL_WORK_STARTED');
  assert.deepEqual(started.suggestions[0].payload, { ref: 'dev-13', status: 'in progress' });
  assert.equal(started.suggestions[0].requiresApproval, true);
  assert.deepEqual(started.suggestions[0].verification.task, {
    ref: clickup.ref, status: 'to do', state: 'open', verifiedAt: now,
  });
  assert.equal(started.suggestions[0].evidence[0].evidence.path, '/work/repo/src/a.js');

  const github = {
    ...clickup,
    ref: { provider: 'github', key: 'owner/repo#13' },
    status: 'open',
    capabilities: { workflowStatus: false },
  };
  assert.deepEqual(deriveWorkflowSuggestions({ events: [file], task: github, now }).suggestions, []);

  const stale = deriveWorkflowSuggestions({ events: [file], task: { ...clickup, verifiedAt: now - 600_000 }, now });
  assert.equal(stale.suggestions.length, 0);
  assert.equal(stale.limitations[0].code, 'STALE_TASK_EVIDENCE');

  const historicalFile = createActivityEvent(common('file-edit', {
    ts: now - 21 * 24 * 60 * 60 * 1_000,
    source: 'hook',
    evidence: { path: '/work/repo/src/old.js' },
  }));
  assert.deepEqual(deriveWorkflowSuggestions({ events: [historicalFile], task: clickup, now }).suggestions, []);
});

test('qualified GitHub task refs never match the same issue number in another repository', () => {
  const event = pullRequestEvent('pr-merged', {
    taskRef: { provider: 'github', key: 'owner-a/repo-a#13' },
    entity: { type: 'pull-request', repository: 'owner-a/repo-a', number: 13, headSha: SHA },
  });
  assert.equal(refMatches(event, { provider: 'github', key: 'owner-a/repo-a#13' }), true);
  assert.equal(refMatches(event, { provider: 'github', key: 'owner-b/repo-b#13' }), false);
  assert.equal(refMatches(
    { ...event, taskRef: { provider: 'clickup', key: 'DEV-13' } },
    { provider: 'clickup', key: '86abc1234' },
  ), false, 'distinct opaque ClickUp keys require a provider read before they can link');
});

test('work after an explicit blocker prevents stale blocked suggestions', () => {
  const now = 1_786_000_000_000;
  const task = {
    ref: { provider: 'clickup', key: 'dev-13' }, status: 'in progress', state: 'open',
    capabilities: { workflowStatus: true }, verifiedAt: now,
  };
  const blocker = createActivityEvent(common('blocker-recorded', {
    ts: now - 5_000,
    evidence: { note: 'Waiting on an external API', category: 'blocker' },
  }));
  const commit = createActivityEvent(common('commit', {
    ts: now - 1_000,
    source: 'git-reconcile', entity: { type: 'commit', sha: SHA },
    evidence: { committedAt: '2026-08-07T12:00:00Z' },
  }));

  const stillBlocked = deriveWorkflowSuggestions({ events: [blocker], task, now });
  assert.equal(stillBlocked.suggestions[0].reasonCode, 'EXPLICIT_BLOCKER_RECORDED');

  const resumed = deriveWorkflowSuggestions({ events: [commit, blocker], task, now });
  assert.deepEqual(resumed.suggestions, []);
});

test('multi-status aliases match every entry but suggest the primary target', () => {
  const now = 1_786_000_000_000;
  const statusAliases = { blocked: ['blocked', 'waiting on vendor'], done: ['complete', 'ready for qa'] };
  const task = (status) => ({
    ref: { provider: 'clickup', key: 'dev-13' }, status, state: 'open',
    capabilities: { workflowStatus: true }, verifiedAt: now,
  });
  const blocker = createActivityEvent(common('blocker-recorded', {
    ts: now - 5_000,
    evidence: { note: 'Waiting on an external API', category: 'blocker' },
  }));

  const alreadyBlocked = deriveWorkflowSuggestions({ events: [blocker], task: task('Waiting On Vendor'), now, statusAliases });
  assert.deepEqual(alreadyBlocked.suggestions, [], 'a secondary blocked status already satisfies the blocker');

  const whitespaceBlocked = deriveWorkflowSuggestions({ events: [blocker], task: task('Waiting  \n\ton Vendor'), now, statusAliases });
  assert.deepEqual(whitespaceBlocked.suggestions, [], 'whitespace in task status is normalized before alias matching');

  const active = deriveWorkflowSuggestions({ events: [blocker], task: task('in progress'), now, statusAliases });
  assert.equal(active.suggestions[0].reasonCode, 'EXPLICIT_BLOCKER_RECORDED');
  assert.equal(active.suggestions[0].payload.status, 'blocked', 'the first alias stays the write target');

  const secondaryDone = deriveWorkflowSuggestions({ events: [blocker], task: task('ready for qa'), now, statusAliases });
  assert.deepEqual(secondaryDone.suggestions, [], 'a secondary done status counts as done');
});

test('one commit observed in two checkouts is one activity fact for the reports', () => {
  // Commit identity includes the checkout path on purpose, so a commit
  // hook-recorded in a linked worktree and later swept by `activity sync`
  // run in the primary checkout is two ledger rows with two IDs. Both rows
  // stay (append-only), and the reader collapses them by sha.
  // Both producers record a commit at its committer time, so the two rows
  // tie on ts; only the hook carries a session ID.
  const committedAt = '2026-08-07T12:00:00Z';
  const ts = Date.parse(committedAt);
  const inWorktree = createActivityEvent(common('commit', {
    ts,
    repo: '/work/repo-worktree', worktree: '/work/repo-worktree',
    source: 'git-reconcile', tool: 'claude-code', sessionId: 'hook-session',
    entity: { type: 'commit', sha: SHA }, evidence: { committedAt },
  }));
  const swept = createActivityEvent(common('commit', {
    ts,
    repo: '/work/repo', worktree: '/work/repo',
    source: 'git-reconcile', tool: 'cli', sessionId: null,
    entity: { type: 'commit', sha: SHA }, evidence: { committedAt },
  }));
  assert.notEqual(inWorktree.id, swept.id, 'the ledger keeps both rows under their own identities');

  // The hook's richer attribution survives — the same rule the append side
  // follows — whatever order the shards were read in.
  for (const order of [[inWorktree, swept], [swept, inWorktree]]) {
    const collapsed = collapseCrossCheckoutCommits(order);
    assert.deepEqual(collapsed.map((event) => event.id), [inWorktree.id]);
    assert.equal(collapsed[0].sessionId, 'hook-session');
  }

  // With attribution equal, the earliest observation wins and the choice
  // stays independent of read order.
  const earlier = createActivityEvent(common('commit', {
    ts: ts - 1_000, repo: '/work/a', worktree: '/work/a', source: 'git-reconcile',
    sessionId: null, entity: { type: 'commit', sha: SHA }, evidence: { committedAt },
  }));
  const later = createActivityEvent(common('commit', {
    ts, repo: '/work/b', worktree: '/work/b', source: 'git-reconcile',
    sessionId: null, entity: { type: 'commit', sha: SHA }, evidence: { committedAt },
  }));
  for (const order of [[earlier, later], [later, earlier]]) {
    assert.deepEqual(collapseCrossCheckoutCommits(order).map((event) => event.id), [earlier.id]);
  }

  // A different sha, and every non-commit kind, pass through untouched.
  const otherSha = createActivityEvent(common('commit', {
    ts: 1_786_000_030_000,
    source: 'git-reconcile', entity: { type: 'commit', sha: `${SHA.slice(0, 39)}f` },
    evidence: { committedAt: '2026-08-07T13:00:00Z' },
  }));
  const edits = [
    createActivityEvent(common('file-edit', { source: 'hook', repo: '/work/repo', evidence: { path: '/work/repo/a.js' } })),
    createActivityEvent(common('file-edit', { source: 'hook', repo: '/work/repo-worktree', evidence: { path: '/work/repo-worktree/a.js' } })),
  ];
  assert.equal(collapseCrossCheckoutCommits([inWorktree, swept, otherSha, ...edits]).length, 4);
  assert.deepEqual(collapseCrossCheckoutCommits(edits), edits, 'no commits, no copying');

  // The report layer is where it shows: standup counted the same commit as
  // work in two repositories.
  const summary = summarizeActivity([inWorktree, swept], { timeZone: 'UTC', now: ts + 1_000 });
  assert.deepEqual(summary.repos.map((entry) => entry.repo), ['/work/repo-worktree']);
  assert.equal(summary.repos[0].eventCount, 1);
});

test('the surviving commit row inherits a task ref only the other checkout recorded', () => {
  // Branch/task mappings are per checkout, so the session-bearing hook row can
  // be the one WITHOUT a taskRef. Collapsing must not report that commit as
  // untracked work just because the row carrying the ref lost the tie.
  const committedAt = '2026-08-07T12:00:00Z';
  const ts = Date.parse(committedAt);
  const branch = 'feat/cu-dev-13-events';
  const hookRow = createActivityEvent(common('commit', {
    ts, branch, taskRef: null,
    repo: '/work/repo-worktree', worktree: '/work/repo-worktree',
    source: 'git-reconcile', tool: 'claude-code', sessionId: 'hook-session',
    entity: { type: 'commit', sha: SHA }, evidence: { committedAt },
  }));
  const sweptRow = createActivityEvent(common('commit', {
    ts, branch, taskRef: { provider: 'clickup', key: 'DEV-13' },
    repo: '/work/repo', worktree: '/work/repo',
    source: 'git-reconcile', tool: 'cli', sessionId: null,
    entity: { type: 'commit', sha: SHA }, evidence: { committedAt },
  }));

  for (const order of [[hookRow, sweptRow], [sweptRow, hookRow]]) {
    const [collapsed] = collapseCrossCheckoutCommits(order);
    assert.equal(collapsed.id, hookRow.id, 'the hook row still wins the tie');
    assert.equal(collapsed.sessionId, 'hook-session', 'and keeps its own attribution');
    assert.deepEqual(collapsed.taskRef, { provider: 'clickup', key: 'dev-13' });
    assert.equal(collapsed.repo, '/work/repo-worktree', 'only taskRef is merged');
    assert.equal(collapsed.tool, 'claude-code');
    // taskRef is outside a commit's identity, so the enriched row still
    // validates against the ID it was persisted under.
    assert.equal(validateActivityEvent(collapsed).id, hookRow.id);
  }

  // A sweep on another branch (the merged-to-master case) knows that branch's
  // task, not this commit's — its ref must not be borrowed.
  const otherBranch = createActivityEvent(common('commit', {
    ts, branch: 'master', taskRef: { provider: 'clickup', key: 'DEV-99' },
    repo: '/work/repo', worktree: '/work/repo',
    source: 'git-reconcile', tool: 'cli', sessionId: null,
    entity: { type: 'commit', sha: SHA }, evidence: { committedAt },
  }));
  assert.equal(collapseCrossCheckoutCommits([hookRow, otherBranch])[0].taskRef, null);

  // The report layer is where it shows: the commit is task work, once.
  const summary = summarizeActivity([hookRow, sweptRow], { timeZone: 'UTC', now: ts + 1_000 });
  assert.equal(summary.repos.length, 1);
  assert.deepEqual(summary.repos[0].resolvedTaskRef, { provider: 'clickup', key: 'dev-13' });
});

test('verified PR state controls review, rework, and merge suggestions without treating personal reviews as task transitions', () => {
  const now = 1_786_000_000_000;
  const task = {
    ref: { provider: 'clickup', key: 'dev-13' }, status: 'in progress', state: 'open',
    capabilities: { workflowStatus: true }, verifiedAt: now,
  };
  const pr = { repository: 'owner/repo', number: 13, state: 'OPEN', isDraft: false, verifiedAt: now };
  const ready = pullRequestEvent('pr-ready', { ts: now - 5_000 });
  const review = deriveWorkflowSuggestions({ events: [ready, ready], task, pullRequest: pr, now });
  assert.equal(review.suggestions.length, 1);
  assert.equal(review.suggestions[0].reasonCode, 'VERIFIED_PR_READY');
  assert.equal(review.suggestions[0].verification.pullRequest.state, 'OPEN');
  const invalidAlias = deriveWorkflowSuggestions({
    events: [ready], task, pullRequest: pr, now, statusAliases: { review: { bad: true } },
  });
  assert.equal(invalidAlias.suggestions[0].payload.status, 'in review');

  const personal = pullRequestEvent('pr-ready', {
    ts: now - 5_000,
    evidence: { state: 'OPEN', draft: false, relationship: 'external', verifiedAt: now },
  });
  assert.deepEqual(deriveWorkflowSuggestions({ events: [personal], task, pullRequest: pr, now }).suggestions, []);

  const changes = pullRequestEvent('review-changes-requested', { ts: now - 4_000 });
  const rework = createActivityEvent(common('commit', {
    ts: now - 2_000,
    source: 'git-reconcile', entity: { type: 'commit', sha: SHA }, evidence: { committedAt: '2026-08-07T12:00:00Z' },
  }));
  const reworkResult = deriveWorkflowSuggestions({
    events: [rework, changes], task: { ...task, status: 'in review' },
    pullRequest: { ...pr, reviewDecision: 'CHANGES_REQUESTED' }, now,
  });
  assert.equal(reworkResult.suggestions[0].reasonCode, 'REWORK_STARTED_AFTER_CHANGES_REQUESTED');

  const approvedAfterChanges = deriveWorkflowSuggestions({
    events: [rework, changes], task: { ...task, status: 'in review' },
    pullRequest: { ...pr, reviewDecision: 'APPROVED' }, now,
  });
  assert.deepEqual(approvedAfterChanges.suggestions, []);

  const githubTask = {
    ref: { provider: 'github', key: 'owner/repo#13' }, status: 'open', state: 'open',
    capabilities: { workflowStatus: false }, verifiedAt: now,
  };
  // The one GitHub Issue transition this engine supports (open -> done) can
  // safely qualify shorthand refs from the pull-request entity repository.
  const merged = pullRequestEvent('pr-merged', {
    ts: now - 1_000,
    taskRef: { provider: 'github', key: '#13' },
  });
  const mergeResult = deriveWorkflowSuggestions({
    events: [merged],
    task: githubTask,
    pullRequest: { ...pr, state: 'MERGED' },
    now,
  });
  assert.equal(mergeResult.suggestions[0].reasonCode, 'VERIFIED_PR_MERGED');
  assert.deepEqual(mergeResult.suggestions[0].payload, { ref: 'owner/repo#13', status: 'done' });

  const staleRemote = deriveWorkflowSuggestions({
    events: [ready], task, pullRequest: { ...pr, verifiedAt: now - 600_000 }, now,
  });
  assert.equal(staleRemote.suggestions.length, 0);
  assert.equal(staleRemote.limitations[0].code, 'STALE_REMOTE_EVIDENCE');

  const changesStillCurrent = deriveWorkflowSuggestions({
    events: [ready, changes], task, pullRequest: { ...pr, reviewDecision: 'CHANGES_REQUESTED' }, now,
  });
  assert.deepEqual(changesStillCurrent.suggestions, []);
});

test('remote reconciliation distinguishes personal review activity from the linked task entering review', () => {
  const now = 1_786_000_000_000;
  const base = {
    number: 13,
    state: 'OPEN',
    isDraft: false,
    createdAt: '2026-08-07T10:00:00Z',
    updatedAt: '2026-08-07T11:00:00Z',
    headRefOid: SHA,
    author: { login: 'other-dev' },
    reviewRequests: [],
    reviews: [{ id: 'review-1', state: 'APPROVED', submittedAt: '2026-08-07T11:30:00Z', author: { login: 'me' } }],
    statusCheckRollup: [],
  };
  const events = eventsFromPullRequest(base, {
    repository: 'owner/repo', repo: '/work/repo', branch: 'review/pr-13',
    taskRef: { provider: 'clickup', key: 'dev-13' }, viewer: 'me', verifiedAt: now,
  });
  const approval = events.find((event) => event.kind === 'review-approved');
  const ready = events.find((event) => event.kind === 'pr-ready');
  assert.equal(approval.evidence.relationship, 'personal-review');
  assert.equal(ready.evidence.relationship, 'external');

  const task = {
    ref: { provider: 'clickup', key: 'dev-13' }, status: 'in progress', state: 'open',
    capabilities: { workflowStatus: true }, verifiedAt: now,
  };
  const result = deriveWorkflowSuggestions({
    events,
    task,
    pullRequest: { repository: 'owner/repo', number: 13, state: 'OPEN', isDraft: false, verifiedAt: now },
    now,
  });
  assert.deepEqual(result.suggestions, []);

  const externalMerge = pullRequestEvent('pr-merged', {
    ts: now,
    evidence: { state: 'MERGED', draft: false, relationship: 'external', verifiedAt: now },
  });
  const mergeResult = deriveWorkflowSuggestions({
    events: [externalMerge],
    task,
    pullRequest: { repository: 'owner/repo', number: 13, state: 'MERGED', isDraft: false, verifiedAt: now },
    now,
  });
  assert.deepEqual(mergeResult.suggestions, []);
});

test('verified merges remain actionable when viewer identity is unavailable', () => {
  const now = 1_786_000_000_000;
  const task = {
    ref: { provider: 'clickup', key: 'dev-13' }, status: 'in review', state: 'open',
    capabilities: { workflowStatus: true }, verifiedAt: now,
  };
  const pr = {
    number: 13, state: 'MERGED', isDraft: false,
    createdAt: '2026-08-07T10:00:00Z', updatedAt: '2026-08-07T11:00:00Z',
    mergedAt: '2026-08-07T11:30:00Z', headRefOid: SHA,
    author: { login: 'other-dev' }, reviewRequests: [], reviews: [], statusCheckRollup: [],
  };
  const events = eventsFromPullRequest(pr, {
    repository: 'owner/repo', repo: '/work/repo', branch: 'feat/dev-13',
    taskRef: task.ref, viewer: null, verifiedAt: now,
  });
  const merged = events.find((event) => event.kind === 'pr-merged');
  assert.equal(merged.evidence.relationship, 'unknown');

  const result = deriveWorkflowSuggestions({
    events,
    task,
    pullRequest: { repository: 'owner/repo', number: 13, state: 'MERGED', isDraft: false, verifiedAt: now },
    now,
  });
  assert.equal(result.suggestions[0].reasonCode, 'VERIFIED_PR_MERGED');
});

test('pull-request opening identity stays stable while readiness is a distinct event', () => {
  const base = {
    number: 13, state: 'OPEN', createdAt: '2026-08-08T10:00:00Z', updatedAt: '2026-08-08T11:00:00Z',
    headRefOid: SHA, author: { login: 'me' }, reviewRequests: [], reviews: [], statusCheckRollup: [],
  };
  const context = {
    repository: 'owner/repo', repo: '/work/repo', branch: 'feat/gh-13-events',
    taskRef: { provider: 'github', key: 'owner/repo#13' }, viewer: 'me', verifiedAt: 1_786_000_000_000,
  };
  const draftEvents = eventsFromPullRequest({ ...base, isDraft: true }, context);
  const readyEvents = eventsFromPullRequest({ ...base, isDraft: false }, context);
  const draftOpened = draftEvents.find((event) => event.kind === 'pr-opened');
  const readyOpened = readyEvents.find((event) => event.kind === 'pr-opened');
  const ready = readyEvents.find((event) => event.kind === 'pr-ready');
  assert.equal(draftOpened.id, readyOpened.id);
  assert.equal(draftOpened.evidence.draft, true);
  assert.equal(readyOpened.evidence.draft, false);
  assert.notEqual(ready.id, readyOpened.id);
});

// #79 P1-2: this asserted ci-passed, treating run 101 as superseding run 100.
// A GitHub Actions rerun REUSES its run ID and bumps run_attempt, so two
// distinct run IDs on one head SHA are two independent runs (a dual-trigger
// `on: [push, pull_request]` workflow, a workflow_dispatch, a reopen) — and
// emitting ci-passed while a failing check sits on the head commit is exactly
// the false green this module's policy forbids. Holds with and without
// workflowName, since the fallback key also groups the two entries together.
test('remote reconciliation reports a failure from any run on the head SHA, with or without workflow metadata', () => {
  for (const workflowName of ['CI', null]) {
    const checks = [
      {
        name: 'test', status: 'COMPLETED', conclusion: 'FAILURE',
        startedAt: '2026-08-07T10:00:00Z', detailsUrl: 'https://github.com/owner/repo/actions/runs/100/job/1',
      },
      {
        name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS',
        startedAt: '2026-08-07T11:00:00Z', detailsUrl: 'https://github.com/owner/repo/actions/runs/101/job/2',
      },
    ].map((check) => workflowName ? { ...check, workflowName } : check);
    const pr = {
      number: 13,
      state: 'OPEN',
      isDraft: false,
      createdAt: '2026-08-07T10:00:00Z',
      updatedAt: '2026-08-07T12:00:00Z',
      headRefOid: SHA,
      author: { login: 'me' },
      reviewRequests: [],
      reviews: [],
      statusCheckRollup: checks,
    };
    const events = eventsFromPullRequest(pr, {
      repository: 'owner/repo', repo: '/work/repo', branch: 'feat/cu-dev-13-events',
      taskRef: { provider: 'clickup', key: 'dev-13' }, viewer: 'me', verifiedAt: 1_786_000_000_000,
    });
    assert.equal(events.some((event) => event.kind === 'ci-failed'), true, `workflowName: ${workflowName}`);
    assert.equal(events.some((event) => event.kind === 'ci-passed'), false, `workflowName: ${workflowName}`);
  }
});

test('remote reconciliation preserves same-named jobs within the newest CI run', () => {
  const pr = {
    number: 13,
    state: 'OPEN',
    isDraft: false,
    createdAt: '2026-08-07T10:00:00Z',
    updatedAt: '2026-08-07T12:00:00Z',
    headRefOid: SHA,
    author: { login: 'me' },
    reviewRequests: [],
    reviews: [],
    statusCheckRollup: [
      {
        workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE',
        startedAt: '2026-08-07T11:00:00Z', detailsUrl: 'https://github.com/owner/repo/actions/runs/101/job/21',
      },
      {
        workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS',
        startedAt: '2026-08-07T11:01:00Z', detailsUrl: 'https://github.com/owner/repo/actions/runs/101/job/22',
      },
    ],
  };
  const events = eventsFromPullRequest(pr, {
    repository: 'owner/repo', repo: '/work/repo', branch: 'feat/cu-dev-13-events',
    taskRef: { provider: 'clickup', key: 'dev-13' }, viewer: 'me', verifiedAt: 1_786_000_000_000,
  });
  assert.equal(events.some((event) => event.kind === 'ci-failed'), true);
  assert.equal(events.some((event) => event.kind === 'ci-passed'), false);
});

// #79 P1-4: parseArgs accepted every flag for every subcommand and logManual
// never consulted options.dryRun, so `activity log <kind> --dry-run` was
// accepted, ignored, and appended a real row. The ledger is append-only with
// no delete path, which makes that "preview" unrecoverable.
test('activity log --dry-run builds the event and leaves the ledger untouched', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const ledger = join(scratch, 'activity');
  const env = { DALE_ACTIVITY_DIR: ledger };
  const payload = JSON.stringify({ ts: Date.now(), note: 'Preview only' });
  const args = [ACTIVITY, 'log', 'work-note', '--provider', 'clickup', '--task', 'DEV-13', '--dry-run'];

  const preview = parseJsonOutput(mustRun(process.execPath, args, { cwd: repo, env, input: payload }));
  assert.equal(preview.ok, true);
  assert.equal(preview.dryRun, true);
  assert.equal(preview.appended, false);
  assert.equal(preview.activityLedgerUpdated, false);
  assert.equal(preview.providerMutationPerformed, false);
  assert.equal(preview.mutationPerformed, false);
  // The row is still fully built, which is what makes previewing worth doing.
  assert.equal(preview.event.kind, 'work-note');
  assert.deepEqual(preview.event.taskRef, { provider: 'clickup', key: 'dev-13' });
  assert.equal(readActivityLog(ledger), '', 'a dry run must write nothing at all');

  // The same invocation without --dry-run is what actually records evidence.
  const recorded = parseJsonOutput(mustRun(process.execPath, args.slice(0, -1), { cwd: repo, env, input: payload }));
  assert.equal(recorded.dryRun, false);
  assert.equal(recorded.appended, true);
  assert.equal(readActivityLog(ledger).trim().split('\n').length, 1);
});

// Every subcommand rejects exactly the flags it cannot honor, naming both the
// flag and the subcommand — the wording `sync` already used before the
// whitelist table generalized it.
test('each activity subcommand rejects the flags it cannot honor', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const ledger = join(scratch, 'activity');
  const env = { DALE_ACTIVITY_DIR: ledger };
  const rejections = [
    // The =form is rejected by the same rule as the space form: this command
    // used to accept the space form ONLY, contra the documented contract.
    [['log', 'work-note', '--since=4'], 'log does not accept --since'],
    [['log', 'work-note', '--since', '4'], 'log does not accept --since'],
    [['log', 'work-note', '--kind', 'file-edit'], 'log does not accept --kind'],
    [['log', 'work-note', '--branch', 'main'], 'log does not accept --branch'],
    [['list', '--dry-run'], 'list does not accept --dry-run'],
    [['list', '--tool', 'codex'], 'list does not accept --tool'],
    // reconcileRemoteActivity takes only cwd/branch/taskRef/tool/sessionId, so
    // these two were accepted and dropped on the floor.
    [['reconcile', '--since', '4'], 'reconcile does not accept --since'],
    [['reconcile', '--kind', 'file-edit'], 'reconcile does not accept --kind'],
    [['sync', '--provider', 'clickup'], 'sync does not accept --provider'],
    [['sync', '--task', 'DEV-13'], 'sync does not accept --task'],
    [['sync', '--branch', 'main'], 'sync does not accept --branch'],
    [['sync', '--session', 'abc'], 'sync does not accept --session'],
    [['sync', '--kind', 'file-edit'], 'sync does not accept --kind'],
  ];
  for (const [args, expected] of rejections) {
    const result = run(process.execPath, [ACTIVITY, ...args], {
      cwd: repo, env, input: JSON.stringify({ note: 'never recorded' }),
    });
    assert.equal(result.status, 2, `${args.join(' ')} must be a usage error: ${result.stdout}`);
    assert.equal(parseJsonOutput(result).error.message, expected, args.join(' '));
  }
  assert.equal(readActivityLog(ledger), '', 'a rejected invocation must never append');

  // Both documented forms reach the same option. `activity` accepted the
  // space form alone, so `--kind=commit` read as an unknown option.
  for (const args of [['list', '--kind', 'commit'], ['list', '--kind=commit']]) {
    const listed = parseJsonOutput(mustRun(process.execPath, [ACTIVITY, ...args], { cwd: repo, env }));
    assert.equal(listed.ok, true, args.join(' '));
    assert.equal(listed.eventCount, 0, args.join(' '));
  }

  // The printed synopsis is the user's only description of the table, so pin
  // that the two agree on which subcommand takes --dry-run.
  const synopsis = run(process.execPath, [ACTIVITY, 'nonsense'], { cwd: repo, env }).stderr;
  assert.match(synopsis, /activity\.mjs list \[--since HOURS\] \[--kind KIND\]/);
  assert.match(synopsis, /activity\.mjs log <[^>]+> \[--provider P --task KEY --tool TOOL --session ID\] \[--dry-run\]/);
  assert.match(synopsis, /activity\.mjs sync \[--since HOURS\] \[--tool TOOL\] \[--dry-run\]/);
  assert.match(synopsis, /activity\.mjs reconcile \[--provider P --task KEY --branch BRANCH --tool TOOL --session ID\] \[--dry-run\]/);
});

test('pending rows win over older same-timestamp shard rows and batch appends deduplicate once per shard', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const ledger = join(scratch, 'activity');
  const pendingDir = join(ledger, '.pending');
  mkdirSync(pendingDir, { recursive: true });
  const ts = Date.UTC(2026, 8, 15, 12, 0, 0);
  const older = createActivityEvent(common('commit', {
    ts, branch: null, taskRef: null, sessionId: null,
    entity: { type: 'commit', sha: SHA },
    evidence: { committedAt: new Date(ts).toISOString() },
  }));
  const richer = createActivityEvent(common('commit', {
    ts, branch: 'feat/cu-dev-13-events', taskRef: { provider: 'clickup', key: 'DEV-13' }, sessionId: 'sess-live',
    entity: { type: 'commit', sha: SHA },
    evidence: { committedAt: new Date(ts).toISOString() },
  }));
  assert.equal(older.id, richer.id);
  appendActivityLog(ledger, `${JSON.stringify(older)}\n`);
  write(join(pendingDir, '2026-09-15-0001.json'), `${JSON.stringify(richer)}\n`);

  const source = [
    'const store = require(process.argv[1]);',
    'const ts = Number(process.argv[2]);',
    'const read = store.readActivityEvents({ sinceTs: ts - 1000, beforeTs: ts + 1000 });',
    'const editA = { kind: "file-edit", ts: ts + 10, source: "hook", tool: "codex", sessionId: "s1", repo: "/work/repo", worktree: "/work/repo", branch: "main", evidence: { path: "/work/repo/a.js" } };',
    'const editB = { ...editA, evidence: { path: "/work/repo/b.js" } };',
    // Include duplicate editA in the same batch and re-run a second batch to
    // verify both intra-batch and shard-tail deduplication.
    'const first = store.appendGlobalActivityBatch([editA, editA, editB], { kind: "file-edit" });',
    'const second = store.appendGlobalActivityBatch([editA, editB], { kind: "file-edit" });',
    'process.stdout.write(JSON.stringify({ read, first: first.map((r) => r?.appended), second: second.map((r) => r?.appended) }));',
  ].join('\n');
  const seen = parseJsonOutput(mustRun(process.execPath, ['-e', source, STORE_MODULE, String(ts)], {
    env: { DALE_ACTIVITY_DIR: ledger },
  }));
  assert.equal(seen.read.length, 1);
  assert.equal(seen.read[0].branch, 'feat/cu-dev-13-events', 'pending row must not be overwritten by older shard row on equal ts');
  assert.equal(seen.read[0].sessionId, 'sess-live');
  assert.deepEqual(seen.first, [true, false, true]);
  assert.deepEqual(seen.second, [false, false]);
});

test('legacy anchorless cursor reconciles new commits even when the baseline reflog entry predates observation', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const ledger = join(scratch, 'activity');
  const repo = initRepo(scratch, 'legacy-cursor');
  const tenMinutesAgo = `${Math.floor(Date.now() / 1_000) - 600} +0000`;
  // Populate >128 historical reflog entries before the baseline so the
  // anchorless replay path also proves pre-baseline history never trips the
  // MAX_REFLOG_ENTRIES replay bound.
  for (let index = 0; index < 130; index++) {
    mustRun('git', ['commit', '--allow-empty', '-qm', `history ${index}`], {
      cwd: repo,
      env: { GIT_AUTHOR_DATE: tenMinutesAgo, GIT_COMMITTER_DATE: tenMinutesAgo },
    });
  }
  write(join(repo, 'base.js'), 'export const base = true;\n');
  mustRun('git', ['add', 'base.js'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'baseline commit'], {
    cwd: repo,
    env: { GIT_AUTHOR_DATE: tenMinutesAgo, GIT_COMMITTER_DATE: tenMinutesAgo },
  });
  const baselineHead = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  const branch = mustRun('git', ['branch', '--show-current'], { cwd: repo }).stdout.trim();
  const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo }).stdout.trim();
  // Place a legacy anchorless cursor whose headObservedAt is 10 minutes AFTER
  // the baseline commit reflog timestamp, so --since=<observedAt - 1s> would
  // have excluded baselineHead and dropped the new commit.
  const observedAt = Date.now() - 5_000;
  write(join(gitDir, 'dale', 'state.json'), JSON.stringify({
    activityCommitCursorBySession: {
      'legacy-sess': {
        branch,
        head: baselineHead,
        headObservedAt: observedAt,
        ts: observedAt,
      },
    },
  }));
  write(join(repo, 'feature.js'), 'export const ok = true;\n');
  mustRun('git', ['add', 'feature.js'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'add feature'], { cwd: repo });
  const newHead = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();

  const source = [
    'const reconcile = require(process.argv[1]);',
    'const events = reconcile.reconcileSessionCommits(process.argv[2], "legacy-sess", "codex", Number(process.argv[3]));',
    'process.stdout.write(JSON.stringify(events));',
  ].join('\n');
  const events = parseJsonOutput(mustRun(process.execPath, ['-e', source, RECONCILE_COMMITS, repo, String(Date.now())], {
    env: { DALE_ACTIVITY_DIR: ledger, DALE_PAUSED_SESSIONS: join(scratch, 'paused.json') },
  }));
  assert.equal(events.length, 1);
  assert.equal(events[0].entity.sha, newHead);
});

test('reconcile distinguishes team review requests, rejects detached/blank branch, sanitizes config repo, and terminates gh options', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const now = 1_786_000_000_000;

  // Multiple team review requests must stay distinct instead of collapsing to request:unknown.
  const pr = {
    number: 51,
    state: 'OPEN',
    isDraft: false,
    createdAt: '2026-08-07T10:00:00Z',
    updatedAt: '2026-08-07T11:00:00Z',
    headRefOid: SHA,
    author: { login: 'author' },
    reviewRequests: [
      { __typename: 'Team', slug: 'acme/platform', name: 'Platform' },
      { __typename: 'Team', slug: 'acme/security', name: 'Security' },
      { __typename: 'Team', slug: 'me', name: 'Me Team' },
      { __typename: 'User', login: 'me' },
    ],
    reviews: [],
    statusCheckRollup: [],
  };
  const events = eventsFromPullRequest(pr, {
    repository: 'acme/app', repo: '/work/app', branch: 'feat/teams', viewer: 'me', verifiedAt: now,
  });
  const requests = events.filter((event) => event.kind === 'review-requested');
  assert.equal(requests.length, 4);
  assert.equal(new Set(requests.map((event) => event.id)).size, 4);
  assert.deepEqual(requests.map((event) => event.entity.reviewId), [
    'request:team:acme/platform',
    'request:team:acme/security',
    'request:team:me',
    'request:me',
  ]);
  // Only the user login matching viewer gets personal-review, not a team named "me".
  assert.equal(requests[2].evidence.relationship, 'external');
  assert.equal(requests[3].evidence.relationship, 'personal-review');

  // Detached HEAD and whitespace-only branch must fail cleanly.
  const repo = initRepo(scratch, 'reconcile-edge');
  mustRun('git', ['remote', 'add', 'origin', 'https://github.com/Acme/App.git'], { cwd: repo });
  write(join(repo, '.dale.json'), JSON.stringify({ tracker: { github: { repository: '   ' } } }));

  assert.throws(() => reconcileRemoteActivity({ cwd: repo, branch: '   ' }), (error) => error?.code === 'INVALID_INPUT');

  mustRun('git', ['checkout', '--detach', '-q', 'HEAD'], { cwd: repo });
  assert.throws(() => reconcileRemoteActivity({ cwd: repo }), (error) => error?.code === 'GIT_BRANCH_UNAVAILABLE');

  // Explicit hyphen-prefixed branch terminates gh options with `--` and falls back to origin when configured repo is blank.
  const calls = [];
  const fakeRun = (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === 'git' && args.includes('--show-toplevel')) return `${repo}\n`;
    if (cmd === 'git' && args.includes('get-url')) return 'https://github.com/Acme/App.git\n';
    if (cmd === 'gh' && args[0] === 'pr') {
      const err = new Error('no pull requests found for branch');
      err.stderr = 'no pull requests found for branch';
      throw err;
    }
    throw new Error(`unexpected ${cmd} ${args.join(' ')}`);
  };
  const result = reconcileRemoteActivity({ cwd: repo, branch: '-flag-branch', run: fakeRun, now });
  assert.equal(result.repository, 'acme/app');
  const prCall = calls.find(([cmd, args]) => cmd === 'gh' && args[0] === 'pr');
  assert.ok(prCall);
  const sepIndex = prCall[1].indexOf('--');
  assert.ok(sepIndex > 0, 'gh pr view must separate flags from branch with --');
  assert.equal(prCall[1][sepIndex + 1], '-flag-branch');
});

test('deriveWorkflowSuggestions uses canonical taskRef for provider checks and payloads', () => {
  const now = 1_786_000_000_000;
  const edit = createActivityEvent({
    kind: 'file-edit',
    ts: now - 1_000,
    source: 'hook',
    tool: 'codex',
    repo: '/work/app',
    worktree: '/work/app',
    branch: 'feat/cu-dev-13',
    taskRef: { provider: 'clickup', key: 'dev-13' },
    evidence: { path: '/work/app/index.js' },
  });
  const result = deriveWorkflowSuggestions({
    events: [edit],
    task: {
      ref: { provider: 'ClickUp', key: '  DEV-13  ' },
      status: 'to do',
      state: 'open',
      capabilities: { workflowStatus: true },
      verifiedAt: now,
    },
    now,
  });
  assert.equal(result.suggestions.length, 1);
  assert.equal(result.suggestions[0].reasonCode, 'MEANINGFUL_WORK_STARTED');
  assert.equal(result.suggestions[0].provider, 'clickup');
  assert.deepEqual(result.suggestions[0].canonicalRef, { provider: 'clickup', key: 'dev-13' });
  assert.deepEqual(result.suggestions[0].payload, { ref: 'dev-13', status: 'in progress' });
  assert.deepEqual(result.suggestions[0].verification.task.ref, { provider: 'clickup', key: 'dev-13' });
});

test('a verified draft pull request means the task is in progress', () => {
  const now = 1_786_000_000_000;
  const task = {
    ref: { provider: 'clickup', key: 'dev-13' }, status: 'in review', state: 'open',
    capabilities: { workflowStatus: true }, verifiedAt: now,
  };
  const draftPr = { repository: 'owner/repo', number: 13, state: 'OPEN', isDraft: true, verifiedAt: now };
  const opened = pullRequestEvent('pr-opened', { ts: now - 5_000 });

  const back = deriveWorkflowSuggestions({ events: [opened], task, pullRequest: draftPr, now });
  assert.equal(back.suggestions.length, 1);
  assert.equal(back.suggestions[0].reasonCode, 'VERIFIED_PR_BACK_TO_DRAFT');
  assert.deepEqual(back.suggestions[0].payload, { ref: 'dev-13', status: 'in progress' });
  assert.equal(back.suggestions[0].verification.pullRequest.isDraft, true);
  assert.equal(back.suggestions[0].requiresApproval, true);

  const fromTodo = deriveWorkflowSuggestions({ events: [opened], task: { ...task, status: 'to do' }, pullRequest: draftPr, now });
  assert.equal(fromTodo.suggestions[0].reasonCode, 'VERIFIED_DRAFT_PR_OPEN');
  const fromOther = deriveWorkflowSuggestions({ events: [opened], task: { ...task, status: 'planning' }, pullRequest: draftPr, now });
  assert.deepEqual(fromOther.suggestions[0].payload, { ref: 'dev-13', status: 'in progress' }, 'any other pre-work status: a draft PR means in progress');
  assert.deepEqual(deriveWorkflowSuggestions({ events: [opened], task: { ...task, status: 'blocked' }, pullRequest: draftPr, now }).suggestions, [],
    'an explicit blocker stands');

  const aliased = deriveWorkflowSuggestions({
    events: [opened], task: { ...task, status: 'Peer Review' }, pullRequest: draftPr, now,
    statusAliases: { review: ['peer review'], inProgress: ['working', 'in progress'] },
  });
  assert.deepEqual(aliased.suggestions[0].payload, { ref: 'dev-13', status: 'working' }, 'the first inProgress alias is the target');

  // Nothing to change, or nothing verified.
  assert.deepEqual(deriveWorkflowSuggestions({ events: [opened], task: { ...task, status: 'in progress' }, pullRequest: draftPr, now }).suggestions, []);
  assert.deepEqual(deriveWorkflowSuggestions({ events: [opened], task, pullRequest: { ...draftPr, verifiedAt: now - 600_000 }, now }).suggestions, []);
  const external = pullRequestEvent('pr-opened', {
    ts: now - 5_000, evidence: { state: 'OPEN', draft: true, relationship: 'external', verifiedAt: now },
  });
  assert.deepEqual(deriveWorkflowSuggestions({ events: [external], task, pullRequest: draftPr, now }).suggestions, [],
    'someone else\'s draft PR says nothing about this task');
  const githubTask = { ...task, ref: { provider: 'github', key: 'owner/repo#13' }, status: 'open', capabilities: { workflowStatus: false } };
  assert.deepEqual(deriveWorkflowSuggestions({ events: [opened], task: githubTask, pullRequest: draftPr, now }).suggestions, [],
    'binary providers have no in-progress state');
});
