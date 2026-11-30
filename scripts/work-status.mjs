#!/usr/bin/env node
import { createExclusionFilter } from './exclusions.js';
// Deterministic pull for the `work-status` command: every open task from the
// repository's configured provider, plus every
// GitHub PR you've authored with activity in the window — or every current
// authored PR when --all-open-prs is requested — searched GitHub-wide via
// `gh search prs`, not limited to repos cloned on this machine, since the
// whole point is catching things `standup`/`check-work` can't (they only see
// locally-observed activity). No interpretation, no
// table rendering, no task-provider or GitHub writes — that's the skill's job; this just
// gathers facts as JSON.

import { mapWithConcurrency, normalizeExecError, runBoundedSubprocess } from './exec-async.mjs';
import { childCliTimeoutMs, childResultFromAsync, readCliReply } from './child-cli.mjs';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
// activity-store.js and project-config.js are CommonJS — Node's ESM loader
// can import their named exports directly (see activity-summary.mjs for the
// same pattern).
import { fileURLToPath } from 'node:url';
import { isCliEntry } from './cli-entry.mjs';
import { parseCliOptions } from './cli-args.mjs';
import { createActivityIndex, GLOBAL_ACTIVITY_DEFAULT_LOOKBACK_MS } from './activity-store.js';
import { loadProjectConfig, repoRoot } from './project-config.js';
import { isRecord } from './records.js';
import { resolveWorkflowStatuses } from './clickup-status-aliases.mjs';
import { githubRepositoryForLocalRepo } from './github-origin.js';
import { readState } from '../hooks/state.js';
import { boundedBranchTokenRegex, branchTokenForTaskRef, githubIssueTaskRef, githubTaskParts, PROVIDERS, taskRefIdentityKey, tryCanonicalTaskRef } from './task-refs.js';
import { resolveGithubCheckAttemptsAsync } from './github-check-attempts.mjs';
import { summarizeGithubChecks } from './github-checks.mjs';
import { inspectLocalCheckout } from './local-git.mjs';
import { createSessionEvidenceReader } from './session-evidence.mjs';
import { extractTaskIdCandidatesBatch, loadTaskIdPatterns } from './task-ids.mjs';
import { remoteTimeoutMs, timeoutMetadata, transportErrorMetadata } from './remote-timeout.mjs';
import { addCalendarDays, dateInTimeZone, startOfZonedDate, systemTimeZone, validateTimeZone } from './timezone.mjs';
import { EXIT_COMPLETE, EXIT_FAILURE, EXIT_PARTIAL } from './cli-exit-codes.mjs';

const TASK_STORE = fileURLToPath(new URL('./task-store.mjs', import.meta.url));
const REMOTE_TIMEOUT_MS = remoteTimeoutMs();
const TASK_STORE_TIMEOUT_MS = childCliTimeoutMs();

function canonicalRepoPath(value) {
  if (typeof value !== 'string' || !value) return null;
  try { return realpathSync(value); } catch { return resolve(value); }
}

const DEFAULT_GITHUB_SEARCH_LIMIT = 1_000;
// Shared with today.mjs, which reports over the same window from the same
// collector: one range, one default, one error message. The two commands used
// to carry byte-near-identical --days loops that could drift apart.
export const MAX_LOOKBACK_DAYS = 365;
export const DEFAULT_LOOKBACK_DAYS = 3;

export function parseLookbackDays(value) {
  const days = Number(value);
  if (!Number.isInteger(days) || days < 1 || days > MAX_LOOKBACK_DAYS) {
    throw new Error(`--days must be an integer from 1 to ${MAX_LOOKBACK_DAYS}`);
  }
  return days;
}
const configuredSearchLimit = Number(process.env.DALE_GH_SEARCH_LIMIT);
const GITHUB_SEARCH_LIMIT = Number.isInteger(configuredSearchLimit) && configuredSearchLimit >= 1 && configuredSearchLimit <= 1_000
  ? configuredSearchLimit
  : DEFAULT_GITHUB_SEARCH_LIMIT;
const GITHUB_JSON_FIELDS = 'number,title,url,state,isDraft,repository,updatedAt,createdAt,body';
const GITHUB_VERIFICATION_FIELDS = 'number,title,body,state,isDraft,updatedAt,headRefName,headRefOid,headRepository,isCrossRepository,reviewDecision,reviewRequests,statusCheckRollup,closingIssuesReferences,mergeable,mergeStateStatus';

function usage() {
  return `Usage: work-status.mjs [--days 1-${MAX_LOOKBACK_DAYS}] [--all-open-prs]`;
}

