import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';

import { PROJECT_ROOT, appendActivityLog, initRepo, mustRun, parseJsonOutput, run, tempDir, write, writeExecutable } from './helpers.mjs';

const PARK_WORK = join(PROJECT_ROOT, 'scripts', 'park-work.mjs');

function parkEnv(scratch) {
  return {
    DALE_HANDOFFS: join(scratch, 'handoffs.json'),
    DALE_ACTIVITY_DIR: join(scratch, 'activity'),
    DALE_GLOBAL_CONFIG: join(scratch, 'global-config.json'),
  };
}

function readStore(env) {
  return JSON.parse(readFileSync(env.DALE_HANDOFFS, 'utf8'));
}

test('parking records local facts durably without changing Git state', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = parkEnv(scratch);
  const head = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  const statusBefore = mustRun('git', ['status', '--porcelain'], { cwd: repo }).stdout;

  const result = mustRun(process.execPath, [
    PARK_WORK, '--next-step=wire the retry path, then rerun the suite', '--blocker=waiting on the API contract',
  ], { cwd: repo, env });
  const output = parseJsonOutput(result);
  assert.equal(output.ok, true);
  assert.deepEqual(output.warnings, []);
  const snapshot = output.parked;
  assert.equal(snapshot.worktree, repo);
  assert.equal(snapshot.repo, repo);
  assert.equal(snapshot.head, head);
  assert.equal(snapshot.gitOperationInProgress, null);
  assert.equal(snapshot.nextStep, 'wire the retry path, then rerun the suite');
  assert.equal(snapshot.blocker, 'waiting on the API contract');
  assert.equal(snapshot.taskRef, null);
  assert.deepEqual(snapshot.dirty.staged, { count: 0, paths: [], truncated: false });

  // Durable, keyed by (worktree, branch), private, and Git untouched.
  const store = readStore(env);
  assert.equal(store.schemaVersion, 1);
  assert.ok(store.snapshots[JSON.stringify([repo, snapshot.branch])]);
  assert.equal(statSync(env.DALE_HANDOFFS).mode & 0o777, 0o600);
  assert.equal(mustRun('git', ['status', '--porcelain'], { cwd: repo }).stdout, statusBefore);
  assert.equal(mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim(), head);
});

test('dirty parking captures staged, unstaged, untracked, rename, and newline paths byte-exact', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = parkEnv(scratch);

  write(join(repo, 'tracked.txt'), 'v1\n');
  mustRun('git', ['add', 'tracked.txt'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'add tracked'], { cwd: repo });
  mustRun('git', ['mv', 'tracked.txt', 'renamed tracked.txt'], { cwd: repo });
  write(join(repo, 'README.md'), '# fixture edited\n');
  write(join(repo, 'line\nbreak.txt'), 'odd\n');

  const output = parseJsonOutput(mustRun(process.execPath, [
    PARK_WORK, '--next-step=resolve the rename fallout',
  ], { cwd: repo, env }));
  assert.deepEqual(output.parked.dirty.staged.paths, ['renamed tracked.txt']);
  assert.deepEqual(output.parked.dirty.unstaged.paths, ['README.md']);
  assert.deepEqual(output.parked.dirty.untracked.paths, ['line\nbreak.txt']);
});

test('re-parking replaces only its own key and preserves foreign entries verbatim', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = parkEnv(scratch);
  const futureSnapshot = { schemaVersion: 99, holographic: true };
  write(env.DALE_HANDOFFS, JSON.stringify({
    schemaVersion: 1,
    keepMe: 'unrelated-top-level',
    snapshots: { '["other","branch"]': futureSnapshot },
  }));

  mustRun(process.execPath, [PARK_WORK, '--next-step=first pass'], { cwd: repo, env });
  const second = parseJsonOutput(mustRun(process.execPath, [
    PARK_WORK, '--next-step=second pass',
  ], { cwd: repo, env }));

  const store = readStore(env);
  assert.equal(store.keepMe, 'unrelated-top-level');
  assert.deepEqual(store.snapshots['["other","branch"]'], futureSnapshot);
  const ownKeys = Object.keys(store.snapshots).filter((key) => key.includes(repo));
  assert.equal(ownKeys.length, 1, 'one snapshot per worktree+branch');
  assert.equal(store.snapshots[ownKeys[0]].nextStep, 'second pass');
  assert.equal(second.parked.nextStep, 'second pass');
});

