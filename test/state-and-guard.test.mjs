import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { join } from 'node:path';

import { activityShardPath, appendActivityLog, PROJECT_ROOT, initRepo, mustRun, parseJsonOutput, readActivityLog, run, tempDir, write, writeExecutable } from './helpers.mjs';

const MARK_CHECKED = join(PROJECT_ROOT, 'scripts', 'mark-checked.mjs');
const WORK_CONTEXT = join(PROJECT_ROOT, 'scripts', 'work-context.mjs');
const ACTIVITY_SUMMARY = join(PROJECT_ROOT, 'scripts', 'activity-summary.mjs');
const TRACK_EDIT = join(PROJECT_ROOT, 'hooks', 'track-edit.js');
const GUARD = join(PROJECT_ROOT, 'hooks', 'guard-primary-writes.js');
const CHECK_PROGRESS = join(PROJECT_ROOT, 'hooks', 'check-progress.js');
const DETECT_PAUSE = join(PROJECT_ROOT, 'hooks', 'detect-pause-command.js');
const DENY_DESTRUCTIVE = join(PROJECT_ROOT, 'hooks', 'deny-destructive.js');
const STATE_MODULE = join(PROJECT_ROOT, 'hooks', 'state.js');
const STORE_MODULE = join(PROJECT_ROOT, 'scripts', 'activity-store.js');
const require = createRequire(import.meta.url);
const { createActivityEvent } = require('../scripts/activity-events.js');
const { appendDirtyFile, updateState, readDirtyFiles, readState } = require('../hooks/state.js');
const { withFileLock } = require('../scripts/directory-lock.js');
const { commitSecondIsEligible } = require('../hooks/reconcile-commits.js');
const TEST_WAIT_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function enterNextGitSecond() {
  Atomics.wait(TEST_WAIT_ARRAY, 0, 0, 1_025 - (Date.now() % 1_000));
}

test('commit eligibility conservatively excludes pause boundary seconds and retained cutoffs', () => {
  const sameSecond = [{ pausedAt: 1_500, resumedAt: 1_800, eligibleFromSecond: 2 }];
  assert.equal(commitSecondIsEligible(0, {}, sameSecond), true);
  assert.equal(commitSecondIsEligible(1, {}, sameSecond), false,
    'the whole ambiguous pause/resume second is excluded');
  assert.equal(commitSecondIsEligible(2, {}, sameSecond), true);

  const expired = [{
    pausedAt: 5_250,
    resumedAt: 5_250 + (24 * 60 * 60 * 1_000),
    eligibleFromSecond: Math.ceil((5_250 + (24 * 60 * 60 * 1_000)) / 1_000),
  }];
  assert.equal(commitSecondIsEligible(5, {}, expired), false);
  assert.equal(commitSecondIsEligible(expired[0].eligibleFromSecond - 1, {}, expired), false);
  assert.equal(commitSecondIsEligible(expired[0].eligibleFromSecond, {}, expired), true);

  assert.equal(commitSecondIsEligible(9, { eligibleFromSecond: 10 }, []), false,
    'a processed resume cutoff keeps old paused commits excluded after epoch pruning');
  assert.equal(commitSecondIsEligible(10, { eligibleFromSecond: 10 }, []), true);
});

function hookEnv(scratch) {
  return {
    DALE_ACTIVITY_DIR: join(scratch, 'activity'),
    DALE_GLOBAL_CONFIG: join(scratch, 'global-config.json'),
    DALE_PAUSED_SESSIONS: join(scratch, 'paused.json'),
    DALE_NUDGE_STATE: join(scratch, 'nudges.json'),
    DALE_WRITE_WARNS: join(scratch, 'warns.json'),
  };
}

test('state stale-lock recovery never evicts a live owner', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const lock = join(scratch, 'state.lock');
  const started = Date.now() - 60_000;
  const owner = `${process.pid}-${started}-still-live`;
  mkdirSync(lock);
  write(join(lock, 'owner'), owner);
  const stale = new Date(started);
  utimesSync(lock, stale, stale);

  let entered = false;
  const result = withFileLock(lock, () => { entered = true; }, 25);
  assert.equal(result.acquired, false);
  assert.equal(entered, false);
  assert.equal(readFileSync(join(lock, 'owner'), 'utf8'), owner);

  write(join(lock, 'owner'), `2147483647-${started}-abandoned`);
  const recovered = withFileLock(lock, () => 'recovered', 100);
  assert.deepEqual(recovered, { acquired: true, value: 'recovered' });
  assert.equal(existsSync(lock), false);
});

test('global activity appends avoid a full-ledger read on each edit', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const ledger = join(scratch, 'activity');
  appendActivityLog(ledger, `${JSON.stringify({
    ts: 1_786_000_000_000, repo: '/work/repo', branch: 'main',
    kind: 'file-edit', evidence: { path: '/work/repo/first.js' }, tool: 'test',
  })}\n`);
  const next = {
    ts: 1_786_000_001_000, repo: '/work/repo', branch: 'main',
    kind: 'file-edit', evidence: { path: '/work/repo/second.js' }, tool: 'test',
  };
  const shard = activityShardPath(ledger, next.ts);
  const script = [
    "const fs = require('node:fs');",
    'const originalRead = fs.readFileSync;',
    'let fullReads = 0;',
    'fs.readFileSync = function(path, ...args) {',
    '  if (String(path) === process.argv[2]) fullReads++;',
    '  return originalRead.call(this, path, ...args);',
    '};',
    'const state = require(process.argv[1]);',
    'const result = state.appendGlobalActivity(JSON.parse(process.argv[3]));',
    'process.stdout.write(JSON.stringify({ fullReads, appended: result?.appended }));',
  ].join('\n');
  const result = parseJsonOutput(mustRun(process.execPath, [
    '-e', script, STORE_MODULE, shard, JSON.stringify(next),
  ], { env: { DALE_ACTIVITY_DIR: ledger } }));
  assert.deepEqual(result, { fullReads: 0, appended: true });
  assert.equal(readActivityLog(ledger).trim().split('\n').length, 2);
  assert.equal(statSync(ledger).mode & 0o777, 0o700);
  assert.equal(statSync(shard).mode & 0o777, 0o600);
});

test('countUncommitted bounds and hardens its Git status probe', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const bin = join(scratch, 'bin');
  const log = join(scratch, 'git-invocations.log');
  mkdirSync(bin);
  writeExecutable(bin, 'git', `printf '%s|%s\\n' "\${GIT_OPTIONAL_LOCKS:-}" "$*" > "$GIT_INVOCATIONS_LOG"
while :; do :; done`);
  const source = [
    'const { countUncommitted } = require(process.argv[1]);',
    'process.stdout.write(String(countUncommitted(process.argv[2])));',
  ].join('\n');

  const started = Date.now();
  const result = run(process.execPath, ['-e', source, STATE_MODULE, repo], {
    env: { PATH: `${bin}:/usr/bin:/bin`, GIT_INVOCATIONS_LOG: log },
    timeout: 3_000,
  });
  const elapsed = Date.now() - started;

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '0');
  assert.ok(elapsed < 3_000, `countUncommitted took ${elapsed}ms`);
  const [optionalLocks, args] = readFileSync(log, 'utf8').trim().split('|');
  assert.equal(optionalLocks, '0');
  assert.match(args, /-c core\.fsmonitor=false -c log\.showSignature=false status --porcelain=v1 -z --untracked-files=all/);
});

test('a decoy GIT_DIR cannot redirect any prober, and a detached HEAD has no branch', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch, 'real');
  const decoy = initRepo(scratch, 'decoy');
  write(join(decoy, 'decoy-only.txt'), 'untracked in the decoy only\n');

  // git honors GIT_DIR (and GIT_WORK_TREE) over cwd. Before the shared probe
  // leaf, hooks/state.js ran with the host hook's ambient environment, so an
  // ambient GIT_DIR — which git hooks and some IDE wrappers really do set —
  // made every one of these answer for the decoy (#79 P1-5).
  const source = [
    'const state = require(process.argv[1]);',
    'const probe = require(process.argv[2]);',
    'const repo = process.argv[3];',
    'process.stdout.write(JSON.stringify({',
    '  gitDir: state.gitDir(repo),',
    '  branch: state.currentBranch(repo),',
    '  head: state.currentHead(repo),',
    '  uncommitted: state.countUncommitted(repo),',
    '  root: probe.gitRepoRoot(repo),',
    '  branchState: probe.gitBranchState(repo),',
    '}));',
  ].join('\n');
  const probeModule = join(PROJECT_ROOT, 'scripts', 'git-probe.js');
  const poisoned = {
    GIT_DIR: join(decoy, '.git'),
    GIT_WORK_TREE: decoy,
    GIT_INDEX_FILE: join(decoy, '.git', 'index'),
  };
  const seen = parseJsonOutput(mustRun(process.execPath, [
    '-e', source, STATE_MODULE, probeModule, repo,
  ], { env: { ...hookEnv(scratch), ...poisoned } }));

  assert.equal(seen.root, realpathSync(repo));
  assert.equal(seen.gitDir, join(realpathSync(repo), '.git'));
  assert.equal(seen.branch, mustRun('git', ['branch', '--show-current'], { cwd: repo }).stdout.trim());
  assert.equal(seen.head, mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim());
  assert.equal(seen.uncommitted, 0, 'the decoy has an untracked file; the real repository does not');
  assert.equal(seen.branchState.detached, false);

  // The single documented detached-HEAD answer: no branch, and `detached`
  // rather than the literal string "HEAD" that two of the three former probes
  // returned and then stored as a branch name.
  mustRun('git', ['checkout', '-q', '--detach', 'HEAD'], { cwd: repo });
  const detached = parseJsonOutput(mustRun(process.execPath, [
    '-e', source, STATE_MODULE, probeModule, repo,
  ], { env: hookEnv(scratch) }));
  assert.equal(detached.branch, null);
  assert.deepEqual(detached.branchState, { ok: true, branch: null, detached: true });
  assert.equal(detached.root, realpathSync(repo), 'a detached HEAD is still a worktree');
});

test('no hook prober can be redirected by an ambient GIT_DIR', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch, 'real');
  const decoy = initRepo(scratch, 'decoy');
  const bin = join(scratch, 'bin');
  const log = join(scratch, 'git-invocations.log');
  mkdirSync(bin);
  writeExecutable(bin, 'git', `printf '%s|%s|%s|%s\\n' "\${GIT_OPTIONAL_LOCKS:-}" "\${GIT_DIR:-}" "\${GIT_WORK_TREE:-}" "$*" >> "$GIT_INVOCATIONS_LOG"
exec /usr/bin/git "$@"`);

  // Every hook that runs git — the Stop drift check, the primary-write guard,
  // and the session commit reconciler — goes through the shared probe leaf,
  // so none of them can be pointed at another repository by the caller's
  // environment. A new unsanitized probe anywhere in hooks/ fails this.
  const identity = { session_id: 'ambient-git-dir', cwd: repo, model: 'gpt-test' };
  const env = {
    ...hookEnv(scratch),
    PATH: `${bin}:/usr/bin:/bin`,
    GIT_INVOCATIONS_LOG: log,
    GIT_DIR: join(decoy, '.git'),
    GIT_WORK_TREE: decoy,
  };
  const touched = join(repo, 'ambient.txt');
  write(touched, 'work\n');
  mustRun(process.execPath, [TRACK_EDIT, '--tool=codex'], {
    cwd: repo,
    input: JSON.stringify({ ...identity, tool_input: { file_path: touched } }),
    env,
  });
  mustRun(process.execPath, [GUARD], {
    cwd: repo,
    input: JSON.stringify({ ...identity, tool_name: 'Write', tool_input: { file_path: touched } }),
    env,
  });
  mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input: JSON.stringify(identity), env });

  const calls = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
  assert.ok(calls.length > 0, 'the hooks must actually have run git');
  for (const call of calls) {
    const [optionalLocks, gitDir, workTree, args] = call.split('|');
    assert.equal(optionalLocks, '0', `unbounded/unsanitized probe: ${call}`);
    assert.equal(gitDir, '', `GIT_DIR reached a probe: ${call}`);
    assert.equal(workTree, '', `GIT_WORK_TREE reached a probe: ${call}`);
    assert.match(args, /^-c core\.fsmonitor=false -c log\.showSignature=false /, `unshared probe: ${call}`);
  }
});

test('work-status activity index parses a bounded ledger once for multiple task lookups', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const ledger = join(scratch, 'activity');
  const now = Date.now();
  appendActivityLog(ledger, `${[
    { ts: now - 2, repo: '/work/repo', branch: 'feat/cu-DEV-1-one', kind: 'file-edit', evidence: { path: '/work/repo/one.js' }, tool: 'test' },
    { ts: now - 1, repo: '/work/repo', branch: 'feat/cu-DEV-2-two', kind: 'file-edit', evidence: { path: '/work/repo/two.js' }, tool: 'test' },
  ].map(JSON.stringify).join('\n')}\n`);
  const shard = activityShardPath(ledger, now);
  const script = [
    "const fs = require('node:fs');",
    'const originalRead = fs.readFileSync;',
    'let shardReads = 0;',
    'fs.readFileSync = function(path, ...args) {',
    '  if (String(path) === process.argv[2]) shardReads++;',
    '  return originalRead.call(this, path, ...args);',
    '};',
    'const state = require(process.argv[1]);',
    'const index = state.createActivityIndex({ sinceTs: 0, beforeTs: Date.now() + 1 });',
    "const first = index.findLocalReposForTaskRef({ provider: 'clickup', key: 'DEV-1' });",
    "const second = index.findLocalReposForTaskRef({ provider: 'clickup', key: 'DEV-2' });",
    'process.stdout.write(JSON.stringify({ shardReads, first, second }));',
  ].join('\n');
  const result = parseJsonOutput(mustRun(process.execPath, [
    '-e', script, STORE_MODULE, shard,
  ], { env: { DALE_ACTIVITY_DIR: ledger } }));
  assert.equal(result.shardReads, 1);
  assert.deepEqual(result.first.map((item) => item.branch), ['feat/cu-DEV-1-one']);
  assert.deepEqual(result.second.map((item) => item.branch), ['feat/cu-DEV-2-two']);
});

test('activity index recognizes every task token in a multi-task branch name', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const ledger = join(scratch, 'activity');
  const now = Date.now();
  const branch = 'feat/cu-dev-1-fix-cu-dev-2-related';
  appendActivityLog(ledger, `${JSON.stringify({
    ts: now, repo: '/work/repo', branch, kind: 'file-edit', evidence: { path: '/work/repo/edited.js' }, tool: 'test',
  })}\n`);
  const script = [
    'const state = require(process.argv[1]);',
    'const index = state.createActivityIndex({ sinceTs: Number(process.argv[2]), beforeTs: Number(process.argv[3]) });',
    "const first = index.findLocalReposForTaskRef({ provider: 'clickup', key: 'dev-1' });",
    "const second = index.findLocalReposForTaskRef({ provider: 'clickup', key: 'dev-2' });",
    'process.stdout.write(JSON.stringify({ first, second }));',
  ].join('\n');
  const index = parseJsonOutput(mustRun(process.execPath, [
    '-e', script, STORE_MODULE, String(now - 1), String(now + 1),
  ], { env: { DALE_ACTIVITY_DIR: ledger } }));

  assert.deepEqual(index.first.map((item) => item.branch), [branch]);
  assert.deepEqual(index.second.map((item) => item.branch), [branch]);
});

test('activity index finds unlinked activity for a maximum-length ClickUp token', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const ledger = join(scratch, 'activity');
  const now = Date.now();
  const key = `a${'x'.repeat(499)}`;
  const branch = `feat/cu-${key}-work`;
  appendActivityLog(ledger, `${JSON.stringify({
    ts: now, repo: '/work/repo', branch, kind: 'file-edit', evidence: { path: '/work/repo/edited.js' }, tool: 'test',
  })}\n`);
  const script = [
    'const state = require(process.argv[1]);',
    'const index = state.createActivityIndex({ sinceTs: Number(process.argv[2]), beforeTs: Number(process.argv[3]) });',
    "const matches = index.findLocalReposForTaskRef({ provider: 'clickup', key: process.argv[4] });",
    'process.stdout.write(JSON.stringify(matches));',
  ].join('\n');
  const matches = parseJsonOutput(mustRun(process.execPath, [
    '-e', script, STORE_MODULE, String(now - 1), String(now + 1), key,
  ], { env: { DALE_ACTIVITY_DIR: ledger } }));

  assert.deepEqual(matches.map((item) => item.branch), [branch]);
});

test('bounded activity reads skip orphaned pending files outside their window', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const ledger = join(scratch, 'activity');
  const recent = Date.now() - 10;
  const old = recent - 90 * 24 * 60 * 60 * 1_000;
  const oldDate = new Date(old).toISOString().slice(0, 10);
  const recentDate = new Date(recent).toISOString().slice(0, 10);
  const oldPending = join(ledger, '.pending', `${oldDate}-orphan.json`);
  write(oldPending, JSON.stringify({
    ts: old, repo: '/work/repo', branch: 'main', kind: 'file-edit', evidence: { path: '/work/repo/old.js' }, tool: 'test',
  }));
  write(join(ledger, '.pending', `${recentDate}-recent.json`), JSON.stringify({
    ts: recent, repo: '/work/repo', branch: 'main', kind: 'file-edit', evidence: { path: '/work/repo/recent.js' }, tool: 'test',
  }));
  const script = [
    "const fs = require('node:fs');",
    'const oldPending = process.argv[2];',
    'const originalRead = fs.readFileSync;',
    'let oldReads = 0;',
    'fs.readFileSync = function(file, ...args) {',
    '  if (String(file) === oldPending) oldReads++;',
    '  return originalRead.call(this, file, ...args);',
    '};',
    'const state = require(process.argv[1]);',
    'const events = state.readActivityEvents({ sinceTs: Number(process.argv[3]), beforeTs: Number(process.argv[4]) });',
    'process.stdout.write(JSON.stringify({ oldReads, events }));',
  ].join('\n');
  const result = parseJsonOutput(mustRun(process.execPath, [
    '-e', script, STORE_MODULE, oldPending, String(recent - 1), String(recent + 1),
  ], { env: { DALE_ACTIVITY_DIR: ledger } }));

  assert.equal(result.oldReads, 0);
  assert.deepEqual(result.events.map((event) => event.evidence.path), ['/work/repo/recent.js']);
});

test('concurrent activity appends preserve every event in one UTC shard', async (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const ledger = join(scratch, 'activity');
  const current = new Date();
  const timestamp = Date.UTC(current.getUTCFullYear(), current.getUTCMonth(), current.getUTCDate(), 12);
  const source = `const state=require(process.argv[1]);const event=JSON.parse(process.argv[2]);if(!state.appendGlobalActivity(event))process.exitCode=1;`;
  const children = [];
  for (let index = 0; index < 8; index++) {
    const event = {
      ts: timestamp + index,
      repo: '/work/repo',
      branch: 'main',
      kind: 'file-edit', evidence: { path: `/work/repo/file-${index}.js` },
      tool: 'test',
      sessionId: `session-${index}`,
    };
    children.push(new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', source, STORE_MODULE, JSON.stringify(event)], {
        env: { ...process.env, DALE_ACTIVITY_DIR: ledger },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', (code) => code === 0 ? resolve() : reject(new Error(stderr || `child exited ${code}`)));
    }));
  }
  await Promise.all(children);
  assert.equal(existsSync(activityShardPath(ledger, timestamp)), true);
  const events = readActivityLog(ledger).trim().split('\n').map(JSON.parse);
  assert.equal(events.length, 8);
  assert.equal(new Set(events.map((event) => event.evidence.path)).size, 8);
});

test('a contended file-edit shard write remains readable as durable pending evidence', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const ledger = join(scratch, 'activity');
  const event = {
    ts: Date.now(), repo: '/work/repo', branch: 'main',
    kind: 'file-edit', evidence: { path: '/work/repo/contended.js' }, tool: 'test', sessionId: 'contended-session',
  };
  const source = [
    "const fs = require('node:fs');",
    'const state = require(process.argv[1]);',
    'const event = JSON.parse(process.argv[2]);',
    "const lock = `${state.activityShardPath(event.ts)}.lock`;",
    'fs.mkdirSync(lock, { recursive: true });',
    "fs.writeFileSync(`${lock}/owner`, `${process.pid}-${Date.now()}-live`);",
    'const result = state.appendGlobalActivity(event);',
    'const events = state.readActivityEvents({ sinceTs: event.ts - 1, beforeTs: event.ts + 1 });',
    'process.stdout.write(JSON.stringify({ result, events }));',
  ].join('\n');
  const output = parseJsonOutput(mustRun(process.execPath, [
    '-e', source, STORE_MODULE, JSON.stringify(event),
  ], { env: { DALE_ACTIVITY_DIR: ledger } }));
  assert.equal(output.result.appended, true);
  assert.equal(output.result.pending, true);
  assert.equal(output.events.length, 1);
  assert.equal(output.events[0].evidence.path, event.evidence.path);
});

test('a contended MultiEdit persists every file within one hook lock wait', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const env = hookEnv(scratch);
  const files = [join(repo, 'first.js'), join(repo, 'second.js')];
  const shard = activityShardPath(env.DALE_ACTIVITY_DIR, Date.now());
  const lock = `${shard}.lock`;
  mkdirSync(lock, { recursive: true });
  write(join(lock, 'owner'), `${process.pid}-${Date.now()}-live`);

  const started = Date.now();
  const result = run(process.execPath, [TRACK_EDIT, '--tool=codex'], {
    cwd: repo,
    env,
    timeout: 5_000,
    input: JSON.stringify({
      session_id: 'contended-multi-edit', cwd: repo,
      tool_input: { edits: files.map((file_path) => ({ file_path })) },
    }),
  });
  const elapsed = Date.now() - started;

  assert.equal(result.status, 0, result.stderr);
  assert.ok(elapsed < 5_000, `track-edit took ${elapsed}ms; expected one bounded lock wait`);
  const pendingDir = join(env.DALE_ACTIVITY_DIR, '.pending');
  const pendingEvents = readdirSync(pendingDir)
    .map((name) => JSON.parse(readFileSync(join(pendingDir, name), 'utf8')));
  assert.deepEqual(pendingEvents.map((event) => event.evidence.path).sort(), files.sort());
});