// --help is accepted here too: today.mjs already took it, and a sibling
// command that answers "Unknown option: --help" is the kind of divergence a
// shared parser exists to remove.
export function parseArgs(argv) {
  const { options } = parseCliOptions(argv, {
    '--days': { key: 'days', kind: 'value', missingMessage: `--days must be an integer from 1 to ${MAX_LOOKBACK_DAYS}` },
    '--all-open-prs': { key: 'allOpenPrs' },
    '--help': { key: 'help' },
    '-h': { key: 'help' },
  });
  return {
    days: options.days === undefined ? DEFAULT_LOOKBACK_DAYS : parseLookbackDays(options.days),
    allOpenPrs: options.allOpenPrs === true,
    help: options.help === true,
  };
}

async function readJsonCommand(command, args, validate, {
  cwd = process.cwd(),
  timeoutMs = REMOTE_TIMEOUT_MS,
} = {}) {
  const result = await runBoundedSubprocess(command, args, { cwd, timeoutMs });
  if (result.timedOut) {
    return { ok: false, data: null, error: timeoutMetadata(command, timeoutMs, result.error) };
  }
  if (result.error) {
    return {
      ok: false,
      data: null,
      error: transportErrorMetadata(normalizeExecError(result.error, result.stdout, result.stderr), command, timeoutMs),
    };
  }
  let data;
  try {
    data = JSON.parse(result.stdout);
  } catch (error) {
    return { ok: false, data: null, error: { code: 'INVALID_JSON', exitCode: 0, signal: null, message: error.message } };
  }
  if (!validate(data)) {
    return { ok: false, data: null, error: { code: 'INVALID_SHAPE', exitCode: 0, signal: null, message: `${command} returned an unexpected JSON shape` } };
  }
  return { ok: true, data };
}

// The bounded worker pool now lives beside the bounded subprocess runner it
// is always paired with (standup collects the same way); re-exported so this
// module's existing consumers keep one import.
export { mapWithConcurrency };

export async function readTaskStoreList(cwd) {
  const result = await runBoundedSubprocess(process.execPath, [TASK_STORE, 'list'], {
    cwd,
    timeoutMs: TASK_STORE_TIMEOUT_MS,
  });
  if (result.timedOut) {
    return { ok: false, data: null, error: timeoutMetadata('task-store', TASK_STORE_TIMEOUT_MS, result.error) };
  }
  // task-store exits nonzero WITH a structured JSON error envelope on
  // stdout, so readCliReply parses before treating a nonzero exit as a
  // transport failure. Only the list-shape check below is this caller's own.
  const reply = readCliReply(childResultFromAsync(result), 'task-store', TASK_STORE_TIMEOUT_MS);
  if (!reply.ok) return { ok: false, data: null, error: reply.error };
  const envelope = reply.envelope;
  if (!isRecord(envelope) || envelope.ok !== true
    || !Array.isArray(envelope.data) || !envelope.data.every(isRecord)) {
    return {
      ok: false,
      data: null,
      error: { code: 'INVALID_SHAPE', exitCode: 0, signal: null, message: 'task-store returned an unexpected JSON shape' },
    };
  }
  // The list envelope's truncated flag means a provider result bound was
  // reached (e.g. gh's --limit page filled): open tasks may be missing and
  // downstream evidence must say so instead of presenting the queue as
  // complete.
  return { ok: true, data: envelope.data, truncated: envelope.truncated === true };
}

export function collectSharedActivityIndex(sinceTimestamp, throughExclusiveTimestamp, {
  events = null,
  checkoutEvidence = [],
  inspectMissing = true,
  inspect = inspectLocalCheckout,
} = {}) {
  const gitCache = new Map();
  const githubRepositoryCache = new Map();
  const sessionEvidence = createSessionEvidenceReader();
  const checkoutKey = (location) => JSON.stringify([
    location?.worktree || location?.repo || null,
    location?.branch || null,
  ]);
  const canonicalRepositoryPath = (location) => {
    const path = location?.worktree || location?.repo;
    if (typeof path !== 'string' || !path) return null;
    try { return realpathSync(path); } catch { return resolve(path); }
  };
  // A checkout's Git inspection depends on the recorded branch, but its
  // GitHub repository identity does not. The activity reporting window can
  // outlive the bounded discovery window, so carry verified scope evidence
  // from a newer branch record to older activity from the same worktree.
  const repositoryKey = (location) => JSON.stringify([
    canonicalRepositoryPath(location),
  ]);
  for (const location of checkoutEvidence) {
    const gitKey = checkoutKey(location);
    if (!gitCache.has(gitKey)) gitCache.set(gitKey, location?.checkout || location?.git || null);
    const repository = typeof location?.githubRepository === 'string'
      ? location.githubRepository.trim().toLowerCase()
      : null;
    if (!repository) continue;
    const key = repositoryKey(location);
    if (!githubRepositoryCache.has(key) || githubRepositoryCache.get(key) === repository) {
      githubRepositoryCache.set(key, repository);
    } else {
      // Conflicting discovery evidence never establishes a PR scope.
      githubRepositoryCache.set(key, null);
    }
  }
  const taskLookupSince = Math.min(
    sinceTimestamp,
    throughExclusiveTimestamp - GLOBAL_ACTIVITY_DEFAULT_LOOKBACK_MS,
  );
  const activity = createActivityIndex({
    sinceTs: taskLookupSince,
    beforeTs: throughExclusiveTimestamp,
    events,
  });
  const enrich = (location) => {
    const key = checkoutKey(location);
    if (!gitCache.has(key)) gitCache.set(key, inspectMissing ? inspect(location) : null);
    const git = gitCache.get(key);
    const githubRepository = githubRepositoryCache.get(repositoryKey(location));
    return {
      ...location,
      worktree: location.worktree || location.repo,
      repoAvailable: git?.repoAvailable,
      git,
      session: sessionEvidence(location),
      ...(githubRepository ? { githubRepository } : {}),
    };
  };
  return {
    enrich,
    events: activity.events,
    forTask: (taskRef) => activity.findLocalReposForTaskRef(taskRef).map(enrich),
  };
}