test('parallel worktrees park under isolated keys', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = parkEnv(scratch);
  const linked = join(scratch, 'linked-worktree');
  mustRun('git', ['worktree', 'add', '-q', '-b', 'feat/gh-9-linked', linked], { cwd: repo });
  const linkedReal = realpathSync(linked);

  mustRun(process.execPath, [PARK_WORK, '--next-step=main checkout step'], { cwd: repo, env });
  const linkedOutput = parseJsonOutput(mustRun(process.execPath, [
    PARK_WORK, '--next-step=linked worktree step',
  ], { cwd: linkedReal, env }));

  assert.equal(linkedOutput.parked.worktree, linkedReal);
  assert.equal(linkedOutput.parked.repo, repo, 'linked worktree records the main repository root');
  const store = readStore(env);
  assert.equal(Object.keys(store.snapshots).length, 2);
  assert.equal(store.snapshots[JSON.stringify([linkedReal, 'feat/gh-9-linked'])].nextStep, 'linked worktree step');
});

test('detached HEAD, non-repo, and invalid arguments fail explicitly', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = parkEnv(scratch);

  mustRun('git', ['checkout', '-q', '--detach'], { cwd: repo });
  const detached = run(process.execPath, [PARK_WORK, '--next-step=anything'], { cwd: repo, env });
  assert.equal(detached.status, 2);
  assert.match(parseJsonOutput(detached).error.message, /detached HEAD/);

  const outside = tempDir();
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const noRepo = run(process.execPath, [PARK_WORK, '--next-step=anything'], { cwd: outside, env });
  assert.equal(noRepo.status, 2);
  assert.match(parseJsonOutput(noRepo).error.message, /not inside a Git repository/);

  for (const [args, message] of [
    [[], /--next-step is required/],
    [['--next-step=x', '--provider=github'], /--provider and --task must be supplied together/],
    [['--next-step=x', '--provider=github', '--task=not a ref'], /unrecognized --provider\/--task/],
    [['--next-step=x', '--test-status=pass'], /--test-status requires --test-command/],
    [['--next-step=x', '--test-command=npm test', '--test-status=maybe'], /--test-status must be pass or fail/],
    [[`--next-step=${'x'.repeat(2001)}`], /exceeds 2000 characters/],
    [['--next-step=x', '--surprise=1'], /Unknown option/],
  ]) {
    const result = run(process.execPath, [PARK_WORK, ...args], { cwd: outside, env });
    assert.equal(result.status, 2, JSON.stringify(args));
    assert.match(parseJsonOutput(result).error.message, message);
  }
  assert.equal(existsSync(env.DALE_HANDOFFS), false, 'no failure writes a snapshot');
});

test('an in-progress merge is recorded, not blocked', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = parkEnv(scratch);

  mustRun('git', ['switch', '-qc', 'feat/conflict'], { cwd: repo });
  write(join(repo, 'README.md'), 'branch side\n');
  mustRun('git', ['commit', '-qam', 'branch side'], { cwd: repo });
  mustRun('git', ['switch', '-q', '-'], { cwd: repo });
  write(join(repo, 'README.md'), 'main side\n');
  mustRun('git', ['commit', '-qam', 'main side'], { cwd: repo });
  const merge = run('git', ['merge', 'feat/conflict'], { cwd: repo });
  assert.notEqual(merge.status, 0, 'merge conflicts');

  const output = parseJsonOutput(mustRun(process.execPath, [
    PARK_WORK, '--next-step=resolve the README conflict toward the branch wording',
  ], { cwd: repo, env }));
  assert.equal(output.parked.gitOperationInProgress, 'merge');
});

