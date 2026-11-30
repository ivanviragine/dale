// Bounded, read-only inspection of an activity-linked checkout. Git optional
// locks and fsmonitor hooks are disabled so collecting cockpit evidence does
// not refresh the index or execute repository-configured filesystem hooks.

import { createExclusionFilter } from './exclusions.js';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { inspectionEnvironment, localGitTimeoutMs, probeGit } from './git-probe.js';
import { parsePorcelainZ } from './porcelain.js';
import { subprocessErrorMessage, subprocessTimedOut } from './remote-timeout.mjs';

const DEFAULT_TIMEOUT_MS = 2_000;

// Name the repository after its primary checkout, not the checkout at hand: a
// linked worktree's directory (for example `.worktrees/cu-123-fix`) is a task
// slug. A primary checkout is its own name even when its Git dir lives
// elsewhere (--separate-git-dir). A linked worktree is named from the common
// Git dir: `<primary>/.git` and the bare-plus-worktrees `<project>/.bare` name
// their parent, `<name>.git` drops the suffix, and a submodule's module dir is
// the module name.
function repositoryNameFor(repoRoot, commonGitDir, primary) {
  if (primary) return basename(repoRoot);
  const leaf = basename(commonGitDir);
  if (leaf.startsWith('.')) return basename(dirname(commonGitDir));
  return leaf.replace(/\.git$/, '') || leaf;
}

const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 30_000;

// Re-exported so the existing import sites keep working; the execution
// contract itself lives in the shared CJS probe leaf, which the hooks share.
export { inspectionEnvironment, localGitTimeoutMs };

function outputText(value) {
  return String(value || '').replace(/\r?\n$/, '');
}

function inspectionError(code, message, result = null, timeoutMs = null) {
  return {
    code,
    message,
    exitCode: Number.isInteger(result?.status) ? result.status : null,
    signal: result?.signal || null,
    ...(timeoutMs == null ? {} : { timeoutMs }),
  };
}

function failure(repoAvailable, error) {
  return { ok: false, repoAvailable, error };
}

// An in-progress Git operation, from the per-worktree git dir's marker
// files. 'unknown' (no git dir to inspect) is deliberately distinct from
// null (no operation): park/resume consumers treat null as "nothing in
// flight" and must not get that for free when the probe failed. The
// sequencer entry covers a multi-commit cherry-pick/revert between
// conflicts, when the per-step CHERRY_PICK_HEAD/REVERT_HEAD are absent.
export function gitOperationInProgress(gitDirectory) {
  if (!gitDirectory) return 'unknown';
  const markers = [
    ['rebase-merge', 'rebase'],
    ['rebase-apply', 'rebase'],
    ['MERGE_HEAD', 'merge'],
    ['CHERRY_PICK_HEAD', 'cherry-pick'],
    ['REVERT_HEAD', 'revert'],
    ['sequencer', 'sequencer'],
    ['BISECT_LOG', 'bisect'],
  ];
  for (const [name, label] of markers) {
    if (existsSync(join(gitDirectory, name))) return label;
  }
  return null;
}

function porcelainCounts(output, root) {
  const policy = createExclusionFilter({ root });
  const parsed = parsePorcelainZ(output);
  const { entries, staged, unstaged, untracked } = Object.fromEntries(Object.entries(parsed).map(([key, values]) => [key, values.filter((entry) => !policy.folder(join(root, key === 'entries' ? entry.file : entry)))]));
  return {
    staged: staged.length,
    unstaged: unstaged.length,
    untracked: untracked.length,
    files: entries.length,
    dirty: entries.length > 0,
  };
}

