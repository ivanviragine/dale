import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { PROJECT_ROOT, appendActivityLog, initRepo, mustRun, parseJsonOutput, readActivityLog, run, tempDir, write } from './helpers.mjs';

const ACTIVITY = join(PROJECT_ROOT, 'scripts', 'activity.mjs');
const ACTIVITY_SUMMARY = join(PROJECT_ROOT, 'scripts', 'activity-summary.mjs');
const require = createRequire(import.meta.url);
const { collapseCrossCheckoutCommits } = require('../scripts/activity-events.js');

function syncEnv(scratch) {
  return {
    DALE_ACTIVITY_DIR: join(scratch, 'activity'),
    DALE_GLOBAL_CONFIG: join(scratch, 'global-config.json'),
  };
}

function sync(repo, env, args = [], path = undefined) {
  return run(process.execPath, [ACTIVITY, 'sync', ...args], {
    cwd: repo,
    env: path ? { ...env, PATH: path } : env,
  });
}

function ledgerRows(env) {
  return readActivityLog(env.DALE_ACTIVITY_DIR).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function cacheTaskRef(repo, taskRef) {
  const branch = mustRun('git', ['branch', '--show-current'], { cwd: repo }).stdout.trim();
  const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo }).stdout.trim();
  write(join(gitDir, 'dale', 'state.json'), JSON.stringify({ taskRefByBranch: { [branch]: taskRef } }));
  return branch;
}

function activitySummary(repo, env) {
  return parseJsonOutput(mustRun(process.execPath, [ACTIVITY_SUMMARY, '--since', '48'], { cwd: repo, env }));
}

function bareRepo(scratch, name, email = 'me@example.com') {
  const repo = join(scratch, name);
  mkdirSync(repo, { recursive: true });
  mustRun('git', ['init', '-q', repo]);
  mustRun('git', ['config', 'user.name', 'Me'], { cwd: repo });
  mustRun('git', ['config', 'user.email', email], { cwd: repo });
  return realpathSync(repo);
}

test('sync records uncommitted edits and your commits with real timestamps', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = syncEnv(scratch);
  write(join(repo, 'committed.txt'), 'landed\n');
  mustRun('git', ['add', '-A'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'work done in an editor'], { cwd: repo });
  write(join(repo, 'in-progress.txt'), 'still editing\n');

  const output = parseJsonOutput(sync(repo, env));
  assert.equal(output.ok, true);
  assert.equal(output.counts.fileEditsConsidered, 1);
  assert.equal(output.providerMutationPerformed, false);

  const rows = ledgerRows(env);
  const edit = rows.find((row) => row.kind === 'file-edit');
  const commit = rows.find((row) => row.kind === 'commit');
  // The edit carries the file's own modification time, not the sync moment.
  assert.equal(edit.ts, Math.trunc(statSync(join(repo, 'in-progress.txt')).mtimeMs));
  assert.equal(edit.evidence.path, join(repo, 'in-progress.txt'));
  assert.equal(edit.tool, 'manual');
  // Both kinds are Git-derived rather than hand-entered assertions.
  assert.equal(edit.source, 'git-reconcile');
  assert.equal(commit.source, 'git-reconcile');
  assert.equal(commit.ts, Date.parse(commit.evidence.committedAt));
});