test('tool, session, and last activity come from the ledger with explicit overrides winning', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = parkEnv(scratch);
  const branch = mustRun('git', ['branch', '--show-current'], { cwd: repo }).stdout.trim();
  const ts = Date.now() - 60_000;
  appendActivityLog(env.DALE_ACTIVITY_DIR, [
    { ts: ts - 1000, repo, worktree: repo, branch, kind: 'file-edit', evidence: { path: join(repo, 'old.js') }, tool: 'codex', sessionId: 'older-session' },
    { ts, repo, worktree: repo, branch, kind: 'file-edit', evidence: { path: join(repo, 'new.js') }, tool: 'cursor', sessionId: 'newest-session' },
    { ts: ts + 5000, repo: '/elsewhere', worktree: '/elsewhere', branch, kind: 'file-edit', evidence: { path: '/elsewhere/x.js' }, tool: 'claude-code', sessionId: 'other-repo' },
  ].map((entry) => JSON.stringify(entry)).join('\n'));

  const derived = parseJsonOutput(mustRun(process.execPath, [
    PARK_WORK, '--next-step=continue in the newest session',
  ], { cwd: repo, env }));
  assert.equal(derived.parked.tool, 'cursor');
  assert.equal(derived.parked.sessionId, 'newest-session');
  assert.equal(derived.parked.lastActivityTs, ts);

  const overridden = parseJsonOutput(mustRun(process.execPath, [
    PARK_WORK, '--next-step=continue elsewhere', '--tool=claude-code', '--session=explicit-session',
  ], { cwd: repo, env }));
  assert.equal(overridden.parked.tool, 'claude-code');
  assert.equal(overridden.parked.sessionId, 'explicit-session');
  assert.equal(overridden.parked.lastActivityTs, ts, 'ledger recency stays even when identity is overridden');
});

test('tool and session overrides are rejected on write when a read would drop them', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = parkEnv(scratch);

  // The store's read side charset-checks these fields, so an override that
  // is merely short enough was accepted, written, and then silently dropped
  // by every read — resume reported `tool: null` and nothing said why.
  for (const argument of ['--tool=Claude Code', '--session=session/with/slashes', '--tool=tab\there']) {
    const result = run(process.execPath, [PARK_WORK, '--next-step=continue', argument], { cwd: repo, env });
    assert.equal(result.status, 2, argument);
    assert.match(parseJsonOutput(result).error.message, /letters, digits, dot, underscore or hyphen/);
  }
  const tooLong = run(process.execPath, [
    PARK_WORK, '--next-step=continue', `--tool=${'a'.repeat(201)}`,
  ], { cwd: repo, env });
  assert.equal(tooLong.status, 2);
  assert.match(parseJsonOutput(tooLong).error.message, /exceeds 200 characters/);
  assert.equal(existsSync(env.DALE_HANDOFFS), false, 'a refused invocation writes nothing');

  const accepted = parseJsonOutput(mustRun(process.execPath, [
    PARK_WORK, '--next-step=continue', '--tool=claude-code', '--session=Session_1.2-3',
  ], { cwd: repo, env }));
  assert.equal(accepted.parked.tool, 'claude-code');
  assert.equal(accepted.parked.sessionId, 'Session_1.2-3');
});

test('the cached branch task ref is recorded and an explicit reference overrides it', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = parkEnv(scratch);
  const branch = mustRun('git', ['branch', '--show-current'], { cwd: repo }).stdout.trim();
  const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo }).stdout.trim();
  write(join(gitDir, 'dale', 'state.json'), JSON.stringify({
    taskRefByBranch: { [branch]: { provider: 'clickup', key: 'abc1234' } },
  }));

  const cached = parseJsonOutput(mustRun(process.execPath, [
    PARK_WORK, '--next-step=push the branch',
  ], { cwd: repo, env }));
  assert.deepEqual(cached.parked.taskRef, { provider: 'clickup', key: 'abc1234' });

  const explicit = parseJsonOutput(mustRun(process.execPath, [
    PARK_WORK, '--next-step=push the branch', '--provider=github', '--task=Acme/Repo#42',
  ], { cwd: repo, env }));
  assert.deepEqual(explicit.parked.taskRef, { provider: 'github', key: 'acme/repo#42' });
});