export function inspectLocalCheckout(location, {
  env = process.env,
  timeoutMs = localGitTimeoutMs(env),
  gitCommand = 'git',
} = {}) {
  const repo = typeof location?.repo === 'string' ? location.repo : '';
  const recordedBranch = typeof location?.branch === 'string' && location.branch ? location.branch : null;
  if (!repo || !existsSync(repo)) {
    return failure(false, inspectionError('PATH_UNAVAILABLE', 'Recorded checkout path is unavailable'));
  }
  try {
    if (!statSync(repo).isDirectory()) {
      return failure(true, inspectionError('NOT_A_DIRECTORY', 'Recorded checkout path is not a directory'));
    }
  } catch (error) {
    return failure(true, inspectionError('PATH_UNREADABLE', `Recorded checkout path cannot be inspected: ${error.message}`));
  }

  const boundedTimeout = Number.isInteger(timeoutMs) && timeoutMs >= MIN_TIMEOUT_MS && timeoutMs <= MAX_TIMEOUT_MS
    ? timeoutMs
    : DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + boundedTimeout;
  const invoke = (args) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const error = new Error(`Local Git inspection exceeded ${boundedTimeout}ms`);
      error.gitInspection = inspectionError('GIT_TIMEOUT', error.message, null, boundedTimeout);
      throw error;
    }
    const result = probeGit(args, { cwd: repo, env, timeoutMs: remaining, gitCommand });
    if (subprocessTimedOut(result)) {
      const error = new Error(`Local Git inspection exceeded ${boundedTimeout}ms`);
      error.gitInspection = inspectionError('GIT_TIMEOUT', error.message, result, boundedTimeout);
      throw error;
    }
    return result;
  };
  const required = (args) => {
    const result = invoke(args);
    if (result.error || result.status !== 0) {
      const error = new Error(subprocessErrorMessage(result, 'git command failed'));
      error.gitInspection = inspectionError('GIT_ERROR', error.message, result);
      throw error;
    }
    return outputText(result.stdout);
  };

  try {
    const inside = invoke(['rev-parse', '--is-inside-work-tree']);
    if (inside.error) {
      const error = new Error(subprocessErrorMessage(inside, 'git command failed'));
      error.gitInspection = inspectionError('GIT_ERROR', error.message, inside);
      throw error;
    }
    if (inside.status !== 0 || outputText(inside.stdout) !== 'true') {
      return failure(true, inspectionError('NOT_A_WORKTREE', 'Recorded checkout path is not inside a Git working tree'));
    }
    // Keep this compatible with Git before 2.31, which has no --path-format.
    // show-toplevel and absolute-git-dir are already absolute; git-common-dir
    // may be relative to the subprocess cwd and needs explicit resolution.
    const repoRoot = required(['rev-parse', '--show-toplevel']);
    const gitDir = realpathSync(required(['rev-parse', '--absolute-git-dir']));
    const commonGitDir = realpathSync(resolve(repo, required(['rev-parse', '--git-common-dir'])));

    const symbolic = invoke(['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (symbolic.error || ![0, 1].includes(symbolic.status)) {
      const error = new Error(subprocessErrorMessage(symbolic, 'git command failed'));
      error.gitInspection = inspectionError('GIT_ERROR', error.message, symbolic);
      throw error;
    }
    const checkedOutBranch = symbolic.status === 0 ? outputText(symbolic.stdout) : null;
    const recordedBranchCheckedOut = recordedBranch !== null && recordedBranch === checkedOutBranch;

    let recordedBranchExists = null;
    if (recordedBranch) {
      const branchResult = invoke(['show-ref', '--verify', '--quiet', `refs/heads/${recordedBranch}`]);
      if (branchResult.error || ![0, 1].includes(branchResult.status)) {
        const error = new Error(subprocessErrorMessage(branchResult, 'git command failed'));
        error.gitInspection = inspectionError('GIT_ERROR', error.message, branchResult);
        throw error;
      }
      // An unborn branch has no refs/heads entry until its first commit, but a
      // matching symbolic HEAD still makes it the active, resumable branch.
      recordedBranchExists = branchResult.status === 0 || recordedBranchCheckedOut;
    }

    const headResult = invoke(['rev-parse', '--verify', '--quiet', 'HEAD']);
    if (headResult.error || ![0, 1].includes(headResult.status)) {
      const error = new Error(subprocessErrorMessage(headResult, 'git command failed'));
      error.gitInspection = inspectionError('GIT_ERROR', error.message, headResult);
      throw error;
    }
    const head = headResult.status === 0 ? outputText(headResult.stdout) : null;
    let latestCommit = null;
    if (head) {
      const fields = required(['log', '-1', '--no-show-signature', '--format=%H%x00%s%x00%cI', 'HEAD', '--']).split('\0');
      latestCommit = { sha: fields[0] || head, subject: fields[1] || '', committedAt: fields[2] || null };
    }

    const status = required(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-ahead-behind']);
    return {
      ok: true,
      repoAvailable: true,
      repoRoot,
      repositoryName: repositoryNameFor(repoRoot, commonGitDir, gitDir === commonGitDir),
      gitDir,
      checkoutKind: gitDir === commonGitDir ? 'primary' : 'linked-worktree',
      checkedOutBranch,
      detachedHead: checkedOutBranch === null,
      recordedBranch,
      recordedBranchExists,
      recordedBranchCheckedOut,
      head,
      latestCommit,
      changes: porcelainCounts(status, repoRoot),
      error: null,
    };
  } catch (error) {
    return failure(true, error.gitInspection || inspectionError('GIT_ERROR', error.message || String(error)));
  }
}