test('sync leaves historical commits untracked after a new task branch is linked', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = syncEnv(scratch);
  mustRun('git', ['switch', '-qc', 'feat/task-a'], { cwd: repo });
  const taskACommits = [];
  for (const name of ['first', 'second']) {
    write(join(repo, `${name}.txt`), `${name} task A change\n`);
    mustRun('git', ['add', '-A'], { cwd: repo });
    mustRun('git', ['commit', '-qm', `${name} task A change`], { cwd: repo });
    taskACommits.push(mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim());
  }
  mustRun('git', ['switch', '-qc', 'feat/task-b'], { cwd: repo });
  const taskB = { provider: 'clickup', key: 'DEV-B' };
  const branch = cacheTaskRef(repo, taskB);

  const preview = parseJsonOutput(sync(repo, env, ['--dry-run']));
  assert.equal(preview.counts.commitsWithoutHistoricalContext, preview.counts.commitsConsidered);
  assert.ok(preview.counts.commitsWithoutHistoricalContext >= taskACommits.length);
  assert.ok(preview.warnings.some((warning) => warning.includes('historical branch/task evidence')));
  assert.equal(readActivityLog(env.DALE_ACTIVITY_DIR), '', 'dry-run classifies without writing');

  const first = parseJsonOutput(sync(repo, env));
  assert.equal(first.branch, branch);
  assert.deepEqual(first.taskRef, { provider: 'clickup', key: 'dev-b' });
  assert.equal(first.counts.commitsWithoutHistoricalContext, preview.counts.commitsWithoutHistoricalContext);
  const rows = ledgerRows(env);
  const commits = rows.filter((row) => row.kind === 'commit');
  assert.ok(taskACommits.every((sha) => commits.some((row) => row.entity.sha === sha)));
  for (const commit of commits) {
    assert.equal(commit.branch, null);
    assert.equal(commit.taskRef, null);
  }

  const summary = activitySummary(repo, env);
  const untracked = summary.repos.find((group) => group.repo === repo && group.branch === null && group.resolvedTaskRef === null);
  assert.ok(untracked, 'the current branch cache cannot reattach historical commits');
  assert.equal(untracked.eventCount, commits.length);

  // This edit is observed in the current checkout, unlike the historical
  // commits reconciled above, so it keeps task B's current context.
  write(join(repo, 'current-task-b.txt'), 'uncommitted task B edit\n');
  const currentContext = parseJsonOutput(sync(repo, env));
  assert.equal(currentContext.counts.commitsWithoutHistoricalContext, 0);
  const edit = ledgerRows(env).find((row) => row.kind === 'file-edit' && row.evidence.path.endsWith('current-task-b.txt'));
  assert.equal(edit.branch, branch);
  assert.deepEqual(edit.taskRef, { provider: 'clickup', key: 'dev-b' });

  const beforeRepeat = readActivityLog(env.DALE_ACTIVITY_DIR);
  const second = parseJsonOutput(sync(repo, env));
  assert.equal(second.counts.commitsWithoutHistoricalContext, 0);
  assert.equal(readActivityLog(env.DALE_ACTIVITY_DIR), beforeRepeat, 'repeat sync preserves the original untracked rows');
});

test('sync keeps merged personal side-branch history visible but untracked', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = syncEnv(scratch);
  const baseBranch = mustRun('git', ['branch', '--show-current'], { cwd: repo }).stdout.trim();
  mustRun('git', ['switch', '-qc', 'feat/personal-side'], { cwd: repo });
  write(join(repo, 'side-work.txt'), 'personal side-branch work\n');
  mustRun('git', ['add', '-A'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'personal side-branch work'], { cwd: repo });
  const sideSha = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  mustRun('git', ['switch', '-q', baseBranch], { cwd: repo });
  mustRun('git', ['switch', '-qc', 'feat/task-b'], { cwd: repo });
  mustRun('git', ['merge', '--no-ff', '-qm', 'merge personal side work', 'feat/personal-side'], { cwd: repo });
  const mergeSha = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  cacheTaskRef(repo, { provider: 'clickup', key: 'DEV-B' });

  const output = parseJsonOutput(sync(repo, env));
  assert.ok(output.counts.commitsWithoutHistoricalContext >= 2);
  const commits = ledgerRows(env).filter((row) => row.kind === 'commit');
  for (const sha of [sideSha, mergeSha]) {
    const row = commits.find((commit) => commit.entity.sha === sha);
    assert.ok(row, `${sha} remains visible`);
    assert.equal(row.branch, null);
    assert.equal(row.taskRef, null);
  }
});

test('a commit the hooks already recorded is never superseded by sync', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = syncEnv(scratch);
  write(join(repo, 'task-work.txt'), 'work for a task\n');
  mustRun('git', ['add', '-A'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'task work'], { cwd: repo });
  const sha = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  const committedAt = mustRun('git', ['log', '-1', '--format=%cI'], { cwd: repo }).stdout.trim();
  const currentBranch = cacheTaskRef(repo, { provider: 'clickup', key: 'DEV-B' });

  // A hook recorded this commit with rich attribution: the branch it was made
  // on, that branch's task, and the session that can be resumed.
  appendActivityLog(env.DALE_ACTIVITY_DIR, JSON.stringify({
    schemaVersion: 1,
    kind: 'commit',
    ts: Date.parse(committedAt),
    source: 'hook',
    tool: 'claude-code',
    sessionId: 'resumable-session',
    repo,
    branch: 'feat/original',
    worktree: repo,
    taskRef: { provider: 'clickup', key: 'abc1234' },
    entity: { type: 'commit', sha },
    evidence: { committedAt },
  }));

  const output = parseJsonOutput(sync(repo, env));
  assert.equal(output.branch, currentBranch);
  assert.deepEqual(output.taskRef, { provider: 'clickup', key: 'dev-b' });
  assert.ok(output.counts.supersedeSkipped >= 1, 'the known commit is skipped');
  const commits = ledgerRows(env).filter((row) => row.kind === 'commit' && row.entity.sha === sha);
  assert.equal(commits.length, 1, 'no second row for the same commit');
  // The hook's attribution survives intact — task, session and branch.
  assert.equal(commits[0].tool, 'claude-code');
  assert.equal(commits[0].sessionId, 'resumable-session');
  assert.deepEqual(commits[0].taskRef, { provider: 'clickup', key: 'abc1234' });
  assert.equal(commits[0].branch, 'feat/original');
});

