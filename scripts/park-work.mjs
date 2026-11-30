#!/usr/bin/env node
// park-work: capture a durable local handoff snapshot for the current
// checkout (#9). Read-only with respect to Git and every task provider — the
// only write is the machine-wide handoff store. The snapshot records local
// facts (branch, HEAD, upstream, dirty paths, cached task ref, latest ledger
// tool/session) plus the agent-composed next step, so resuming later never
// starts from archaeology.
//
// Deliberately NOT a hook: parking is an explicit decision with an explicit
// next step. Results are printed as JSON; exit 0 complete, 1 partial (the
// snapshot was written but some local evidence was unavailable), 2 failure.
//
// Every git probe here goes through scripts/git-probe.js, so it is bounded
// and runs with the repository-local GIT_* environment stripped: a durable
// snapshot must bind to the repository park-work was pointed at, not wherever
// a caller's GIT_DIR/GIT_WORK_TREE redirects it. That leaf also always passes
// core.fsmonitor=false, which this module's own copy of the contract omitted
// on every call but one.

import { createExclusionFilter } from './exclusions.js';
import { loadProjectConfigAtRoot } from './project-config.js';
import fs from 'node:fs';
import path from 'node:path';
import { parseCliOptions } from './cli-args.mjs';
import { cliErrorEnvelope, EXIT_COMPLETE, EXIT_FAILURE, EXIT_PARTIAL } from './cli-exit-codes.mjs';
import { parsePorcelainZ } from './porcelain.js';
import { readState } from '../hooks/state.js';
import { readActivityEvents } from './activity-store.js';
import { tryCanonicalTaskRef } from './task-refs.js';
import { gitBranchState, gitRepoRoot, probeGitOutput, tryProbeGit } from './git-probe.js';
import { gitOperationInProgress } from './local-git.mjs';
import {
  HANDOFF_DIRTY_LIMIT, HANDOFF_SCHEMA_VERSION, HANDOFF_TEXT_LIMIT, IDENTIFIER_RE, saveHandoffSnapshot,
} from './handoff-store.mjs';

// Tool names and session IDs are identifiers, not prose; the activity ledger
// bounds them similarly, so an explicit override cannot smuggle in what the
// ledger path never could.
const HANDOFF_IDENTIFIER_LIMIT = 200;

const OPTIONS = {
  '--next-step': { key: 'nextStep', kind: 'value', missingMessage: '--next-step requires a value' },
  '--blocker': { key: 'blocker', kind: 'value' },
  '--note': { key: 'note', kind: 'value' },
  '--provider': { key: 'provider', kind: 'value' },
  '--task': { key: 'task', kind: 'value' },
  '--tool': { key: 'tool', kind: 'value' },
  '--session': { key: 'session', kind: 'value' },
  '--test-command': { key: 'testCommand', kind: 'value' },
  '--test-status': { key: 'testStatus', kind: 'value' },
  '--repo': { key: 'repo', kind: 'value' },
};

const warnings = [];

class CliFailure extends Error {}

function fail(message) {
  throw new CliFailure(message);
}

// The snapshot must outlive its worktree, so it records a best-effort main
// repository root separately: for a linked worktree the common git dir is
// <main>/.git, whose parent is the main checkout. When the common dir is not
// named .git (bare repository, --separate-git-dir), no main CHECKOUT is
// derivable and the field falls back to the worktree itself — resume must
// treat `repo` as a hint, never as a guaranteed primary checkout.
function mainRepositoryRoot(worktree) {
  const common = tryProbeGit(['rev-parse', '--git-common-dir'], { cwd: worktree });
  if (!common) return worktree;
  const resolved = path.resolve(worktree, common);
  return path.basename(resolved) === '.git' ? path.dirname(resolved) : worktree;
}

// Remote-tracking facts are what a later switch asks first: is this work
// already backed up somewhere? Nullable and best-effort — a branch without
// an upstream records null, not an error.
function upstreamOf(worktree) {
  const name = tryProbeGit(['rev-parse', '--abbrev-ref', '@{upstream}'], { cwd: worktree });
  if (!name) return null;
  const counts = tryProbeGit(['rev-list', '--left-right', '--count', '@{upstream}...HEAD'], { cwd: worktree });
  if (!counts) return { name, ahead: null, behind: null };
  const [behind, ahead] = counts.split(/\s+/).map(Number);
  return {
    name,
    ahead: Number.isFinite(ahead) ? ahead : null,
    behind: Number.isFinite(behind) ? behind : null,
  };
}

