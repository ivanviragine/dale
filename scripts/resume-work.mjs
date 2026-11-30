#!/usr/bin/env node
// resume-work: locate parked or recently active work and validate that its
// recorded repository, branch, worktree, and session still exist (#9).
// Read-only everywhere: no Git mutation, no provider call, no store write —
// even a stale or invalid snapshot is surfaced as evidence, never cleaned.
//
// Without a task reference this lists every parked handoff, newest first.
// With --provider/--task it matches parked snapshots by canonical reference
// — including the ledger's two established widenings: a shorthand GitHub
// ref resolved against the checkout's own repository identity, and a
// ref-less snapshot whose branch carries the canonical provider token — and
// falls back to recent activity-ledger locations for checkouts that were
// never parked. Every candidate carries live validation so the caller can
// hand off to a checkout and session that actually exist, with explicit
// reasons when they no longer do.
//
// Exit 0 complete; 1 partial — the store is unreadable or newer-schema,
// newer-schema snapshots are hidden, or candidates beyond the inspection
// cap were listed unvalidated; 2 failure. Snapshot fields are untrusted
// data. The final JSON is written without process.exit so a large listing
// drains fully through a pipe.

import { realpathSync } from 'node:fs';
import path from 'node:path';
import { parseCliOptions } from './cli-args.mjs';
import { EXIT_COMPLETE, EXIT_FAILURE, EXIT_PARTIAL } from './cli-exit-codes.mjs';
import { gitOperationInProgress, inspectLocalCheckout } from './local-git.mjs';
import { createSessionEvidenceReader } from './session-evidence.mjs';
import { findLocalReposForTaskRef } from './activity-store.js';
import { createGithubShorthandWidening } from './github-shorthand.js';
import {
  branchMatchesTaskRef, taskRefsMatch, tryCanonicalTaskRef,
} from './task-refs.js';
import { boundedIdentifier, loadHandoffStore } from './handoff-store.mjs';

const OPTIONS = {
  '--provider': { key: 'provider', kind: 'value' },
  '--task': { key: 'task', kind: 'value' },
  '--branch': { key: 'branch', kind: 'value' },
  '--worktree': { key: 'worktree', kind: 'value' },
};

// Each checkout validation is an up-to-2-second bounded git inspection, so a
// pathological store must not turn a listing into minutes of probing. The
// cap is never silent: uninspected candidates stay listed with
// `validation: null`, a warning says how to narrow the query, and the run
// exits partial.
const VALIDATION_CANDIDATE_CAP = 20;

class CliFailure extends Error {}

function fail(message) {
  throw new CliFailure(message);
}

// One physical checkout must appear once even when the store and the ledger
// spell its path differently (symlinked /tmp, linked project dirs). Best
// effort: a path that no longer exists keeps its recorded spelling.
function canonicalPath(value) {
  try {
    return realpathSync(value);
  } catch {
    return path.resolve(value);
  }
}

// Live validation of one recorded location. The checkout inspection is the
// shared bounded read-only inspector (no index refresh, repository-local
// GIT_* stripped); a failed inspection is reported on the candidate, never
// hidden. headMovedSinceParked is tri-state: null when either side of the
// comparison is unavailable.
function validateCandidate(worktree, branch, snapshot) {
  const checkout = inspectLocalCheckout({ repo: worktree, branch });
  const validation = {
    checkout,
    operationNow: checkout.ok ? gitOperationInProgress(checkout.gitDir) : 'unknown',
    headMovedSinceParked: null,
  };
  if (snapshot && checkout.ok && typeof snapshot.head === 'string' && typeof checkout.head === 'string') {
    validation.headMovedSinceParked = checkout.head !== snapshot.head;
  }
  return validation;
}