test('cross-checkout sync cannot replace a hook record with the newly linked task', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const original = realpathSync(initRepo(scratch, 'original'));
  const env = syncEnv(scratch);
  mustRun('git', ['switch', '-qc', 'feat/task-a'], { cwd: original });
  write(join(original, 'task-a-work.txt'), 'hook-recorded task A work\n');
  mustRun('git', ['add', '-A'], { cwd: original });
  mustRun('git', ['commit', '-qm', 'task A work'], { cwd: original });
  const sha = mustRun('git', ['rev-parse', 'HEAD'], { cwd: original }).stdout.trim();
  const committedAt = mustRun('git', ['log', '-1', '--format=%cI'], { cwd: original }).stdout.trim();
  appendActivityLog(env.DALE_ACTIVITY_DIR, JSON.stringify({
    schemaVersion: 1,
    kind: 'commit',
    ts: Date.parse(committedAt),
    source: 'hook',
    tool: 'claude-code',
    sessionId: 'task-a-session',
    repo: original,
    branch: 'feat/task-a',
    worktree: original,
    taskRef: { provider: 'clickup', key: 'DEV-A' },
    entity: { type: 'commit', sha },
    evidence: { committedAt },
  }));

  const linkedPath = join(scratch, 'linked-task-b');
  mustRun('git', ['clone', '-q', original, linkedPath]);
  const linked = realpathSync(linkedPath);
  mustRun('git', ['config', 'user.name', 'Test User'], { cwd: linked });
  mustRun('git', ['config', 'user.email', 'test@example.com'], { cwd: linked });
  mustRun('git', ['switch', '-qc', 'feat/task-b'], { cwd: linked });
  cacheTaskRef(linked, { provider: 'clickup', key: 'DEV-B' });

  const output = parseJsonOutput(sync(linked, env));
  assert.ok(output.counts.commitsWithoutHistoricalContext >= 1);
  const rows = ledgerRows(env).filter((row) => row.kind === 'commit' && row.entity.sha === sha);
  assert.equal(rows.length, 2, 'both checkout observations remain append-only evidence');
  const swept = rows.find((row) => row.repo === linked);
  assert.equal(swept.branch, null);
  assert.equal(swept.taskRef, null);
  const [survivor] = collapseCrossCheckoutCommits(rows);
  assert.equal(survivor.branch, 'feat/task-a');
  assert.deepEqual(survivor.taskRef, { provider: 'clickup', key: 'DEV-A' });
  assert.equal(survivor.tool, 'claude-code');
  assert.equal(survivor.sessionId, 'task-a-session');

  const summary = activitySummary(linked, env);
  const hookGroup = summary.repos.find((group) => group.repo === original && group.branch === 'feat/task-a');
  assert.ok(hookGroup, 'the session-bearing hook observation wins report collapsing');
  assert.deepEqual(hookGroup.resolvedTaskRef, { provider: 'clickup', key: 'dev-a' });
  assert.equal(summary.repos.some((group) => group.resolvedTaskRef?.key === 'dev-b' && group.eventKinds.includes('commit')), false);
});