test('a contended remote shard write remains readable as durable pending evidence', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const ledger = join(scratch, 'activity');
  const timestamp = Date.now();
  const event = createActivityEvent({
    kind: 'pr-ready', ts: timestamp, source: 'github-reconcile', tool: 'test',
    sessionId: 'contended-session', repo: '/work/repo', repository: 'owner/repo',
    branch: 'feat/remote-lock', worktree: '/work/repo',
    taskRef: { provider: 'github', key: 'owner/repo#1' },
    entity: { type: 'pull-request', repository: 'owner/repo', number: 1, headSha: '0123456789abcdef0123456789abcdef01234567' },
    evidence: { state: 'OPEN', draft: false, relationship: 'task-work', verifiedAt: timestamp },
  });
  const source = [
    "const fs = require('node:fs');",
    'const state = require(process.argv[1]);',
    'const event = JSON.parse(process.argv[2]);',
    "const lock = `${state.activityShardPath(event.ts)}.lock`;",
    'fs.mkdirSync(lock, { recursive: true });',
    "fs.writeFileSync(`${lock}/owner`, `${process.pid}-${Date.now()}-live`);",
    'const result = state.appendGlobalActivity(event);',
    'const events = state.readActivityEvents({ sinceTs: event.ts - 1, beforeTs: event.ts + 1 });',
    'process.stdout.write(JSON.stringify({ result, events }));',
  ].join('\n');
  const output = parseJsonOutput(mustRun(process.execPath, [
    '-e', source, STORE_MODULE, JSON.stringify(event),
  ], { env: { DALE_ACTIVITY_DIR: ledger } }));
  assert.equal(output.result.appended, true);
  assert.equal(output.result.pending, true);
  assert.equal(output.events.length, 1);
  assert.equal(output.events[0].kind, 'pr-ready');
});

test('activity reads pending evidence before a concurrent flush moves it to a shard', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const ledger = join(scratch, 'activity');
  const event = {
    ts: Date.now(), repo: '/work/repo', branch: 'main',
    kind: 'file-edit', evidence: { path: '/work/repo/racing-pending.js' }, tool: 'test', sessionId: 'pending-race',
  };
  const shard = activityShardPath(ledger, event.ts);
  const date = new Date(event.ts).toISOString().slice(0, 10);
  const pending = join(ledger, '.pending', `${date}-race.json`);
  write(shard, '');
  write(pending, JSON.stringify(event));
  const source = [
    "const fs = require('node:fs');",
    'const state = require(process.argv[1]);',
    'const shard = process.argv[2];',
    'const pending = process.argv[3];',
    'const event = JSON.parse(process.argv[4]);',
    'const originalRead = fs.readFileSync;',
    'let flushed = false;',
    'fs.readFileSync = function(activityPath, ...args) {',
    '  const raw = originalRead.call(this, activityPath, ...args);',
    '  if (!flushed && String(activityPath) === shard) {',
    '    flushed = true;',
    '    fs.appendFileSync(shard, `${JSON.stringify(event)}\\n`);',
    '    fs.unlinkSync(pending);',
    '  }',
    '  return raw;',
    '};',
    'const events = state.readActivityEvents({ sinceTs: event.ts - 1, beforeTs: event.ts + 1 });',
    'process.stdout.write(JSON.stringify({ flushed, events }));',
  ].join('\n');
  const output = parseJsonOutput(mustRun(process.execPath, [
    '-e', source, STORE_MODULE, shard, pending, JSON.stringify(event),
  ], { env: { DALE_ACTIVITY_DIR: ledger } }));
  assert.equal(output.flushed, true);
  assert.deepEqual(output.events.map((item) => item.evidence.path), [event.evidence.path]);
});

test('concurrent stable snapshots serialize across UTC shards and newest wins', async (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const ledger = join(scratch, 'activity');
  const beforeMidnight = Date.UTC(2026, 7, 15, 23, 59);
  const common = {
    id: 'stable-pr-ready-13',
    kind: 'pr-ready',
    source: 'github-reconcile',
    repository: 'owner/repo',
    taskRef: { provider: 'github', key: 'owner/repo#13' },
    entity: { type: 'pull-request', repository: 'owner/repo', number: 13 },
    evidence: { state: 'OPEN', draft: false, relationship: 'task-work' },
  };
  const source = [
    "const state = require(process.argv[1]);",
    'const event = JSON.parse(process.argv[2]);',
    "process.stdin.once('data', () => process.stdout.write(JSON.stringify(state.appendGlobalActivity(event))));",
  ].join('\n');
  const children = [beforeMidnight, beforeMidnight + 2 * 60 * 1_000].map((ts) => {
    const child = spawn(process.execPath, ['-e', source, STORE_MODULE, JSON.stringify({ ...common, ts })], {
      env: { ...process.env, DALE_ACTIVITY_DIR: ledger },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { child, result: new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', (code) => code === 0
        ? resolve(JSON.parse(stdout))
        : reject(new Error(stderr || `child exited ${code}`)));
    }) };
  });
  for (const { child } of children) child.stdin.end('append\n');
  const results = await Promise.all(children.map(({ result }) => result));

  assert.deepEqual(results.map(({ appended }) => appended), [true, true]);
  assert.equal(readActivityLog(ledger).trim().split('\n').length, 2);
  const readSource = [
    'const state = require(process.argv[1]);',
    'const sinceTs = Number(process.argv[2]);',
    'const beforeTs = Number(process.argv[3]);',
    'process.stdout.write(JSON.stringify(state.readActivityEvents({ sinceTs, beforeTs })));',
  ].join('\n');
  const visible = parseJsonOutput(mustRun(process.execPath, [
    '-e', readSource, STORE_MODULE, String(beforeMidnight - 1), String(beforeMidnight + 3 * 60 * 1_000),
  ], { env: { DALE_ACTIVITY_DIR: ledger } }));
  assert.equal(visible.length, 1);
  assert.equal(visible[0].ts, beforeMidnight + 2 * 60 * 1_000);
});

test('refreshed stable activity snapshots persist corrected attribution', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const ledger = join(scratch, 'activity');
  const ts = Date.now() - 1_000;
  const initial = {
    id: 'stable-pr-opened-13',
    kind: 'pr-opened',
    ts,
    source: 'github-reconcile',
    repository: 'owner/repo',
    taskRef: null,
    entity: { type: 'pull-request', repository: 'owner/repo', number: 13 },
    evidence: { state: 'OPEN', draft: false, relationship: 'unknown', verifiedAt: ts },
  };
  const refreshed = {
    ...initial,
    taskRef: { provider: 'github', key: 'owner/repo#42' },
    evidence: { ...initial.evidence, relationship: 'task-work', verifiedAt: ts + 500 },
  };
  const source = [
    'const state = require(process.argv[1]);',
    'const initial = JSON.parse(process.argv[2]);',
    'const refreshed = JSON.parse(process.argv[3]);',
    'const writes = [state.appendGlobalActivity(initial), state.appendGlobalActivity(initial), state.appendGlobalActivity(refreshed)];',
    'const visible = state.readActivityEvents({ sinceTs: initial.ts - 1, beforeTs: initial.ts + 1_000 });',
    'process.stdout.write(JSON.stringify({ writes, visible }));',
  ].join('\n');
  const result = parseJsonOutput(mustRun(process.execPath, [
    '-e', source, STORE_MODULE, JSON.stringify(initial), JSON.stringify(refreshed),
  ], { env: { DALE_ACTIVITY_DIR: ledger } }));

  assert.deepEqual(result.writes.map(({ appended }) => appended), [true, false, true]);
  assert.equal(readActivityLog(ledger).trim().split('\n').length, 2);
  assert.equal(result.visible.length, 1);
  assert.deepEqual(result.visible[0].taskRef, { provider: 'github', key: 'owner/repo#42' });
  assert.equal(result.visible[0].evidence.relationship, 'task-work');
  assert.equal(result.visible[0].evidence.verifiedAt, ts + 500);
});

test('primary-checkout guard denies a blocked Add File below a nonexistent directory', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  write(join(repo, '.dale.json'), JSON.stringify({
    primaryCheckoutGuard: { block: ['.js'], warnOthers: true },
  }));

  const target = join(repo, 'new', 'nested', 'blocked.js');
  const result = run(process.execPath, [GUARD], {
    cwd: repo,
    input: JSON.stringify({
      session_id: 'guard-test',
      cwd: repo,
      tool_input: { file_path: target },
    }),
    env: {
      DALE_GLOBAL_CONFIG: join(scratch, 'global-config.json'),
      DALE_PAUSED_SESSIONS: join(scratch, 'paused.json'),
      DALE_WRITE_WARNS: join(scratch, 'warns.json'),
    },
  });

  assert.equal(result.status, 0, result.stderr);
  const output = parseJsonOutput(result);
  assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(output.hookSpecificOutput.permissionDecisionReason, /blocked\.js/);
});

test('primary-checkout guard does not require Git 2.31 path-format support', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  write(join(repo, '.dale.json'), JSON.stringify({
    primaryCheckoutGuard: { block: ['.js'] },
  }));
  const realGit = mustRun('/usr/bin/env', ['which', 'git']).stdout.trim();
  const bin = join(scratch, 'bin');
  mkdirSync(bin);
  writeExecutable(bin, 'git', [
    'for arg in "$@"; do',
    '  if [ "$arg" = "--path-format=absolute" ]; then exit 97; fi',
    'done',
    'exec "$DALE_TEST_GIT" "$@"',
  ].join('\n'));

  const result = run(process.execPath, [GUARD], {
    cwd: repo,
    input: JSON.stringify({
      session_id: 'old-git-guard',
      cwd: repo,
      tool_input: { file_path: join(repo, 'blocked.js') },
    }),
    env: {
      ...hookEnv(scratch),
      PATH: `${bin}:${process.env.PATH}`,
      DALE_TEST_GIT: realGit,
    },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(parseJsonOutput(result).hookSpecificOutput.permissionDecision, 'deny');
});

test('primary-checkout warnings debounce independently across repositories', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const alpha = initRepo(scratch, 'alpha');
  const beta = initRepo(scratch, 'beta');
  const config = JSON.stringify({
    primaryCheckoutGuard: { warnOthers: true, warnReeditCount: 100, warnRewarnMinutes: 60 },
  });
  write(join(alpha, '.dale.json'), config);
  write(join(beta, '.dale.json'), config);
  const env = hookEnv(scratch);
  const session = { session_id: 'cross-repo-guard', cwd: alpha };

  const first = run(process.execPath, [GUARD], {
    cwd: alpha,
    input: JSON.stringify({
      ...session,
      tool_input: { file_path: join(alpha, 'alpha-first.txt') },
    }),
    env,
  });
  assert.match(parseJsonOutput(first).systemMessage, /alpha-first\.txt/);

  const second = run(process.execPath, [GUARD], {
    cwd: alpha,
    input: JSON.stringify({
      ...session,
      tool_input: {
        edits: [
          { file_path: join(alpha, 'alpha-second.txt') },
          { file_path: join(beta, 'beta-first.txt') },
        ],
      },
    }),
    env,
  });
  const warning = parseJsonOutput(second).systemMessage;
  assert.match(warning, new RegExp(beta.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(warning, /beta-first\.txt/);
  assert.doesNotMatch(warning, /alpha-second\.txt/);
});

test('worktree readers resolve the same per-worktree state as mark-checked', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const worktree = join(scratch, 'linked-worktree');
  mustRun('git', ['worktree', 'add', '-qb', 'feat/cu-abc1234-state', worktree], { cwd: repo });

  mustRun(process.execPath, [MARK_CHECKED, '--provider', 'clickup', '--task', 'abc1234', '--status', 'in progress', '--state', 'open', '--due', 'null'], { cwd: worktree });
  const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: worktree }).stdout.trim();

  const context = parseJsonOutput(mustRun(process.execPath, [WORK_CONTEXT], {
    cwd: worktree,
    env: { PATH: '/usr/bin:/bin' },
  }));
  assert.equal(context.stateDir, join(gitDir, 'dale'));
  assert.deepEqual(context.state.resolvedTaskRef, { provider: 'clickup', key: 'abc1234' });

  const activityLog = join(scratch, 'activity');
  mustRun(process.execPath, [TRACK_EDIT, '--tool=qa'], {
    cwd: worktree,
    input: JSON.stringify({ session_id: 'worktree-test', cwd: worktree, tool_input: { file_path: join(worktree, 'README.md') } }),
    env: {
      DALE_ACTIVITY_DIR: activityLog,
      DALE_PAUSED_SESSIONS: join(scratch, 'paused.json'),
    },
  });
  const summary = parseJsonOutput(mustRun(process.execPath, [ACTIVITY_SUMMARY], {
    env: { DALE_ACTIVITY_DIR: activityLog },
  }));
  const entry = summary.repos.find((item) => item.repo === context.repoRoot);
  assert.ok(entry, 'worktree activity should be present');
  assert.deepEqual(entry.resolvedTaskRef, { provider: 'clickup', key: 'abc1234' });
  const activity = readActivityLog(activityLog).trim().split('\n').map(JSON.parse);
  assert.deepEqual(activity[0].taskRef, { provider: 'clickup', key: 'abc1234' });
});

test('primary-checkout guard still allows the same blocked extension in a linked worktree', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  write(join(repo, '.dale.json'), JSON.stringify({ primaryCheckoutGuard: { block: ['.js'] } }));
  const worktree = join(scratch, 'linked-worktree');
  mustRun('git', ['worktree', 'add', '-qb', 'feat/abc1234-guard', worktree], { cwd: repo });
  mkdirSync(join(worktree, 'existing'));

  const result = run(process.execPath, [GUARD], {
    cwd: worktree,
    input: JSON.stringify({ session_id: 'guard-worktree', cwd: worktree, tool_input: { file_path: join(worktree, 'existing', 'allowed.js') } }),
    env: {
      DALE_GLOBAL_CONFIG: join(scratch, 'global-config.json'),
      DALE_PAUSED_SESSIONS: join(scratch, 'paused.json'),
      DALE_WRITE_WARNS: join(scratch, 'warns.json'),
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
});

test('guard normalizes extensions and blocks apply_patch move destinations', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  write(join(repo, '.dale.json'), JSON.stringify({ primaryCheckoutGuard: { block: ['JS'] } }));

  const result = run(process.execPath, [GUARD], {
    cwd: repo,
    input: JSON.stringify({
      session_id: 'move-guard',
      cwd: repo,
      tool_input: { command: '*** Begin Patch\n*** Update File: README.md\n*** Move to: src/renamed.js\n*** End Patch' },
    }),
    env: hookEnv(scratch),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(parseJsonOutput(result).hookSpecificOutput.permissionDecision, 'deny');
  assert.match(result.stdout, /renamed\.js/);
});

test('Cursor Write payload is denied before a blocked primary-checkout edit', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  write(join(repo, '.dale.json'), JSON.stringify({ primaryCheckoutGuard: { block: ['.js'] } }));

  const result = run(process.execPath, [GUARD, '--host=cursor'], {
    cwd: repo,
    input: JSON.stringify({
      conversation_id: 'cursor-guard',
      workspace_roots: [repo],
      tool_name: 'Write',
      tool_input: { file_path: join(repo, 'cursor-blocked.js') },
    }),
    env: hookEnv(scratch),
  });
  assert.equal(parseJsonOutput(result).permission, 'deny');
});

test('tracker records new nested files and newline-containing paths exactly', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const target = join(repo, 'not-created-yet', 'line\nbreak.js');
  mustRun(process.execPath, [TRACK_EDIT, '--tool=codex'], {
    cwd: repo,
    input: JSON.stringify({ session_id: 'nested-track', cwd: repo, tool_input: { file_path: target } }),
    env: hookEnv(scratch),
  });
  const movedTarget = join(repo, 'also-new', 'moved.js');
  mustRun(process.execPath, [TRACK_EDIT, '--tool=codex'], {
    cwd: repo,
    input: JSON.stringify({
      session_id: 'nested-track',
      cwd: repo,
      tool_input: { command: `*** Begin Patch\n*** Update File: README.md\n*** Move to: ${movedTarget}\n*** End Patch` },
    }),
    env: hookEnv(scratch),
  });

  const context = parseJsonOutput(mustRun(process.execPath, [WORK_CONTEXT], {
    cwd: repo,
    env: { ...hookEnv(scratch), PATH: '/usr/bin:/bin' },
  }));
  assert.deepEqual(context.state.dirtyFiles, [target, join(repo, 'README.md'), movedTarget]);
  const activity = readActivityLog(join(scratch, 'activity')).trim().split('\n').map(JSON.parse);
  assert.equal(activity[0].evidence.path, target);
  assert.ok(activity.some((entry) => entry.evidence.path === movedTarget));
});

test('work-context reports dirty-log entries only for the checked-out branch', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const env = hookEnv(scratch);
  mustRun('git', ['switch', '-qc', 'feat/branch-a'], { cwd: repo });
  const branchAFile = join(repo, 'branch-a-only.txt');
  mustRun(process.execPath, [TRACK_EDIT, '--tool=codex'], {
    cwd: repo,
    input: JSON.stringify({ session_id: 'branch-dirty', cwd: repo, tool_input: { file_path: branchAFile } }),
    env,
  });
  mustRun('git', ['switch', '-qc', 'feat/branch-b'], { cwd: repo });

  const context = parseJsonOutput(mustRun(process.execPath, [WORK_CONTEXT], {
    cwd: repo,
    env: { ...env, PATH: '/usr/bin:/bin' },
  }));
  assert.equal(context.branch, 'feat/branch-b');
  assert.deepEqual(context.state.dirtyFiles, []);
});

test('work-context parses quoted and arrow-containing rename paths from porcelain -z', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const oldPath = join(repo, 'old -> "quoted".txt');
  const newPath = join(repo, 'new -> "quoted".txt');
  write(oldPath, 'content\n');
  mustRun('git', ['add', '.'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'add special file'], { cwd: repo });
  renameSync(oldPath, newPath);
  mustRun('git', ['add', '-A'], { cwd: repo });

  const context = parseJsonOutput(mustRun(process.execPath, [WORK_CONTEXT], {
    cwd: repo,
    env: { ...hookEnv(scratch), PATH: '/usr/bin:/bin' },
  }));
  assert.deepEqual(context.changedFiles.staged, ['new -> "quoted".txt']);
});

test('work-context expands nested untracked directories into individual paths', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const env = hookEnv(scratch);
  const input = JSON.stringify({ session_id: 'nested-untracked', cwd: repo, model: 'gpt-test' });

  // Establish the Stop-hook baseline before creating work.
  mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env });
  for (let i = 0; i < 6; i++) write(join(repo, 'newdir', `file-${i}.txt`), `${i}\n`);

  const context = parseJsonOutput(mustRun(process.execPath, [WORK_CONTEXT], {
    cwd: repo,
    env: { ...env, PATH: '/usr/bin:/bin' },
  }));
  assert.equal(context.changedFiles.untracked.length, 6);
  assert.ok(context.changedFiles.untracked.every((file) => file.startsWith('newdir/file-')));

  const nudge = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env }));
  assert.equal(nudge.decision, 'block');
  assert.match(nudge.reason, /6 uncommitted files/);
});

test('work-context uses bounded, read-only Git inspection options', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const bin = join(scratch, 'bin');
  const log = join(scratch, 'git-invocations.log');
  mkdirSync(bin);
  writeExecutable(bin, 'git', `printf '%s|%s|%s\\n' "\${GIT_OPTIONAL_LOCKS:-}" "\${GIT_DIR:-}" "$*" >> "$GIT_INVOCATIONS_LOG"
exec /usr/bin/git "$@"`);

  const decoy = join(scratch, 'decoy');
  mkdirSync(decoy);
  const context = parseJsonOutput(mustRun(process.execPath, [WORK_CONTEXT], {
    cwd: repo,
    env: {
      ...hookEnv(scratch),
      PATH: `${bin}:/usr/bin:/bin`,
      GIT_INVOCATIONS_LOG: log,
      // An ambient repository-local GIT_* must never reach a probe: git
      // honors GIT_DIR over cwd, so leaving it in place pointed the whole
      // context document at another repository (#79 P1-5).
      GIT_DIR: join(decoy, '.git'),
    },
  }));
  assert.equal(context.repoRoot, realpathSync(repo));
  const calls = readFileSync(log, 'utf8').trim().split('\n');
  const prefix = String.raw`^0\|\|-c core\.fsmonitor=false -c log\.showSignature=false `;
  const status = calls.find((call) => call.includes(' status --porcelain=v1 -z --untracked-files=all'));
  assert.match(status, new RegExp(`${prefix}status `));
  const logCall = calls.find((call) => call.includes(' log -10 --no-show-signature --format='));
  assert.match(logCall, new RegExp(`${prefix}log `));
  for (const call of calls) assert.match(call, new RegExp(prefix), `unsanitized git probe: ${call}`);
});

test('work-context reads the requested historical branch, not the current checkout', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const originalBranch = mustRun('git', ['branch', '--show-current'], { cwd: repo }).stdout.trim();

  mustRun('git', ['switch', '-qc', 'feat/abc1234-historical'], { cwd: repo });
  write(join(repo, 'historical.txt'), 'historical branch\n');
  mustRun('git', ['add', 'historical.txt'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'abc1234 historical work'], { cwd: repo });
  mustRun('git', ['switch', '-q', originalBranch], { cwd: repo });
  mustRun('git', ['switch', '-qc', 'feat/def5678-current'], { cwd: repo });
  write(join(repo, 'current.txt'), 'current branch\n');
  mustRun('git', ['add', 'current.txt'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'def5678 current work'], { cwd: repo });
  write(join(repo, 'current-untracked.txt'), 'must not leak\n');

  const context = parseJsonOutput(mustRun(process.execPath, [
    WORK_CONTEXT, '--branch', 'feat/abc1234-historical',
  ], { cwd: repo, env: { ...hookEnv(scratch), PATH: '/usr/bin:/bin' } }));
  assert.equal(context.branch, 'feat/abc1234-historical');
  assert.equal(context.checkedOutBranch, 'feat/def5678-current');
  assert.equal(context.workingTreeAvailable, false);
  assert.deepEqual(context.changedFiles, { staged: [], unstaged: [], untracked: [] });
  assert.ok(context.recentCommits.some((commit) => commit.subject === 'abc1234 historical work'));
  assert.equal(context.recentCommits.some((commit) => commit.subject === 'def5678 current work'), false);
  assert.deepEqual(context.taskRefCandidates[0], { provider: 'clickup', key: 'abc1234', source: 'short-id' });
});