export function deliveryLocationsForTaskRef(taskRef, tasks, localEvidence, {
  scopeMarkdownLocations = false,
} = {}) {
  const ref = tryCanonicalTaskRef(taskRef);
  if (!scopeMarkdownLocations || ref?.provider !== 'markdown') return localEvidence.forTask(taskRef);
  const matchingTasks = tasks.filter((task) => taskRefIdentityKey(task.ref) === taskRefIdentityKey(ref));
  return matchingTasks.length === 1 ? matchingTasks[0].localPaths || [] : [];
}

function deliveryLocationsForPullRequestTaskRef(taskRef, localEvidence, {
  scopeMarkdownLocations = false,
  repository = null,
  headRefName = null,
} = {}) {
  const ref = tryCanonicalTaskRef(taskRef);
  if (!scopeMarkdownLocations || ref?.provider !== 'markdown') return localEvidence.forTask(taskRef);
  const normalizedRepository = typeof repository === 'string' ? repository.trim().toLowerCase() : '';
  const branch = typeof headRefName === 'string' ? headRefName : '';
  // A relative Markdown ref says nothing about the repository. Only a local
  // activity record independently tied to this PR's verified repository and
  // head branch can provide the filesystem scope for a PR graph edge.
  if (!normalizedRepository || !branch) return [];
  return localEvidence.forTask(ref).filter((location) => (
    location?.branch === branch
    && typeof location.githubRepository === 'string'
    && location.githubRepository.toLowerCase() === normalizedRepository
  ));
}

async function githubSearch({ updated = null, state = null } = {}, cwd) {
  const args = [
    'search', 'prs',
    '--author=@me',
    '--json', GITHUB_JSON_FIELDS,
    '--limit', String(GITHUB_SEARCH_LIMIT),
  ];
  if (updated) args.push(`--updated=${updated}`);
  if (state) args.push('--state', state);
  return readJsonCommand('gh', args, (value) => Array.isArray(value) && value.every(isRecord), { cwd });
}

function utcDatesInclusive(first, last) {
  const dates = [];
  const cursor = new Date(`${first}T00:00:00.000Z`);
  const end = new Date(`${last}T00:00:00.000Z`);
  while (cursor <= end) {
    dates.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dates;
}

// Exported for tests only: the window arithmetic is pinned directly (UTC boundaries, day
// counts) rather than through a full collection run.
export function reportingWindow({ days, now = new Date(), timeZone = systemTimeZone() } = {}) {
  if (!Number.isInteger(days) || days < 1 || days > MAX_LOOKBACK_DAYS) {
    throw new Error(`days must be an integer from 1 to ${MAX_LOOKBACK_DAYS}`);
  }
  const instant = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(instant.getTime())) throw new Error('now must be a valid date');
  const reportingTimeZone = validateTimeZone(timeZone, 'reporting timezone');
  const throughDate = dateInTimeZone(instant.getTime(), reportingTimeZone);
  const sinceDate = addCalendarDays(throughDate, -(days - 1));
  const sinceTimestamp = startOfZonedDate(sinceDate, reportingTimeZone);
  const throughExclusiveTimestamp = startOfZonedDate(addCalendarDays(throughDate, 1), reportingTimeZone);
  // GitHub search accepts date qualifiers rather than our exact zoned window.
  // Query every UTC date touched by the interval, then filter responses below.
  const githubSinceDate = new Date(sinceTimestamp).toISOString().slice(0, 10);
  const githubThroughDate = new Date(throughExclusiveTimestamp - 1).toISOString().slice(0, 10);
  return {
    reportingTimeZone,
    sinceDate,
    throughDate,
    sinceTimestamp,
    throughExclusiveTimestamp,
    githubSinceDate,
    githubThroughDate,
  };
}

