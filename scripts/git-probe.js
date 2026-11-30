'use strict';

// The one execution contract for every read-only Git probe in DALE.
// CommonJS on purpose (sibling of porcelain.js) so the fail-silent hooks and
// the ESM CLIs share exactly one copy — before this, six wrappers implemented
// three different environment contracts, and the weakest of them
// (hooks/state.js: no timeout, caller's ambient environment) is what #79's
// P1-5 GIT_DIR poisoning went through.
//
// Every probe here:
//   - runs with the repository-local GIT_* variables STRIPPED, so the
//     repository a probe binds to is the one its cwd names and never wherever
//     a caller's GIT_DIR/GIT_WORK_TREE points;
//   - sets GIT_OPTIONAL_LOCKS=0 and core.fsmonitor=false, because an
//     observational read must not refresh the caller's index or start a
//     repository-configured filesystem monitor;
//   - sets log.showSignature=false, so a repository that turns signature
//     display on cannot inject GPG output into a parsed --format stream;
//   - is bounded by a timeout and a 10 MiB output cap, because these run
//     inside a five-second host hook budget.
//
// Nothing here writes to a repository. Callers that need a mutation use their
// own spawn.

const { spawnSync } = require('child_process');
const os = require('node:os');

const DEFAULT_TIMEOUT_MS = 2_000;
const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 30_000;
const MAX_BUFFER_BYTES = 10 * 1024 * 1024;

// Every documented GIT_* variable that binds git to a particular repository,
// index, or object store. Anything left here would let an ambient value
// redirect a probe that was pointed at a specific checkout.
const REPOSITORY_LOCAL_ENV_VARS = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_CONFIG',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'GIT_DIR',
  'GIT_GRAFT_FILE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_INTERNAL_SUPER_PREFIX',
  'GIT_NAMESPACE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_OBJECT_DIRECTORY',
  'GIT_PREFIX',
  'GIT_QUARANTINE_PATH',
  'GIT_REPLACE_REF_BASE',
  'GIT_SHALLOW_FILE',
  'GIT_WORK_TREE',
];

const INSPECTION_CONFIG = ['-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false'];

function localGitTimeoutMs(env = process.env) {
  const configured = Number(env.DALE_LOCAL_GIT_TIMEOUT_MS);
  return Number.isInteger(configured) && configured >= MIN_TIMEOUT_MS && configured <= MAX_TIMEOUT_MS
    ? configured
    : DEFAULT_TIMEOUT_MS;
}

function inspectionEnvironment(env = process.env) {
  const clean = { ...env };
  for (const name of REPOSITORY_LOCAL_ENV_VARS) delete clean[name];
  clean.GIT_OPTIONAL_LOCKS = '0';
  return clean;
}

// An explicit timeout is honored verbatim — inspectLocalCheckout hands down
// whatever is left of a shared deadline, which is legitimately far below the
// configured default. The MIN/MAX bounds apply to the CONFIGURED default only.
function probeTimeoutMs(timeoutMs, env) {
  return Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : localGitTimeoutMs(env);
}

// The argv prefix and the spawn option bag are exported separately so a
// caller with an INJECTED runner (activity-reconcile fakes the transport in
// tests) gets the identical contract instead of restating it.
function probeGitArgs(args, { reconciliation = false } = {}) {
  return [
    ...INSPECTION_CONFIG,
    ...(reconciliation ? ['-c', 'advice.graftFileDeprecated=false', '--no-replace-objects'] : []),
    ...args,
  ];
}

function probeGitOptions({ cwd, env = process.env, timeoutMs, reconciliation = false } = {}) {
  const clean = inspectionEnvironment(env);
  if (reconciliation) clean.GIT_GRAFT_FILE = os.devNull;
  return {
    cwd,
    encoding: 'utf8',
    env: clean,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: probeTimeoutMs(timeoutMs, env),
    killSignal: 'SIGTERM',
    maxBuffer: MAX_BUFFER_BYTES,
  };
}

// Returns the spawnSync result verbatim; never throws for a nonzero exit, so
// callers can distinguish "git said no" (status 1) from "git could not run".
function probeGit(args, { gitCommand = 'git', ...options } = {}) {
  return spawnSync(gitCommand, probeGitArgs(args, options), probeGitOptions(options));
}