function main() {
  // Wrapped exactly like park-work's: a bad flag is the caller's invocation,
  // not this process breaking, and the outer catch labels an unwrapped throw
  // "internal error: Unknown option: --surprise".
  let options;
  try {
    ({ options } = parseCliOptions(process.argv.slice(2), OPTIONS));
  } catch (error) {
    fail(error.message);
  }

  let queryRef = null;
  if (options.provider !== undefined || options.task !== undefined) {
    if (options.provider === undefined || options.task === undefined) {
      fail('--provider and --task must be supplied together');
    }
    queryRef = tryCanonicalTaskRef({ provider: options.provider, key: options.task });
    if (!queryRef) fail('unrecognized --provider/--task reference');
  }
  const worktreeFilter = options.worktree !== undefined ? canonicalPath(options.worktree) : null;

  const warnings = [];
  const store = loadHandoffStore();
  if (!store.readable) {
    warnings.push(store.reason === 'newer-schema'
      ? 'the handoff store was written by a newer DALE; update this checkout to read it'
      : 'the handoff store exists but cannot be read; parked work may be invisible to this listing');
  }
  if (store.hiddenNewerEntries > 0) {
    warnings.push(`${store.hiddenNewerEntries} parked snapshot(s) written by a newer DALE are not shown`);
  }

  // The SAME widening the ledger lookup applies, from one implementation, so
  // parked work is never HARDER to find than never-parked work: a qualified
  // GitHub query accepts a shorthand-parked ref only when the checkout's own
  // repository identity resolves it, and a snapshot parked without a task ref
  // matches through its branch token under the same identity guard.
  const widening = createGithubShorthandWidening(queryRef);
  const snapshotMatchesQuery = (snapshot) => {
    const candidatePaths = [snapshot.worktree, snapshot.repo];
    const parked = tryCanonicalTaskRef(snapshot.taskRef);
    if (parked) {
      return taskRefsMatch(parked, queryRef) || widening.acceptsShorthandRef(parked, candidatePaths);
    }
    if (snapshot.taskRef != null) return false;
    if (!branchMatchesTaskRef(snapshot.branch, queryRef)) return false;
    return widening.acceptsBranchMatch(candidatePaths);
  };

  let snapshots = store.snapshots;
  if (queryRef) snapshots = snapshots.filter(snapshotMatchesQuery);
  if (options.branch !== undefined) snapshots = snapshots.filter((snapshot) => snapshot.branch === options.branch);
  if (worktreeFilter !== null) {
    snapshots = snapshots.filter((snapshot) => canonicalPath(snapshot.worktree) === worktreeFilter);
  }

  const readSession = createSessionEvidenceReader();
  const seen = new Set();
  const candidates = [];
  let validated = 0;
  const boundedValidation = (worktree, branch, snapshot) => {
    if (validated >= VALIDATION_CANDIDATE_CAP) return null;
    validated += 1;
    const validation = validateCandidate(worktree, branch, snapshot);
    // When the worktree is gone, the recorded main-repo hint becomes a
    // validated fact instead of a guess: for a deleted linked worktree the
    // branch usually survives in the main checkout, which is exactly what
    // the resuming agent needs to know. Counts against the same cap.
    if (snapshot && validation.checkout.error?.code === 'PATH_UNAVAILABLE'
      && typeof snapshot.repo === 'string'
      && canonicalPath(snapshot.repo) !== canonicalPath(worktree)
      && validated < VALIDATION_CANDIDATE_CAP) {
      validated += 1;
      validation.repoFallback = inspectLocalCheckout({ repo: snapshot.repo, branch });
    }
    return validation;
  };

  for (const snapshot of snapshots) {
    seen.add(JSON.stringify([canonicalPath(snapshot.worktree), snapshot.branch]));
    candidates.push({
      source: 'handoff',
      snapshot,
      validation: boundedValidation(snapshot.worktree, snapshot.branch, snapshot),
      session: readSession({ tool: snapshot.tool, sessionId: snapshot.sessionId }),
    });
  }

  // Ledger fallback only for an explicit reference: "what is parked?" must
  // not swell into a machine-wide activity sweep (today/work-status own
  // that), but "resume task X" must find work that was never parked. A
  // ledger read failure yields an empty list by the ledger's own fail-silent
  // contract and is indistinguishable from no recent activity here.
  if (queryRef) {
    for (const location of findLocalReposForTaskRef(queryRef)) {
      const key = JSON.stringify([canonicalPath(location.worktree), location.branch]);
      if (seen.has(key)) continue;
      if (options.branch !== undefined && location.branch !== options.branch) continue;
      if (worktreeFilter !== null && canonicalPath(location.worktree) !== worktreeFilter) continue;
      seen.add(key);
      candidates.push({
        source: 'activity',
        location: {
          ...location,
          tool: boundedIdentifier(location.tool),
          sessionId: boundedIdentifier(location.sessionId),
        },
        validation: boundedValidation(location.worktree, location.branch, null),
        session: readSession({ tool: location.tool, sessionId: location.sessionId }),
      });
    }
  }

  const unvalidated = candidates.filter((candidate) => candidate.validation === null).length;
  if (unvalidated > 0) {
    warnings.push(`${unvalidated} candidate(s) beyond the ${VALIDATION_CANDIDATE_CAP}-inspection cap were listed without live validation; narrow with --provider/--task, --branch, or --worktree`);
  }

  console.log(JSON.stringify({
    ok: true,
    query: queryRef,
    storeReadable: store.readable,
    candidates,
    warnings,
  }));
  const partial = !store.readable || store.hiddenNewerEntries > 0 || unvalidated > 0;
  process.exitCode = partial ? EXIT_PARTIAL : EXIT_COMPLETE;
}

try {
  main();
} catch (error) {
  const message = error instanceof CliFailure ? error.message : `internal error: ${error.message}`;
  console.log(JSON.stringify({ error: message }));
  process.exitCode = EXIT_FAILURE;
}