// Exported for tests only: the client-side window filter is pinned against PRs the
// search deliberately over-returns.
export function filterGithubPrsToReportingWindow(prs, {
  sinceTimestamp,
  throughExclusiveTimestamp,
  preserveOpen = false,
} = {}) {
  if (!Array.isArray(prs)) return [];
  return prs.filter((pr) => {
    if (preserveOpen && String(pr?.state || '').toLowerCase() === 'open') return true;
    const updatedAt = Date.parse(String(pr?.updatedAt || ''));
    return Number.isFinite(updatedAt)
      && updatedAt >= sinceTimestamp
      && updatedAt < throughExclusiveTimestamp;
  });
}

// GitHub's search API exposes at most 1,000 results for one query. Usually the
// first request is enough. If it hits the ceiling, retry in one-day slices and
// de-duplicate; only a day that itself reaches the ceiling remains truncated.
async function readGithubPrs(sinceDate, throughDate, cwd) {
  const initial = await githubSearch({ updated: `>=${sinceDate}` }, cwd);
  if (!initial.ok) return { ...initial, truncated: false, queryCount: 1 };
  if (initial.data.length < GITHUB_SEARCH_LIMIT) {
    return { ...initial, truncated: false, queryCount: 1 };
  }

  const seen = new Map();
  for (const pr of initial.data) {
    const key = pr.url || `${pr.repository?.nameWithOwner || ''}#${pr.number}`;
    seen.set(key, pr);
  }
  let queryCount = 1;
  let truncated = false;
  for (const date of utcDatesInclusive(sinceDate, throughDate)) {
    const daily = await githubSearch({ updated: `${date}..${date}` }, cwd);
    queryCount++;
    if (!daily.ok) {
      return {
        ok: false,
        data: [...seen.values()],
        truncated: true,
        queryCount,
        error: { ...daily.error, message: `GitHub PR search failed for ${date}: ${daily.error.message}` },
      };
    }
    if (daily.data.length === GITHUB_SEARCH_LIMIT) truncated = true;
    for (const pr of daily.data) {
      const key = pr.url || `${pr.repository?.nameWithOwner || ''}#${pr.number}`;
      seen.set(key, pr);
    }
  }
  return { ok: true, data: [...seen.values()], truncated, queryCount };
}

async function readAllOpenGithubPrs(cwd) {
  const result = await githubSearch({ state: 'open' }, cwd);
  return {
    ...result,
    truncated: result.ok && result.data.length === GITHUB_SEARCH_LIMIT,
    queryCount: 1,
  };
}

async function readDashboardGithubPrs(sinceDate, throughDate, cwd) {
  const [open, recent] = await Promise.all([
    readAllOpenGithubPrs(cwd),
    readGithubPrs(sinceDate, throughDate, cwd),
  ]);
  const seen = new Map();
  for (const pr of [...(open.data || []), ...(recent.data || [])]) {
    const key = pr.url || `${githubRepository(pr) || ''}#${pr.number}`;
    seen.set(key, pr);
  }
  return {
    ok: open.ok && recent.ok,
    data: [...seen.values()],
    truncated: open.truncated || recent.truncated,
    queryCount: (open.queryCount || 0) + (recent.queryCount || 0),
    ...(!open.ok || !recent.ok ? {
      error: {
        code: 'DASHBOARD_PR_SEARCH_PARTIAL',
        message: open.ok ? recent.error?.message : open.error?.message,
      },
    } : {}),
  };
}

function githubRepository(pr) {
  const value = typeof pr?.repository === 'string' ? pr.repository : pr?.repository?.nameWithOwner;
  return typeof value === 'string' && /^[^#/\s]+\/[^#/\s]+$/.test(value) ? value : null;
}

function uniqueTaskRefs(refs) {
  const seen = new Set();
  const result = [];
  for (const raw of refs) {
    if (!isRecord(raw)) continue;
    const provider = String(raw.provider || '').toLowerCase();
    const taskKey = typeof raw.key === 'string' ? raw.key.trim() : '';
    if (!taskKey || !PROVIDERS.includes(provider)) continue;
    // The shared canonical identity, not a blanket lowercase: markdown keys
    // embed a repo-relative path and are byte-exact, so lowercasing merged
    // two genuinely different tasks into one candidate.
    const key = taskRefIdentityKey({ provider, key: taskKey });
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ provider, key: taskKey });
  }
  return result;
}