test('work-context terminates gh option parsing before a hyphen-prefixed branch', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['update-ref', 'refs/heads/-review', 'HEAD'], { cwd: repo });
  const bin = join(scratch, 'bin');
  const argsLog = join(scratch, 'gh-args.txt');
  mkdirSync(bin);
  writeExecutable(bin, 'gh', `
: > "$GH_ARGS_LOG"
for arg in "$@"; do printf '%s\\n' "$arg" >> "$GH_ARGS_LOG"; done
exit 1`);

  const context = parseJsonOutput(mustRun(process.execPath, [WORK_CONTEXT, '--branch', '-review'], {
    cwd: repo,
    env: { ...hookEnv(scratch), PATH: `${bin}:/usr/bin:/bin`, GH_ARGS_LOG: argsLog },
  }));
  assert.equal(context.branch, '-review');
  assert.deepEqual(readFileSync(argsLog, 'utf8').trim().split('\n'), [
    'pr',
    'view',
    '--json',
    'number,title,url,state,isDraft,statusCheckRollup',
    '--',
    '-review',
  ]);
});

test('work-context normalizes custom-ID ClickUp URLs and surfaces stale baselines', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo }).stdout.trim();
  const branch = mustRun('git', ['branch', '--show-current'], { cwd: repo }).stdout.trim();
  write(join(gitDir, 'dale', 'state.json'), JSON.stringify({
    lastKnownBranch: branch,
    lastSyncCommit: 'definitely-not-a-commit',
  }));

  const context = parseJsonOutput(mustRun(process.execPath, [
    WORK_CONTEXT, '--task', 'https://app.clickup.com/t/TEAM_X-42',
  ], { cwd: repo, env: { ...hookEnv(scratch), PATH: '/usr/bin:/bin' } }));
  assert.deepEqual(context.taskRefCandidates, [{ provider: 'clickup', key: 'TEAM_X-42', source: 'arg' }]);
  assert.equal(context.diffBase, null);
  assert.match(context.contextWarnings.join('\n'), /unavailable diff base: definitely-not-a-commit/);
  assert.ok(context.recentCommits.length > 0, 'an invalid base must fall back to recent history');
});

test('work-context recognizes a canonical Markdown task reference without configured provider', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const ref = 'TODO.md#0123456789abcdef0123456789abcdef';
  const context = parseJsonOutput(mustRun(process.execPath, [WORK_CONTEXT, '--task', ref], {
    cwd: repo,
    env: { ...hookEnv(scratch), PATH: '/usr/bin:/bin' },
  }));
  assert.deepEqual(context.taskRefCandidates, [{ provider: 'markdown', key: ref, source: 'arg' }]);
});

test('work-context honors the configured provider when broad IDs overlap', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['switch', '-qc', 'feat/gh-42-abc1234'], { cwd: repo });
  write(join(repo, '.dale.json'), JSON.stringify({ tracker: { provider: 'github' } }));
  const context = parseJsonOutput(mustRun(process.execPath, [WORK_CONTEXT], {
    cwd: repo,
    env: { ...hookEnv(scratch), PATH: '/usr/bin:/bin' },
  }));
  assert.deepEqual(context.taskRefCandidates, [{ provider: 'github', key: '#42', source: 'github-branch' }]);
});

test('activity summary retains exact per-date details for spanning branches', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const activityLog = join(scratch, 'activity');
  const today = new Date();
  today.setHours(12, 0, 0, 0);
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  const entries = [
    { ts: yesterday.getTime(), repo, branch: 'feat/abc1234-days', kind: 'file-edit', evidence: { path: join(repo, 'yesterday.txt') }, tool: 'codex' },
    { ts: today.getTime(), repo, branch: 'feat/abc1234-days', kind: 'file-edit', evidence: { path: join(repo, 'today.txt') }, tool: 'claude-code' },
  ];
  appendActivityLog(activityLog, `${entries.map(JSON.stringify).join('\n')}\n`);

  const summary = parseJsonOutput(mustRun(process.execPath, [ACTIVITY_SUMMARY], {
    env: { DALE_ACTIVITY_DIR: activityLog },
  }));
  assert.equal(summary.repos.length, 1);
  assert.equal(summary.repos[0].dayBucket, 'yesterday+today');
  assert.equal(summary.repos[0].activityByDate.length, 2);
  assert.deepEqual(summary.repos[0].activityByDate.map((day) => day.fileCount), [1, 1]);
  assert.deepEqual(summary.repos[0].activityByDate.map((day) => day.tools[0]), ['codex', 'claude-code']);
});

test('rolling activity windows do not label older dates as yesterday', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const activityLog = join(scratch, 'activity');
  const older = new Date();
  older.setHours(12, 0, 0, 0);
  older.setDate(older.getDate() - 2);
  appendActivityLog(activityLog, `${JSON.stringify({
    ts: older.getTime(), repo, branch: 'feat/older-window', kind: 'file-edit', evidence: { path: join(repo, 'older.txt') }, tool: 'codex',
  })}\n`);

  const summary = parseJsonOutput(mustRun(process.execPath, [ACTIVITY_SUMMARY, '--since', '72'], {
    env: { DALE_ACTIVITY_DIR: activityLog },
  }));
  assert.equal(summary.windowMode, 'hours');
  assert.equal(summary.repos[0].dayBucket, 'rolling-window');
  const olderDate = `${older.getFullYear()}-${String(older.getMonth() + 1).padStart(2, '0')}-${String(older.getDate()).padStart(2, '0')}`;
  assert.deepEqual(summary.repos[0].activityByDate.map((day) => day.date), [
    olderDate,
  ]);
});

test('work-context bounds its optional GitHub PR probe', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const bin = join(scratch, 'bin');
  mkdirSync(bin);
  writeExecutable(bin, 'gh', 'while :; do :; done');
  const started = Date.now();

  const context = parseJsonOutput(mustRun(process.execPath, [WORK_CONTEXT], {
    cwd: repo,
    env: {
      ...hookEnv(scratch),
      PATH: `${bin}:/usr/bin:/bin`,
      DALE_REMOTE_TIMEOUT_MS: '50',
    },
  }));
  assert.equal(context.prHint, null);
  assert.equal(context.prHintError.code, 'TRANSPORT_TIMEOUT');
  assert.equal(context.prHintError.transport, 'gh');
  assert.equal(context.prHintError.timeoutMs, 50);
  assert.match(context.contextWarnings.join('\n'), /gh timed out after 50ms/);
  assert.ok(Date.now() - started < 2_000, 'PR probe timeout must bound the stalled process');
});

test('work-context distinguishes a missing PR from a failed PR transport', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const bin = join(scratch, 'bin');
  mkdirSync(bin);
  const env = { ...hookEnv(scratch), PATH: `${bin}:/usr/bin:/bin` };

  writeExecutable(bin, 'gh', 'echo "no pull requests found for branch" >&2\nexit 1');
  let context = parseJsonOutput(mustRun(process.execPath, [WORK_CONTEXT], { cwd: repo, env }));
  assert.equal(context.prHint, null);
  assert.equal(context.prHintError, null);

  writeExecutable(bin, 'gh', 'echo "GitHub authentication expired" >&2\nexit 4');
  context = parseJsonOutput(mustRun(process.execPath, [WORK_CONTEXT], { cwd: repo, env }));
  assert.equal(context.prHint, null);
  assert.equal(context.prHintError.code, 'TRANSPORT_ERROR');
  assert.equal(context.prHintError.transport, 'gh');
  assert.equal(context.prHintError.exitCode, 4);
  assert.match(context.contextWarnings.join('\n'), /evidence is partial.*authentication expired/i);
});

test('work-context normalizes and safely deduplicates GitHub rollup variants', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const bin = join(scratch, 'bin');
  mkdirSync(bin);
  const env = { ...hookEnv(scratch), PATH: `${bin}:/usr/bin:/bin` };

  writeExecutable(bin, 'gh', `printf '%s\\n' '${JSON.stringify({
    number: 1,
    title: 'PR',
    url: 'https://example.test/pr/1',
    state: 'OPEN',
    isDraft: false,
    statusCheckRollup: [{ __typename: 'StatusContext', context: 'ci/external', state: 'SUCCESS', startedAt: '2026-08-04T10:00:00Z' }],
  })}'`);
  let context = parseJsonOutput(mustRun(process.execPath, [WORK_CONTEXT], { cwd: repo, env }));
  assert.equal(context.prHint.ciStatus, 'passing');

  writeExecutable(bin, 'gh', `printf '%s\\n' '${JSON.stringify({
    number: 1,
    title: 'PR',
    url: 'https://example.test/pr/1',
    state: 'OPEN',
    isDraft: false,
    statusCheckRollup: [
      { __typename: 'CheckRun', workflowName: 'security', name: 'build', status: 'COMPLETED', conclusion: 'ACTION_REQUIRED', startedAt: '2026-08-04T10:00:00Z' },
      { __typename: 'CheckRun', workflowName: 'tests', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-08-04T11:00:00Z' },
    ],
  })}'`);
  context = parseJsonOutput(mustRun(process.execPath, [WORK_CONTEXT], { cwd: repo, env }));
  assert.equal(context.prHint.ciStatus, 'failing');

  writeExecutable(bin, 'gh', `printf '%s\\n' '${JSON.stringify({
    number: 1,
    title: 'PR',
    url: 'https://example.test/pr/1',
    state: 'OPEN',
    isDraft: false,
    statusCheckRollup: [
      { __typename: 'CheckRun', workflowName: 'tests', name: 'build', status: 'COMPLETED', conclusion: 'FAILURE', startedAt: '2026-08-04T10:00:00Z', detailsUrl: 'https://github.com/acme/repo/actions/runs/100/job/1' },
      { __typename: 'CheckRun', workflowName: 'tests', name: 'build', status: 'QUEUED', conclusion: null, startedAt: null, detailsUrl: 'https://github.com/acme/repo/actions/runs/101/job/2' },
    ],
  })}'`);
  context = parseJsonOutput(mustRun(process.execPath, [WORK_CONTEXT], { cwd: repo, env }));
  // #79 P1-2: run 101 is a second RUN, not a rerun of 100 — a GitHub Actions
  // rerun reuses its run ID and bumps run_attempt. A queued newer run must not
  // hide a completed failure sitting on the same head commit, so this reports
  // failing rather than pending.
  assert.equal(context.prHint.ciStatus, 'failing');

  writeExecutable(bin, 'gh', `printf '%s\\n' '${JSON.stringify({
    number: 1,
    title: 'PR',
    url: 'https://example.test/pr/1',
    state: 'OPEN',
    isDraft: false,
    statusCheckRollup: [
      { __typename: 'CheckRun', workflowName: 'tests', name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE', startedAt: '2026-08-04T10:00:00Z' },
      { __typename: 'CheckRun', workflowName: 'tests', name: 'lint', status: 'QUEUED', conclusion: null, startedAt: null },
    ],
  })}'`);
  context = parseJsonOutput(mustRun(process.execPath, [WORK_CONTEXT], { cwd: repo, env }));
  assert.equal(context.prHint.ciStatus, 'pending');

  writeExecutable(bin, 'gh', `printf '%s\\n' '${JSON.stringify({
    number: 1,
    title: 'PR',
    url: 'https://example.test/pr/1',
    state: 'OPEN',
    isDraft: false,
    statusCheckRollup: [
      { __typename: 'CheckRun', workflowName: '', name: 'build', status: 'COMPLETED', conclusion: 'FAILURE', startedAt: '2026-08-04T10:00:00Z' },
      { __typename: 'CheckRun', workflowName: '', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-08-04T11:00:00Z' },
    ],
  })}'`);
  context = parseJsonOutput(mustRun(process.execPath, [WORK_CONTEXT], { cwd: repo, env }));
  assert.equal(context.prHint.ciStatus, 'failing');

  writeExecutable(bin, 'gh', `printf '%s\\n' '${JSON.stringify({
    number: 1,
    title: 'PR',
    url: 'https://example.test/pr/1',
    state: 'OPEN',
    isDraft: false,
    statusCheckRollup: [
      { __typename: 'CheckRun', workflowName: 'tests', name: 'test', status: 'IN_PROGRESS', conclusion: null },
      { __typename: 'CheckRun', workflowName: 'security', name: 'scan', status: 'COMPLETED', conclusion: 'FAILURE' },
    ],
  })}'`);
  context = parseJsonOutput(mustRun(process.execPath, [WORK_CONTEXT], { cwd: repo, env }));
  assert.equal(context.prHint.ciStatus, 'failing', 'a live failure must outrank an unrelated pending check');

  writeExecutable(bin, 'gh', `printf '%s\\n' '${JSON.stringify({
    number: 1,
    title: 'PR',
    url: 'https://example.test/pr/1',
    state: 'OPEN',
    isDraft: false,
    statusCheckRollup: [
      { __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE', startedAt: '2026-08-04T11:00:00Z', detailsUrl: 'https://github.com/acme/repo/actions/runs/101/job/21' },
      { __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-08-04T11:01:00Z', detailsUrl: 'https://github.com/acme/repo/actions/runs/101/job/22' },
    ],
  })}'`);
  context = parseJsonOutput(mustRun(process.execPath, [WORK_CONTEXT], { cwd: repo, env }));
  assert.equal(context.prHint.ciStatus, 'failing', 'same-named jobs in one run must remain distinct');

  const repeatedAttempt = JSON.stringify({
    number: 1,
    title: 'PR',
    url: 'https://example.test/pr/1',
    state: 'OPEN',
    isDraft: false,
    statusCheckRollup: [
      { __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE', startedAt: '2026-08-04T11:00:00Z', detailsUrl: 'https://github.com/acme/repo/actions/runs/101/job/21' },
      { __typename: 'CheckRun', workflowName: 'CI', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-08-04T12:00:00Z', detailsUrl: 'https://github.com/acme/repo/actions/runs/101/job/31' },
    ],
  });
  writeExecutable(bin, 'gh', `if [ "$1" = "api" ]; then
  printf '%s\t%s\n' 21 1 31 2
else
  printf '%s\n' '${repeatedAttempt}'
fi`);
  context = parseJsonOutput(mustRun(process.execPath, [WORK_CONTEXT], { cwd: repo, env }));
  assert.equal(context.prHint.ciStatus, 'passing', 'only jobs from the latest workflow attempt count');
});

test('a JSON null global config falls back to defaults instead of disabling tracking', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const env = hookEnv(scratch);
  write(env.DALE_GLOBAL_CONFIG, 'null\n');

  mustRun(process.execPath, [TRACK_EDIT, '--tool=codex'], {
    cwd: repo,
    input: JSON.stringify({ session_id: 'null-config', cwd: repo, tool_input: { file_path: join(repo, 'README.md') } }),
    env,
  });
  assert.equal(existsSync(env.DALE_ACTIVITY_DIR), true);
  assert.equal(readActivityLog(env.DALE_ACTIVITY_DIR).trim().length > 0, true);
});

test('enabled:false bypasses every repository-scoped DALE lifecycle hook', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  write(join(repo, '.dale.json'), JSON.stringify({ enabled: false, primaryCheckoutGuard: { block: ['.js'] } }));
  const env = hookEnv(scratch);
  const identity = { session_id: 'disabled-lifecycle', cwd: repo, model: 'gpt-test' };
  const target = join(repo, 'blocked.js');

  const guard = mustRun(process.execPath, [GUARD], {
    cwd: repo,
    input: JSON.stringify({ ...identity, tool_input: { file_path: target } }),
    env,
  });
  assert.equal(guard.stdout, '');

  mustRun(process.execPath, [TRACK_EDIT, '--tool=codex'], {
    cwd: repo,
    input: JSON.stringify({ ...identity, tool_input: { file_path: target } }),
    env,
  });
  assert.equal(existsSync(env.DALE_ACTIVITY_DIR), false);

  const stop = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], {
    cwd: repo, input: JSON.stringify(identity), env,
  }));
  assert.deepEqual(stop, { continue: true });

  const pause = mustRun(process.execPath, [DETECT_PAUSE], {
    cwd: repo,
    input: JSON.stringify({ ...identity, prompt: 'pause dale' }),
    env,
  });
  assert.equal(pause.stdout, '');
  assert.equal(existsSync(env.DALE_PAUSED_SESSIONS), false);
});

test('pause detector ignores negations and quoted discussion but accepts command-shaped prompts', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const env = hookEnv(scratch);
  const invoke = (prompt) => run(process.execPath, [DETECT_PAUSE], {
    input: JSON.stringify({ session_id: 'pause-intent', prompt }),
    env,
  });

  assert.equal(invoke('Please do not pause dale.').stdout, '');
  assert.equal(invoke('Why does "pause dale" change state?').stdout, '');
  assert.equal(invoke('pause task work helper').stdout, '');
  assert.equal(existsSync(env.DALE_PAUSED_SESSIONS), false);

  assert.match(invoke('Could you pause dale for this session?').stdout, /paused for this session/);
  assert.ok(JSON.parse(readFileSync(env.DALE_PAUSED_SESSIONS, 'utf8'))['pause-intent']);
  const bypassedWhilePaused = mustRun(process.execPath, [DENY_DESTRUCTIVE, '--host=codex'], {
    input: JSON.stringify({
      session_id: 'pause-intent',
      model: 'gpt-test',
      tool_input: { command: 'cup delete abc1234 --confirm' },
    }),
    env,
  });
  assert.equal(bypassedWhilePaused.stdout, '');
  assert.match(invoke('resume dale').stdout, /resumed for this session/);
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(env.DALE_PAUSED_SESSIONS, 'utf8')), 'pause-intent'), false);
});

test('pause detector repairs a valid-JSON ledger with the wrong shape', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const env = hookEnv(scratch);
  write(env.DALE_PAUSED_SESSIONS, 'null\n');

  const paused = mustRun(process.execPath, [DETECT_PAUSE], {
    input: JSON.stringify({ session_id: 'repair-pause', prompt: 'pause dale' }),
    env,
  });
  assert.match(paused.stdout, /paused for this session/);
  const repaired = JSON.parse(readFileSync(env.DALE_PAUSED_SESSIONS, 'utf8'));
  assert.equal(Array.isArray(repaired), false);
  assert.equal(typeof repaired['repair-pause'], 'number');
});

test('pause lifecycle keeps numeric compatibility and immutable repeated boundaries', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const env = hookEnv(scratch);
  const source = [
    'const fs = require("node:fs");',
    'const state = require(process.argv[1]);',
    'const first = state.setSessionPaused("epoch-session", true, { now: 1_250 });',
    'const repeated = state.setSessionPaused("epoch-session", true, { now: 2_250 });',
    'const active = JSON.parse(fs.readFileSync(process.env.DALE_PAUSED_SESSIONS, "utf8"));',
    'const resumed = state.setSessionPaused("epoch-session", false, { now: 2_750 });',
    'const lifecycle = state.readSessionPauseLifecycle("epoch-session", 3_000);',
    'const invalid = state.setSessionPaused(" padded ", true, { now: 4_000 });',
    'process.stdout.write(JSON.stringify({ first, repeated, active, resumed, lifecycle, invalid }));',
  ].join('\n');
  const seen = parseJsonOutput(mustRun(process.execPath, ['-e', source, STATE_MODULE], { env }));

  assert.deepEqual({ changed: seen.first.changed, pausedAt: seen.first.pausedAt }, { changed: true, pausedAt: 1_250 });
  assert.deepEqual({ changed: seen.repeated.changed, pausedAt: seen.repeated.pausedAt }, { changed: false, pausedAt: 1_250 });
  assert.equal(seen.active['epoch-session'], 1_250, 'legacy readers retain the top-level numeric active marker');
  assert.equal(seen.resumed.resumedAt, 3_000);
  assert.equal(seen.resumed.eligibleFromSecond, 3);
  assert.equal(seen.lifecycle.epochs.length, 1);
  assert.deepEqual(seen.lifecycle.epochs[0], {
    token: seen.lifecycle.epochs[0].token,
    pausedAt: 1_250,
    resumedAt: 3_000,
    eligibleFromSecond: 3,
    revision: 2,
  });
  assert.deepEqual(seen.invalid, { ok: false, changed: false });
  assert.equal(Object.hasOwn(seen.active, ' padded '), false);
});

test('an unresumed pause expires into the same conservative epoch boundary', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const env = hookEnv(scratch);
  const pauseExpiry = 24 * 60 * 60 * 1_000;
  const source = [
    'const state = require(process.argv[1]);',
    'state.setSessionPaused("expiry-session", true, { now: 1_250 });',
    `process.stdout.write(JSON.stringify(state.readSessionPauseLifecycle("expiry-session", ${1_250 + pauseExpiry})));`,
  ].join('\n');
  const lifecycle = parseJsonOutput(mustRun(process.execPath, ['-e', source, STATE_MODULE], { env }));
  assert.equal(lifecycle.active, null);
  assert.deepEqual({
    pausedAt: lifecycle.epochs[0].pausedAt,
    resumedAt: lifecycle.epochs[0].resumedAt,
    eligibleFromSecond: lifecycle.epochs[0].eligibleFromSecond,
  }, {
    pausedAt: 1_250,
    resumedAt: 1_250 + pauseExpiry,
    eligibleFromSecond: Math.ceil((1_250 + pauseExpiry) / 1_000),
  });
});

