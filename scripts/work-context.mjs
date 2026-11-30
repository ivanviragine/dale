#!/usr/bin/env node
import { createExclusionFilter } from './exclusions.js';
// Normalized repository-context extraction for DALE.
// Git facts are local and deterministic. The optional `gh pr view` probe is a
// read-only network call when GitHub CLI can resolve a PR; there are no ClickUp
// or LLM calls. Results are printed as JSON.

import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { isCliEntry } from './cli-entry.mjs';
import { gitBranch, probeGitOutput, tryProbeGit } from './git-probe.js';
import { parseCliOptions } from './cli-args.mjs';
import { cliErrorEnvelope, EXIT_FAILURE } from './cli-exit-codes.mjs';
// Per-repo hook state, read through its owner — the documented
// hook-ownership exception in docs/ARCHITECTURE.md. PENDING_NUDGE_COOLDOWN_MS
// comes from there for the same reason the state shape does: it is the window
// the hook WRITER applies, so a local copy would let this observer report an
// episode as cooled down while check-progress still considers it cooling.
import {
  readState, readDirtyFiles, stateDir as resolveStateDir, PENDING_NUDGE_COOLDOWN_MS,
} from '../hooks/state.js';
// Pending status transitions are two more fields of that same hook-owned
// state.json, read through their owner so progress checks and finish-task see
// exactly what the Stop hook surfaces.
import transitions from '../hooks/transitions.js';
import { loadProjectConfig } from './project-config.js';
import { ghReportedNoPullRequest } from './github-cli.mjs';
import { resolveGithubCheckAttempts } from './github-check-attempts.mjs';
import { summarizeGithubChecks } from './github-checks.mjs';
import { extractTaskIdCandidatesBatch, loadTaskIdPatterns } from './task-ids.mjs';
import { parsePorcelainZ } from './porcelain.js';
import { remoteTimeoutMs, subprocessTimedOut, timeoutMetadata, transportErrorMetadata } from './remote-timeout.mjs';

const REMOTE_TIMEOUT_MS = remoteTimeoutMs();

// Every unresolved transition in this worktree, not only the current
// branch's: after `gh pr merge --delete-branch` the transition that matters
// belongs to a branch that is no longer checked out.
function pendingTransitionSummaries(state, config, root, exclusions) {
  return transitions.pendingTransitions(state, config, Date.now())
    .filter(({ transition, link }) => !exclusions.record({ repo: root, branch: transition.branch, taskRef: link.taskRef }))
    .map(({ transition, link }) => ({
      id: transition.id,
      branch: transition.branch,
      event: transition.event,
      observedAt: transition.observedAt,
      source: transition.source,
      pullRequest: transition.pullRequest,
      taskRef: link.taskRef,
      expectedStatus: transitions.expectedStatusLabel(transition.event, transitions.providerFor(link, config), config),
      commands: transitions.transitionCommands(transition, root, link),
    }));
}
// Git probes run from this process's own cwd, the same directory the CLI was
// invoked in; the repository root it resolves to is reported in the document.
const probeCwd = process.cwd();

// Context collection is observational: every Git read goes through the
// shared probe leaf, which is bounded and strips repository-local GIT_*.
// This module used to sanitize nothing but GIT_OPTIONAL_LOCKS, so an ambient
// GIT_DIR redirected the whole context document at another repository.
const sh = (args) => tryProbeGit(args, { cwd: probeCwd });

function gitOutput(args) {
  try {
    return probeGitOutput(args, { cwd: probeCwd });
  } catch {
    return null;
  }
}