test('oversized dirty listings are bounded with honest counts', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = parkEnv(scratch);
  for (let i = 0; i < 250; i++) write(join(repo, 'bulk', `file-${String(i).padStart(3, '0')}.txt`), `${i}\n`);

  const output = parseJsonOutput(mustRun(process.execPath, [
    PARK_WORK, '--next-step=commit the generated fixtures in batches',
  ], { cwd: repo, env }));
  const { untracked } = output.parked.dirty;
  assert.equal(untracked.count, 250);
  assert.equal(untracked.paths.length, 200);
  assert.equal(untracked.truncated, true);
});

test('an unreadable handoff store is set aside, never overwritten in place', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = parkEnv(scratch);
  mkdirSync(scratch, { recursive: true });
  writeFileSync(env.DALE_HANDOFFS, 'not json{{{');

  const output = parseJsonOutput(mustRun(process.execPath, [
    PARK_WORK, '--next-step=recover gracefully',
  ], { cwd: repo, env }));
  assert.equal(output.ok, true);
  const warning = output.warnings.find((entry) => entry.includes('set aside'));
  assert.ok(warning, 'recovery is reported');
  const asidePath = warning.match(/set aside at (.+)$/)[1];
  assert.equal(readFileSync(asidePath, 'utf8'), 'not json{{{', 'original bytes preserved');
  assert.equal(readStore(env).snapshots ? Object.keys(readStore(env).snapshots).length : 0, 1);
});

test('parking works on an unborn branch with a null HEAD', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = join(scratch, 'unborn');
  mkdirSync(repo);
  mustRun('git', ['init', '-q', repo]);
  const repoReal = realpathSync(repo);
  const env = parkEnv(scratch);
  write(join(repoReal, 'draft.txt'), 'first bytes\n');

  const result = mustRun(process.execPath, [
    PARK_WORK, '--next-step=make the first commit',
  ], { cwd: repoReal, env });
  assert.equal(result.stderr, '', 'probe noise stays off stderr');
  const output = parseJsonOutput(result);
  assert.equal(output.parked.head, null);
  assert.deepEqual(output.parked.dirty.untracked.paths, ['draft.txt']);
});

test('the store read API filters malformed and future entries, newest first, and refuses invalid writes', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const env = parkEnv(scratch);
  write(env.DALE_HANDOFFS, JSON.stringify({
    schemaVersion: 1,
    snapshots: {
      a: { schemaVersion: 1, worktree: '/w/a', branch: 'main', parkedAt: 100, nextStep: 'older' },
      b: { schemaVersion: 1, worktree: '/w/b', branch: 'main', parkedAt: 200, nextStep: 'newer' },
      future: { schemaVersion: 99, worktree: '/w/f', branch: 'main', parkedAt: 300, nextStep: 'from the future' },
      malformed: { worktree: '/w/m', branch: 'main', parkedAt: 400 },
    },
  }));
  const script = [
    'const store = await import(process.argv[1]);',
    'const listed = store.listHandoffSnapshots().map((entry) => entry.nextStep);',
    'const refused = store.saveHandoffSnapshot({ nextStep: "no worktree" });',
    'process.stdout.write(JSON.stringify({ listed, refused }));',
  ].join('\n');
  const result = parseJsonOutput(mustRun(process.execPath, [
    '--input-type=module', '-e', script, join(PROJECT_ROOT, 'scripts', 'handoff-store.mjs'),
  ], { env }));
  assert.deepEqual(result.listed, ['newer', 'older'], 'future and malformed entries filtered; newest first');
  assert.equal(result.refused.saved, false);
  assert.match(result.refused.error, /malformed handoff snapshot/);
});