// Raw stdout (NOT trimmed — porcelain -z and --format streams are parsed
// byte-exact), throwing on any failure so a caller that needs the output can
// fall back explicitly.
function probeGitOutput(args, options = {}) {
  const result = probeGit(args, options);
  if (result.error || result.status !== 0) {
    // Deliberately NOT remote-timeout's transport-envelope message rule:
    // git reports its own failures on stderr and never on stdout, and this
    // leaf is CommonJS so the hooks can require it. The full result rides
    // along on .gitProbe for callers that need status/signal.
    const error = result.error instanceof Error
      ? result.error
      : new Error(String(result.stderr || '').trim().slice(0, 1_000) || 'git probe failed');
    error.gitProbe = result;
    throw error;
  }
  return String(result.stdout ?? '');
}

// The fail-silent form: trimmed stdout, or null for any failure AND for empty
// output. Callers that must tell "empty" from "failed" use probeGit directly.
function tryProbeGit(args, options = {}) {
  const result = probeGit(args, options);
  if (result.error || result.status !== 0) return null;
  return String(result.stdout ?? '').trim() || null;
}

// The absolute root of the worktree containing `cwd`, or null when `cwd` is
// not inside a Git worktree or the probe could not complete. Null is the one
// documented failure answer: callers that need a hard error raise their own,
// and callers that want a fallback state it at the call site. (Two same-named
// helpers used to disagree here — one returned null, one silently substituted
// the process cwd, so the same "root" meant different things per module.)
function gitRepoRoot(cwd, options = {}) {
  return tryProbeGit(['rev-parse', '--show-toplevel'], { ...options, cwd });
}

// The real per-worktree git dir. Deliberately not <root>/.git: in a linked
// worktree that path is a FILE holding a `gitdir:` pointer.
function gitDirectory(cwd, options = {}) {
  return tryProbeGit(['rev-parse', '--absolute-git-dir'], { ...options, cwd });
}

function gitHead(cwd, options = {}) {
  return tryProbeGit(['rev-parse', 'HEAD'], { ...options, cwd });
}

// The single branch probe, and the single documented detached-HEAD answer:
// a detached HEAD has NO branch, so `branch` is null and `detached` is true.
//
// The three former probes disagreed — two used `rev-parse --abbrev-ref HEAD`
// and got back the literal string "HEAD", which then got stored as a branch
// name, keyed state under it, and scanned for task tokens; only one used
// symbolic-ref and reported no branch. symbolic-ref is the correct probe for
// the additional reason that it still answers in an UNBORN repository, where
// rev-parse has no commit to resolve.
//
// `ok` separates "asked and there is no branch" from "could not ask" (not a
// repository, git missing, timed out); callers that report those differently
// need the distinction, and null alone cannot carry it.
function gitBranchState(cwd, options = {}) {
  const result = probeGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], { ...options, cwd });
  if (result.error || ![0, 1].includes(result.status)) return { ok: false, branch: null, detached: false };
  if (result.status === 1) return { ok: true, branch: null, detached: true };
  const branch = String(result.stdout ?? '').trim();
  return branch ? { ok: true, branch, detached: false } : { ok: false, branch: null, detached: false };
}

function gitBranch(cwd, options = {}) {
  return gitBranchState(cwd, options).branch;
}

// Commit reachability says nothing about who made the work.  Both the manual
// activity sweep and session reconciliation need the same checkout-bound
// answer, so keep the config lookup and the author/committer rule beside the
// sanitized probe contract rather than letting each caller grow a subtly
// different version.  `state` deliberately distinguishes a known missing
// identity (safe to omit all commits) from a probe that could not complete
// (unsafe to advance a reconciliation cursor past unseen work).
function normalizeGitEmail(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return normalized || null;
}

function localGitIdentity(cwd, options = {}) {
  const result = probeGit(['config', '--get', 'user.email'], { ...options, cwd });
  if (result.error || ![0, 1].includes(result.status)) {
    return { state: 'unavailable', email: null };
  }
  const email = normalizeGitEmail(String(result.stdout ?? ''));
  if (result.status === 1 || !email) return { state: 'unconfigured', email: null };
  return { state: 'configured', email };
}

function commitIsLocal(identity, { authorEmail, committerEmail } = {}) {
  if (identity?.state !== 'configured' || !identity.email) return false;
  return normalizeGitEmail(authorEmail) === identity.email
    || normalizeGitEmail(committerEmail) === identity.email;
}

module.exports = {
  REPOSITORY_LOCAL_ENV_VARS,
  localGitTimeoutMs,
  inspectionEnvironment,
  probeGitArgs,
  probeGitOptions,
  probeGit,
  probeGitOutput,
  tryProbeGit,
  gitRepoRoot,
  gitDirectory,
  gitHead,
  gitBranch,
  gitBranchState,
  normalizeGitEmail,
  localGitIdentity,
  commitIsLocal,
};