function prTextTaskRef(candidate, repository) {
  const provider = candidate?.provider || 'clickup';
  const key = candidate?.id;
  if (provider !== 'github') return { provider, key };
  const shorthand = String(key || '').match(/^#(\d+)$/);
  if (!shorthand) return { provider, key };
  return repository ? { provider, key: `${repository}#${shorthand[1]}` } : null;
}

function branchMatchesTask(branch, taskRef, prRepository) {
  const token = branchTokenForTaskRef(taskRef);
  if (!token || typeof branch !== 'string') return false;
  if (String(taskRef?.provider || '').toLowerCase() === 'github') {
    const taskRepository = githubTaskParts(taskRef)?.repository;
    // PR repositories come from gh, not the shared resolver — lowercase
    // defensively before comparing with the canonical (lowercase) task side.
    if (!taskRepository || typeof prRepository !== 'string'
      || taskRepository !== prRepository.toLowerCase()) return false;
  }
  return boundedBranchTokenRegex(token).test(branch);
}

async function verifyPullRequest(pr, cwd, verifiedAt, { perPrTimeoutMs, deadline }) {
  const repository = githubRepository(pr);
  if (!repository || !Number.isInteger(pr?.number) || pr.number < 1) {
    return {
      ok: false,
      data: null,
      error: { code: 'INVALID_PR_IDENTITY', message: 'Pull request cannot be targeted without a repository and number' },
    };
  }
  // Two budgets: each PR gets its own timeout so one slow verification
  // cannot starve the pool, and the shared overall deadline still bounds
  // the whole phase with the explicit-partial tail.
  const timeoutMs = Math.min(perPrTimeoutMs, deadline - Date.now());
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    return {
      ok: false,
      data: null,
      error: {
        code: 'VERIFICATION_BUDGET_EXHAUSTED',
        message: 'The bounded targeted pull-request verification window was exhausted',
      },
    };
  }
  const startedAt = Date.now();
  const result = await readJsonCommand('gh', [
    'pr', 'view', String(pr.number), '--repo', repository,
    '--json', GITHUB_VERIFICATION_FIELDS,
  ], (value) => isRecord(value)
    && Number(value.number) === pr.number
    && typeof value.title === 'string'
    && typeof value.body === 'string'
    && Array.isArray(value.statusCheckRollup)
    && value.statusCheckRollup.every(isRecord)
    && Array.isArray(value.reviewRequests)
    && Array.isArray(value.closingIssuesReferences)
    && value.closingIssuesReferences.every((issue) => githubIssueTaskRef(issue) !== null), { cwd, timeoutMs });
  if (!result.ok) return result;
  const raw = result.data;
  const checks = await resolveGithubCheckAttemptsAsync(raw.statusCheckRollup, {
    repository,
    cwd,
    timeoutMs: Math.max(0, timeoutMs - (Date.now() - startedAt)),
  });
  return {
    ok: true,
    data: {
      verifiedAt,
      title: raw.title,
      body: raw.body,
      state: String(raw.state || pr.state || '').toLowerCase() || 'unknown',
      isDraft: Boolean(raw.isDraft),
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : pr.updatedAt,
      headRefName: typeof raw.headRefName === 'string' ? raw.headRefName : null,
      headRefOid: typeof raw.headRefOid === 'string' ? raw.headRefOid : null,
      headRepository: typeof raw.headRepository?.nameWithOwner === 'string' ? raw.headRepository.nameWithOwner : null,
      isCrossRepository: typeof raw.isCrossRepository === 'boolean' ? raw.isCrossRepository : null,
      reviewDecision: typeof raw.reviewDecision === 'string' ? raw.reviewDecision.toUpperCase() : null,
      reviewRequestCount: raw.reviewRequests.length,
      mergeable: typeof raw.mergeable === 'string' ? raw.mergeable.toUpperCase() : null,
      mergeStateStatus: typeof raw.mergeStateStatus === 'string' ? raw.mergeStateStatus.toUpperCase() : null,
      ci: summarizeGithubChecks(checks),
      closingTaskRefs: raw.closingIssuesReferences.map(githubIssueTaskRef),
    },
  };
}

function cachedActivityRef(event, stateCache) {
  const key = event.repo;
  if (!stateCache.has(key)) stateCache.set(key, readState(key).data);
  return tryCanonicalTaskRef(stateCache.get(key)?.taskRefByBranch?.[event.branch] || null);
}