test('a store written by a newer DALE is refused untouched; a non-record snapshots field is set aside', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = parkEnv(scratch);

  const futureStore = JSON.stringify({ schemaVersion: 99, snapshots: { keep: { future: true } } });
  write(env.DALE_HANDOFFS, futureStore);
  const refused = run(process.execPath, [PARK_WORK, '--next-step=anything'], { cwd: repo, env });
  assert.equal(refused.status, 2);
  assert.match(parseJsonOutput(refused).error.message, /newer DALE/);
  assert.equal(readFileSync(env.DALE_HANDOFFS, 'utf8'), futureStore, 'future store byte-untouched');

  const arrayStore = JSON.stringify({ schemaVersion: 1, snapshots: [{ wasHere: true }] });
  writeFileSync(env.DALE_HANDOFFS, arrayStore);
  const output = parseJsonOutput(mustRun(process.execPath, [PARK_WORK, '--next-step=recover'], { cwd: repo, env }));
  const warning = output.warnings.find((entry) => entry.includes('set aside'));
  assert.ok(warning, 'non-record snapshots is corruption, not silent loss');
  assert.equal(readFileSync(warning.match(/set aside at (.+)$/)[1], 'utf8'), arrayStore);
});

test('repository-local GIT_* environment cannot redirect the snapshot', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const target = realpathSync(initRepo(scratch, 'target'));
  const decoy = realpathSync(initRepo(scratch, 'decoy'));
  // #79 P1-5: the cached task ref was the one field that escaped the env
  // strip. readState resolves its own location by running git with the
  // AMBIENT environment, and git honors GIT_DIR over cwd — so with a decoy
  // GIT_DIR set (git hooks and some IDE wrappers set exactly this) park-work
  // recorded the DECOY's ref while every other field described the target.
  // Both repositories are on the same branch name here because that is the
  // trivially-colliding case that made the wrong ref durable.
  const branch = mustRun('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: target }).stdout.trim();
  for (const [repo, key] of [[target, 'target-key'], [decoy, 'decoy-key']]) {
    const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo }).stdout.trim();
    write(join(gitDir, 'dale', 'state.json'), JSON.stringify({
      taskRefByBranch: { [branch]: { provider: 'github', key: `acme/widgets#${key === 'target-key' ? 11 : 22}` } },
    }));
  }
  const env = {
    ...parkEnv(scratch),
    GIT_DIR: join(decoy, '.git'),
    GIT_WORK_TREE: decoy,
  };
  const output = parseJsonOutput(mustRun(process.execPath, [
    PARK_WORK, '--next-step=bind to the repo I was pointed at',
  ], { cwd: target, env }));
  assert.equal(output.parked.worktree, target);
  assert.deepEqual(output.parked.taskRef, { provider: 'github', key: 'acme/widgets#11' },
    'the cached task ref must come from the target repository, not the decoy');
});

test('a failed working-tree probe parks partially with dirty: null', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = parkEnv(scratch);
  const realGit = mustRun('/usr/bin/env', ['which', 'git']).stdout.trim();
  const bin = join(scratch, 'bin');
  mkdirSync(bin);
  writeExecutable(bin, 'git', [
    'for arg in "$@"; do',
    '  if [ "$arg" = "status" ]; then exit 97; fi',
    'done',
    'exec "$DALE_TEST_GIT" "$@"',
  ].join('\n'));

  const result = run(process.execPath, [PARK_WORK, '--next-step=park despite the broken probe'], {
    cwd: repo,
    env: { ...env, PATH: `${bin}:${process.env.PATH}`, DALE_TEST_GIT: realGit },
  });
  assert.equal(result.status, 1, result.stderr);
  const output = parseJsonOutput(result);
  assert.equal(output.parked.dirty, null);
  assert.ok(output.warnings.some((entry) => entry.includes('not a clean tree')));
});