function resolveCommit(ref) {
  if (!ref) return null;
  const resolved = sh(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
  return resolved && /^[0-9a-f]{40,64}$/i.test(resolved) ? resolved : null;
}

function parseArgs(argv) {
  const { options } = parseCliOptions(argv, {
    '--task': { key: 'task', kind: 'value' },
    '--provider': { key: 'provider', kind: 'value' },
    '--base': { key: 'base', kind: 'value' },
    '--branch': { key: 'branch', kind: 'value' },
  });
  return { task: null, provider: null, base: null, branch: null, ...options };
}

// A pending-nudge cooldown is scoped to the invocation that saw the nudge
// (per session, plus one anonymous no-session slot — see check-progress.js),
// and this CLI has no session identity of its own. The only honest fact it
// can report is how many cooldowns are currently ACTIVE — expired entries
// linger in state until the next nudge write prunes them, so filter by the
// shared cooldown window rather than counting recorded shapes.
function activeNudgeCooldownCount(state, now) {
  const active = (entry) => !!entry && typeof entry === 'object'
    && typeof entry.id === 'string'
    && typeof entry.since === 'number' && Number.isFinite(entry.since)
    && now - entry.since < PENDING_NUDGE_COOLDOWN_MS;
  const bySession = state.pendingNudgeBySession;
  const sessions = bySession && typeof bySession === 'object' && !Array.isArray(bySession)
    ? Object.values(bySession).filter(active).length
    : 0;
  return sessions + (active(state.pendingNudgeNoSession) ? 1 : 0);
}

// The shared structured failure body on stdout with the rest of this
// command's JSON, and EXIT_FAILURE rather than 1 (which means "partial").
function fail(error, code) {
  console.log(JSON.stringify(cliErrorEnvelope(error, { code })));
  process.exitCode = EXIT_FAILURE;
}

export function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    fail(error, 'INVALID_INPUT');
    return;
  }
  const { task, provider: requestedProvider, base, branch: requestedBranch } = args;

  const repoRoot = sh(['rev-parse', '--show-toplevel']);
  if (!repoRoot) {
    fail('not a git repository', 'GIT_WORKTREE_REQUIRED');
    return;
  }

  // Detached HEAD has no checked-out branch: the shared probe answers null,
  // never the literal string "HEAD".
  const checkedOutBranch = gitBranch(probeCwd) ?? '';
  const branch = requestedBranch || checkedOutBranch;
  const targetRef = requestedBranch ? `refs/heads/${requestedBranch}` : 'HEAD';
  const targetCommit = resolveCommit(targetRef);
  if (!targetCommit) {
    fail(`local branch not found: ${branch}`, 'BRANCH_NOT_FOUND');
    return;
  }
  const workingTreeAvailable = branch === checkedOutBranch;
  const stateDir = resolveStateDir(repoRoot);
  const { data: state } = readState(repoRoot);
  const config = loadProjectConfig(repoRoot);
  if (config.enabled === false) {
    fail('DALE is disabled for this repository or machine-wide (enabled: false)', 'EXCLUDED');
    return;
  }
  const exclusions = createExclusionFilter({ root: repoRoot, config });
  if (exclusions.record({ repo: repoRoot, path: probeCwd, branch, taskRef: task ? { provider: requestedProvider || config.tracker?.provider, key: task } : null })) {
    fail('This work is excluded from DALE', 'EXCLUDED');
    return;
  }
  const contextWarnings = [];

  // A state baseline belongs to the branch that was checked when it was
  // recorded. Never apply it to a different activity-ledger branch. Explicit
  // bases are still accepted for historical context, after resolving them to
  // a real local commit so invalid/stale refs cannot silently empty both diffs
  // and commit history.
  const cachedBaseMatchesBranch = state.lastKnownBranch === branch
    || (!state.lastKnownBranch && workingTreeAvailable);
  const requestedDiffBase = base || (cachedBaseMatchesBranch ? state.lastSyncCommit : null) || null;
  let diffBase = resolveCommit(requestedDiffBase);
  if (requestedDiffBase && !diffBase) {
    contextWarnings.push(`Ignored unavailable diff base: ${requestedDiffBase}`);
  }
  if (diffBase && !sh(['merge-base', diffBase, targetRef])) {
    contextWarnings.push(`Ignored diff base with no common ancestor: ${requestedDiffBase}`);
    diffBase = null;
  }

  const branchSubjects = sh(['log', '-10', '--no-show-signature', '--format=%s', targetRef, '--']);
  const candidateText = task ? task : [branch, branchSubjects].filter(Boolean).join('\n');
  const taskIdPatterns = loadTaskIdPatterns(repoRoot);
  let extracted;
  if (task) {
    const normalized = extractTaskIdCandidatesBatch([task], taskIdPatterns.patterns);
    const recognized = normalized.candidates[0][0];
    const explicitRef = normalized.candidates[0].find((candidate) => (
      candidate.provider !== 'clickup' || candidate.source === 'url'
    ));
    const provider = requestedProvider || explicitRef?.provider || config.tracker?.provider || recognized?.provider;
    const providerCandidate = explicitRef?.provider === provider
      ? explicitRef
      : normalized.candidates[0].find((candidate) => candidate.provider === provider);
    extracted = {
      candidates: [[{ id: providerCandidate ? providerCandidate.id : task, source: 'arg', provider: provider || null }]],
      warnings: normalized.warnings,
    };
    if (extracted.candidates[0].some((candidate) => exclusions.task({ provider: candidate.provider || 'clickup', key: candidate.id }))) {
      fail('This work is excluded from DALE', 'EXCLUDED');
      return;
    }
  } else {
    extracted = extractTaskIdCandidatesBatch([candidateText], taskIdPatterns.patterns);
    const provider = requestedProvider || config.tracker?.provider;
    if (provider) extracted.candidates[0] = extracted.candidates[0].filter((candidate) => candidate.provider === provider);
  }
  const taskRefCandidates = extracted.candidates[0].map((candidate) => ({
    provider: candidate.provider || 'clickup',
    key: candidate.id,
    source: candidate.source,
  })).filter((candidate) => !exclusions.task(candidate));

  // -z disables Git's C-style path quoting and makes renames unambiguous even
  // when filenames contain spaces, quotes, newlines, or the literal " -> ".
  const porcelain = workingTreeAvailable
    ? (gitOutput(['status', '--porcelain=v1', '-z', '--untracked-files=all']) ?? '')
    : '';
  const { staged, unstaged, untracked } = Object.fromEntries(Object.entries(parsePorcelainZ(porcelain)).map(([key, files]) => [key, key === 'entries' ? files : files.filter((file) => !exclusions.folder(resolve(repoRoot, file)))]));

  const diffStatUnstaged = workingTreeAvailable ? (sh(['diff', '--stat', ...exclusions.gitPathspec]) || '') : '';
  const diffStatStaged = workingTreeAvailable ? (sh(['diff', '--cached', '--stat', ...exclusions.gitPathspec]) || '') : '';
  const diffStatVsBase = diffBase ? (sh(['diff', `${diffBase}...${targetRef}`, '--stat', ...exclusions.gitPathspec]) || '') : null;

  const recentCommits = (diffBase
    ? sh(['log', `${diffBase}..${targetRef}`, '--no-show-signature', '--format=%H %s', '--'])
    : sh(['log', '-10', '--no-show-signature', '--format=%H %s', targetRef, '--'])) || '';

  let prHint = null;
  let prHintError = null;
  const ghOut = (() => {
    try {
      const args = ['pr', 'view', '--json', 'number,title,url,state,isDraft,statusCheckRollup'];
      // A full Git ref may legally have a branch component beginning with
      // "-", even though porcelain branch-creation commands reject it. Put
      // flags first and terminate option parsing before forwarding a logged
      // historical branch to gh.
      if (!workingTreeAvailable) args.push('--', branch);
      return execFileSync('gh', args, {
        encoding: 'utf8',
        cwd: repoRoot,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: REMOTE_TIMEOUT_MS,
        killSignal: 'SIGTERM',
      }).trim();
    } catch (error) {
      if (subprocessTimedOut(error)) {
        prHintError = timeoutMetadata('gh', REMOTE_TIMEOUT_MS, error);
        contextWarnings.push(prHintError.message);
      } else if (!ghReportedNoPullRequest(error)) {
        prHintError = transportErrorMetadata(error, 'gh', REMOTE_TIMEOUT_MS, 'gh PR lookup failed');
        contextWarnings.push(`Pull request evidence is partial: ${prHintError.message}`);
      }
      return null;
    }
  })();
  if (ghOut) {
    try {
      const raw = JSON.parse(ghOut);
      const checks = resolveGithubCheckAttempts(raw.statusCheckRollup, {
        cwd: repoRoot, timeoutMs: REMOTE_TIMEOUT_MS,
      });
      const ciStatus = summarizeGithubChecks(checks)?.status || 'none';
      prHint = { number: raw.number, title: raw.title, url: raw.url, state: raw.state, isDraft: !!raw.isDraft, ciStatus };
    } catch {
      prHint = null;
    }
  }

  const cachedTaskRef = (branch && state.taskRefByBranch ? state.taskRefByBranch[branch] : null) ?? null;
  const result = {
    repoRoot,
    branch,
    checkedOutBranch,
    workingTreeAvailable,
    diffBase,
    taskRefCandidates,
    changedFiles: { staged, unstaged, untracked },
    diffStats: {
      unstaged: diffStatUnstaged,
      staged: diffStatStaged,
      vsBase: diffStatVsBase,
    },
    recentCommits: recentCommits ? recentCommits.split('\n').map((line) => {
      const idx = line.indexOf(' ');
      return idx === -1
        ? { sha: line, subject: '' }
        : { sha: line.slice(0, idx), subject: line.slice(idx + 1) };
    }) : [],
    prHint,
    prHintError,
    state: {
      lastSyncCommit: state.lastSyncCommit ?? null,
      lastSyncTime: state.lastSyncTime ?? null,
      resolvedTaskRef: cachedTaskRef && !exclusions.task(cachedTaskRef) ? cachedTaskRef : null,
      activeNudgeCooldownCount: activeNudgeCooldownCount(state, Date.now()),
      dirtyFiles: workingTreeAvailable && branch ? readDirtyFiles(repoRoot, branch) : [],
      pendingTransitions: pendingTransitionSummaries(state, config, repoRoot, exclusions),
    },
    stateDir,
    contextWarnings,
    taskIdPatternWarnings: [...taskIdPatterns.warnings, ...extracted.warnings],
  };

  console.log(JSON.stringify(result, null, 2));
}

if (isCliEntry(import.meta.url)) main();