function normalizedActivityRef(event, stateCache, githubRepositoryCache) {
  const direct = tryCanonicalTaskRef(event.taskRef);
  if (!direct) return cachedActivityRef(event, stateCache);
  const parts = direct.provider === 'github' ? githubTaskParts(direct) : null;
  if (!parts || parts.repository) return direct;

  if (!githubRepositoryCache.has(event.repo)) {
    githubRepositoryCache.set(event.repo, githubRepositoryForLocalRepo(event.repo));
  }
  const repository = githubRepositoryCache.get(event.repo);
  if (repository) return { provider: 'github', key: `${repository}#${parts.number}` };

  const cached = cachedActivityRef(event, stateCache);
  if (cached?.provider === 'github' && cached.key.endsWith(`#${parts.number}`)) return cached;
  return direct;
}

export function collectRecentLocalWork(sinceTimestamp, throughExclusiveTimestamp, enrich, events) {
  const stateCache = new Map();
  const githubRepositoryCache = new Map();
  const seen = new Map();
  for (const event of events) {
    if (event.ts < sinceTimestamp || event.ts >= throughExclusiveTimestamp) continue;
    if (typeof event.repo !== 'string') continue;
    const branch = typeof event.branch === 'string' ? event.branch : null;
    const taskRef = normalizedActivityRef(event, stateCache, githubRepositoryCache);
    const key = JSON.stringify([
      event.repo, branch, event.tool || null, event.sessionId || null,
      taskRef?.provider || null, taskRef?.key || null,
    ]);
    const previous = seen.get(key);
    if (!previous || event.ts > previous.ts) {
      seen.set(key, {
        taskRef,
        repo: event.repo,
        worktree: typeof event.worktree === 'string' ? event.worktree : event.repo,
        branch,
        tool: event.tool || null,
        sessionId: event.sessionId || null,
        ts: event.ts,
        active: true,
      });
    }
  }
  return [...seen.values()].sort((a, b) => b.ts - a.ts).map(enrich);
}

// Three concurrent verifications is deliberate headroom, not a tunable to
// crank: GitHub's secondary rate limits specifically discourage concurrent
// REST bursts, and each worker already chains per-run `gh api` calls.
// Exported beyond this module for tests only: the pool test asserts the
// observed peak concurrency against this exact number.
export const VERIFICATION_CONCURRENCY = 3;

// Each PR's own budget is one worker-generation of the overall deadline:
// a pathological verification frees its worker after this slice instead of
// pinning it (and everything queued behind it) to the phase deadline.
const PER_PR_VERIFICATION_TIMEOUT_MS = Math.max(1, Math.floor(REMOTE_TIMEOUT_MS / VERIFICATION_CONCURRENCY));

export async function collectProviderTasks({
  cwd = process.cwd(),
  sinceTimestamp,
  throughExclusiveTimestamp,
  localEvidence = collectSharedActivityIndex(sinceTimestamp, throughExclusiveTimestamp),
} = {}) {
  const taskStore = await readTaskStoreList(cwd);
  const repoScope = canonicalRepoPath(repoRoot(cwd) || resolve(cwd));
  const isActive = (timestamp) => timestamp >= sinceTimestamp && timestamp < throughExclusiveTimestamp;
  const tasks = (taskStore.ok ? taskStore.data : []).map((task) => ({
    ...task,
    // The shared activity index is machine-wide. Relative Markdown task refs
    // are repository-local, so scope their local linkage to this checkout root.
    localPaths: localEvidence.forTask(task.ref)
      .filter((location) => task.ref?.provider !== 'markdown'
        || canonicalRepoPath(location.worktree || location.repo) === repoScope)
      .map((location) => ({
        ...location,
        active: isActive(location.ts),
      })),
  }));
  return {
    ok: taskStore.ok,
    partial: !taskStore.ok || taskStore.truncated === true,
    tasks,
    truncated: taskStore.truncated === true,
    transport: taskStore.ok ? { ok: true } : { ok: false, error: taskStore.error },
  };
}