function boundedPaths(paths) {
  return {
    count: paths.length,
    paths: paths.slice(0, HANDOFF_DIRTY_LIMIT),
    truncated: paths.length > HANDOFF_DIRTY_LIMIT,
  };
}

function boundedText(label, value, limit = HANDOFF_TEXT_LIMIT) {
  if (value === undefined) return null;
  const text = String(value).trim();
  if (!text) fail(`${label} must not be empty`);
  if (text.length > limit) fail(`${label} exceeds ${limit} characters — shorten it`);
  return text;
}

// Validated against the SAME rule the store's read side applies
// (handoff-store's IDENTIFIER_RE). These overrides used to be length-checked
// only, so `--tool="Claude Code"` was accepted, written, and then dropped by
// every read — resume reported `tool: null` and nothing ever said why.
function boundedIdentifierArg(label, value) {
  const text = boundedText(label, value, HANDOFF_IDENTIFIER_LIMIT);
  if (text !== null && !IDENTIFIER_RE.test(text)) {
    fail(`${label} must be letters, digits, dot, underscore or hyphen (at most ${HANDOFF_IDENTIFIER_LIMIT} characters)`);
  }
  return text;
}

// Newest ledger evidence for this exact checkout+branch: which tool and
// session last touched the work, and when. Ledger `repo` is the checkout
// path track-edit recorded, so both fields are matched against the worktree.
// Best-effort within the ledger's default 30-day window; an unreadable
// ledger and a genuinely inactive branch are indistinguishable here by the
// ledger's own fail-silent contract, and both simply yield nulls.
function latestActivityFor(worktree, branch) {
  for (const event of readActivityEvents({ newestFirst: true })) {
    if (event.branch !== branch) continue;
    if (event.worktree === worktree || event.repo === worktree) {
      return { tool: event.tool || null, sessionId: event.sessionId || null, ts: event.ts };
    }
  }
  return null;
}

