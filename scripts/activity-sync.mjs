import { createExclusionPolicy } from './exclusions.js';
// Local reconciliation for work done outside a hooked session (#28, scoped
// alternative to the watcher daemon). Edits made in an ordinary editor, by a
// script, or by a formatter never reach a host hook, and commits made with no
// session open fall before the next session's baseline — so neither becomes
// ledger evidence and both are missing from `today` and `standup`. This
// command walks Git on request and records what it finds.
//
// Read-only toward Git and every task provider: the only writes are activity
// events, and `--dry-run` previews them without writing at all. No daemon, no
// watcher, no notifications.
//
// Timestamps are real evidence, never the moment this ran: a file edit is
// stamped with the file's modification time and a commit with its committer
// time. Because event IDs are content-derived, an unchanged tree synced twice
// in the same context re-mints the same IDs and records nothing new, which is
// why this needs no cursor state. That is a property of the common case, not
// a guarantee: a file-edit identity also covers branch, cached task reference
// and tool, so switching branches or caching a task reference between runs
// legitimately yields a second observation of the same file. Historical
// commit identity never needs that context: reachability and authorship prove
// the commit is personal activity, but do not prove where it was made.
//
// Two rules keep this from degrading evidence the hooks recorded better.
// Commits are only ever recorded for the local Git identity — reachability is
// not authorship, and a clone or pull must never attribute a colleague's work
// to the user. And a commit already present in the ledger is left untouched:
// a commit's identity deliberately excludes branch, task, tool and session,
// so re-appending one would supersede a hook's richer attribution with this
// command's poorer one on every future read.

import fs from 'node:fs';
import path from 'node:path';
import activityEvents from './activity-events.js';
import { parsePorcelainZ } from './porcelain.js';
import { appendGlobalActivity, appendGlobalFileEdits, readActivityEvents } from './activity-store.js';
import { loadProjectConfigAtRoot } from './project-config.js';
import { githubRepositoryFromConfig, githubRepositoryFromOrigin } from './github-origin.js';
import { tryCanonicalTaskRef } from './task-refs.js';
import { commitIsLocal, gitBranch, gitRepoRoot, localGitIdentity, probeGitOutput, tryProbeGit } from './git-probe.js';

const { createActivityEvent } = activityEvents;

// Commits and working-tree edits share one window: a vendored file carrying a
// 2019 modification time is not this week's work, and recording it would
// create a shard no report ever reads.
const DEFAULT_SYNC_LOOKBACK_HOURS = 7 * 24;
// One run must not become an unbounded append storm. The caps keep the NEWEST
// observations — recent work is what this exists to capture — and report what
// they dropped.
const MAX_SYNC_FILE_EVENTS = 500;
const MAX_SYNC_COMMIT_EVENTS = 500;
// The returned event list is for a human-facing summary, not a data feed.
const MAX_REPORTED_EVENTS = 50;

// EVERY Git fact here comes through the shared sanitized probe leaf: with
// GIT_DIR or GIT_WORK_TREE set, an unsanitized probe binds to another
// repository and would record its work — including its configured GitHub
// repository — as yours. A detached HEAD reports no branch (gitBranchState)
// rather than the literal string "HEAD", which would be stored as a branch
// name and then parsed for task tokens.

// Config first (a fork may intentionally track a different upstream), then
// the origin remote. Both halves are github-origin's, composed here because
// the config is already loaded; this module used to re-implement the rule
// only because the shared resolver leaked the ambient environment.
function resolveRepository(root, config) {
  return githubRepositoryFromConfig(config) ?? githubRepositoryFromOrigin(root);
}

function cachedTaskRefFor(root, branch) {
  const gitDir = tryProbeGit(['rev-parse', '--absolute-git-dir'], { cwd: root });
  if (!gitDir || !branch) return null;
  try {
    const state = JSON.parse(fs.readFileSync(path.join(gitDir, 'dale', 'state.json'), 'utf8'));
    return tryCanonicalTaskRef(state?.taskRefByBranch?.[branch]);
  } catch {
    return null;
  }
}