export async function collectGithubDelivery({
  cwd = process.cwd(),
  window,
  tasks = [],
  localEvidence = collectSharedActivityIndex(window.sinceTimestamp, window.throughExclusiveTimestamp),
  scopeMarkdownLocations = false,
  allOpenPrs = false,
  includeRecentMerged = false,
  now = new Date(),
  taskIdPatternRoot = undefined,
  taskIdPatternEvidence = null,
} = {}) {
  const {
    sinceTimestamp, throughExclusiveTimestamp, githubSinceDate, githubThroughDate,
  } = window;
  const through = new Date(now);
  const isActive = (timestamp) => timestamp >= sinceTimestamp && timestamp < throughExclusiveTimestamp;
  const githubPromise = allOpenPrs && includeRecentMerged
    ? readDashboardGithubPrs(githubSinceDate, githubThroughDate, cwd)
    : allOpenPrs ? readAllOpenGithubPrs(cwd) : readGithubPrs(githubSinceDate, githubThroughDate, cwd);
  // Task collection and GitHub search are independent transports. Accepting
  // a promise here lets both begin together; task facts are needed only after
  // targeted PR verification, when branch relationships are derived.
  const [resolvedTasks, github] = await Promise.all([Promise.resolve(tasks), githubPromise]);
  const exclusions = createExclusionFilter({ root: taskIdPatternRoot === null ? null : repoRoot(cwd) || cwd });
  const searchedPrs = (Array.isArray(github.data) ? github.data : []).filter((pr) => !exclusions.record(pr));
  const prs = allOpenPrs && !includeRecentMerged
    ? searchedPrs
    : filterGithubPrsToReportingWindow(searchedPrs, {
      sinceTimestamp,
      throughExclusiveTimestamp,
      preserveOpen: allOpenPrs,
    });
  const verifiedAt = through.getTime();
  const verificationDeadline = Date.now() + REMOTE_TIMEOUT_MS;
  const verifiedPrs = await mapWithConcurrency(prs, VERIFICATION_CONCURRENCY, async (pr) => ({
    pr,
    verification: await verifyPullRequest(pr, cwd, verifiedAt, {
      perPrTimeoutMs: PER_PR_VERIFICATION_TIMEOUT_MS,
      deadline: verificationDeadline,
    }).catch((error) => ({
      ok: false,
      data: null,
      error: { code: 'VERIFICATION_INTERNAL_ERROR', message: String(error?.message || error).slice(0, 1_000) },
    })),
  }));
  const verificationFailures = verifiedPrs
    .filter(({ verification }) => !verification.ok)
    .map(({ pr, verification }) => ({
      repository: githubRepository(pr),
      number: Number.isInteger(pr?.number) ? pr.number : null,
      error: verification.error,
    }));
  const patternRoot = taskIdPatternRoot === undefined ? (repoRoot(cwd) || cwd) : taskIdPatternRoot;
  const taskIdPatterns = taskIdPatternEvidence || loadTaskIdPatterns(patternRoot);
  const prTexts = verifiedPrs.map(({ verification }) => verification.ok
    ? `${verification.data.title}\n${verification.data.body}`
    : '');
  const extractedTaskIds = extractTaskIdCandidatesBatch(prTexts, taskIdPatterns.patterns, { freeText: true });
  const enrichedPrs = verifiedPrs.map(({ pr: rawPr, verification }, index) => {
    const { body, ...pr } = rawPr;
    const targeted = verification.ok ? verification.data : null;
    const prRepository = githubRepository(pr);
    const targetedEvidence = { ...(targeted || {}) };
    delete targetedEvidence.title;
    delete targetedEvidence.body;
    const headTaskRefs = targeted?.headRefName
      ? resolvedTasks
        .filter((task) => branchMatchesTask(targeted.headRefName, task.ref, prRepository))
        .map((task) => task.ref)
      : [];
    const taskRefCandidates = uniqueTaskRefs([
      ...extractedTaskIds.candidates[index]
        .map((candidate) => prTextTaskRef(candidate, prRepository)),
      ...headTaskRefs,
      ...(targeted?.closingTaskRefs || []),
    ]);
    const seen = new Set();
    const localPaths = [];
    const markdownScopePaths = [];
    for (const ref of taskRefCandidates) {
      const taskLocations = deliveryLocationsForPullRequestTaskRef(ref, localEvidence, {
        scopeMarkdownLocations,
        repository: prRepository,
        headRefName: targeted?.headRefName,
      });
      const scopedPaths = taskLocations.map((loc) => ({ ...loc, active: isActive(loc.ts) }));
      // Keep the independently validated Markdown evidence attached to the
      // reference that produced it. Other task refs on this PR may identify
      // additional local work, but cannot establish a repository scope for a
      // relative Markdown reference.
      if (scopeMarkdownLocations && tryCanonicalTaskRef(ref)?.provider === 'markdown' && scopedPaths.length) {
        markdownScopePaths.push({ ref, localPaths: scopedPaths });
      }
      for (const loc of scopedPaths) {
        const key = JSON.stringify([loc.repo, loc.branch, loc.tool, loc.sessionId]);
        if (seen.has(key)) continue;
        seen.add(key);
        localPaths.push(loc);
      }
    }
    return {
      ...pr,
      ...(targeted ? {
        title: targeted.title,
        state: targeted.state,
        isDraft: targeted.isDraft,
        updatedAt: targeted.updatedAt,
      } : {}),
      taskRefCandidates,
      localPaths,
      ...(markdownScopePaths.length ? { markdownScopePaths } : {}),
      verification: verification.ok
        ? { ok: true, ...targetedEvidence }
        : { ok: false, error: verification.error },
    };
  });
  const githubOk = github.ok && verificationFailures.length === 0;
  const verification = {
    ok: verificationFailures.length === 0,
    attempted: prs.length,
    succeeded: prs.length - verificationFailures.length,
    failures: verificationFailures,
  };
  return {
    ok: githubOk,
    partial: !githubOk || github.truncated === true,
    prs: enrichedPrs.filter((pr) => !exclusions.record(pr)),
    truncated: github.truncated === true,
    queryCount: github.queryCount,
    taskIdPatternWarnings: [...taskIdPatterns.warnings, ...extractedTaskIds.warnings],
    transport: githubOk
      ? { ok: true, queryCount: github.queryCount, verification }
      : {
        ok: false,
        error: github.ok ? {
          code: 'PR_VERIFICATION_PARTIAL',
          message: `${verificationFailures.length} targeted pull-request verification${verificationFailures.length === 1 ? '' : 's'} failed`,
        } : github.error,
        queryCount: github.queryCount,
        search: github.ok ? { ok: true } : { ok: false, error: github.error },
        verification,
      },
  };
}