test('same-second resume then pause clamps monotonically and repairPauseLifecycle fixes active-marker mismatches', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const env = hookEnv(scratch);
  const source = [
    'const fs = require("node:fs");',
    'const state = require(process.argv[1]);',
    'state.setSessionPaused("other-session", true, { now: 1_000 });',
    'state.setSessionPaused("rapid-session", true, { now: 1_250 });',
    'const resumed = state.setSessionPaused("rapid-session", false, { now: 2_750 });',
    // Re-pause inside the same second (before resumed.resumedAt === 3_000) and
    // resume again before 3_000; neither may invalidate pause metadata.
    'const repaused = state.setSessionPaused("rapid-session", true, { now: 2_800 });',
    'const afterRepause = state.readSessionPauseLifecycle("rapid-session", 3_100);',
    'const otherAfterRepause = state.readSessionPauseLifecycle("other-session", 3_100);',
    'const reresumed = state.setSessionPaused("rapid-session", false, { now: 2_900 });',
    'const afterReresume = state.readSessionPauseLifecycle("rapid-session", 3_100);',
    // Inject a top-level active-marker mismatch while keeping metadata valid,
    // then confirm repairPauseLifecycle actually repairs it instead of no-oping.
    'const raw = JSON.parse(fs.readFileSync(process.env.DALE_PAUSED_SESSIONS, "utf8"));',
    'raw["other-session"] = 9_999;',
    'fs.writeFileSync(process.env.DALE_PAUSED_SESSIONS, JSON.stringify(raw));',
    'const mismatched = state.readSessionPauseLifecycle("other-session", 10_000);',
    'const repaired = state.repairPauseLifecycle(10_000);',
    'const afterRepair = state.readSessionPauseLifecycle("other-session", 10_000);',
    'process.stdout.write(JSON.stringify({ resumed, repaused, afterRepause, otherAfterRepause, reresumed, afterReresume, mismatched, repaired, afterRepair }));',
  ].join('\n');
  const seen = parseJsonOutput(mustRun(process.execPath, ['-e', source, STATE_MODULE], { env }));

  assert.equal(seen.resumed.resumedAt, 3_000);
  assert.equal(seen.repaused.pausedAt, 3_000, 're-pause must clamp to prior epoch resumedAt');
  assert.equal(seen.afterRepause.status, 'known');
  assert.equal(seen.otherAfterRepause.status, 'known');
  assert.equal(seen.reresumed.resumedAt, 3_000);
  assert.equal(seen.afterReresume.status, 'known');
  assert.equal(seen.afterReresume.epochs.length, 2);
  assert.equal(seen.mismatched.status, 'unknown');
  assert.equal(seen.mismatched.reason, 'active-boundary-mismatch');
  assert.ok(seen.repaired?.generation);
  assert.equal(seen.afterRepair.status, 'known');
  assert.equal(seen.afterRepair.active.pausedAt, 9_999);
});

test('pause epochs exclude paused commits in every registered session repository', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repoA = initRepo(scratch, 'pause-a');
  const repoB = initRepo(scratch, 'pause-b');
  const env = hookEnv(scratch);
  const sessionId = 'pause-all-repositories';
  const identity = (cwd) => ({ session_id: sessionId, cwd, model: 'gpt-test' });
  const edit = (repo, name) => mustRun(process.execPath, [TRACK_EDIT, '--tool=codex'], {
    cwd: repo,
    input: JSON.stringify({ ...identity(repo), tool_input: { file_path: join(repo, name) } }),
    env,
  });
  const commit = (repo, name, contents) => {
    write(join(repo, name), contents);
    mustRun('git', ['add', name], { cwd: repo });
    mustRun('git', ['commit', '-qm', name], { cwd: repo });
    return mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  };

  // Associate both checkout roots before the pause. The durable registry,
  // rather than the activity reader's short lookback, is authoritative.
  edit(repoA, 'README.md');
  edit(repoB, 'README.md');
  enterNextGitSecond();
  const preA = commit(repoA, 'pre-a.txt', 'before pause in A\n');
  const preB = commit(repoB, 'pre-b.txt', 'before pause in B\n');
  enterNextGitSecond();

  const paused = mustRun(process.execPath, [DETECT_PAUSE, '--tool=codex'], {
    cwd: repoA, input: JSON.stringify({ ...identity(repoA), prompt: 'pause dale' }), env,
  });
  assert.match(paused.stdout, /paused for this session/);
  const pausedA = commit(repoA, 'paused-a.txt', 'paused A\n');
  const pausedB = commit(repoB, 'paused-b.txt', 'paused B\n');

  const resumed = mustRun(process.execPath, [DETECT_PAUSE, '--tool=codex'], {
    cwd: repoA, input: JSON.stringify({ ...identity(repoA), prompt: 'resume dale' }), env,
  });
  assert.match(resumed.stdout, /resumed for this session/);
  const postA = commit(repoA, 'post-a.txt', 'after resume in A\n');
  const postB = commit(repoB, 'post-b.txt', 'after resume in B\n');

  const stop = () => mustRun(process.execPath, [CHECK_PROGRESS, '--host=claude', '--tool=codex'], {
    cwd: repoA, input: JSON.stringify(identity(repoA)), env,
  });
  stop();
  const first = readActivityLog(env.DALE_ACTIVITY_DIR).trim().split('\n')
    .filter(Boolean).map(JSON.parse).filter((row) => row.kind === 'commit');
  const shas = new Set(first.map((row) => row.entity.sha));
  assert.deepEqual([...shas].sort(), [preA, preB, postA, postB].sort());
  assert.equal(shas.has(pausedA), false);
  assert.equal(shas.has(pausedB), false);

  stop();
  const second = readActivityLog(env.DALE_ACTIVITY_DIR).trim().split('\n')
    .filter(Boolean).map(JSON.parse).filter((row) => row.kind === 'commit');
  assert.equal(second.length, first.length, 'repeated Stop does not append duplicate commits');

  const lifecycle = JSON.parse(readFileSync(env.DALE_PAUSED_SESSIONS, 'utf8'));
  assert.equal(Object.hasOwn(lifecycle, sessionId), false, 'resume preserves no active numeric pause');
  assert.equal(lifecycle.__dale_pause_epochs__.sessions[sessionId].epochs.length, 1);
  assert.ok(lifecycle.__dale_pause_epochs__.sessions[sessionId].epochs[0].eligibleFromSecond);
});

test('malformed pause coverage skips the uncertain gap and resumes from a forward baseline', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const env = hookEnv(scratch);
  const sessionId = 'lost-pause-coverage';
  const input = JSON.stringify({ session_id: sessionId, cwd: repo, prompt: 'continue' });
  const stop = () => mustRun(process.execPath, [CHECK_PROGRESS, '--host=claude', '--tool=codex'], {
    cwd: repo, input, env,
  });

  stop();
  enterNextGitSecond();
  write(join(repo, 'uncertain.txt'), 'uncertain gap\n');
  mustRun('git', ['add', 'uncertain.txt'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'uncertain gap'], { cwd: repo });
  const uncertain = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  write(env.DALE_PAUSED_SESSIONS, JSON.stringify({
    __dale_pause_epochs__: { schemaVersion: 2, generation: 'broken' },
  }));
  stop();
  assert.equal(readActivityLog(env.DALE_ACTIVITY_DIR).includes(uncertain), false);

  enterNextGitSecond();
  write(join(repo, 'forward.txt'), 'known forward work\n');
  mustRun('git', ['add', 'forward.txt'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'known forward work'], { cwd: repo });
  const forward = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  stop();
  const rows = readActivityLog(env.DALE_ACTIVITY_DIR).trim().split('\n')
    .filter(Boolean).map(JSON.parse).filter((row) => row.kind === 'commit');
  assert.deepEqual(rows.map((row) => row.entity.sha), [forward]);
  assert.equal(rows.some((row) => row.entity.sha === uncertain), false);
});

test('a retained strict cutoff excludes a paused commit merged after epoch detail is pruned', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const env = hookEnv(scratch);
  const sessionId = 'paused-later-merge';
  const baseBranch = mustRun('git', ['branch', '--show-current'], { cwd: repo }).stdout.trim();
  const identity = { session_id: sessionId, cwd: repo, model: 'gpt-test' };
  const prompt = (text) => mustRun(process.execPath, [DETECT_PAUSE, '--tool=codex'], {
    cwd: repo, input: JSON.stringify({ ...identity, prompt: text }), env,
  });
  const stop = () => mustRun(process.execPath, [CHECK_PROGRESS, '--host=claude', '--tool=codex'], {
    cwd: repo, input: JSON.stringify(identity), env,
  });

  stop();
  enterNextGitSecond();
  assert.match(prompt('pause dale').stdout, /paused for this session/);
  mustRun('git', ['switch', '-qc', 'feat/paused-side'], { cwd: repo });
  write(join(repo, 'paused-side.txt'), 'paused side work\n');
  mustRun('git', ['add', 'paused-side.txt'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'paused side work'], { cwd: repo });
  const pausedSha = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  mustRun('git', ['switch', '-q', baseBranch], { cwd: repo });
  assert.match(prompt('resume dale').stdout, /resumed for this session/);

  // Process the complete pause-era branch transition first, which persists
  // the resume cutoff in the repository cursor without recording its commit.
  stop();
  let pauseStore = JSON.parse(readFileSync(env.DALE_PAUSED_SESSIONS, 'utf8'));
  const [epoch] = pauseStore.__dale_pause_epochs__.sessions[sessionId].epochs;
  assert.equal(readActivityLog(env.DALE_ACTIVITY_DIR).includes(pausedSha), false);

  // Simulate safe lifecycle compaction after that repository acknowledged the
  // epoch. The detailed interval is gone; only the cursor cutoff remains.
  pauseStore.__dale_pause_epochs__.sessions[sessionId].epochs = [];
  pauseStore.__dale_pause_epochs__.oldestCoveredAt = epoch.resumedAt;
  write(env.DALE_PAUSED_SESSIONS, JSON.stringify(pauseStore));

  mustRun('git', ['merge', '--no-ff', '-m', 'merge paused side later', 'feat/paused-side'], { cwd: repo });
  const mergeSha = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  stop();
  const rows = readActivityLog(env.DALE_ACTIVITY_DIR).trim().split('\n')
    .filter(Boolean).map(JSON.parse).filter((row) => row.kind === 'commit');
  assert.equal(rows.some((row) => row.entity.sha === pausedSha), false);
  assert.equal(rows.filter((row) => row.entity.sha === mergeSha).length, 1);
});

test('the durable session repository registry outlives the legacy 24-hour activity window', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const env = hookEnv(scratch);
  const now = Date.now();
  const memberSeenAt = now - (25 * 60 * 60 * 1_000);
  const source = [
    'const store = require(process.argv[1]);',
    `store.registerSessionRepo("retained-session", "/work/retained", ${memberSeenAt});`,
    `process.stdout.write(JSON.stringify(store.readSessionRepos("retained-session", { sinceTs: ${now - (24 * 60 * 60 * 1_000)}, beforeTs: ${now + 1} })));`,
  ].join('\n');
  const repos = parseJsonOutput(mustRun(process.execPath, ['-e', source, STORE_MODULE], { env }));
  assert.deepEqual(repos, ['/work/retained']);
});

test('GitHub activity lookup disambiguates the same issue number by repository', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const alpha = initRepo(scratch, 'alpha');
  const beta = initRepo(scratch, 'beta');
  const env = hookEnv(scratch);
  write(join(alpha, '.dale.json'), JSON.stringify({ tracker: { github: { repository: 'other-org/alpha' } } }));
  write(join(beta, '.dale.json'), JSON.stringify({ tracker: { github: { repository: 'target-org/beta' } } }));
  const recent = Date.now() - 10_000;
  appendActivityLog(env.DALE_ACTIVITY_DIR, `${[
    { ts: recent + 10, repo: alpha, branch: 'feat/gh-42-alpha', kind: 'file-edit', evidence: { path: join(alpha, 'README.md') }, tool: 'codex' },
    { ts: recent + 20, repo: beta, branch: 'feat/gh-42-beta', kind: 'file-edit', evidence: { path: join(beta, 'README.md') }, tool: 'claude-code' },
    { ts: recent + 30, repo: alpha, branch: 'work/shared-number', kind: 'file-edit', evidence: { path: join(alpha, 'README.md') }, tool: 'codex', taskRef: { provider: 'github', key: 'other-org/alpha#42' } },
    { ts: recent + 40, repo: beta, branch: 'work/linked-explicitly', kind: 'file-edit', evidence: { path: join(beta, 'README.md') }, tool: 'claude-code', taskRef: { provider: 'github', key: 'target-org/beta#42' } },
    { ts: recent + 50, repo: alpha, branch: 'work/shorthand-other-repo', kind: 'file-edit', evidence: { path: join(alpha, 'README.md') }, tool: 'codex', taskRef: { provider: 'github', key: '#42' } },
    { ts: recent + 60, repo: beta, branch: 'work/shorthand-target-repo', kind: 'file-edit', evidence: { path: join(beta, 'README.md') }, tool: 'claude-code', taskRef: { provider: 'github', key: '#42' } },
  ].map(JSON.stringify).join('\n')}\n`);

  const script = `const state = require(process.argv[1]); process.stdout.write(JSON.stringify(state.findLocalReposForTaskRef({ provider: 'github', key: 'target-org/beta#42' })));`;
  const matches = parseJsonOutput(mustRun(process.execPath, ['-e', script, STORE_MODULE], { env }));
  assert.deepEqual(matches.map(({ repo, branch }) => ({ repo, branch })), [
    { repo: beta, branch: 'work/shorthand-target-repo' },
    { repo: beta, branch: 'work/linked-explicitly' },
    { repo: beta, branch: 'feat/gh-42-beta' },
  ]);
});

test('Claude drift nudges use the documented Stop block continuation shape', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['switch', '-qc', 'feat/no-task-claude'], { cwd: repo });
  write(join(repo, '.dale.json'), JSON.stringify({ nudgeMinutesThreshold: 0 }));
  const env = hookEnv(scratch);
  const input = JSON.stringify({ session_id: 'claude-nudge', cwd: repo });
  mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env });
  const output = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env }));
  assert.deepEqual(Object.keys(output).sort(), ['decision', 'reason']);
  assert.equal(output.decision, 'block');
  assert.match(output.reason, /no task linked/);
  assert.match(output.reason, /\[work\.reconcile-overdue\]/);
  assert.match(output.reason, /Observed: .*Why it matters:/);
  assert.match(output.reason, /Available actions:/);
  assert.doesNotMatch(output.reason, /draft a task from this work/, 'creation is omitted when no provider is configured');
});

test('nudges persist stable reason evidence and explain the latest finding', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['switch', '-qc', 'feat/no-task-explain'], { cwd: repo });
  write(join(repo, '.dale.json'), JSON.stringify({
    tracker: { provider: 'github' },
    nudgeMinutesThreshold: 0,
  }));
  const env = hookEnv(scratch);
  const identity = { session_id: 'explain-nudge', cwd: repo, model: 'gpt-test' };
  const input = JSON.stringify(identity);
  mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env });
  const output = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env }));

  assert.equal(output.decision, 'block');
  assert.match(output.reason, /actionable workflow finding detected at \d{4}-\d{2}-\d{2}T/);
  assert.match(output.reason, /finding nudge-[a-f0-9]{20}/);
  assert.match(output.reason, /draft a task from this work/);
  assert.match(output.reason, /Approval-gated disable payload: .*"nudgesEnabled":false/);

  const ledger = JSON.parse(readFileSync(env.DALE_NUDGE_STATE, 'utf8'));
  assert.equal(ledger.version, 1);
  const [finding] = ledger.sessions['explain-nudge'].active;
  assert.match(finding.id, /^nudge-[a-f0-9]{20}$/);
  assert.equal(finding.scope.repository, mustRun('git', ['rev-parse', '--show-toplevel'], { cwd: repo }).stdout.trim());
  assert.equal(finding.scope.branch, 'feat/no-task-explain');
  assert.equal(finding.reasons[0].code, 'work.reconcile-overdue');
  assert.equal(typeof finding.reasons[0].evidence.lastCheckedAt, 'number');

  const explained = parseJsonOutput(mustRun(process.execPath, [DETECT_PAUSE, '--host=codex'], {
    cwd: repo,
    input: JSON.stringify({ ...identity, prompt: 'Why am I being nudged?' }),
    env,
  }));
  const message = explained.hookSpecificOutput.additionalContext;
  assert.match(message, new RegExp(finding.id));
  assert.match(message, /\[work\.reconcile-overdue\] Evidence: \{/);
  assert.match(message, /"thresholdMinutes":0/);
});

test('snoozes validate duration, expire automatically, and remain reason-scoped', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['switch', '-qc', 'feat/snooze-reason'], { cwd: repo });
  write(join(repo, '.dale.json'), JSON.stringify({ nudgeMinutesThreshold: 0 }));
  mustRun('git', ['add', '.dale.json'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'configure snooze test'], { cwd: repo });
  const env = hookEnv(scratch);
  const identity = { session_id: 'snooze-scope', cwd: repo, model: 'gpt-test' };
  const input = JSON.stringify(identity);
  mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env });
  const first = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env }));
  const findingId = first.reason.match(/finding (nudge-[a-f0-9]{20})/)[1];

  const invalid = parseJsonOutput(mustRun(process.execPath, [DETECT_PAUSE, '--host=codex'], {
    cwd: repo,
    input: JSON.stringify({ ...identity, prompt: `snooze finding ${findingId} for 8 days` }),
    env,
  }));
  assert.match(invalid.hookSpecificOutput.additionalContext, /between 1 minute and 7 days/);

  const snoozed = parseJsonOutput(mustRun(process.execPath, [DETECT_PAUSE, '--host=codex'], {
    cwd: repo,
    input: JSON.stringify({ ...identity, prompt: 'snooze this for 1 minute' }),
    env,
  }));
  assert.match(snoozed.hookSpecificOutput.additionalContext, /scoped to this session, repository, branch, and reason code/);
  assert.equal(parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env })).continue, true);

  // A distinct reason on the same scope is not swallowed by the snooze.
  write(join(repo, 'landed.txt'), 'new committed evidence\n');
  mustRun('git', ['add', 'landed.txt'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'land work while reconcile reason is snoozed'], { cwd: repo });
  const differentReason = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env }));
  assert.equal(differentReason.decision, 'block');
  assert.match(differentReason.reason, /\[work\.commit-landed\]/);
  assert.doesNotMatch(differentReason.reason, /\[work\.reconcile-overdue\]/);

  // Re-snooze the now-active occurrence, force only its expiry timestamp into
  // the past, and verify the unresolved reasons surface without waiting.
  const secondId = differentReason.reason.match(/finding (nudge-[a-f0-9]{20})/)[1];
  mustRun(process.execPath, [DETECT_PAUSE, '--host=codex'], {
    cwd: repo,
    input: JSON.stringify({ ...identity, prompt: `snooze finding ${secondId} for 1 minute` }),
    env,
  });
  const ledger = JSON.parse(readFileSync(env.DALE_NUDGE_STATE, 'utf8'));
  for (const snooze of ledger.sessions['snooze-scope'].snoozes) snooze.expiresAt = Date.now() - 1;
  write(env.DALE_NUDGE_STATE, JSON.stringify(ledger));
  const expired = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env }));
  assert.equal(expired.decision, 'block');
  assert.match(expired.reason, /\[work\.reconcile-overdue\]/);
  assert.match(expired.reason, /\[work\.commit-landed\]/);
});

test('snoozes are isolated by session and branch', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['switch', '-qc', 'feat/snooze-branch-a'], { cwd: repo });
  write(join(repo, '.dale.json'), JSON.stringify({ nudgeMinutesThreshold: 0 }));
  const env = hookEnv(scratch);
  const sessionA = { session_id: 'snooze-a', cwd: repo, model: 'gpt-test' };
  mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input: JSON.stringify(sessionA), env });
  const nudgeA = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input: JSON.stringify(sessionA), env }));
  const findingA = nudgeA.reason.match(/finding (nudge-[a-f0-9]{20})/)[1];
  mustRun(process.execPath, [DETECT_PAUSE, '--host=codex'], {
    cwd: repo,
    input: JSON.stringify({ ...sessionA, prompt: `snooze finding ${findingA} for 1 hour` }),
    env,
  });

  const sessionB = { session_id: 'snooze-b', cwd: repo, model: 'gpt-test' };
  const otherSession = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], {
    cwd: repo, input: JSON.stringify(sessionB), env,
  }));
  assert.equal(otherSession.decision, 'block', 'another session must not inherit the snooze');

  const ledger = JSON.parse(readFileSync(env.DALE_NUDGE_STATE, 'utf8'));
  for (const snooze of ledger.sessions['snooze-a'].snoozes) snooze.expiresAt = Date.now() - 1;
  write(env.DALE_NUDGE_STATE, JSON.stringify(ledger));
  const expiredForA = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], {
    cwd: repo, input: JSON.stringify(sessionA), env,
  }));
  assert.equal(expiredForA.decision, 'block', 'session B cooldown must not delay session A expiry');
  const refreshedA = expiredForA.reason.match(/finding (nudge-[a-f0-9]{20})/)[1];
  mustRun(process.execPath, [DETECT_PAUSE, '--host=codex'], {
    cwd: repo,
    input: JSON.stringify({ ...sessionA, prompt: `snooze finding ${refreshedA} for 1 hour` }),
    env,
  });

  // Clear session B's ordinary cooldown through a real reconciliation, then
  // switch session A to a new branch. Its branch-A snooze must not leak.
  mustRun(process.execPath, [MARK_CHECKED], { cwd: repo, env });
  mustRun('git', ['switch', '-qc', 'feat/snooze-branch-b'], { cwd: repo });
  assert.equal(parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], {
    cwd: repo, input: JSON.stringify(sessionA), env,
  })).continue, true);
  const branchB = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], {
    cwd: repo, input: JSON.stringify(sessionA), env,
  }));
  assert.equal(branchB.decision, 'block');
  assert.match(branchB.reason, /branch "feat\/snooze-branch-b"/);
});