test('re-running an unchanged tree records nothing new', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = syncEnv(scratch);
  write(join(repo, 'draft.txt'), 'first\n');

  const first = parseJsonOutput(sync(repo, env));
  assert.ok(first.counts.appended >= 1);
  const second = parseJsonOutput(sync(repo, env));
  assert.equal(second.counts.appended, 0, 'an unchanged tree appends nothing');
  assert.ok(second.counts.alreadyRecorded + second.counts.supersedeSkipped >= 1);

  const rowsBefore = ledgerRows(env).length;
  write(join(repo, 'draft.txt'), 'second\n');
  const settled = new Date(Date.now() - 500);
  utimesSync(join(repo, 'draft.txt'), settled, settled);
  parseJsonOutput(sync(repo, env));
  assert.equal(ledgerRows(env).length, rowsBefore + 1, 'a genuine later save is one more observation');
});

test('--dry-run previews without writing anything', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = syncEnv(scratch);
  write(join(repo, 'unwritten.txt'), 'preview only\n');

  const preview = parseJsonOutput(sync(repo, env, ['--dry-run']));
  assert.equal(preview.dryRun, true);
  assert.ok(preview.counts.fileEditsConsidered >= 1);
  assert.equal(preview.counts.appended, 0);
  assert.equal(preview.activityLedgerUpdated, false);
  assert.equal(readActivityLog(env.DALE_ACTIVITY_DIR), '', 'the ledger is untouched');
});

test('sync rejects flags it cannot honor instead of ignoring them', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = syncEnv(scratch);
  for (const args of [['--provider', 'clickup', '--task', 'abc1234'], ['--session', 's1'], ['--branch', 'other']]) {
    const result = sync(repo, env, args);
    // Bad argv is a FAILURE (2), never a partial result (1), and the
    // structured envelope rides stdout with the rest of the JSON output.
    assert.equal(result.status, 2, JSON.stringify(args));
    assert.match(parseJsonOutput(result).error.message, /sync does not accept/);
    assert.match(result.stderr, /Usage:/);
  }
  assert.equal(readActivityLog(env.DALE_ACTIVITY_DIR), '');
});

test('the repository kill switch stops sync from recording anything', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = syncEnv(scratch);
  write(join(repo, '.dale.json'), JSON.stringify({ enabled: false }));
  write(join(repo, 'work.txt'), 'should not be recorded\n');

  const result = sync(repo, env);
  assert.equal(result.status, 2);
  assert.match(parseJsonOutput(result).error.message, /disabled/);
  assert.equal(readActivityLog(env.DALE_ACTIVITY_DIR), '');
});

test('every exclusion is counted rather than dropped silently', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = syncEnv(scratch);
  write(join(repo, '.gitignore'), 'build/\n');
  write(join(repo, 'kept.txt'), 'tracked work\n');
  mustRun('git', ['add', '-A'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'add files'], { cwd: repo });
  write(join(repo, 'build', 'artifact.js'), 'generated\n');
  rmSync(join(repo, 'kept.txt'));
  write(join(repo, 'stale.txt'), 'vendored long ago\n');
  const longAgo = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000);
  utimesSync(join(repo, 'stale.txt'), longAgo, longAgo);
  write(join(repo, 'skewed.txt'), 'from a bad clock\n');
  const ahead = new Date(Date.now() + 400 * 24 * 60 * 60 * 1000);
  utimesSync(join(repo, 'skewed.txt'), ahead, ahead);

  const output = parseJsonOutput(sync(repo, env));
  assert.equal(output.counts.skipped.deleted, 1);
  assert.equal(output.counts.skipped.outsideWindow, 1);
  assert.equal(output.counts.skipped.futureTimestamp, 1);
  for (const fragment of ['deleted path', 'before the window', 'in the future']) {
    assert.ok(output.warnings.some((entry) => entry.includes(fragment)), fragment);
  }
  const paths = ledgerRows(env).filter((row) => row.kind === 'file-edit').map((row) => row.evidence.path);
  assert.equal(paths.some((entry) => entry.includes('build/')), false, 'ignored output is not evidence');
  assert.equal(paths.some((entry) => entry.includes('stale.txt')), false);
  assert.equal(paths.some((entry) => entry.includes('skewed.txt')), false);
});

test('a future modification time is skipped every run, not re-recorded forever', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = syncEnv(scratch);
  write(join(repo, 'skewed.txt'), 'clock skew\n');
  const ahead = new Date(Date.now() + 60 * 60 * 1000);
  utimesSync(join(repo, 'skewed.txt'), ahead, ahead);

  for (let index = 0; index < 3; index += 1) parseJsonOutput(sync(repo, env));
  const editRows = ledgerRows(env).filter((row) => row.evidence?.path?.includes('skewed.txt'));
  assert.equal(editRows.length, 0, 'a skewed file never accumulates rows across runs');
});