export async function collectWorkStatus({
  days = 3,
  allOpenPrs = false,
  includeRecentMerged = false,
  now = new Date(),
  cwd = process.cwd(),
} = {}) {
  const config = loadProjectConfig(cwd);
  const window = reportingWindow({ days, now, timeZone: config.standup?.timeZone || systemTimeZone() });
  const {
    reportingTimeZone, sinceDate: sinceStr, throughDate: throughStr,
    sinceTimestamp, throughExclusiveTimestamp, githubSinceDate, githubThroughDate,
  } = window;
  const localEvidence = collectSharedActivityIndex(sinceTimestamp, throughExclusiveTimestamp);
  const taskResultPromise = collectProviderTasks({
    cwd, sinceTimestamp, throughExclusiveTimestamp, localEvidence,
  });
  const githubResultPromise = collectGithubDelivery({
    cwd, window, tasks: taskResultPromise.then((result) => result.tasks),
    localEvidence, allOpenPrs, includeRecentMerged, now,
  });
  const [taskResult, githubResult] = await Promise.all([taskResultPromise, githubResultPromise]);
  const localWork = collectRecentLocalWork(
    sinceTimestamp,
    throughExclusiveTimestamp,
    localEvidence.enrich,
    localEvidence.events,
  );
  const ok = taskResult.ok && githubResult.ok;
  const repositoryRoot = canonicalRepoPath(repoRoot(cwd) || resolve(cwd));
  return {
    ok,
    partial: !ok,
    repositoryRoot,
    transports: {
      taskStore: taskResult.transport,
      github: githubResult.transport,
    },
    sinceDays: days,
    sinceDate: sinceStr,
    throughDate: throughStr,
    reportingTimeZone,
    // Carried so `today` recognizes the same blocked tasks `standup` does:
    // both reports run the shared blocked-evidence rule, and only the
    // collector can see this repository's configuration.
    blockedStatusAlias: resolveWorkflowStatuses(config.tracker?.clickup?.statusAliases, { defaults: false }).blocked || null,
    prSearchMode: allOpenPrs
      ? includeRecentMerged ? 'all-open-and-recently-updated-authored' : 'all-open-authored'
      : 'recently-updated-authored',
    taskCount: taskResult.tasks.length,
    prCount: githubResult.prs.length,
    localWorkCount: localWork.length,
    prResultsMayBeTruncated: githubResult.truncated,
    taskResultsMayBeTruncated: taskResult.truncated,
    taskIdPatternWarnings: githubResult.taskIdPatternWarnings,
    tasks: taskResult.tasks,
    prs: githubResult.prs,
    localWork,
  };
}

// Exported for tests only: the injectable `collect` is how argv handling and the
// partial/failure exit codes are exercised without a real collection.
export async function runWorkStatus(argv, { collect = collectWorkStatus } = {}) {
  try {
    const { days, allOpenPrs, help } = parseArgs(argv);
    if (help) return { stdout: `${usage()}\n`, stderr: '', exitCode: EXIT_COMPLETE };
    const result = await collect({ days, allOpenPrs });
    return {
      stdout: `${JSON.stringify(result, null, 2)}\n`,
      stderr: '',
      exitCode: result.ok ? EXIT_COMPLETE : EXIT_PARTIAL,
    };
  } catch (error) {
    return {
      stdout: '',
      stderr: `work-status: ${error instanceof Error ? error.message : String(error)}\n${usage()}\n`,
      exitCode: EXIT_FAILURE,
    };
  }
}

export async function main(argv = process.argv.slice(2)) {
  const result = await runWorkStatus(argv);
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  if (result.exitCode) process.exitCode = result.exitCode;
}

if (isCliEntry(import.meta.url)) await main();