function main() {
  let options;
  try {
    ({ options } = parseCliOptions(process.argv.slice(2), OPTIONS));
  } catch (error) {
    fail(error.message);
  }

  const nextStep = boundedText('--next-step', options.nextStep);
  if (!nextStep) fail('--next-step is required: one concrete, actionable sentence for whoever resumes this work');
  const blocker = boundedText('--blocker', options.blocker);
  const note = boundedText('--note', options.note);
  const testCommand = boundedText('--test-command', options.testCommand);
  const toolOverride = boundedIdentifierArg('--tool', options.tool);
  const sessionOverride = boundedIdentifierArg('--session', options.session);
  if (options.testStatus !== undefined) {
    if (options.testStatus !== 'pass' && options.testStatus !== 'fail') fail('--test-status must be pass or fail');
    if (testCommand === null) fail('--test-status requires --test-command');
  }
  // Argument-shape validation comes before any filesystem probing so a bad
  // invocation reads as a bad invocation, not as a repository problem.
  let explicitTaskRef = null;
  if (options.provider !== undefined || options.task !== undefined) {
    if (options.provider === undefined || options.task === undefined) {
      fail('--provider and --task must be supplied together');
    }
    explicitTaskRef = tryCanonicalTaskRef({ provider: options.provider, key: options.task });
    if (!explicitTaskRef) fail('unrecognized --provider/--task reference');
  }

  const cwd = options.repo || process.cwd();
  if (options.repo !== undefined && !fs.existsSync(cwd)) fail(`--repo path does not exist: ${cwd}`);
  const worktree = gitRepoRoot(cwd);
  if (!worktree) fail('not inside a Git repository');
  // The shared branch probe answers null for a detached HEAD instead of the
  // literal "HEAD", so the two outcomes are told apart by `detached`, not by
  // pattern-matching a branch name a real branch could legally carry.
  const head = gitBranchState(worktree);
  if (head.detached) {
    fail('detached HEAD: create a branch first (git switch -c <name>) so the parked work has a durable name');
  }
  const branch = head.branch;
  if (!branch) fail('could not determine the current branch');

  // Resolved through the shared probe, so repository-local GIT_* is stripped
  // (inspectionEnvironment) exactly like every other probe here. readState
  // would otherwise resolve its own location by running git with the AMBIENT
  // environment, and git honors GIT_DIR over cwd — an ambient
  // GIT_DIR=/decoy/.git (git hooks and some IDE wrappers set exactly that)
  // made the cached task ref come from the decoy's state.json while every
  // other snapshot field described the real target. Branch names collide
  // trivially, so the wrong ref was durable and a later resume-work surfaced
  // the wrong checkout as that task's parked work.
  const absoluteGitDir = tryProbeGit(['rev-parse', '--absolute-git-dir'], { cwd: worktree });

  const taskRef = explicitTaskRef
    ?? tryCanonicalTaskRef(readState(worktree, { gitDir: absoluteGitDir }).data?.taskRefByBranch?.[branch]);

  const mainRepo = mainRepositoryRoot(worktree);
  const config = loadProjectConfigAtRoot(worktree);
  if (config.enabled === false) fail('DALE is disabled for this repository or machine-wide (enabled: false)');
  const exclusions = createExclusionFilter({ root: worktree, config });
  if (exclusions.record({ repo: mainRepo, worktree, branch, taskRef })) fail('This work is excluded from DALE');
  let partial = false;
  let dirty = null;
  try {
    const status = probeGitOutput(['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: worktree });
    const { staged, unstaged, untracked } = Object.fromEntries(Object.entries(parsePorcelainZ(status)).map(([key, files]) => [key, key === 'entries' ? files : files.filter((file) => !exclusions.folder(path.resolve(worktree, file)))]));
    dirty = { staged: boundedPaths(staged), unstaged: boundedPaths(unstaged), untracked: boundedPaths(untracked) };
  } catch {
    // A handoff without working-tree facts is still worth keeping, but a
    // later switch must not treat it as "known clean".
    warnings.push('working-tree state unavailable; the snapshot records dirty: null, not a clean tree');
    partial = true;
  }

  const operation = gitOperationInProgress(absoluteGitDir);
  if (operation === 'unknown') {
    warnings.push('git directory undeterminable; in-progress operation state recorded as unknown');
    partial = true;
  }

  const activity = latestActivityFor(worktree, branch);

  const snapshot = {
    schemaVersion: HANDOFF_SCHEMA_VERSION,
    parkedAt: Date.now(),
    repo: mainRepo,
    worktree,
    branch,
    head: tryProbeGit(['rev-parse', 'HEAD'], { cwd: worktree }),
    upstream: upstreamOf(worktree),
    gitOperationInProgress: operation,
    dirty,
    taskRef,
    tool: toolOverride ?? activity?.tool ?? null,
    sessionId: sessionOverride ?? activity?.sessionId ?? null,
    lastActivityTs: activity?.ts ?? null,
    nextStep,
    blocker,
    note,
    // A recorded command with a null status is legitimate evidence: "these
    // tests were being run" survives an interrupted or unread run.
    tests: testCommand !== null ? { command: testCommand, status: options.testStatus ?? null } : null,
  };

  const saved = saveHandoffSnapshot(snapshot);
  if (!saved.saved) fail(saved.error);
  if (saved.recovered) {
    warnings.push(`the existing handoff store was unreadable; its bytes were set aside at ${saved.recovered}`);
  }

  // No process.exit: a snapshot with hundreds of long dirty paths can exceed
  // the pipe buffer, and exit() would truncate the JSON mid-string while
  // still reporting success. Letting the loop drain flushes it fully.
  console.log(JSON.stringify({ ok: true, parked: snapshot, warnings }));
  process.exitCode = partial ? EXIT_PARTIAL : EXIT_COMPLETE;
}

try {
  main();
} catch (error) {
  // The shared structured failure body, on stdout with this command's other
  // JSON output. A CliFailure is the user's own invocation; anything else is
  // this process breaking and says so in its code.
  const expected = error instanceof CliFailure;
  console.log(JSON.stringify(cliErrorEnvelope(
    expected ? error.message : `internal error: ${error.message}`,
    { code: expected ? 'PARK_REFUSED' : 'INTERNAL_ERROR', ...(warnings.length ? { warnings } : {}) },
  )));
  process.exitCode = EXIT_FAILURE;
}