test('the window is bounded and widenable', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = bareRepo(scratch, 'history');
  const env = syncEnv(scratch);
  write(join(repo, 'old.txt'), 'old work\n');
  mustRun('git', ['add', '-A'], { cwd: repo });
  const oldDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  mustRun('git', ['commit', '-qm', 'a month ago'], {
    cwd: repo,
    env: { GIT_AUTHOR_DATE: oldDate, GIT_COMMITTER_DATE: oldDate },
  });
  write(join(repo, 'recent.txt'), 'recent work\n');
  mustRun('git', ['add', '-A'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'today'], { cwd: repo });

  const narrow = parseJsonOutput(sync(repo, env, ['--dry-run']));
  assert.equal(narrow.counts.commitsConsidered, 1, 'the default window excludes the old commit');
  const widened = parseJsonOutput(sync(repo, env, ['--since', String(45 * 24), '--dry-run']));
  assert.equal(widened.counts.commitsConsidered, 2, '--since widens the window to include it');
});

test('a commit-only sync exits partial rather than reporting a complete result', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = syncEnv(scratch);
  const bin = join(scratch, 'bin');
  mkdirSync(bin);
  // `git status` fails, everything else works: sync degrades to commits only
  // and says so with workingTreeAvailable: false. That is usable-but-
  // incomplete evidence — exit 1 — and used to exit 0 because main() looked
  // only at counts.failed.
  write(join(bin, 'git'), [
    '#!/bin/sh',
    'for arg in "$@"; do',
    '  if [ "$arg" = "status" ]; then echo "status unavailable" >&2; exit 128; fi',
    'done',
    'exec /usr/bin/git "$@"',
  ].join('\n'), 0o755);

  const result = sync(repo, env, [], `${bin}:/usr/bin:/bin`);
  assert.equal(result.status, 1, result.stderr);
  const output = parseJsonOutput(result);
  assert.equal(output.ok, true);
  assert.equal(output.workingTreeAvailable, false);
  assert.ok(output.warnings.some((warning) => warning.includes('working-tree changes could not be collected')));
});

test('sync refuses outside a repository and rejects an invalid window', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const env = syncEnv(scratch);
  const outside = tempDir();
  t.after(() => rmSync(outside, { recursive: true, force: true }));

  const noRepo = sync(outside, env);
  assert.equal(noRepo.status, 2);
  assert.match(parseJsonOutput(noRepo).error.message, /Git worktree/);

  const repo = realpathSync(initRepo(scratch));
  const bad = sync(repo, env, ['--since', '0']);
  assert.equal(bad.status, 2);
  assert.match(parseJsonOutput(bad).error.message, /positive number of hours/);
  assert.equal(readActivityLog(env.DALE_ACTIVITY_DIR), '');
});

test('repository-local GIT_* cannot redirect sync, including the GitHub identity', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const target = realpathSync(initRepo(scratch, 'target'));
  const decoy = realpathSync(initRepo(scratch, 'decoy'));
  mustRun('git', ['remote', 'add', 'origin', 'https://github.com/decoy-owner/decoy-repo.git'], { cwd: decoy });
  mustRun('git', ['remote', 'add', 'origin', 'https://github.com/real-owner/real-repo.git'], { cwd: target });
  const env = { ...syncEnv(scratch), GIT_DIR: join(decoy, '.git'), GIT_WORK_TREE: decoy };
  write(join(target, 'target-work.txt'), 'mine\n');

  const output = parseJsonOutput(sync(target, env));
  assert.equal(output.repo, target);
  const rows = ledgerRows(env);
  assert.ok(rows.every((row) => row.repo === target), 'evidence stays inside the intended repository');
  const commit = rows.find((row) => row.kind === 'commit');
  assert.equal(commit.repository, 'real-owner/real-repo', 'the GitHub identity is the real one, not the decoy');
});

test('a detached HEAD records no branch rather than the literal string HEAD', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = syncEnv(scratch);
  mustRun('git', ['checkout', '-q', '--detach'], { cwd: repo });
  write(join(repo, 'detached-work.txt'), 'mid-bisect\n');

  const output = parseJsonOutput(sync(repo, env));
  assert.equal(output.branch, null);
  const edit = ledgerRows(env).find((row) => row.kind === 'file-edit');
  assert.equal(edit.branch, null);
});