test('branch-wide snoozes survive restart and cover new reasons only on the selected branch and checkout', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch, 'branch-snooze');
  const otherRepo = initRepo(scratch, 'other-branch-snooze');
  const branch = 'feat/snooze-all';
  for (const cwd of [repo, otherRepo]) {
    mustRun('git', ['switch', '-qc', branch], { cwd });
    write(join(cwd, '.dale.json'), JSON.stringify({ nudgeMinutesThreshold: 0 }));
  }
  const env = hookEnv(scratch);
  const initial = { session_id: 'before-restart', cwd: repo };
  const restarted = { session_id: 'after-restart', cwd: repo };
  const stop = (identity) => parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], {
    cwd: identity.cwd, input: JSON.stringify(identity), env,
  }));
  const prompt = (message) => parseJsonOutput(mustRun(process.execPath, [DETECT_PAUSE, '--host=codex'], {
    cwd: repo, input: JSON.stringify({ ...initial, prompt: message }), env,
  })).hookSpecificOutput.additionalContext;
  const readLedger = () => JSON.parse(readFileSync(env.DALE_NUDGE_STATE, 'utf8'));
  const expireSnooze = () => {
    const ledger = readLedger();
    assert.equal(ledger.branchSnoozes.length, 1);
    ledger.branchSnoozes[0].expiresAt = Date.now() - 1;
    ledger.branchSnoozes[0].createdAt = ledger.branchSnoozes[0].expiresAt - 60_000;
    write(env.DALE_NUDGE_STATE, JSON.stringify(ledger));
  };

  stop(initial);
  assert.match(stop(initial).reason, /\[work\.reconcile-overdue\]/);
  assert.match(prompt('snooze this branch for 8 days'), /between 1 minute and 7 days/);
  assert.deepEqual(readLedger().branchSnoozes, []);
  assert.match(prompt('snooze this branch for 1 minute'), /all nudges on branch "feat\/snooze-all" across sessions for 1 minute.+expires at \d{4}-/);
  assert.match(prompt('explain dale'), /no current explainable finding/);
  assert.equal(stop(restarted).continue, true);
  expireSnooze();
  assert.match(stop(initial).reason, /\[work\.reconcile-overdue\]/, 'the prior session cooldown ends with the snooze');
  assert.equal(stop(initial).continue, true, 'a nudge shown after expiry starts a fresh cooldown');
  assert.match(prompt('snooze this branch for 1 minute'), /snoozed all nudges/);

  write(join(repo, 'landed.txt'), 'new committed evidence\n');
  mustRun('git', ['add', 'landed.txt'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'add evidence during the snooze'], { cwd: repo });
  assert.equal(stop(restarted).continue, true);
  assert.equal(stop({ cwd: repo }).continue, true, 'a Stop without a session ID also honors the snooze');
  const guard = parseJsonOutput(mustRun(process.execPath, [DENY_DESTRUCTIVE, '--host=codex'], {
    cwd: repo,
    input: JSON.stringify({ ...restarted, tool_input: { command: 'cup archive abc1234 --confirm' } }),
    env,
  }));
  assert.equal(guard.hookSpecificOutput.permissionDecision, 'deny');

  const other = { ...restarted, cwd: otherRepo };
  stop(other);
  assert.match(stop(other).reason, /branch "feat\/snooze-all"/);
  mustRun('git', ['switch', '-qc', 'feat/another-branch'], { cwd: repo });
  assert.equal(stop(restarted).continue, true, 'snoozed departed evidence stays quiet');
  assert.match(stop(restarted).reason, /branch "feat\/another-branch"/);
  mustRun('git', ['switch', '--detach'], { cwd: repo });
  assert.match(prompt('snooze this branch for 1 minute'), /named Git branch/);
  mustRun('git', ['switch', branch], { cwd: repo });
  stop(restarted);
  assert.equal(stop(restarted).continue, true);

  expireSnooze();
  const expired = stop(restarted);
  assert.match(expired.reason, /\[work\.reconcile-overdue\]/);
  assert.match(expired.reason, /\[work\.commit-landed\]/);
});

test('generic finding controls require an unambiguous active finding', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repoA = initRepo(scratch, 'generic-control-a');
  const repoB = initRepo(scratch, 'generic-control-b');
  for (const [repo, branch] of [[repoA, 'feat/generic-a'], [repoB, 'feat/generic-b']]) {
    mustRun('git', ['switch', '-qc', branch], { cwd: repo });
    write(join(repo, '.dale.json'), JSON.stringify({ nudgeMinutesThreshold: 0 }));
    mustRun('git', ['add', '.dale.json'], { cwd: repo });
    mustRun('git', ['commit', '-qm', 'configure generic control test'], { cwd: repo });
  }
  const env = hookEnv(scratch);
  const sessionId = 'generic-control-multi';
  const identityA = { session_id: sessionId, cwd: repoA, model: 'gpt-test' };
  const identityB = { session_id: sessionId, cwd: repoB, model: 'gpt-test' };
  mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repoA, input: JSON.stringify(identityA), env });
  mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repoB, input: JSON.stringify(identityB), env });
  mustRun(process.execPath, [TRACK_EDIT, '--tool=codex'], {
    cwd: repoA,
    input: JSON.stringify({ ...identityA, tool_input: { file_path: join(repoB, 'README.md') } }),
    env,
  });

  const multi = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], {
    cwd: repoA, input: JSON.stringify(identityA), env,
  }));
  assert.match(multi.reason, /2 actionable workflow findings/);

  const ambiguousSnooze = parseJsonOutput(mustRun(process.execPath, [DETECT_PAUSE, '--host=codex'], {
    cwd: repoA,
    input: JSON.stringify({ ...identityA, prompt: 'snooze this for 1 hour' }),
    env,
  })).hookSpecificOutput.additionalContext;
  assert.match(ambiguousSnooze, /multiple active findings exist, so no finding was snoozed/);

  const ambiguousIgnore = parseJsonOutput(mustRun(process.execPath, [DETECT_PAUSE, '--host=codex'], {
    cwd: repoA,
    input: JSON.stringify({ ...identityA, prompt: 'ignore this finding once' }),
    env,
  })).hookSpecificOutput.additionalContext;
  assert.match(ambiguousIgnore, /multiple active findings exist, so no finding was ignored/);

  let ledger = JSON.parse(readFileSync(env.DALE_NUDGE_STATE, 'utf8'));
  assert.equal(ledger.sessions[sessionId].active.length, 2);
  assert.equal(ledger.sessions[sessionId].snoozes.length, 0);
  assert.equal(ledger.sessions[sessionId].ignores.length, 0);

  const [first] = ledger.sessions[sessionId].active;
  const exactSnooze = parseJsonOutput(mustRun(process.execPath, [DETECT_PAUSE, '--host=codex'], {
    cwd: repoA,
    input: JSON.stringify({ ...identityA, prompt: `snooze finding ${first.id} for 1 hour` }),
    env,
  })).hookSpecificOutput.additionalContext;
  assert.match(exactSnooze, /snoozed 1 finding/);

  const soleIgnore = parseJsonOutput(mustRun(process.execPath, [DETECT_PAUSE, '--host=codex'], {
    cwd: repoA,
    input: JSON.stringify({ ...identityA, prompt: 'ignore this finding once' }),
    env,
  })).hookSpecificOutput.additionalContext;
  assert.match(soleIgnore, /ignored 1 selected finding occurrence/);
  ledger = JSON.parse(readFileSync(env.DALE_NUDGE_STATE, 'utf8'));
  assert.equal(ledger.sessions[sessionId].active.length, 0);
  assert.equal(ledger.sessions[sessionId].snoozes.length, 1);
  assert.equal(ledger.sessions[sessionId].ignores.length, 1);
});

test('a snoozed departed branch retains dirty evidence until the finding can recur', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const branchA = 'feat/snoozed-departed-a';
  const branchB = 'feat/snoozed-departed-b';
  mustRun('git', ['switch', '-qc', branchA], { cwd: repo });
  write(join(repo, '.dale.json'), JSON.stringify({
    nudgeDirtyFileThreshold: 1,
    nudgeMinutesThreshold: 999999,
  }));
  mustRun('git', ['add', '.dale.json'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'configure departed snooze test'], { cwd: repo });
  const env = hookEnv(scratch);
  const identity = { session_id: 'snoozed-departed', cwd: repo, model: 'gpt-test' };
  const input = JSON.stringify(identity);
  mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env });

  const changed = join(repo, 'snoozed-departed.txt');
  write(changed, 'unreconciled branch work\n');
  mustRun(process.execPath, [TRACK_EDIT, '--tool=codex'], {
    cwd: repo,
    input: JSON.stringify({ ...identity, tool_input: { file_path: changed } }),
    env,
  });
  const initial = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env }));
  const findingId = initial.reason.match(/finding (nudge-[a-f0-9]{20})/)[1];
  assert.match(initial.reason, /\[work\.edited-files\]/);
  mustRun(process.execPath, [DETECT_PAUSE, '--host=codex'], {
    cwd: repo,
    input: JSON.stringify({ ...identity, prompt: `snooze finding ${findingId} for 1 hour` }),
    env,
  });

  mustRun('git', ['switch', '-qc', branchB], { cwd: repo });
  const departedWhileSnoozed = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env }));
  assert.equal(departedWhileSnoozed.continue, true);
  assert.deepEqual(readDirtyFiles(repo, branchA), [changed], 'branch switch must not erase snoozed evidence');

  const ledger = JSON.parse(readFileSync(env.DALE_NUDGE_STATE, 'utf8'));
  for (const snooze of ledger.sessions['snoozed-departed'].snoozes) snooze.expiresAt = Date.now() - 1;
  write(env.DALE_NUDGE_STATE, JSON.stringify(ledger));
  mustRun('git', ['switch', '-q', branchA], { cwd: repo });
  assert.equal(parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env })).continue, true);
  const resurfaced = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env }));
  assert.equal(resurfaced.decision, 'block');
  assert.match(resurfaced.reason, /\[work\.edited-files\]/);
});

test('a snoozed departed branch retains its commit baseline until the finding can recur', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const branchA = 'feat/snoozed-commit-a';
  const branchB = 'feat/snoozed-commit-b';
  mustRun('git', ['switch', '-qc', branchA], { cwd: repo });
  write(join(repo, '.dale.json'), JSON.stringify({
    nudgeDirtyFileThreshold: 999,
    nudgeMinutesThreshold: 999999,
  }));
  mustRun('git', ['add', '.dale.json'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'configure departed commit snooze test'], { cwd: repo });
  const baselineCommit = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  const env = hookEnv(scratch);
  const identity = { session_id: 'snoozed-departed-commit', cwd: repo, model: 'gpt-test' };
  const input = JSON.stringify(identity);
  mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env });

  write(join(repo, 'commit-only.txt'), 'committed evidence without a tracked dirty row\n');
  mustRun('git', ['add', 'commit-only.txt'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'create commit-only nudge evidence'], { cwd: repo });
  const initial = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env }));
  const findingId = initial.reason.match(/finding (nudge-[a-f0-9]{20})/)[1];
  assert.match(initial.reason, /\[work\.commit-landed\]/);
  mustRun(process.execPath, [DETECT_PAUSE, '--host=codex'], {
    cwd: repo,
    input: JSON.stringify({ ...identity, prompt: `snooze finding ${findingId} for 1 hour` }),
    env,
  });

  mustRun('git', ['switch', '-qc', branchB], { cwd: repo });
  assert.equal(parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env })).continue, true);
  assert.equal(
    readState(repo).data.suppressedNudgeBaselineByBranch[branchA].lastSyncCommit,
    baselineCommit,
  );

  const ledger = JSON.parse(readFileSync(env.DALE_NUDGE_STATE, 'utf8'));
  for (const snooze of ledger.sessions['snoozed-departed-commit'].snoozes) snooze.expiresAt = Date.now() - 1;
  write(env.DALE_NUDGE_STATE, JSON.stringify(ledger));
  mustRun('git', ['switch', '-q', branchA], { cwd: repo });
  assert.equal(parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env })).continue, true);
  const resurfaced = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env }));
  assert.equal(resurfaced.decision, 'block');
  assert.match(resurfaced.reason, /\[work\.commit-landed\]/);
  assert.match(resurfaced.reason, new RegExp(findingId));
  mustRun(process.execPath, [MARK_CHECKED], { cwd: repo, env });
  assert.equal(
    Object.hasOwn(readState(repo).data.suppressedNudgeBaselineByBranch, branchA),
    false,
    'reconciliation must retire the preserved branch baseline',
  );
});

test('ignore once suppresses only one stable finding occurrence', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['switch', '-qc', 'feat/ignore-once'], { cwd: repo });
  write(join(repo, '.dale.json'), JSON.stringify({ nudgeMinutesThreshold: 0 }));
  mustRun('git', ['add', '.dale.json'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'configure ignore test'], { cwd: repo });
  const env = hookEnv(scratch);
  const identity = { session_id: 'ignore-once', cwd: repo, model: 'gpt-test' };
  const input = JSON.stringify(identity);
  mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env });
  const first = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env }));
  const firstId = first.reason.match(/finding (nudge-[a-f0-9]{20})/)[1];
  const ignored = parseJsonOutput(mustRun(process.execPath, [DETECT_PAUSE, '--host=codex'], {
    cwd: repo,
    input: JSON.stringify({ ...identity, prompt: 'ignore this finding once' }),
    env,
  }));
  assert.match(ignored.hookSpecificOutput.additionalContext, /selected finding occurrence/);
  assert.equal(parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env })).continue, true);
  const deniedWhileIgnored = parseJsonOutput(mustRun(process.execPath, [DENY_DESTRUCTIVE, '--host=codex'], {
    cwd: repo,
    input: JSON.stringify({ ...identity, tool_input: { command: 'cup archive abc1234 --confirm' } }),
    env,
  }));
  assert.equal(deniedWhileIgnored.hookSpecificOutput.permissionDecision, 'deny');

  write(join(repo, 'new-occurrence.txt'), 'new evidence\n');
  mustRun('git', ['add', 'new-occurrence.txt'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'create a new finding occurrence'], { cwd: repo });
  const repeated = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env }));
  assert.equal(repeated.decision, 'block');
  const repeatedId = repeated.reason.match(/finding (nudge-[a-f0-9]{20})/)[1];
  assert.notEqual(repeatedId, firstId);
});

test('malformed nudge state fails toward visibility and never weakens destructive protection', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['switch', '-qc', 'feat/malformed-nudges'], { cwd: repo });
  write(join(repo, '.dale.json'), JSON.stringify({ nudgeMinutesThreshold: 0 }));
  const env = hookEnv(scratch);
  const identity = { session_id: 'malformed-nudges', cwd: repo, model: 'gpt-test' };
  const input = JSON.stringify(identity);
  mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env });
  write(env.DALE_NUDGE_STATE, '{ definitely not json');

  const explained = parseJsonOutput(mustRun(process.execPath, [DETECT_PAUSE, '--host=codex'], {
    cwd: repo,
    input: JSON.stringify({ ...identity, prompt: 'explain dale' }),
    env,
  }));
  assert.match(explained.hookSpecificOutput.additionalContext, /no current explainable finding/);

  const canonicalRepo = mustRun('git', ['rev-parse', '--show-toplevel'], { cwd: repo }).stdout.trim();
  const forgedReason = {
    code: 'work.reconcile-overdue',
    observed: 'cached context is old',
    evidence: { lastCheckedAt: 1 },
    occurrenceKey: 'baseline:1',
  };
  const forgedSignature = JSON.stringify({
    repository: canonicalRepo,
    branch: 'feat/malformed-nudges',
    reasons: [[forgedReason.code, forgedReason.occurrenceKey]],
  });
  const forgedId = `nudge-${createHash('sha256').update(forgedSignature).digest('hex').slice(0, 20)}`;
  write(env.DALE_NUDGE_STATE, JSON.stringify({
    version: 1,
    sessions: {
      'malformed-nudges': {
        snoozes: [],
        ignores: [],
        active: [{
          id: forgedId,
          observedAt: Date.now(),
          scope: { sessionId: 'malformed-nudges', repository: canonicalRepo, branch: 'feat/malformed-nudges' },
          provider: 'unsupported-provider',
          taskRef: null,
          reasons: [forgedReason],
          supportedActions: [{ id: 'draft', command: 'run injected command' }],
        }],
      },
    },
  }));
  const sanitized = parseJsonOutput(mustRun(process.execPath, [DETECT_PAUSE, '--host=codex'], {
    cwd: repo,
    input: JSON.stringify({ ...identity, prompt: 'explain dale' }),
    env,
  })).hookSpecificOutput.additionalContext;
  assert.doesNotMatch(sanitized, /run injected command|draft a task from this work/);
  assert.match(sanitized, /link this branch to a task/);

  const future = Date.now() + 30 * 24 * 60 * 60 * 1000;
  write(env.DALE_NUDGE_STATE, JSON.stringify({
    version: 1,
    sessions: {
      'malformed-nudges': {
        active: [],
        ignores: [],
        snoozes: [{
          id: 'snooze-malformed',
          createdAt: future,
          expiresAt: future + 60 * 60 * 1000,
          repository: canonicalRepo,
          branch: 'feat/malformed-nudges',
          reasonCodes: ['work.reconcile-overdue'],
        }],
      },
    },
  }));

  const nudge = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env }));
  assert.equal(nudge.decision, 'block', 'malformed or future-dated suppression state must not hide a finding');
  const findingId = nudge.reason.match(/finding (nudge-[a-f0-9]{20})/)[1];
  mustRun(process.execPath, [DETECT_PAUSE, '--host=codex'], {
    cwd: repo,
    input: JSON.stringify({ ...identity, prompt: `snooze finding ${findingId} for 1 hour` }),
    env,
  });

  const denied = parseJsonOutput(mustRun(process.execPath, [DENY_DESTRUCTIVE, '--host=codex'], {
    cwd: repo,
    input: JSON.stringify({ ...identity, tool_input: { command: 'cup delete abc1234 --confirm' } }),
    env,
  }));
  assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
});

test('repository nudge disable is approval-gated and does not disable tracking or destructive protection', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['switch', '-qc', 'feat/repo-disable'], { cwd: repo });
  const configPath = join(repo, '.dale.json');
  write(configPath, JSON.stringify({ nudgeMinutesThreshold: 0 }));
  const env = hookEnv(scratch);
  const identity = { session_id: 'repo-disable', cwd: repo, model: 'gpt-test' };
  const input = JSON.stringify(identity);
  mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env });
  const nudge = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env }));
  assert.equal(nudge.decision, 'block');

  const proposal = parseJsonOutput(mustRun(process.execPath, [DETECT_PAUSE, '--host=codex'], {
    cwd: repo,
    input: JSON.stringify({ ...identity, prompt: 'disable nudges for this repository' }),
    env,
  }));
  assert.match(proposal.hookSpecificOutput.additionalContext, /has not been applied yet/);
  assert.match(proposal.hookSpecificOutput.additionalContext, /"nudgesEnabled":false/);
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(configPath, 'utf8')), 'nudgesEnabled'), false);

  // Simulate the separately approved config merge, then verify its scope.
  write(configPath, JSON.stringify({ nudgesEnabled: false, nudgeMinutesThreshold: 0 }));

  const stop = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], {
    cwd: repo, input: JSON.stringify(identity), env,
  }));
  assert.equal(stop.continue, true);
  mustRun(process.execPath, [TRACK_EDIT, '--tool=codex'], {
    cwd: repo,
    input: JSON.stringify({ ...identity, tool_input: { file_path: join(repo, 'README.md') } }),
    env,
  });
  assert.equal(existsSync(env.DALE_ACTIVITY_DIR), true, 'nudge-only disable must leave tracking active');

  const denied = parseJsonOutput(mustRun(process.execPath, [DENY_DESTRUCTIVE, '--host=codex'], {
    cwd: repo,
    input: JSON.stringify({ ...identity, tool_input: { command: 'gh issue delete 10 --yes' } }),
    env,
  }));
  assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
});

test('repository nudge disable targets the selected cross-repository finding', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repoA = initRepo(scratch, 'repo-a');
  const repoB = initRepo(scratch, 'repo-b');
  mustRun('git', ['switch', '-qc', 'feat/cross-repo-disable'], { cwd: repoB });
  write(join(repoB, '.dale.json'), JSON.stringify({ nudgeMinutesThreshold: 0 }));
  const env = hookEnv(scratch);
  const sessionId = 'cross-repo-disable';
  const bIdentity = { session_id: sessionId, cwd: repoB, model: 'gpt-test' };
  mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repoB, input: JSON.stringify(bIdentity), env });
  const nudge = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], {
    cwd: repoB, input: JSON.stringify(bIdentity), env,
  }));
  const findingId = nudge.reason.match(/finding (nudge-[a-f0-9]{20})/)[1];
  assert.match(nudge.reason, new RegExp(`disable nudges for repository in finding ${findingId}`));

  const proposal = parseJsonOutput(mustRun(process.execPath, [DETECT_PAUSE, '--host=codex'], {
    cwd: repoA,
    input: JSON.stringify({
      session_id: sessionId,
      cwd: repoA,
      model: 'gpt-test',
      prompt: `disable nudges for repository in finding ${findingId}`,
    }),
    env,
  })).hookSpecificOutput.additionalContext;
  const canonicalB = mustRun('git', ['rev-parse', '--show-toplevel'], { cwd: repoB }).stdout.trim();
  const canonicalA = mustRun('git', ['rev-parse', '--show-toplevel'], { cwd: repoA }).stdout.trim();
  assert.match(proposal, new RegExp(findingId));
  assert.match(proposal, new RegExp(`${canonicalB.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/\\.dale\\.json`));
  assert.doesNotMatch(proposal, new RegExp(`${canonicalA.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/\\.dale\\.json`));
});

