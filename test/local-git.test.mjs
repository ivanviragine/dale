import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { initRepo, mustRun, tempDir, write, writeExecutable } from './helpers.mjs';
import { inspectLocalCheckout, localGitTimeoutMs } from '../scripts/local-git.mjs';

test('local Git timeout accepts only bounded environment overrides', () => {
  assert.equal(localGitTimeoutMs({}), 2_000);
  assert.equal(localGitTimeoutMs({ DALE_LOCAL_GIT_TIMEOUT_MS: '50' }), 50);
  assert.equal(localGitTimeoutMs({ DALE_LOCAL_GIT_TIMEOUT_MS: '30000' }), 30_000);
  assert.equal(localGitTimeoutMs({ DALE_LOCAL_GIT_TIMEOUT_MS: '49' }), 2_000);
  assert.equal(localGitTimeoutMs({ DALE_LOCAL_GIT_TIMEOUT_MS: 'invalid' }), 2_000);
});

test('local Git inspection reports primary checkout, HEAD, commit, and dirty counts', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const branch = mustRun('git', ['branch', '--show-current'], { cwd: repo }).stdout.trim();
  const head = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  write(join(repo, 'staged.txt'), 'staged\n');
  mustRun('git', ['add', 'staged.txt'], { cwd: repo });
  write(join(repo, 'README.md'), '# changed\n');
  write(join(repo, 'untracked.txt'), 'untracked\n');

  const result = inspectLocalCheckout({ repo, branch });
  assert.equal(result.ok, true);
  assert.equal(result.checkoutKind, 'primary');
  assert.equal(result.checkedOutBranch, branch);
  assert.equal(result.detachedHead, false);
  assert.equal(result.recordedBranchExists, true);
  assert.equal(result.recordedBranchCheckedOut, true);
  assert.equal(result.head, head);
  assert.deepEqual(result.latestCommit, {
    sha: head,
    subject: 'initial',
    committedAt: result.latestCommit.committedAt,
  });
  assert.match(result.latestCommit.committedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(result.changes, { staged: 1, unstaged: 1, untracked: 1, files: 3, dirty: true });
});

test('local Git inspection avoids the Git 2.31 path-format dependency', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const nested = join(repo, 'nested');
  mkdirSync(nested);
  const branch = mustRun('git', ['branch', '--show-current'], { cwd: repo }).stdout.trim();
  const compatibleGit = writeExecutable(scratch, 'compatible-git', [
    'for arg in "$@"; do',
    '  if [ "$arg" = "--path-format=absolute" ]; then exit 97; fi',
    'done',
    'exec git "$@"',
  ].join('\n'));

  const result = inspectLocalCheckout({ repo: nested, branch }, { gitCommand: compatibleGit });
  assert.equal(result.ok, true);
  assert.equal(result.checkoutKind, 'primary');
  assert.equal(result.repoRoot, realpathSync(repo));
});

test('local Git inspection disables configured signature programs for commit metadata', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const parent = mustRun('git', ['rev-parse', 'HEAD'], { cwd: repo }).stdout.trim();
  const tree = mustRun('git', ['rev-parse', 'HEAD^{tree}'], { cwd: repo }).stdout.trim();
  const signedCommit = [
    `tree ${tree}`,
    `parent ${parent}`,
    'author Test User <test@example.com> 1 +0000',
    'committer Test User <test@example.com> 1 +0000',
    'gpgsig -----BEGIN PGP SIGNATURE-----',
    ' fake-signature',
    ' -----END PGP SIGNATURE-----',
    '',
    'signed fixture',
    '',
  ].join('\n');
  const head = mustRun('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], {
    cwd: repo,
    input: signedCommit,
  }).stdout.trim();
  mustRun('git', ['update-ref', 'HEAD', head], { cwd: repo });

  const verifier = writeExecutable(scratch, 'fake-gpg', 'printf invoked > "$0.invoked"\nexit 1');
  const marker = `${verifier}.invoked`;
  mustRun('git', ['config', 'log.showSignature', 'true'], { cwd: repo });
  mustRun('git', ['config', 'gpg.program', verifier], { cwd: repo });
  mustRun('git', ['log', '-1', '--format=%H', 'HEAD'], { cwd: repo });
  assert.equal(existsSync(marker), true, 'fixture must execute the configured signature verifier');
  rmSync(marker);

  const branch = mustRun('git', ['branch', '--show-current'], { cwd: repo }).stdout.trim();
  const result = inspectLocalCheckout({ repo, branch });
  assert.equal(result.ok, true);
  assert.equal(result.latestCommit.sha, head);
  assert.equal(result.latestCommit.subject, 'signed fixture');
  assert.equal(existsSync(marker), false, 'inspection must not execute the configured signature verifier');
});