test('every changed path is either recorded or counted, never silently dropped', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = syncEnv(scratch);
  mkdirSync(join(scratch, 'linked-target'), { recursive: true });
  symlinkSync(join(scratch, 'linked-target'), join(repo, 'linked'));
  write(join(repo, 'ordinary.txt'), 'work\n');

  const output = parseJsonOutput(sync(repo, env));
  const { skipped } = output.counts;
  const accounted = output.counts.fileEditsConsidered
    + skipped.deleted + skipped.nonFile + skipped.unreadable + skipped.outsideWindow + skipped.futureTimestamp;
  assert.ok(accounted >= 2, 'both changed paths are accounted for');
  const paths = ledgerRows(env).filter((row) => row.kind === 'file-edit').map((row) => row.evidence.path);
  assert.equal(paths.some((entry) => entry.endsWith('linked-target')), false, 'no target path is borrowed');
});

test('the caps keep the most recent work and say what they dropped', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = syncEnv(scratch);
  const base = Date.now() - 60 * 60 * 1000;
  for (let index = 0; index < 505; index += 1) {
    const file = join(repo, `f${String(index).padStart(3, '0')}.txt`);
    write(file, `${index}\n`);
    const stamp = new Date(base + index * 1000);
    utimesSync(file, stamp, stamp);
  }

  const output = parseJsonOutput(sync(repo, env));
  assert.equal(output.counts.fileEditsConsidered, 500);
  assert.ok(output.warnings.some((entry) => entry.includes('most recent were considered')));
  const paths = ledgerRows(env).filter((row) => row.kind === 'file-edit').map((row) => row.evidence.path);
  // The newest 500 are kept; the oldest are the ones dropped.
  assert.ok(paths.some((entry) => entry.endsWith('f504.txt')), 'the newest edit is recorded');
  assert.equal(paths.some((entry) => entry.endsWith('f000.txt')), false, 'the oldest is the one dropped');
});

test('only your own commits are recorded, never a teammate\'s', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const upstream = bareRepo(scratch, 'upstream', 'teammate@example.com');
  write(join(upstream, 'theirs.txt'), 'their work\n');
  mustRun('git', ['add', '-A'], { cwd: upstream });
  mustRun('git', ['commit', '-qm', 'work I did not do'], { cwd: upstream });

  const clone = join(scratch, 'clone');
  mustRun('git', ['clone', '-q', upstream, clone]);
  const repo = realpathSync(clone);
  mustRun('git', ['config', 'user.name', 'Me'], { cwd: repo });
  mustRun('git', ['config', 'user.email', 'me@example.com'], { cwd: repo });
  const env = syncEnv(scratch);

  // Reachability is not authorship: pulling a colleague's history must never
  // put their commits in your standup.
  const cloned = parseJsonOutput(sync(repo, env));
  assert.equal(cloned.counts.commitsConsidered, 0);
  assert.ok(cloned.warnings.some((entry) => entry.includes('authored by someone else')));

  write(join(repo, 'mine.txt'), 'my work\n');
  mustRun('git', ['add', '-A'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'work I did'], {
    cwd: repo,
    env: {
      GIT_AUTHOR_NAME: 'Me', GIT_AUTHOR_EMAIL: 'ME@EXAMPLE.COM',
      GIT_COMMITTER_NAME: 'Teammate', GIT_COMMITTER_EMAIL: 'teammate@example.com',
    },
  });
  assert.equal(parseJsonOutput(sync(repo, env)).counts.commitsConsidered, 1, 'my own commit is recorded');

  const shas = ledgerRows(env).filter((row) => row.kind === 'commit').map((row) => row.entity.sha);
  assert.deepEqual(shas, [mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim()]);
});

test('an unconfigured identity omits commits with an explicit warning', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = join(scratch, 'anon');
  mkdirSync(repo, { recursive: true });
  mustRun('git', ['init', '-q', repo]);
  const repoReal = realpathSync(repo);
  const identity = {
    GIT_AUTHOR_NAME: 'Anon', GIT_AUTHOR_EMAIL: 'anon@example.com',
    GIT_COMMITTER_NAME: 'Anon', GIT_COMMITTER_EMAIL: 'anon@example.com',
  };
  write(join(repoReal, 'a.txt'), 'work\n');
  mustRun('git', ['add', '-A'], { cwd: repoReal });
  mustRun('git', ['commit', '-qm', 'committed'], { cwd: repoReal, env: identity });
  // HOME points at an empty directory so no global ~/.gitconfig identity is
  // inherited, which is the only way this state is reachable in practice.
  const emptyHome = join(scratch, 'empty-home');
  mkdirSync(emptyHome, { recursive: true });

  const output = parseJsonOutput(sync(repoReal, { ...syncEnv(scratch), HOME: emptyHome }, ['--since', '48']));
  assert.equal(output.counts.commitsConsidered, 0);
  assert.ok(output.warnings.some((entry) => entry.includes('no configured user.email')));
});