test('Stop reconciles edits on a departed branch before resetting the new baseline', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['switch', '-qc', 'feat/abc1234-departed'], { cwd: repo });
  write(join(repo, '.dale.json'), JSON.stringify({ nudgeDirtyFileThreshold: 1 }));
  mustRun('git', ['add', '.dale.json'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'configure branch-switch test'], { cwd: repo });
  const env = hookEnv(scratch);
  const input = JSON.stringify({ session_id: 'branch-switch', cwd: repo, model: 'gpt-test' });
  mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env });

  const changed = join(repo, 'departed.txt');
  write(changed, 'work before switching\n');
  mustRun(process.execPath, [TRACK_EDIT, '--tool=codex'], {
    cwd: repo,
    input: JSON.stringify({ session_id: 'branch-switch', cwd: repo, tool_input: { file_path: changed } }),
    env,
  });
  mustRun('git', ['add', 'departed.txt'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'abc1234 work before switch'], { cwd: repo });
  mustRun('git', ['switch', '-qc', 'feat/next-branch'], { cwd: repo });

  const output = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env }));
  assert.equal(output.decision, 'block');
  assert.match(output.reason, /branch "feat\/abc1234-departed"/);
  assert.match(output.reason, /before switching branches/);
});

test('the departed and active drift paths read a cached task link identically', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const branchA = 'feat/cu-abc1234-empty-status';
  const branchB = 'feat/cu-def5678-elsewhere';
  mustRun('git', ['switch', '-qc', branchA], { cwd: repo });
  write(join(repo, '.dale.json'), JSON.stringify({ nudgeDirtyFileThreshold: 1, nudgeMinutesThreshold: 999999 }));
  mustRun('git', ['add', '.dale.json'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'configure empty-status test'], { cwd: repo });
  const env = hookEnv(scratch);
  const identity = { session_id: 'departed-empty-status', cwd: repo, model: 'gpt-test' };
  const input = JSON.stringify(identity);
  mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env });

  const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo }).stdout.trim();
  const statePath = join(gitDir, 'dale', 'state.json');
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  // An EMPTY cached status is the absence of positive evidence, so this task
  // is not "started". The active path always read it that way; the departed
  // path used `typeof cachedStatus === 'string'` and counted it as started,
  // silencing the volume triggers for a branch nothing is known about — but
  // only once that branch had been switched away from.
  write(statePath, JSON.stringify({
    ...state,
    taskRefByBranch: { [branchA]: { provider: 'clickup', key: 'abc1234' } },
    taskStatusByBranch: { [branchA]: '' },
  }));

  const changed = join(repo, 'empty-status-work.txt');
  write(changed, 'unreconciled branch work\n');
  mustRun(process.execPath, [TRACK_EDIT, '--tool=codex'], {
    cwd: repo,
    input: JSON.stringify({ ...identity, tool_input: { file_path: changed } }),
    env,
  });
  mustRun('git', ['switch', '-qc', branchB], { cwd: repo });
  const departed = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env }));
  assert.equal(departed.decision, 'block');
  assert.match(departed.reason, /\[work\.edited-files\]/);
  assert.match(departed.reason, /before switching branches/);
});

test('a cached due date of zero is overdue on both drift paths', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const branch = 'feat/cu-abc1234-epoch-zero';
  mustRun('git', ['switch', '-qc', branch], { cwd: repo });
  const head = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo }).stdout.trim();
  // Epoch 0 is a due date mark-checked accepts and stores like any other, and
  // it is unambiguously in the past. The active path tested it for
  // truthiness, so it silently ignored exactly this value while the departed
  // path (`typeof dueDate === 'number'`) reported it.
  write(join(gitDir, 'dale', 'state.json'), JSON.stringify({
    lastKnownBranch: branch,
    lastSyncTime: Date.now(),
    lastSyncCommit: head,
    taskDueDateByBranch: { [branch]: 0 },
  }));

  const result = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], {
    cwd: repo,
    input: JSON.stringify({ session_id: 'epoch-zero-due', cwd: repo, model: 'gpt-test' }),
    env: hookEnv(scratch),
  }));
  assert.equal(result.decision, 'block');
  assert.match(result.reason, /\[task\.due-overdue\]/);
});

test('a completed task with an old cached due date stays silent without new work', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['switch', '-qc', 'feat/cu-abc1234-finished'], { cwd: repo });
  mustRun(process.execPath, [MARK_CHECKED, '--provider', 'clickup', '--task', 'abc1234', '--status', 'done', '--state', 'done', '--due', '1'], { cwd: repo });

  const result = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], {
    cwd: repo,
    input: JSON.stringify({ session_id: 'done-due-date', cwd: repo, model: 'gpt-test' }),
    env: hookEnv(scratch),
  }));
  assert.equal(result.continue, true);
  assert.equal(Object.hasOwn(result, 'decision'), false);
});

test('a cached due date inside its grace period is not described as due soon', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['switch', '-qc', 'feat/cu-abc1234-date-risk'], { cwd: repo });
  const branch = mustRun('git', ['branch', '--show-current'], { cwd: repo }).stdout.trim();
  const head = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo }).stdout.trim();
  const now = Date.now();
  write(join(gitDir, 'dale', 'state.json'), JSON.stringify({
    lastKnownBranch: branch,
    lastSyncTime: now,
    lastSyncCommit: head,
    taskDueDateByBranch: { [branch]: now - 12 * 60 * 60 * 1_000 },
  }));

  const result = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], {
    cwd: repo,
    input: JSON.stringify({ session_id: 'due-date-grace', cwd: repo, model: 'gpt-test' }),
    env: hookEnv(scratch),
  }));
  assert.equal(result.continue, true);
  assert.equal(Object.hasOwn(result, 'decision'), false);
});

test('Stop branch fallback follows the Conservative branch-token contract', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const env = hookEnv(scratch);
  const runFallback = ({ name, branch, config, cachedTaskRef = null }) => {
    const repo = initRepo(scratch, name);
    mustRun('git', ['switch', '-qc', branch], { cwd: repo });
    write(join(repo, '.dale.json'), JSON.stringify({ nudgeMinutesThreshold: 0, ...config }));
    const input = JSON.stringify({ session_id: `branch-token-${name}`, cwd: repo, model: 'gpt-test' });
    // Establish the hook baseline before the configured zero-minute threshold
    // emits the finding we inspect.
    mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env });
    if (cachedTaskRef) {
      const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo }).stdout.trim();
      const statePath = join(gitDir, 'dale', 'state.json');
      const state = JSON.parse(readFileSync(statePath, 'utf8'));
      write(statePath, JSON.stringify({
        ...state,
        taskRefByBranch: { ...state.taskRefByBranch, [branch]: cachedTaskRef },
      }));
    }
    return parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env }));
  };

  const recoverable = [
    { name: 'clickup-short', branch: 'feat/cu-abc123-work', config: {}, task: /clickup task abc123/ },
    { name: 'clickup-custom', branch: 'feat/cu-dev-1-work', config: {}, task: /clickup task dev-1/ },
    { name: 'github', branch: 'feat/gh-42-work', config: { tracker: { provider: 'github' } }, task: /github task #42/ },
    { name: 'github-underscore-slug', branch: 'feat/gh-42_work', config: { tracker: { provider: 'github' } }, task: /github task #42/ },
    { name: 'markdown', branch: 'feat/todo-0123456789abcdef-work', config: { tracker: { provider: 'markdown' } }, task: /markdown task 0123456789abcdef/ },
  ];
  for (const scenario of recoverable) {
    const result = runFallback(scenario);
    assert.equal(result.decision, 'block', `${scenario.name} emits a Stop finding`);
    assert.match(result.reason, scenario.task, `${scenario.name} supplies the recovered task`);
    assert.doesNotMatch(result.reason, /no task linked/, `${scenario.name} is not reported as unlinked`);
  }

  for (const scenario of [
    { name: 'opaque-short', branch: 'feat/cu-abc-work' },
    { name: 'opaque-underscore', branch: 'feat/cu-dev_1-work' },
    { name: 'opaque-underscore-short-prefix', branch: 'feat/cu-abc123_opaque-work' },
    { name: 'opaque-multi-dash', branch: 'feat/cu-dev_1-multi-dash-work' },
    { name: 'ambiguous-custom-or-short', branch: 'feat/cu-abc123-42-work' },
  ]) {
    const result = runFallback({ ...scenario, config: {} });
    assert.equal(result.decision, 'block', `${scenario.name} emits a Stop finding`);
    assert.match(result.reason, /no task linked/, `${scenario.name} cannot be resolved cache-less`);
    assert.doesNotMatch(result.reason, /clickup task/, `${scenario.name} does not invent a ClickUp key`);
  }

  const cachedOpaque = runFallback({
    name: 'cached-opaque',
    branch: 'feat/cu-abc-work',
    config: {},
    cachedTaskRef: { provider: 'clickup', key: 'abc' },
  });
  assert.equal(cachedOpaque.decision, 'block');
  assert.match(cachedOpaque.reason, /clickup task abc/);
  assert.doesNotMatch(cachedOpaque.reason, /no task linked/);

  const cachedAmbiguous = runFallback({
    name: 'cached-ambiguous-short',
    branch: 'feat/cu-abc123-42-work',
    config: {},
    cachedTaskRef: { provider: 'clickup', key: 'abc123' },
  });
  assert.equal(cachedAmbiguous.decision, 'block');
  assert.match(cachedAmbiguous.reason, /clickup task abc123/);
  assert.doesNotMatch(cachedAmbiguous.reason, /no task linked/);

  const earliest = runFallback({
    name: 'earliest-token',
    branch: 'feat/gh-7-fixes-cu-abc123-related',
    config: { tracker: { provider: 'github' } },
  });
  assert.equal(earliest.decision, 'block');
  assert.match(earliest.reason, /github task #7/);
  assert.doesNotMatch(earliest.reason, /clickup task abc123/);
});

test('mark-checked explicitly clears a removed due date', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['switch', '-qc', 'feat/cu-abc1234-due'], { cwd: repo });
  mustRun(process.execPath, [MARK_CHECKED, '--provider', 'clickup', '--task', 'abc1234', '--status', 'in progress', '--state', 'open', '--due', '9999999999999'], { cwd: repo });
  mustRun(process.execPath, [MARK_CHECKED, '--provider', 'clickup', '--task', 'abc1234', '--status', 'in progress', '--state', 'open', '--due', 'null'], { cwd: repo });
  const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo }).stdout.trim();
  const state = JSON.parse(readFileSync(join(gitDir, 'dale', 'state.json'), 'utf8'));
  assert.equal(state.taskDueDateByBranch['feat/cu-abc1234-due'], null);
});

test('mark-checked rejects malformed due dates without mutating the cached baseline', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const env = hookEnv(scratch);
  mustRun('git', ['switch', '-qc', 'feat/gh-42-due'], { cwd: repo });
  mustRun(process.execPath, [
    MARK_CHECKED, '--provider', 'github', '--task', 'owner/repo#42', '--status', 'open',
    '--state', 'open', '--due', '1893456000000',
  ], { cwd: repo, env });
  const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo }).stdout.trim();
  const stateFile = join(gitDir, 'dale', 'state.json');
  const before = readFileSync(stateFile, 'utf8');

  const invalid = run(process.execPath, [
    MARK_CHECKED, '--provider', 'github', '--task', 'owner/repo#42', '--status', 'open',
    '--state', 'open', '--due', 'not-an-epoch',
  ], { cwd: repo, env });
  assert.equal(invalid.status, 2);
  assert.match(parseJsonOutput(invalid).error.message, /non-negative epoch timestamp/);
  assert.equal(readFileSync(stateFile, 'utf8'), before);

  const unknown = run(process.execPath, [MARK_CHECKED, '--unknown'], { cwd: repo, env });
  assert.equal(unknown.status, 2);
  assert.match(parseJsonOutput(unknown).error.message, /Unknown option/);
  assert.equal(readFileSync(stateFile, 'utf8'), before);

  const taskOnly = run(process.execPath, [MARK_CHECKED, '--task', 'owner/repo#42'], { cwd: repo, env });
  assert.equal(taskOnly.status, 2);
  assert.match(parseJsonOutput(taskOnly).error.message, /--task requires --provider/);
  assert.equal(readFileSync(stateFile, 'utf8'), before);
});

test('mark-checked bounds a provider status before caching it for the Stop hook', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const env = hookEnv(scratch);
  const branch = 'feat/cu-abc1234-status';
  mustRun('git', ['switch', '-qc', branch], { cwd: repo });
  const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo }).stdout.trim();
  const stateFile = join(gitDir, 'dale', 'state.json');
  const cachedStatus = () => JSON.parse(readFileSync(stateFile, 'utf8')).taskStatusByBranch[branch];
  const markChecked = (status) => run(process.execPath, [
    MARK_CHECKED, '--provider', 'clickup', '--task', 'abc1234', `--status=${status}`,
    '--state', 'open', '--due', 'null',
  ], { cwd: repo, env });

  // A ClickUp custom status name is untrusted provider data and the Stop
  // hook renders the cached value; it used to be cached verbatim at any
  // length, newlines and control characters included.
  assert.equal(markChecked('in\nreview').status, 0);
  assert.equal(cachedStatus(), 'in review');

  assert.equal(markChecked('x'.repeat(4_000)).status, 0);
  assert.equal(cachedStatus().length, 240);
  assert.equal(cachedStatus().endsWith('…'), true);

  // A status that is only whitespace is a bad value, not an absent flag:
  // the reconciliation is refused rather than silently downgraded.
  const blank = markChecked('   ');
  assert.equal(blank.status, 2);
  assert.match(parseJsonOutput(blank).error.message, /--task requires --provider/);
  assert.equal(cachedStatus().length, 240, 'the refused call left the cache alone');
});

test('mark-checked clears only its branch dirty rows and preserves other session cooldowns', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const env = hookEnv(scratch);
  mustRun('git', ['switch', '-qc', 'feat/cu-branch-a'], { cwd: repo });
  appendDirtyFile(repo, join(repo, 'a.js'), 'feat/cu-branch-a');
  appendDirtyFile(repo, join(repo, 'b.js'), 'feat/cu-branch-b');
  updateState(repo, (state) => ({
    ...state,
    pendingNudgeBySession: {
      current: { id: 'nudge-current', since: Date.now() },
      other: { id: 'nudge-other', since: Date.now() },
    },
  }));

  mustRun(process.execPath, [
    MARK_CHECKED, '--provider', 'clickup', '--task', 'abc1234', '--status', 'in progress', '--state', 'open', '--due', 'null',
  ], { cwd: repo, env });

  assert.deepEqual(readDirtyFiles(repo, 'feat/cu-branch-a'), []);
  assert.deepEqual(readDirtyFiles(repo, 'feat/cu-branch-b'), [join(repo, 'b.js')]);
  assert.deepEqual(readState(repo).data.pendingNudgeBySession, {
    current: { id: 'nudge-current', since: readState(repo).data.pendingNudgeBySession.current.since },
    other: { id: 'nudge-other', since: readState(repo).data.pendingNudgeBySession.other.since },
  });
});

test('Cursor primary-write guard explicitly allows safe no-file requests', () => {
  const result = mustRun(process.execPath, [GUARD, '--host=cursor'], {
    input: JSON.stringify({ conversation_id: 'cursor-safe', tool_input: {} }),
  });
  assert.deepEqual(parseJsonOutput(result), { permission: 'allow' });
});

test('work-context rejects unknown or valueless options', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  for (const args of [['--unknown'], ['--branch']]) {
    const result = run(process.execPath, [WORK_CONTEXT, ...args], { cwd: repo, env: hookEnv(scratch) });
    // Bad argv is EXIT_FAILURE, and the body is the shared structured
    // envelope rather than a bare { error: "message" } with no ok or code.
    assert.equal(result.status, 2);
    const body = parseJsonOutput(result);
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'INVALID_INPUT');
    assert.match(body.error.message, /Unknown option|requires a value/);
  }
});

test('custom default branches suppress merge-only nudges', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['switch', '-qc', 'trunk'], { cwd: repo });
  write(join(repo, '.dale.json'), JSON.stringify({ defaultBranch: 'trunk', nudgeDirtyFileThreshold: 1 }));
  mustRun('git', ['add', '.dale.json'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'configure trunk'], { cwd: repo });
  const env = hookEnv(scratch);
  const input = JSON.stringify({ session_id: 'trunk-stop', cwd: repo, model: 'gpt-test' });

  assert.equal(parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env })).continue, true);
  write(join(repo, 'merged.txt'), 'merged\n');
  mustRun('git', ['add', 'merged.txt'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'merge-like commit'], { cwd: repo });
  const second = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env }));
  assert.equal(second.continue, true);
  assert.equal(Object.hasOwn(second, 'decision'), false);
});

// ClickUp status names are workspace data, so the nudge policy is configured
// rather than inferred from "anything except todo". The absent-setting cases
// also pin the alias-derived default policy.
for (const { label, status, nudgeSuppressStatuses, shouldNudge } of [
  { label: 'unlisted pre-work status', status: 'backlog', shouldNudge: true },
  { label: 'todo alias', status: 'ready for dev', shouldNudge: true },
  { label: 'default in-progress alias', status: 'doing', shouldNudge: false },
  { label: 'default review alias', status: 'peer review', shouldNudge: false },
  { label: 'default blocked alias', status: 'on hold', shouldNudge: false },
  { label: 'configured arbitrary status', status: 'quality  gate', nudgeSuppressStatuses: ['quality\t gate'], shouldNudge: false },
  { label: 'alias excluded by explicit policy', status: 'doing', nudgeSuppressStatuses: ['quality gate'], shouldNudge: true },
  { label: 'empty explicit policy', status: 'on hold', nudgeSuppressStatuses: [], shouldNudge: true },
]) {
  for (const departed of [false, true]) {
    test(`ClickUp ${label} keeps configured drift behavior on ${departed ? 'departed' : 'active'} branch`, (t) => {
      const scratch = tempDir();
      t.after(() => rmSync(scratch, { recursive: true, force: true }));
      const repo = initRepo(scratch);
      const env = hookEnv(scratch);
      const branch = 'feat/cu-abc1234-status-reminders';
      mustRun('git', ['switch', '-qc', branch], { cwd: repo });
      const clickup = {
        statusAliases: {
          todo: 'ready for dev', inProgress: 'doing', review: 'peer review', blocked: 'on hold', done: 'complete',
        },
      };
      if (nudgeSuppressStatuses !== undefined) clickup.nudgeSuppressStatuses = nudgeSuppressStatuses;
      write(env.DALE_GLOBAL_CONFIG, JSON.stringify({
        nudgeDirtyFileThreshold: 1,
        tracker: { clickup },
      }));
      mustRun(process.execPath, [
        MARK_CHECKED, '--provider', 'clickup', '--task', 'abc1234', '--status', status,
        '--state', 'open', '--due', 'null',
      ], { cwd: repo, env });
      appendDirtyFile(repo, join(repo, 'changed.js'), branch);
      if (departed) mustRun('git', ['switch', '-qc', 'feat/another-task'], { cwd: repo });
      const output = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS, '--host=codex'], {
        cwd: repo, env, input: JSON.stringify({ session_id: 'status-reminder', cwd: repo }),
      }));
      if (shouldNudge) {
        assert.equal(output.decision, 'block', JSON.stringify(output));
        assert.match(output.reason, /work\.edited-files/);
        assert.match(output.reason, /abc1234/);
      } else {
        assert.deepEqual(output, { continue: true });
      }
    });
  }
}

test('invalid negative thresholds and non-string status aliases fall back safely', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['switch', '-qc', 'feat/no-task-here'], { cwd: repo });
  write(join(repo, '.dale.json'), JSON.stringify({
    nudgeDirtyFileThreshold: -1,
    nudgeMinutesThreshold: -1,
    tracker: { clickup: { statusAliases: { todo: {}, done: 42, inProgress: [] } } },
  }));
  const env = hookEnv(scratch);
  const input = JSON.stringify({ session_id: 'invalid-config', cwd: repo, model: 'gpt-test' });
  mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env });
  const result = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env }));
  assert.equal(result.continue, true);
  assert.equal(Object.hasOwn(result, 'decision'), false);
});

test('zero dirty-file threshold falls back instead of nudging an untouched branch', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['switch', '-qc', 'feat/no-task-zero-threshold'], { cwd: repo });
  write(join(repo, '.dale.json'), JSON.stringify({
    nudgeDirtyFileThreshold: 0,
    nudgeMinutesThreshold: 999999,
  }));
  mustRun('git', ['add', '.dale.json'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'configure thresholds'], { cwd: repo });
  const env = hookEnv(scratch);
  const input = JSON.stringify({ session_id: 'zero-threshold', cwd: repo, model: 'gpt-test' });
  mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env });
  const result = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env }));
  assert.equal(result.continue, true);
  assert.equal(Object.hasOwn(result, 'decision'), false);
});

test('concurrent state mutations preserve every writer field', async (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const children = [];
  // Four simultaneous writers are enough to force real cross-process lock
  // contention. Eight 30ms critical sections became a runner-load test: on
  // oversubscribed CI one process could spend the production four-second
  // lock budget descheduled, return updated:false by design, and make this
  // correctness fixture fail for scheduler pressure rather than lost writes.
  const writerCount = 4;
  for (let i = 0; i < writerCount; i++) {
    const source = `const s=require(process.argv[1]);const r=process.argv[2];const k=process.argv[3];const x=s.updateState(r,(v)=>{Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30);return {...v,[k]:true};});if(!x.updated){process.stderr.write('state lock was not acquired');process.exitCode=1;}`;
    children.push(new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', source, STATE_MODULE, repo, `writer${i}`], { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', (code) => code === 0 ? resolve() : reject(new Error(stderr || `child exited ${code}`)));
    }));
  }
  await Promise.all(children);
  const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo }).stdout.trim();
  const state = JSON.parse(readFileSync(join(gitDir, 'dale', 'state.json'), 'utf8'));
  for (let i = 0; i < writerCount; i++) assert.equal(state[`writer${i}`], true);
});

test('drift nudges record only session-scoped cooldowns, never the legacy repo-wide trio', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['switch', '-qc', 'feat/no-task-scoped'], { cwd: repo });
  write(join(repo, '.dale.json'), JSON.stringify({ nudgeMinutesThreshold: 0 }));
  const env = hookEnv(scratch);
  const input = JSON.stringify({ session_id: 'scoped-session', cwd: repo });
  mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env });
  const nudge = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env }));
  assert.equal(nudge.decision, 'block');

  const state = readState(repo).data;
  assert.match(state.pendingNudgeBySession['scoped-session'].id, /^nudge-[a-f0-9]{20}$/);
  for (const legacyField of ['pendingNudge', 'pendingNudgeId', 'pendingSince']) {
    assert.equal(Object.hasOwn(state, legacyField), false, `${legacyField} must not be written`);
  }
  const repeat = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env }));
  assert.deepEqual(repeat, { continue: true }, 'the session cooldown suppresses an immediate repeat');
});