test('in-progress operations are detected in linked worktrees and mid-sequence', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = parkEnv(scratch);
  const linked = join(scratch, 'seq-worktree');
  mustRun('git', ['worktree', 'add', '-q', '-b', 'feat/seq', linked], { cwd: repo });
  const linkedReal = realpathSync(linked);
  const linkedGitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: linkedReal }).stdout.trim();

  // A multi-commit sequence between conflicts leaves only the sequencer dir.
  mkdirSync(join(linkedGitDir, 'sequencer'), { recursive: true });
  const output = parseJsonOutput(mustRun(process.execPath, [
    PARK_WORK, '--next-step=finish the cherry-pick sequence',
  ], { cwd: linkedReal, env }));
  assert.equal(output.parked.gitOperationInProgress, 'sequencer');
});

test('upstream tracking facts are captured when present and null when absent', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const origin = realpathSync(initRepo(scratch, 'origin-repo'));
  const env = parkEnv(scratch);
  const clone = join(scratch, 'clone');
  mustRun('git', ['clone', '-q', origin, clone]);
  const cloneReal = realpathSync(clone);
  mustRun('git', ['config', 'user.name', 'Test User'], { cwd: cloneReal });
  mustRun('git', ['config', 'user.email', 'test@example.com'], { cwd: cloneReal });
  write(join(cloneReal, 'ahead.txt'), 'local only\n');
  mustRun('git', ['add', 'ahead.txt'], { cwd: cloneReal });
  mustRun('git', ['commit', '-qm', 'ahead of upstream'], { cwd: cloneReal });

  const branch = mustRun('git', ['branch', '--show-current'], { cwd: cloneReal }).stdout.trim();
  const tracked = parseJsonOutput(mustRun(process.execPath, [
    PARK_WORK, '--next-step=push before switching',
  ], { cwd: cloneReal, env }));
  assert.deepEqual(tracked.parked.upstream, { name: `origin/${branch}`, ahead: 1, behind: 0 });

  const untracked = parseJsonOutput(mustRun(process.execPath, [
    PARK_WORK, '--next-step=no upstream yet',
  ], { cwd: origin, env }));
  assert.equal(untracked.parked.upstream, null);
});

test('--repo parks a repository from outside it and rejects a missing path', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = parkEnv(scratch);
  const elsewhere = tempDir();
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));

  const output = parseJsonOutput(mustRun(process.execPath, [
    PARK_WORK, `--repo=${repo}`, '--next-step=park from elsewhere',
  ], { cwd: elsewhere, env }));
  assert.equal(output.parked.worktree, repo);

  const missing = run(process.execPath, [
    PARK_WORK, `--repo=${join(scratch, 'nope')}`, '--next-step=x',
  ], { cwd: elsewhere, env });
  assert.equal(missing.status, 2);
  assert.match(parseJsonOutput(missing).error.message, /--repo path does not exist/);
});

test('concurrent parks on different branches both land', async (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = parkEnv(scratch);
  const linked = join(scratch, 'race-worktree');
  mustRun('git', ['worktree', 'add', '-q', '-b', 'feat/race', linked], { cwd: repo });
  const linkedReal = realpathSync(linked);

  const children = [repo, linkedReal].map((cwd, index) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [PARK_WORK, `--next-step=racer ${index}`], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve(null) : reject(new Error(`racer ${index}: ${code} ${stderr}`))));
  }));
  await Promise.all(children);
  assert.equal(Object.keys(readStore(env).snapshots).length, 2);
});

test('a snapshot with hundreds of long dirty paths survives a pipe intact', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = realpathSync(initRepo(scratch));
  const env = parkEnv(scratch);
  const deep = join(repo, 'p'.repeat(180), 'q'.repeat(180));
  for (let i = 0; i < 200; i++) write(join(deep, `${'f'.repeat(120)}-${i}.txt`), `${i}\n`);

  const result = mustRun(process.execPath, [
    PARK_WORK, '--next-step=commit the deep fixtures',
  ], { cwd: repo, env, maxBuffer: 8 * 1024 * 1024 });
  assert.ok(result.stdout.length > 65_536, 'the fixture must exceed one pipe buffer');
  parseJsonOutput(result); // throws on truncation
});