test('local Git inspection strips inherited repository-local environment', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const source = initRepo(scratch, 'source');
  const target = initRepo(scratch, 'target');
  const branch = 'feat/target';
  mustRun('git', ['switch', '-qc', branch], { cwd: target });
  write(join(target, 'README.md'), '# target\n');
  mustRun('git', ['commit', '-qam', 'target commit'], { cwd: target });
  write(join(target, 'untracked.txt'), 'target only\n');
  const head = mustRun('git', ['rev-parse', 'HEAD'], { cwd: target }).stdout.trim();
  const repoRoot = mustRun('git', ['rev-parse', '--show-toplevel'], { cwd: target }).stdout.trim();

  const result = inspectLocalCheckout({ repo: target, branch }, {
    env: {
      ...process.env,
      GIT_DIR: join(source, '.git'),
      GIT_WORK_TREE: source,
      GIT_INDEX_FILE: join(source, '.git', 'index'),
      GIT_COMMON_DIR: join(source, '.git'),
      GIT_NAMESPACE: 'inherited-context',
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.repoRoot, repoRoot);
  assert.equal(result.checkedOutBranch, branch);
  assert.equal(result.head, head);
  assert.equal(result.latestCommit.subject, 'target commit');
  assert.equal(result.changes.untracked, 1);
});

test('local Git inspection names repositories by primary checkout across layouts', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  // Separate Git dir: the primary checkout keeps its own name, not the store's.
  const separate = join(scratch, 'myproject');
  mustRun('git', ['init', '-q', '--separate-git-dir', join(scratch, 'store-7f3a'), separate]);
  assert.equal(inspectLocalCheckout({ repo: separate, branch: null }).repositoryName, 'myproject');
  // Bare-plus-worktrees: `<project>/.bare` names every worktree after the project.
  for (const project of ['api', 'web']) {
    const root = join(scratch, project);
    mustRun('git', ['init', '-q', '--bare', join(root, '.bare')]);
    writeFileSync(join(root, '.git'), 'gitdir: ./.bare\n');
    mustRun('git', ['-c', 'user.name=DALE', '-c', 'user.email=dale@example.test', 'worktree', 'add', '-q', '-b', 'main', join(root, 'main')], { cwd: root });
    assert.equal(inspectLocalCheckout({ repo: join(root, 'main'), branch: 'main' }).repositoryName, project);
  }
  // `<name>.git` bare repository with a linked worktree.
  const bare = join(scratch, 'service.git');
  mustRun('git', ['init', '-q', '--bare', bare]);
  mustRun('git', ['worktree', 'add', '-q', '-b', 'topic', join(scratch, 'topic-checkout')], { cwd: bare });
  assert.equal(inspectLocalCheckout({ repo: join(scratch, 'topic-checkout'), branch: 'topic' }).repositoryName, 'service');
});

test('local Git inspection distinguishes linked worktrees', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch, 'primary');
  const worktree = join(scratch, 'linked');
  const branch = 'feat/linked-context';
  mustRun('git', ['worktree', 'add', '-q', '-b', branch, worktree], { cwd: repo });

  const result = inspectLocalCheckout({ repo: worktree, branch });
  assert.equal(result.ok, true);
  assert.equal(result.checkoutKind, 'linked-worktree');
  assert.equal(result.repositoryName, 'primary', 'a linked worktree is named after its primary checkout');
  assert.equal(inspectLocalCheckout({ repo, branch: null }).repositoryName, 'primary');
  assert.equal(result.checkedOutBranch, branch);
  assert.equal(result.recordedBranchExists, true);
  assert.equal(result.recordedBranchCheckedOut, true);
  assert.equal(result.changes.dirty, false);
});

test('local Git inspection reports detached HEAD and missing recorded branches', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  mustRun('git', ['switch', '--detach', '-q'], { cwd: repo });

  const result = inspectLocalCheckout({ repo, branch: 'feat/deleted' });
  assert.equal(result.ok, true);
  assert.equal(result.checkedOutBranch, null);
  assert.equal(result.detachedHead, true);
  assert.equal(result.recordedBranchExists, false);
  assert.equal(result.recordedBranchCheckedOut, false);
});

test('local Git inspection treats a checked-out unborn branch as available', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = join(scratch, 'unborn');
  mkdirSync(repo);
  mustRun('git', ['init', '-q'], { cwd: repo });
  const branch = 'feat/unborn';
  mustRun('git', ['symbolic-ref', 'HEAD', `refs/heads/${branch}`], { cwd: repo });

  const result = inspectLocalCheckout({ repo, branch });
  assert.equal(result.ok, true);
  assert.equal(result.checkedOutBranch, branch);
  assert.equal(result.recordedBranchExists, true);
  assert.equal(result.recordedBranchCheckedOut, true);
  assert.equal(result.head, null);
  assert.equal(result.latestCommit, null);
});

test('local Git inspection degrades missing, non-directory, and non-repository paths', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const missing = inspectLocalCheckout({ repo: join(scratch, 'missing'), branch: 'main' });
  assert.equal(missing.ok, false);
  assert.equal(missing.repoAvailable, false);
  assert.equal(missing.error.code, 'PATH_UNAVAILABLE');

  const file = join(scratch, 'file');
  write(file, 'not a directory');
  const notDirectory = inspectLocalCheckout({ repo: file, branch: 'main' });
  assert.equal(notDirectory.ok, false);
  assert.equal(notDirectory.repoAvailable, true);
  assert.equal(notDirectory.error.code, 'NOT_A_DIRECTORY');

  const directory = join(scratch, 'directory');
  mkdirSync(directory);
  const notWorktree = inspectLocalCheckout({ repo: directory, branch: 'main' });
  assert.equal(notWorktree.ok, false);
  assert.equal(notWorktree.error.code, 'NOT_A_WORKTREE');
});

test('local Git inspection bounds a stalled Git executable', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const bin = join(scratch, 'bin');
  mkdirSync(bin);
  const stalledGit = writeExecutable(bin, 'stalled-git', 'while :; do :; done');

  const started = Date.now();
  const result = inspectLocalCheckout({ repo, branch: 'main' }, { gitCommand: stalledGit, timeoutMs: 100 });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'GIT_TIMEOUT');
  assert.equal(result.error.timeoutMs, 100);
  assert.ok(Date.now() - started < 2_000, 'local Git timeout must bound the stalled process');
});