test('a fresh legacy repo-wide pendingNudge flag does not suppress a session nudge (B-100/B-113)', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['switch', '-qc', 'feat/no-task-stale-flag'], { cwd: repo });
  write(join(repo, '.dale.json'), JSON.stringify({ nudgeMinutesThreshold: 0 }));
  const env = hookEnv(scratch);
  const input = JSON.stringify({ session_id: 'suppression-victim', cwd: repo });
  mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env });
  // Pre-session-scoping state: another writer set the repo-wide flag moments
  // ago. It used to feed the cooldown fallback and silence this session.
  updateState(repo, (state) => ({ ...state, pendingNudge: true, pendingSince: Date.now() }));

  const nudge = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env }));
  assert.equal(nudge.decision, 'block');
  const state = readState(repo).data;
  assert.match(state.pendingNudgeBySession['suppression-victim'].id, /^nudge-[a-f0-9]{20}$/);
  // Dead schema is dropped, not preserved: the nudge write removes the
  // seeded legacy keys while holding the same state lock.
  for (const legacyField of ['pendingNudge', 'pendingNudgeId', 'pendingSince']) {
    assert.equal(Object.hasOwn(state, legacyField), false, `${legacyField} must be deleted on write`);
  }
});

test('a payload without session identity keeps the once-per-episode debounce via the anonymous cooldown', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['switch', '-qc', 'feat/no-task-anonymous'], { cwd: repo });
  write(join(repo, '.dale.json'), JSON.stringify({ nudgeMinutesThreshold: 0 }));
  const env = hookEnv(scratch);
  const input = JSON.stringify({ cwd: repo });
  mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env });
  const nudge = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env }));
  assert.equal(nudge.decision, 'block');

  const state = readState(repo).data;
  assert.match(state.pendingNudgeNoSession.id, /^nudge-[a-f0-9]{20}$/);
  assert.equal(Object.hasOwn(state, 'pendingNudge'), false);
  const repeat = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input, env }));
  assert.deepEqual(repeat, { continue: true }, 'the anonymous cooldown suppresses an immediate repeat');
});

test('work-context reports only active nudge cooldowns, never the legacy flag', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  updateState(repo, (state) => ({
    ...state,
    pendingNudge: true, // legacy repo-wide flag: dead schema, must not surface
    pendingNudgeBySession: {
      'session-a': { id: 'nudge-0123456789abcdef0123', since: Date.now() },
      'session-b': { id: 42, since: 'not-a-number' }, // malformed entry: not counted
      'session-c': { id: 'nudge-fedcba9876543210fedc', since: Date.now() - 3 * 60 * 60 * 1000 }, // expired: not counted
    },
    pendingNudgeNoSession: { id: 'nudge-aaaabbbbccccddddeeee', since: Date.now() }, // anonymous cooldown: counted
  }));
  const context = parseJsonOutput(mustRun(process.execPath, [WORK_CONTEXT], { cwd: repo, env: hookEnv(scratch) }));
  assert.equal(context.state.activeNudgeCooldownCount, 2);
  assert.equal(Object.hasOwn(context.state, 'pendingNudge'), false);
  assert.equal(Object.hasOwn(context.state, 'pendingNudgeSessionCount'), false);
});

test('the shared origin resolver reads and lowercases the configured origin remote', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['remote', 'add', 'origin', 'git@github.com:Acme/Widgets.git'], { cwd: repo });
  const { githubRepositoryFromOrigin } = require('../scripts/github-origin.js');
  assert.equal(githubRepositoryFromOrigin(repo), 'acme/widgets');
});

test('work-context and mark-checked accept =-form option values (B-104)', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const env = hookEnv(scratch);
  mustRun('git', ['switch', '-qc', 'feat/gh-9-eq-form'], { cwd: repo });

  const marked = parseJsonOutput(mustRun(process.execPath, [
    MARK_CHECKED, '--provider=github', '--task=owner/repo#9', '--status=open', '--state=open', '--due=null',
  ], { cwd: repo, env }));
  assert.equal(marked.ok, true);
  assert.equal(marked.cachedTask, 'owner/repo#9');

  const context = parseJsonOutput(mustRun(process.execPath, [
    WORK_CONTEXT, '--branch=feat/gh-9-eq-form',
  ], { cwd: repo, env }));
  assert.equal(context.branch, 'feat/gh-9-eq-form');
  assert.deepEqual(context.state.resolvedTaskRef, { provider: 'github', key: 'owner/repo#9' });
});

test('past-date pending activity compacts into its shard on a later append (B-101)', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const activityDir = join(scratch, 'activity');
  const pendingDir = join(activityDir, '.pending');
  mkdirSync(pendingDir, { recursive: true });
  const { createActivityEvent } = require('../scripts/activity-events.js');
  const yesterday = Date.now() - 24 * 60 * 60 * 1000;
  const stranded = createActivityEvent({
    kind: 'file-edit', ts: yesterday, source: 'hook', repo: '/work/repo', branch: 'main',
    worktree: '/work/repo', tool: 'test', evidence: { path: '/work/repo/stranded.js' },
  });
  const strandedDate = new Date(yesterday).toISOString().slice(0, 10);
  writeFileSync(join(pendingDir, `${strandedDate}-stranded.json`), JSON.stringify(stranded));
  // The load-bearing case: an event whose ONLY copy lives in .pending. A
  // compactor that deleted without flushing would destroy it — this is the
  // property B-101 exists to guarantee.
  const pendingOnly = createActivityEvent({
    kind: 'file-edit', ts: yesterday + 1_000, source: 'hook', repo: '/work/repo', branch: 'main',
    worktree: '/work/repo', tool: 'test', evidence: { path: '/work/repo/pending-only.js' },
  });
  writeFileSync(join(pendingDir, `${strandedDate}-only.json`), JSON.stringify(pendingOnly));
  // A file that parses to zero valid events can never be flushed by anyone
  // and must be deleted deliberately, not re-parsed on every read forever.
  writeFileSync(join(pendingDir, `${strandedDate}-garbage.json`), 'not json at all');
  // Interrupted-flush simulation: the event already reached its shard; a
  // re-flush may duplicate it (readers dedupe by ID) but must not lose it.
  appendFileSync(activityShardPath(activityDir, yesterday), `${JSON.stringify(stranded)}\n`);

  const appendScript = [
    'const state = require(process.argv[1]);',
    "state.appendGlobalActivity(JSON.parse(process.argv[2]));",
  ].join('\n');
  const today = createActivityEvent({
    kind: 'file-edit', ts: Date.now(), source: 'hook', repo: '/work/repo', branch: 'main',
    worktree: '/work/repo', tool: 'test', evidence: { path: '/work/repo/today.js' },
  });
  mustRun(process.execPath, ['-e', appendScript, STORE_MODULE, JSON.stringify(today)], {
    env: { DALE_ACTIVITY_DIR: activityDir },
  });

  assert.deepEqual(readdirSync(pendingDir), [], 'all stranded pending files are gone');
  const events = readActivityLog(activityDir).trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(events.some((event) => event.evidence.path === '/work/repo/stranded.js'));
  assert.ok(events.some((event) => event.evidence.path === '/work/repo/pending-only.js'),
    'the pending-only event must be FLUSHED into its shard, not deleted');
  assert.ok(events.some((event) => event.evidence.path === '/work/repo/today.js'));

  const listScript = [
    'const state = require(process.argv[1]);',
    'process.stdout.write(JSON.stringify(state.readActivityEvents({ sinceTs: 0 })));',
  ].join('\n');
  const listed = parseJsonOutput(mustRun(process.execPath, ['-e', listScript, STORE_MODULE], {
    env: { DALE_ACTIVITY_DIR: activityDir },
  }));
  const strandedReads = listed.filter((event) => event.evidence.path === '/work/repo/stranded.js');
  assert.equal(strandedReads.length, 1, 'a flush duplicate never surfaces twice: readers dedupe by ID');
  assert.equal(listed.filter((event) => event.evidence.path === '/work/repo/pending-only.js').length, 1);
});

test('compaction preserves future-schema pending evidence and yields on contention', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const activityDir = join(scratch, 'activity');
  const pendingDir = join(activityDir, '.pending');
  mkdirSync(pendingDir, { recursive: true });
  const { createActivityEvent } = require('../scripts/activity-events.js');
  const yesterday = Date.now() - 24 * 60 * 60 * 1000;
  const strandedDate = new Date(yesterday).toISOString().slice(0, 10);
  // A newer writer's pending evidence: this reader cannot validate it, but
  // deleting it would erase durable evidence a future reader understands.
  const futureRow = { schemaVersion: 2, id: 'future-pending', kind: 'future-kind', ts: yesterday };
  const futureFile = join(pendingDir, `${strandedDate}-future.json`);
  writeFileSync(futureFile, JSON.stringify(futureRow));

  const appendScript = [
    'const state = require(process.argv[1]);',
    'state.appendGlobalActivity(JSON.parse(process.argv[2]));',
  ].join('\n');
  const today = createActivityEvent({
    kind: 'file-edit', ts: Date.now(), source: 'hook', repo: '/work/repo', branch: 'main',
    worktree: '/work/repo', tool: 'test', evidence: { path: '/work/repo/today.js' },
  });
  mustRun(process.execPath, ['-e', appendScript, STORE_MODULE, JSON.stringify(today)], {
    env: { DALE_ACTIVITY_DIR: activityDir },
  });
  assert.equal(existsSync(futureFile), true, 'future-schema pending evidence must survive compaction');

  // Contended historical shard: a held lock makes the compactor yield fast
  // instead of spending the hook budget queueing behind the lock owner.
  const heldLock = `${activityShardPath(activityDir, yesterday)}.lock`;
  mkdirSync(heldLock, { recursive: true });
  writeFileSync(join(heldLock, 'owner'), `${process.pid}-${Date.now()}-live`);
  const stranded = createActivityEvent({
    kind: 'file-edit', ts: yesterday, source: 'hook', repo: '/work/repo', branch: 'main',
    worktree: '/work/repo', tool: 'test', evidence: { path: '/work/repo/stranded.js' },
  });
  writeFileSync(join(pendingDir, `${strandedDate}-stranded.json`), JSON.stringify(stranded));
  const started = Date.now();
  mustRun(process.execPath, ['-e', appendScript, STORE_MODULE, JSON.stringify({ ...today, ts: today.ts + 1, id: null })], {
    env: { DALE_ACTIVITY_DIR: activityDir },
  });
  assert.ok(Date.now() - started < 3_000, 'a contended historical shard must not consume the hook budget');
  assert.equal(existsSync(join(pendingDir, `${strandedDate}-stranded.json`)), true,
    'the contended date stays pending for the next writer');
});

// B-99/B-R67: hosts and ledger tool attribution are declared by the manifest
// command string, never inferred from stdin shape. These pin the narrowed
// contract so a fallback cannot quietly return.
test('check-progress output shape and commit attribution follow explicit arguments, not stdin shape', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const env = hookEnv(scratch);
  // Both payloads are Cursor-shaped on purpose: under the retired inference
  // they would have selected the cursor stop schema.
  const sessionA = JSON.stringify({ conversation_id: 'argv-host-a', workspace_roots: [repo], cwd: repo });
  const sessionB = JSON.stringify({ conversation_id: 'argv-host-b', workspace_roots: [repo], cwd: repo });

  mustRun(process.execPath, [CHECK_PROGRESS, '--host=cursor', '--tool=cursor'], { cwd: repo, input: sessionA, env });
  mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input: sessionB, env });
  write(join(repo, 'attributed.txt'), 'work\n');
  mustRun('git', ['add', '-A'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'attributed work'], { cwd: repo });
  for (let i = 0; i < 6; i++) write(join(repo, 'newdir', `file-${i}.txt`), `${i}\n`);

  const withHost = parseJsonOutput(mustRun(process.execPath, [
    CHECK_PROGRESS, '--host=cursor', '--tool=cursor',
  ], { cwd: repo, input: sessionA, env }));
  assert.equal(typeof withHost.followup_message, 'string');
  assert.equal('decision' in withHost, false);

  // The reconciled commit event carries the --tool attribution, and the
  // Cursor-shaped stdin no longer selects the cursor stop schema by itself.
  const rows = readActivityLog(env.DALE_ACTIVITY_DIR).trim().split('\n').map((line) => JSON.parse(line));
  const commitRows = rows.filter((row) => row.kind === 'commit');
  assert.ok(commitRows.length > 0, 'expected a reconciled commit event');
  assert.ok(commitRows.some((row) => row.tool === 'cursor'), 'commit attribution follows --tool');

  const withoutHost = parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS], { cwd: repo, input: sessionB, env }));
  assert.equal(withoutHost.decision, 'block');
  assert.equal('followup_message' in withoutHost, false);

  // Session B ran with no --tool: its reconcile of the same commit records an
  // honest 'unknown' rather than the retired 'claude-code' inference default.
  const rowsAfter = readActivityLog(env.DALE_ACTIVITY_DIR).trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(rowsAfter.some((row) => row.kind === 'commit' && row.tool === 'unknown'),
    'absent --tool records unknown commit attribution');
});

test('pause detector reads only the documented prompt field', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const env = hookEnv(scratch);

  const historical = mustRun(process.execPath, [DETECT_PAUSE, '--host=claude'], {
    input: JSON.stringify({ session_id: 'prompt-only', text: 'pause dale' }),
    env,
  });
  assert.equal(historical.stdout, '');
  assert.equal(existsSync(env.DALE_PAUSED_SESSIONS), false);

  const documented = mustRun(process.execPath, [DETECT_PAUSE, '--host=claude'], {
    input: JSON.stringify({ session_id: 'prompt-only', prompt: 'pause dale' }),
    env,
  });
  assert.match(documented.stdout, /paused for this session/);
});

test('the retired --post flag no longer downgrades a primary-checkout block', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  write(join(repo, '.dale.json'), JSON.stringify({ primaryCheckoutGuard: { block: ['.js'] } }));

  const result = run(process.execPath, [GUARD, '--post', '--host=claude'], {
    cwd: repo,
    input: JSON.stringify({
      session_id: 'post-retired',
      cwd: repo,
      tool_input: { file_path: join(repo, 'blocked.js') },
    }),
    env: hookEnv(scratch),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(parseJsonOutput(result).hookSpecificOutput.permissionDecision, 'deny');
});

// #79 P1-1: the pin above covers switch-then-Stop. This covers
// switch-then-EDIT-then-Stop, which lost the commits entirely.
// ensureSessionCommitBaseline replaced the cursor on a branch mismatch
// WITHOUT reconciling the departed branch first, so track-edit's
// PostToolUse call moved the cursor to (B, B-head); at Stop
// reconcileSessionCommits saw cursor.branch === currentBranch, found no
// mismatch, and never looked at A again. A's commits from that turn silently
// never reached the ledger, under-reporting standup / today / work-status.
test('an edit after a mid-turn branch switch still records the departed branch commits', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const env = hookEnv(scratch);
  const session = 'switch-then-edit';
  const input = JSON.stringify({ session_id: session, cwd: repo, model: 'gpt-test' });
  const edit = (file) => mustRun(process.execPath, [TRACK_EDIT, '--tool=codex'], {
    cwd: repo,
    input: JSON.stringify({ session_id: session, cwd: repo, tool_input: { file_path: file } }),
    env,
  });

  mustRun('git', ['switch', '-qc', 'feat/departed'], { cwd: repo });
  mustRun(process.execPath, [CHECK_PROGRESS, '--tool=codex'], { cwd: repo, input, env });

  // Commit on A, inside the turn.
  const onDeparted = join(repo, 'departed.txt');
  write(onDeparted, 'work on the departed branch\n');
  edit(onDeparted);
  mustRun('git', ['add', 'departed.txt'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'work on the departed branch'], { cwd: repo });
  const departedSha = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();

  // Switch to B and edit — this is the PostToolUse call that used to replace
  // the cursor and strand A's commit.
  mustRun('git', ['switch', '-qc', 'feat/arrived'], { cwd: repo });
  const onArrived = join(repo, 'arrived.txt');
  write(onArrived, 'work after the switch\n');
  edit(onArrived);

  // Then commit on B too, and end the turn.
  mustRun('git', ['add', 'arrived.txt'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'work after the switch'], { cwd: repo });
  const arrivedSha = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  mustRun(process.execPath, [CHECK_PROGRESS, '--tool=codex'], { cwd: repo, input, env });

  const commits = readActivityLog(join(scratch, 'activity')).trim().split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((row) => row.kind === 'commit');
  const bySha = new Map(commits.map((row) => [row.entity.sha, row]));

  const departedRow = bySha.get(departedSha);
  assert.ok(departedRow, `the departed branch commit must reach the ledger: ${[...bySha.keys()]}`);
  assert.equal(departedRow.branch, 'feat/departed', 'recorded against the branch it was made on');
  // Recovered commits must carry the caller's real tool label, never 'unknown'
  // — a wrong attribution is a different silent data-quality bug.
  assert.equal(departedRow.tool, 'codex');

  // Reconcile-then-reset, not skip-the-reset: B's same-turn commits must not
  // be traded away for A's.
  const arrivedRow = bySha.get(arrivedSha);
  assert.ok(arrivedRow, `the arrived branch commit must not be lost: ${[...bySha.keys()]}`);
  assert.equal(arrivedRow.branch, 'feat/arrived');

  // Idempotent: the departed reconcile ran in the PostToolUse hook and the
  // Stop hook saw no mismatch, so exactly one row exists per commit.
  assert.equal(commits.filter((row) => row.entity.sha === departedSha).length, 1);
  assert.equal(commits.filter((row) => row.entity.sha === arrivedSha).length, 1);
});

// The prompt hook takes the same non-reset path, so it must attribute the
// commits it recovers just as track-edit does.
test('a prompt after a mid-turn branch switch records the departed commits with its manifest tool', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const env = hookEnv(scratch);
  const session = 'switch-then-prompt';

  mustRun('git', ['switch', '-qc', 'feat/departed'], { cwd: repo });
  mustRun(process.execPath, [CHECK_PROGRESS, '--tool=claude-code'], {
    cwd: repo,
    input: JSON.stringify({ session_id: session, cwd: repo }),
    env,
  });
  write(join(repo, 'departed.txt'), 'work on the departed branch\n');
  mustRun('git', ['add', 'departed.txt'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'work on the departed branch'], { cwd: repo });
  const departedSha = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  mustRun('git', ['switch', '-qc', 'feat/arrived'], { cwd: repo });

  mustRun(process.execPath, [DETECT_PAUSE, '--host=claude', '--tool=claude-code'], {
    cwd: repo,
    input: JSON.stringify({ session_id: session, cwd: repo, prompt: 'keep going please' }),
    env,
  });

  const departedRow = readActivityLog(join(scratch, 'activity')).trim().split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .find((row) => row.kind === 'commit' && row.entity.sha === departedSha);
  assert.ok(departedRow, 'the prompt hook reconciles the departed branch too');
  assert.equal(departedRow.branch, 'feat/departed');
  assert.equal(departedRow.tool, 'claude-code');
});

// An appendGlobalActivity failure during the departed reconcile must NOT
// advance past it: the cursor stays on the departed branch so the Stop hook
// retries, exactly as reconcileSessionCommits already behaves. Advancing here
// would convert a transient write failure into permanent evidence loss.
test('an unwritable ledger leaves the departed-branch cursor for the Stop hook to retry', (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) return; // root ignores the mode
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const env = hookEnv(scratch);
  const session = 'unwritable-departed';
  const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo }).stdout.trim();

  mustRun('git', ['switch', '-qc', 'feat/departed'], { cwd: repo });
  mustRun(process.execPath, [CHECK_PROGRESS, '--tool=codex'], {
    cwd: repo,
    input: JSON.stringify({ session_id: session, cwd: repo }),
    env,
  });
  write(join(repo, 'departed.txt'), 'work on the departed branch\n');
  mustRun('git', ['add', 'departed.txt'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'work on the departed branch'], { cwd: repo });
  mustRun('git', ['switch', '-qc', 'feat/arrived'], { cwd: repo });

  mkdirSync(env.DALE_ACTIVITY_DIR, { recursive: true });
  chmodSync(env.DALE_ACTIVITY_DIR, 0o500);
  const arrived = join(repo, 'arrived.txt');
  write(arrived, 'work after the switch\n');
  mustRun(process.execPath, [TRACK_EDIT, '--tool=codex'], {
    cwd: repo,
    input: JSON.stringify({ session_id: session, cwd: repo, tool_input: { file_path: arrived } }),
    env,
  });

  const stranded = JSON.parse(readFileSync(join(gitDir, 'dale', 'state.json'), 'utf8'));
  assert.equal(stranded.activityCommitCursorBySession[session].branch, 'feat/departed',
    'a failed append must not move the cursor onto the new branch');

  // Once the ledger is writable again the Stop hook picks the same work up.
  chmodSync(env.DALE_ACTIVITY_DIR, 0o700);
  mustRun(process.execPath, [CHECK_PROGRESS, '--tool=codex'], {
    cwd: repo,
    input: JSON.stringify({ session_id: session, cwd: repo }),
    env,
  });
  const recovered = readActivityLog(env.DALE_ACTIVITY_DIR).trim().split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((row) => row.kind === 'commit' && row.branch === 'feat/departed');
  assert.equal(recovered.length, 1, 'the retry records the stranded commit exactly once');
});