test('a ledger that cannot be written reports partial rather than success', (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) return; // root ignores the mode
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = syncEnv(scratch);
  write(join(repo, 'work.txt'), 'unrecordable\n');
  mkdirSync(env.DALE_ACTIVITY_DIR, { recursive: true });
  chmodSync(env.DALE_ACTIVITY_DIR, 0o500);
  t.after(() => { try { chmodSync(env.DALE_ACTIVITY_DIR, 0o700); } catch { /* already gone */ } });

  const result = sync(repo, env);
  assert.equal(result.status, 1, 'evidence loss is a partial result, not a success');
  const output = parseJsonOutput(result);
  assert.ok(output.counts.failed > 0);
  assert.ok(output.warnings.some((entry) => entry.includes('could not be written')));
});

test('synced evidence groups under the right repository in the activity summary', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = syncEnv(scratch);
  write(join(repo, 'manual-work.txt'), 'edited in vim\n');
  parseJsonOutput(sync(repo, env));

  const summary = parseJsonOutput(mustRun(process.execPath, [
    join(PROJECT_ROOT, 'scripts', 'activity-summary.mjs'), '--since', '48',
  ], { cwd: repo, env: { ...env, PATH: process.env.PATH } }));
  const group = summary.repos.find((entry) => entry.repo === repo);
  assert.ok(group, 'the synced repository appears as its own group');
  const tools = group.activityByDate.flatMap((day) => day.tools);
  assert.ok(tools.includes('manual'), 'the manual tool identity reaches the summary');
});

test('sync exits partial when commit collection fails, skips future commits, and counts unvalidatable commits', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const env = syncEnv(scratch);

  // Unborn repo: working tree status succeeds, git log HEAD fails -> partial exit 1.
  const unborn = bareRepo(scratch, 'unborn');
  write(join(unborn, 'draft.txt'), 'draft\n');
  const unbornRun = sync(unborn, env);
  assert.equal(unbornRun.status, 1, 'commit collection failure must exit partial');
  const unbornOut = parseJsonOutput(unbornRun);
  assert.equal(unbornOut.commitsAvailable, false);
  assert.equal(unbornOut.workingTreeAvailable, true);
  assert.ok(unbornOut.warnings.some((entry) => entry.includes('commit history could not be read')));

  // Future committer timestamp: skipped rather than bypassing knownCommitIds dedup.
  const repo = realpathSync(initRepo(scratch, 'future-commit'));
  const futureEpoch = Math.floor(Date.now() / 1_000) + 7_200;
  write(join(repo, 'future.txt'), 'clock skew\n');
  mustRun('git', ['add', '-A'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'future commit'], {
    cwd: repo,
    env: {
      GIT_AUTHOR_DATE: `${futureEpoch} +0000`,
      GIT_COMMITTER_DATE: `${futureEpoch} +0000`,
    },
  });
  const futureSha = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  const futureRun = sync(repo, env, ['--since', '48']);
  assert.equal(futureRun.status, 0, futureRun.stderr);
  const futureOut = parseJsonOutput(futureRun);
  assert.ok(futureOut.warnings.some((entry) => entry.includes('committer time in the future')));
  const recordedShas = ledgerRows(env).filter((row) => row.kind === 'commit').map((row) => row.entity.sha);
  assert.equal(recordedShas.includes(futureSha), false, 'future-dated commit must not be recorded');

  // Unvalidatable commit event (overlong tool identifier) increments failed and exits partial.
  const invalidRun = sync(repo, env, ['--since', '48', '--tool', 'x'.repeat(200), '--dry-run']);
  assert.equal(invalidRun.status, 1, 'unvalidatable commits must report partial rather than exit 0');
  const invalidOut = parseJsonOutput(invalidRun);
  assert.ok(invalidOut.counts.failed >= 1);
  assert.ok(invalidOut.warnings.some((entry) => entry.includes('could not be validated')));
});