// Uncommitted work, from Git's own view — so .gitignore is already honored and
// build output never becomes evidence. Every exclusion is counted so nothing
// disappears silently.
function collectFileEdits(root, sinceTs, now) {
  const output = probeGitOutput(['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: root });
  const { entries } = parsePorcelainZ(output);
  const edits = [];
  const skipped = { deleted: 0, nonFile: 0, unreadable: 0, outsideWindow: 0, futureTimestamp: 0 };
  for (const entry of entries) {
    // A removed file has no modification time, so any stamp would be invented.
    if (entry.x === 'D' || entry.y === 'D') { skipped.deleted += 1; continue; }
    const absolute = path.resolve(root, entry.file);
    let stat;
    try {
      // lstat, not stat: a symlink's own timestamp is the honest answer to
      // "did this path change"; following it would borrow the target's.
      stat = fs.lstatSync(absolute);
    } catch {
      skipped.unreadable += 1;
      continue;
    }
    // A dirty submodule or a linked directory is a real change this command
    // cannot describe as a file edit.
    if (!stat.isFile()) { skipped.nonFile += 1; continue; }
    const ts = Math.trunc(stat.mtimeMs);
    if (!Number.isFinite(ts) || ts <= 0) { skipped.unreadable += 1; continue; }
    // A future modification time comes from clock skew or a copied archive,
    // not from work done now. Clamping it to "now" would mint a different
    // identity on every run and re-record the file forever.
    if (ts > now) { skipped.futureTimestamp += 1; continue; }
    if (ts < sinceTs) { skipped.outsideWindow += 1; continue; }
    edits.push({ path: absolute, ts });
  }
  edits.sort((left, right) => right.ts - left.ts);
  const kept = edits.slice(0, MAX_SYNC_FILE_EVENTS).sort((left, right) => left.ts - right.ts);
  return { edits: kept, truncated: edits.length > MAX_SYNC_FILE_EVENTS, skipped };
}

// Commits reachable from HEAD inside the window, oldest first. Reachability is
// not authorship, so the range is narrowed to the checkout's own identity.
// Note that Git's --since stops walking a chain at the first commit older than
// the cutoff, so non-monotonic committer dates can hide newer ancestors behind
// an older descendant; widening --since recovers them.
function collectCommits(root, sinceTs, now) {
  const identity = localGitIdentity(root);
  if (identity.state === 'unavailable') {
    return {
      commits: [], truncated: false, available: false, identity: null, identityState: identity.state, notMine: 0, futureTimestamp: 0,
    };
  }
  if (identity.state === 'unconfigured') {
    return {
      commits: [], truncated: false, available: true, identity: null, identityState: identity.state, notMine: 0, futureTimestamp: 0,
    };
  }
  let output;
  try {
    output = probeGitOutput([
      'log', '--reverse', '--format=%H%x00%cI%x00%ae%x00%ce',
      `--since=${new Date(sinceTs).toISOString()}`,
      'HEAD', '--',
    ], { cwd: root });
  } catch {
    return {
      commits: [], truncated: false, available: false, identity: identity.email, identityState: identity.state, notMine: 0, futureTimestamp: 0,
    };
  }
  const commits = [];
  let notMine = 0;
  let futureTimestamp = 0;
  for (const line of output.split('\n')) {
    if (!line) continue;
    const [sha, committedAt, authorEmail, committerEmail] = line.split('\0');
    if (!/^[0-9a-f]{40,64}$/i.test(sha || '')) continue;
    const ts = Date.parse(committedAt);
    if (!Number.isFinite(ts) || ts < sinceTs) continue;
    // Skip clock-skewed future commits just like future file mtimes: knownCommitIds
    // queries up to `now + 1`, so letting future commits through would bypass
    // dedup and overwrite richer hook attribution on every subsequent sync.
    if (ts > now) { futureTimestamp += 1; continue; }
    const mine = commitIsLocal(identity, { authorEmail, committerEmail });
    if (!mine) { notMine += 1; continue; }
    commits.push({ sha, committedAt, ts });
  }
  return {
    commits: commits.slice(-MAX_SYNC_COMMIT_EVENTS),
    truncated: commits.length > MAX_SYNC_COMMIT_EVENTS,
    available: true,
    identity: identity.email,
    identityState: identity.state,
    notMine,
    futureTimestamp,
  };
}

export function syncLocalActivity({
  cwd = process.cwd(),
  sinceHours = null,
  tool = 'manual',
  dryRun = false,
  now = Date.now(),
} = {}) {
  const root = gitRepoRoot(cwd);
  if (!root) throw new Error('Local activity must be synced from a Git worktree');
  const config = loadProjectConfigAtRoot(root);
  // The kill switch governs every DALE write, including this one.
  if (config.enabled === false || createExclusionPolicy(config, { root }).record({ repo: root })) {
    throw new Error('DALE is disabled for this repository or machine-wide (enabled: false); nothing was recorded');
  }
  const hours = sinceHours ?? DEFAULT_SYNC_LOOKBACK_HOURS;
  const sinceTs = now - hours * 60 * 60 * 1000;
  const branch = gitBranch(root);
  const taskRef = cachedTaskRefFor(root, branch);
  const exclusions = createExclusionPolicy(config, { root });
  if (exclusions.record({ repo: root, branch, taskRef })) throw Object.assign(new Error('This work is excluded from DALE'), { code: 'EXCLUDED' });
  const repository = resolveRepository(root, config);
  const common = {
    // Both kinds are derived from a local Git probe, not hand-entered, so
    // neither claims the `manual` source that `activity log` assertions use.
    source: 'git-reconcile', tool, sessionId: null, repo: root, worktree: root,
  };
  // A dirty working tree is observed in this checkout now, so its branch and
  // cached task are valid context. A commit found by walking HEAD is instead
  // historical evidence: neither reachability nor the current checkout state
  // proves its branch or task at the time it was made.
  const currentWorkingTreeContext = { ...common, branch, taskRef };
  const historicalCommitContext = { ...common, branch: null, taskRef: null };

  const warnings = [];
  let workingTree = { edits: [], truncated: false, skipped: { deleted: 0, nonFile: 0, unreadable: 0, outsideWindow: 0, futureTimestamp: 0 } };
  let workingTreeAvailable = true;
  try {
    workingTree = collectFileEdits(root, sinceTs, now);
  } catch (error) {
    // Degrade the way commit collection does: a status failure must not throw
    // away commit evidence that was collected successfully.
    workingTreeAvailable = false;
    warnings.push(`working-tree changes could not be collected (${error.code || error.message}); only commits were considered — a large repository may need a longer DALE_LOCAL_GIT_TIMEOUT_MS`);
  }
  const { edits, truncated: fileTruncated, skipped } = workingTree;
  const {
    commits, truncated: commitTruncated, available, identityState, notMine, futureTimestamp: commitFutureTimestamp,
  } = collectCommits(root, sinceTs, now);

  if (!available) warnings.push('commit history could not be read; only working-tree edits were considered');
  if (identityState === 'unconfigured') warnings.push('this repository has no configured user.email, so no commit could be attributed; only working-tree edits were considered');
  if (notMine > 0) warnings.push(`${notMine} commit(s) in the window were authored by someone else and are not recorded as your evidence`);
  if (commitFutureTimestamp > 0) warnings.push(`${commitFutureTimestamp} commit(s) carry a committer time in the future (clock skew) and were skipped`);
  if (fileTruncated) warnings.push(`more than ${MAX_SYNC_FILE_EVENTS} changed files; the ${MAX_SYNC_FILE_EVENTS} most recent were considered`);
  if (commitTruncated) warnings.push(`more than ${MAX_SYNC_COMMIT_EVENTS} of your commits in the window; the ${MAX_SYNC_COMMIT_EVENTS} most recent were considered`);
  if (skipped.deleted > 0) warnings.push(`${skipped.deleted} deleted path(s) were skipped: a removed file has no modification time to record honestly`);
  if (skipped.nonFile > 0) warnings.push(`${skipped.nonFile} changed path(s) are not regular files (a submodule or linked directory) and were skipped`);
  if (skipped.outsideWindow > 0) warnings.push(`${skipped.outsideWindow} changed file(s) were last modified before the window and were skipped; widen with --since`);
  if (skipped.futureTimestamp > 0) warnings.push(`${skipped.futureTimestamp} changed file(s) carry a modification time in the future (clock skew or a copied archive) and were skipped`);
  if (skipped.unreadable > 0) warnings.push(`${skipped.unreadable} changed path(s) could not be inspected and were skipped`);

  const commitEntries = commits.map((commit) => ({
    ...historicalCommitContext,
    kind: 'commit',
    ts: commit.ts,
    repository,
    entity: { type: 'commit', sha: commit.sha },
    evidence: { committedAt: commit.committedAt },
  }));
  const editEntries = edits.filter((edit) => !exclusions.folder(edit.path)).map((edit) => ({
    ...currentWorkingTreeContext, kind: 'file-edit', ts: edit.ts, evidence: { path: edit.path },
  }));

  // A commit already in the ledger keeps whatever recorded it first. Because a
  // commit's identity excludes branch, task, tool and session, appending this
  // command's attribution would supersede a hook's richer one on read — an
  // append that destroys evidence.
  const knownCommitIds = new Set();
  if (commitEntries.length > 0) {
    for (const event of readActivityEvents({ sinceTs, beforeTs: now + 1 })) {
      if (event.kind === 'commit') knownCommitIds.add(event.id);
    }
  }
  const pendingCommits = [];
  let supersedeSkipped = 0;
  let invalidCommits = 0;
  for (const entry of commitEntries) {
    let identified;
    try {
      identified = createActivityEvent(entry);
    } catch {
      invalidCommits += 1;
      continue;
    }
    if (knownCommitIds.has(identified.id)) { supersedeSkipped += 1; continue; }
    pendingCommits.push(identified);
  }
  if (invalidCommits > 0) {
    warnings.push(`${invalidCommits} commit(s) could not be validated as activity events and were skipped`);
  }
  const commitsWithoutHistoricalContext = pendingCommits.length;
  if (commitsWithoutHistoricalContext > 0) {
    warnings.push(`${commitsWithoutHistoricalContext} discovered commit(s) lack persisted historical branch/task evidence; sync leaves their branch and task context unknown`);
  }

  const recorded = [];
  let appended = 0;
  let alreadyRecorded = 0;
  let writeFailed = 0;
  const note = (result) => {
    if (!result) { writeFailed += 1; return; }
    if (result.excluded) return;
    if (result.appended) appended += 1; else alreadyRecorded += 1;
    if (recorded.length < MAX_REPORTED_EVENTS) {
      recorded.push({ id: result.event.id, kind: result.event.kind, ts: result.event.ts, appended: result.appended });
    }
  };

  if (!dryRun) {
    for (const entry of pendingCommits) note(appendGlobalActivity(entry));
    // One shard lock for the whole payload instead of one per file, which also
    // keeps this from contending with concurrently running hooks.
    for (const result of appendGlobalFileEdits(editEntries)) note(result);
    if (writeFailed > 0) warnings.push(`${writeFailed} event(s) could not be written to the activity ledger`);
  }
  const failed = invalidCommits + writeFailed;

  return {
    ok: true,
    dryRun,
    repo: root,
    branch,
    taskRef,
    window: { sinceTs, hours },
    counts: {
      commitsConsidered: pendingCommits.length,
      commitsWithoutHistoricalContext,
      fileEditsConsidered: editEntries.length,
      appended,
      alreadyRecorded,
      failed,
      supersedeSkipped,
      skipped,
    },
    events: dryRun
      ? [...pendingCommits, ...editEntries].slice(0, MAX_REPORTED_EVENTS).map((entry) => ({ kind: entry.kind, ts: entry.ts }))
      : recorded,
    warnings,
    workingTreeAvailable,
    commitsAvailable: available,
    activityLedgerUpdated: appended > 0,
    providerMutationPerformed: false,
    mutationPerformed: false,
  };
}