// #79 P1-1 follow-up: the departed reconcile above runs inside track-edit,
// which every host manifest kills at five seconds. Appending one commit at a
// time took the activity shard lock once per commit, so a contended ledger
// multiplied a four-second wait by the size of the range — and because the
// reconcile ran BEFORE the file-edit appends, the host killed the hook before
// recording the very edit that triggered it. The whole range must now go under
// one bounded lock, and the edit evidence must be durable regardless.
test('a contended departed-branch reconcile still records the edit that triggered the hook', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const env = hookEnv(scratch);
  const session = 'contended-departed';

  mustRun('git', ['switch', '-qc', 'feat/departed'], { cwd: repo });
  mustRun(process.execPath, [CHECK_PROGRESS, '--tool=codex'], {
    cwd: repo,
    input: JSON.stringify({ session_id: session, cwd: repo }),
    env,
  });

  // Several commits on the departed branch: one lock wait per commit is what
  // used to blow the budget, so the range has to be longer than one.
  const departedShas = [];
  for (const n of [1, 2, 3]) {
    write(join(repo, `departed-${n}.txt`), `work ${n}\n`);
    mustRun('git', ['add', `departed-${n}.txt`], { cwd: repo });
    mustRun('git', ['commit', '-qm', `work ${n}`], { cwd: repo });
    departedShas.push(mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim());
  }
  mustRun('git', ['switch', '-qc', 'feat/arrived'], { cwd: repo });

  // Hold the shard lock with a LIVE owner, so it cannot be reclaimed as stale
  // and every contender must wait out its own timeout.
  const shard = activityShardPath(env.DALE_ACTIVITY_DIR, Date.now());
  const lock = `${shard}.lock`;
  mkdirSync(lock, { recursive: true });
  write(join(lock, 'owner'), `${process.pid}-${Date.now()}-live`);

  const arrived = join(repo, 'arrived.txt');
  write(arrived, 'work after the switch\n');
  const result = run(process.execPath, [TRACK_EDIT, '--tool=codex'], {
    cwd: repo,
    env,
    timeout: 5_000,
    input: JSON.stringify({ session_id: session, cwd: repo, tool_input: { file_path: arrived } }),
  });
  assert.equal(result.status, 0, `track-edit must finish inside the host budget: ${result.stderr}`);

  // Contended appends land as pending files, which readers include immediately.
  const pendingDir = join(env.DALE_ACTIVITY_DIR, '.pending');
  const pending = readdirSync(pendingDir)
    .map((name) => JSON.parse(readFileSync(join(pendingDir, name), 'utf8')));

  const edit = pending.find((event) => event.kind === 'file-edit');
  assert.ok(edit, 'the edit that triggered the hook must be recorded despite the contended ledger');
  assert.equal(edit.evidence.path, arrived);

  // The departed range is not traded away for that ordering — it goes under
  // the same one bounded lock attempt.
  const reconciled = pending.filter((event) => event.kind === 'commit').map((event) => event.entity.sha);
  assert.deepEqual(reconciled.sort(), [...departedShas].sort(),
    'every departed commit is persisted under a single bounded lock attempt');

  // The dirty-file record shares the hook and must survive too.
  assert.equal(readDirtyFiles(repo).includes(arrived), true);
});

test('detached Stop and edits preserve every named branch drift scope', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const env = hookEnv(scratch);
  write(join(repo, '.dale.json'), JSON.stringify({ nudgeDirtyFileThreshold: 3 }));
  mustRun('git', ['switch', '-qc', 'feat/x'], { cwd: repo });
  const headX = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  mustRun('git', ['branch', 'feat/y'], { cwd: repo });
  const now = Date.now();
  const xFiles = [join(repo, 'x-1.js'), join(repo, 'x-2.js')];
  const yFiles = [join(repo, 'y-1.js'), join(repo, 'y-2.js')];
  for (const file of xFiles) appendDirtyFile(repo, file, 'feat/x');
  for (const file of yFiles) appendDirtyFile(repo, file, 'feat/y');
  updateState(repo, (current) => ({
    ...current,
    lastKnownBranch: 'feat/x',
    lastSyncTime: now - 60_000,
    lastSyncCommit: headX,
    suppressedNudgeBaselineByBranch: {
      'feat/y': { lastSyncTime: now - 120_000, lastSyncCommit: headX },
    },
    pendingNudgeBySession: {
      other: { id: 'nudge-00000000000000000000', since: now - 1_000 },
    },
    taskRefByBranch: {
      ...(current.taskRefByBranch || {}),
      null: { provider: 'github', key: 'owner/repo#999' },
    },
  }));

  const driftState = () => {
    const state = readState(repo).data;
    return {
      lastKnownBranch: state.lastKnownBranch,
      lastSyncTime: state.lastSyncTime,
      lastSyncCommit: state.lastSyncCommit,
      suppressedNudgeBaselineByBranch: state.suppressedNudgeBaselineByBranch,
      pendingNudgeBySession: state.pendingNudgeBySession,
      pendingNudgeNoSession: state.pendingNudgeNoSession,
    };
  };
  const beforeDetach = driftState();
  const input = JSON.stringify({ session_id: 'detached-drift', cwd: repo });
  const stop = () => parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS, '--host=claude', '--tool=codex'], {
    cwd: repo, input, env,
  }));

  mustRun('git', ['checkout', '--detach', '-q'], { cwd: repo });
  assert.equal(stop().decision, undefined);
  assert.equal(stop().decision, undefined);
  assert.deepEqual(driftState(), beforeDetach, 'detached Stop changes no drift-owned state');

  const detachedFile = join(repo, 'detached.js');
  write(detachedFile, 'detached\n');
  mustRun(process.execPath, [TRACK_EDIT, '--tool=codex'], {
    cwd: repo,
    input: JSON.stringify({ session_id: 'detached-drift', cwd: repo, tool_input: { file_path: detachedFile } }),
    env,
  });
  assert.equal(stop().decision, undefined);
  assert.deepEqual(driftState(), beforeDetach, 'a detached edit and Stop still preserve named state');
  assert.deepEqual(readDirtyFiles(repo, 'feat/x'), xFiles);
  assert.deepEqual(readDirtyFiles(repo, 'feat/y'), yFiles);
  assert.equal(readDirtyFiles(repo).includes(detachedFile), false, 'detached edits never enter permanent drift rows');
  const detachedActivity = readActivityLog(env.DALE_ACTIVITY_DIR).trim().split('\n')
    .filter(Boolean).map(JSON.parse)
    .find((row) => row.kind === 'file-edit' && row.evidence.path === detachedFile);
  assert.ok(detachedActivity, 'the global typed edit remains observable');
  assert.equal(detachedActivity.branch, null);
  assert.equal(detachedActivity.taskRef, null, 'detached activity ignores a legacy null-key task cache');

  mustRun('git', ['switch', '-q', 'feat/x'], { cwd: repo });
  assert.equal(stop().decision, undefined, 'feat/x restores its own two-file scope');
  assert.deepEqual(readDirtyFiles(repo, 'feat/x'), xFiles);

  mustRun('git', ['switch', '-q', 'feat/y'], { cwd: repo });
  assert.equal(stop().decision, undefined, 'feat/y restores its own two-file scope');
  const thirdY = join(repo, 'y-3.js');
  appendDirtyFile(repo, thirdY, 'feat/y');
  const occurrence = stop();
  assert.equal(occurrence.decision, 'block', JSON.stringify(occurrence));
  assert.match(occurrence.reason, /3 files changed/);
  assert.match(occurrence.reason, /feat\/y/);
  assert.equal(stop().decision, undefined, 'cooldown applies to the real feat/y occurrence');

  mustRun('git', ['switch', '-q', 'feat/x'], { cwd: repo });
  stop();
  mustRun('git', ['switch', '-q', 'feat/y'], { cwd: repo });
  assert.equal(stop().decision, undefined, 'reattachment does not manufacture a cross-branch occurrence');
  assert.equal(stop().decision, undefined, 'the original feat/y occurrence remains cooldown-suppressed');
});

// #82 item 9: a departed branch with SUB-THRESHOLD evidence reported nothing
// and was then cleaned up as if nothing had happened — its branch-tagged dirty
// rows and its baseline cursor both went away. So 4 dirty files on A (remind
// threshold 5), switch to B, return to A, 3 more files, and the aggregate
// 7-file drift never nudged. preserveEvidence already existed for the
// snoozed/ignored case; "nothing to report" now uses it too.
test('sub-threshold work on a departed branch aggregates instead of vanishing', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const env = hookEnv(scratch);
  const stdin = JSON.stringify({ session_id: 'departed-aggregate', cwd: repo });
  // A quiet Stop answers the host's required no-op; a nudge answers with a
  // blocking decision carrying the reason text.
  const stop = () => parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS, '--host=claude'], {
    cwd: repo, input: stdin, env,
  }));

  mustRun('git', ['switch', '-qc', 'feat/aggregate-a'], { cwd: repo });
  assert.equal(stop().decision, undefined, 'the first Stop only establishes a baseline');

  for (let i = 0; i < 4; i++) appendDirtyFile(repo, join(repo, `a-${i}.js`), 'feat/aggregate-a');
  mustRun('git', ['switch', '-qc', 'feat/aggregate-b'], { cwd: repo });
  assert.equal(stop().decision, undefined, '4 files is below the threshold, so the switch reports nothing');

  mustRun('git', ['switch', '-q', 'feat/aggregate-a'], { cwd: repo });
  assert.equal(stop().decision, undefined, 'returning to A is itself just a branch switch');
  assert.equal(readDirtyFiles(repo, 'feat/aggregate-a').length, 4,
    "the departed branch's sub-threshold evidence survived both switches");

  for (let i = 0; i < 3; i++) appendDirtyFile(repo, join(repo, `a-later-${i}.js`), 'feat/aggregate-a');
  const nudge = stop();
  assert.equal(nudge.decision, 'block', JSON.stringify(nudge));
  assert.match(nudge.reason, /7 files changed/, `expected the aggregate to nudge: ${JSON.stringify(nudge)}`);
});

// The bound on that preservation. A linked-and-started branch has every
// file-volume trigger suppressed, so retained dirty rows there can never
// become a reason — and with no nudge, no progress check runs, so mark-checked
// never clears them either. Preserving them would disarm the branch switch,
// the only truncation left, and leave an unbounded dirty.log for every
// subsequent hook fire to read and parse in full.
test('a started branch drops departed evidence no trigger could ever consume', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const env = hookEnv(scratch);
  const branchA = 'feat/cu-abc1234-started';
  const stdin = JSON.stringify({ session_id: 'started-no-hoard', cwd: repo });
  const stop = () => parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS, '--host=claude'], {
    cwd: repo, input: stdin, env,
  }));

  mustRun('git', ['switch', '-qc', branchA], { cwd: repo });
  // Linked AND in progress: the volume triggers are suppressed on both paths.
  mustRun(process.execPath, [
    MARK_CHECKED, '--provider', 'clickup', '--task', 'abc1234', '--status', 'in progress', '--state', 'open', '--due', 'null',
  ], { cwd: repo, env });

  for (let i = 0; i < 4; i++) appendDirtyFile(repo, join(repo, `started-${i}.js`), branchA);
  mustRun('git', ['switch', '-qc', 'feat/started-elsewhere'], { cwd: repo });
  assert.equal(stop().decision, undefined, 'a started task has nothing to report on departure');

  assert.equal(readDirtyFiles(repo, branchA).length, 0,
    'rows no trigger can consume are cleared on the switch, not aggregated forever');
  assert.equal(
    Object.hasOwn(readState(repo).data.suppressedNudgeBaselineByBranch || {}, branchA),
    false,
    'and no baseline cursor is retained for that branch either',
  );
});

// #82 item 9: one Stop invocation used to resolve the same repository root
// about five times — the disabled check, the commit reconciler (twice, via its
// own baseline write), and the drift check each re-ran `rev-parse
// --show-toplevel` and re-read the layered config for themselves, inside a
// five-second host budget shared with every other probe.
test('one Stop invocation resolves each repository root exactly once', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const other = initRepo(scratch, 'other-repo');
  const env = hookEnv(scratch);
  const sessionId = 'root-resolution-count';
  // A second repository this session touched, so the multi-repo loop runs too.
  appendActivityLog(env.DALE_ACTIVITY_DIR, `${JSON.stringify({
    ts: Date.now() - 60_000, repo: other, branch: 'master', sessionId,
    kind: 'file-edit', evidence: { path: join(other, 'README.md') }, tool: 'test',
  })}\n`);

  // A git that records every invocation and then defers to the real one. The
  // stub's own directory is stripped from PATH for the exec so it cannot
  // recurse into itself.
  const bin = join(scratch, 'bin');
  const probeLog = join(scratch, 'git-probes.log');
  mkdirSync(bin, { recursive: true });
  writeExecutable(bin, 'git', [
    `printf '%s\\n' "$*" >> '${probeLog}'`,
    `PATH="$DALE_TEST_REAL_PATH" exec git "$@"`,
  ].join('\n'));

  mustRun(process.execPath, [CHECK_PROGRESS, '--host=claude'], {
    cwd: repo,
    input: JSON.stringify({ session_id: sessionId, cwd: repo }),
    env: { ...env, PATH: `${bin}:${process.env.PATH}`, DALE_TEST_REAL_PATH: process.env.PATH },
  });

  const probes = readFileSync(probeLog, 'utf8').split('\n').filter(Boolean);
  const rootResolutions = probes.filter((line) => line.includes('rev-parse --show-toplevel'));
  assert.equal(rootResolutions.length, 2,
    `one root resolution per repository (cwd repo + one session repo), got:\n${probes.join('\n')}`);
});

// The suppressed-baseline map is written on every departure that leaves
// unresolved evidence, and it lives in state.json, which every hook fire
// parses. It is bounded newest-first, the same way session commit cursors are.
test('preserved departed-branch baselines stay bounded, newest first', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const env = hookEnv(scratch);
  const stdin = JSON.stringify({ session_id: 'baseline-cap', cwd: repo });
  const stop = () => mustRun(process.execPath, [CHECK_PROGRESS, '--host=claude'], { cwd: repo, input: stdin, env });

  mustRun('git', ['switch', '-qc', 'feat/cap-a'], { cwd: repo });
  stop();

  // 60 preserved baselines, oldest first, seeded directly: reaching this many
  // through real branch switches would test the harness, not the bound.
  const seeded = Object.fromEntries(Array.from({ length: 60 }, (unused, index) => (
    [`feat/seeded-${String(index).padStart(3, '0')}`, { lastSyncTime: 1_700_000_000_000 + index, lastSyncCommit: null }]
  )));
  updateState(repo, (current) => ({ ...current, suppressedNudgeBaselineByBranch: seeded }));

  mustRun('git', ['switch', '-qc', 'feat/cap-b'], { cwd: repo });
  stop();

  const kept = readState(repo).data.suppressedNudgeBaselineByBranch;
  const names = Object.keys(kept).sort();
  assert.equal(names.length, 50, `expected the map to be capped, got ${names.length}`);
  assert.equal(names[0], 'feat/seeded-010', 'the oldest baselines are the ones evicted');
  assert.equal(names[names.length - 1], 'feat/seeded-059', 'the newest baseline is kept');
});

test('work-context does not leak all-branch dirty files on detached HEAD', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const env = { ...hookEnv(scratch), PATH: '/usr/bin:/bin' };
  const branch = mustRun('git', ['branch', '--show-current'], { cwd: repo }).stdout.trim();
  const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo }).stdout.trim();
  write(join(gitDir, 'dale', 'dirty.log'), `${branch}\tREADME.md\n`);

  mustRun('git', ['checkout', '--detach', '-q', 'HEAD'], { cwd: repo });
  const context = parseJsonOutput(mustRun(process.execPath, [WORK_CONTEXT], { cwd: repo, env }));
  assert.equal(context.branch, '');
  assert.equal(context.workingTreeAvailable, true);
  assert.deepEqual(context.state.dirtyFiles, []);
  assert.equal(context.state.resolvedTaskRef, null);
});

test('mark-checked rejects blank or uncanonicalizable task refs and distinguishes detached HEAD', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const env = hookEnv(scratch);

  const blankTask = run(process.execPath, [
    MARK_CHECKED, '--task', '   ', '--provider', 'clickup', '--status', 'in progress', '--state', 'open', '--due', 'null',
  ], { cwd: repo, env });
  assert.equal(blankTask.status, 2);
  assert.equal(parseJsonOutput(blankTask).error.code, 'INVALID_INPUT');

  const badGithub = run(process.execPath, [
    MARK_CHECKED, '--task', 'not-an-issue', '--provider', 'github', '--status', 'open', '--state', 'open', '--due', 'null',
  ], { cwd: repo, env });
  assert.equal(badGithub.status, 2);
  assert.equal(parseJsonOutput(badGithub).error.code, 'INVALID_INPUT');

  mustRun('git', ['checkout', '--detach', '-q', 'HEAD'], { cwd: repo });
  const detached = run(process.execPath, [MARK_CHECKED], { cwd: repo, env });
  assert.equal(detached.status, 2);
  assert.equal(parseJsonOutput(detached).error.code, 'DETACHED_HEAD');
});

test('departed branch honors cooldown and default-branch parity; active branch omits "despite real progress" without edits or commits', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const env = hookEnv(scratch);
  const defaultBranch = mustRun('git', ['branch', '--show-current'], { cwd: repo }).stdout.trim();
  const head = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  const oldSync = Date.now() - 45 * 60 * 1000;
  const stop = (sessionId) => parseJsonOutput(mustRun(process.execPath, [CHECK_PROGRESS, '--host=claude'], {
    cwd: repo,
    input: JSON.stringify({ session_id: sessionId, cwd: repo }),
    env,
  }));

  // 1. Active branch: elapsed time >= threshold, cached "to do", 0 edits, 0 commits -> must NOT claim "despite real progress".
  mustRun('git', ['switch', '-qc', 'feat/idle-todo'], { cwd: repo });
  updateState(repo, () => ({
    lastKnownBranch: 'feat/idle-todo',
    lastSyncTime: oldSync,
    lastSyncCommit: head,
    taskRefByBranch: { 'feat/idle-todo': { provider: 'clickup', key: 'dev-99' } },
    taskStatusByBranch: { 'feat/idle-todo': 'to do' },
    taskStateByBranch: { 'feat/idle-todo': 'open' },
  }));
  const idleNudge = stop('sess-idle');
  assert.equal(idleNudge.decision, 'block');
  assert.doesNotMatch(idleNudge.reason, /despite real progress/);

  // 2. Departed branch cooldown: switching away immediately after a nudge in the same session must NOT re-nudge the same finding.
  mustRun('git', ['switch', '-qc', 'feat/next-branch'], { cwd: repo });
  const cooledDepart = stop('sess-idle');
  assert.equal(cooledDepart.continue, true, 'departed branch must honor active session pending-nudge cooldown');

  // 3. Departed default branch parity: 1 dirty file (< threshold 5) + elapsed time >= threshold must NOT fire reconcile-overdue on default branch.
  mustRun('git', ['switch', '-q', defaultBranch], { cwd: repo });
  updateState(repo, () => ({
    lastKnownBranch: defaultBranch,
    lastSyncTime: oldSync,
    lastSyncCommit: head,
  }), { clearDirty: true });
  appendDirtyFile(repo, join(repo, 'one-file.txt'), defaultBranch);
  mustRun('git', ['switch', '-qc', 'feat/after-default'], { cwd: repo });
  const departedDefault = stop('sess-default');
  assert.equal(departedDefault.continue, true, 'departed default branch below file threshold must not fire reconcile-overdue');
});

test('recordActiveFindings retains active findings across repositories in the same session', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const nudgesPath = join(scratch, 'nudges.json');
  const script = `
    const nudges = require(${JSON.stringify(join(PROJECT_ROOT, 'hooks', 'nudges.js'))});
    const now = Date.now();
    const mk = (repoPath, branch, observedAt = now) => nudges.createFinding({
      sessionId: 'multi-repo-sess',
      repoPath,
      branch,
      taskRef: null,
      reasons: [nudges.createReason('work.commit-landed', 'commit landed', {}, 'head:a->b')],
      observedAt,
      nudgeMode: 'remind',
      config: {},
    });
    nudges.recordActiveFindings('multi-repo-sess', [mk('/tmp/repo-a', 'feat/a', now)], now);
    nudges.recordActiveFindings('multi-repo-sess', [mk('/tmp/repo-b', 'feat/b', now + 10)], now + 10);
    const both = nudges.sessionControls('multi-repo-sess', now + 20).active.map((f) => f.scope.repository).sort();
    nudges.recordActiveFindings('multi-repo-sess', [mk('/tmp/repo-a', 'feat/a2', now + 30)], now + 30);
    const afterUpdate = nudges.sessionControls('multi-repo-sess', now + 40).active.map((f) => [f.scope.repository, f.scope.branch]).sort();
    process.stdout.write(JSON.stringify({ both, afterUpdate }));
  `;
  const result = parseJsonOutput(mustRun(process.execPath, ['-e', script], {
    env: { DALE_NUDGE_STATE: nudgesPath },
  }));
  assert.deepEqual(result.both, ['/tmp/repo-a', '/tmp/repo-b']);
  assert.deepEqual(result.afterUpdate, [['/tmp/repo-a', 'feat/a2'], ['/tmp/repo-b', 'feat/b']]);
});

test('primary-checkout guard blocks configured multi-dot extensions like .d.ts', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const env = hookEnv(scratch);
  write(join(repo, '.dale.json'), JSON.stringify({
    primaryCheckoutGuard: { block: ['.d.ts'], warnOthers: false },
  }));

  const blocked = parseJsonOutput(mustRun(process.execPath, [GUARD, '--host=claude'], {
    cwd: repo,
    env,
    input: JSON.stringify({
      session_id: 'multidot-test',
      cwd: repo,
      tool_name: 'Write',
      tool_input: { file_path: join(repo, 'types.d.ts') },
    }),
  }));
  assert.equal(blocked.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(blocked.hookSpecificOutput?.permissionDecisionReason || '', /\.d\.ts/);

  const allowed = mustRun(process.execPath, [GUARD, '--host=claude'], {
    cwd: repo,
    env,
    input: JSON.stringify({
      session_id: 'multidot-test',
      cwd: repo,
      tool_name: 'Write',
      tool_input: { file_path: join(repo, 'index.ts') },
    }),
  });
  assert.equal(allowed.stdout, '', 'plain .ts must not be blocked when only .d.ts is configured');
});
