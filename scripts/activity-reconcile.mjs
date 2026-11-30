import { createExclusionFilter } from './exclusions.js';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import activityEvents from './activity-events.js';
import { resolveGithubCheckAttempts } from './github-check-attempts.mjs';
import { childCliTimeoutMs, readCliReply } from './child-cli.mjs';
import { ghReportedNoPullRequest } from './github-cli.mjs';
import { summarizeGithubChecks } from './github-checks.mjs';
import { deriveWorkflowSuggestions } from './workflow-suggestions.mjs';
import { extractTaskIdCandidatesBatch, loadTaskIdPatterns } from './task-ids.mjs';
import { readState } from '../hooks/state.js';
import { GLOBAL_ACTIVITY_DEFAULT_LOOKBACK_MS, readActivityEvents } from './activity-store.js';
import { loadProjectConfig } from './project-config.js';
import { githubRepositoryFromConfig, parseGithubOriginUrl } from './github-origin.js';
import { branchTaskRefs, githubIssueTaskRef, taskRefIdentityKey, tryCanonicalTaskRef } from './task-refs.js';
import { localGitTimeoutMs, probeGitArgs, probeGitOptions } from './git-probe.js';
import { remoteTimeoutMs, transportErrorMetadata } from './remote-timeout.mjs';

const { canonicalTaskRef, createActivityEvent } = activityEvents;
const TASK_STORE = fileURLToPath(new URL('./task-store.mjs', import.meta.url));
const REMOTE_TIMEOUT_MS = remoteTimeoutMs();
const LOCAL_GIT_TIMEOUT_MS = localGitTimeoutMs();
const TASK_STORE_TIMEOUT_MS = childCliTimeoutMs();
const PR_FIELDS = [
  'number', 'title', 'body', 'url', 'state', 'isDraft', 'createdAt', 'updatedAt', 'mergedAt',
  'headRefOid', 'author', 'reviewDecision', 'reviewRequests', 'reviews', 'statusCheckRollup',
  // This rides the existing PR lookup and matches work-status's already-shipped
  // requirement; verified closing relationships are stronger than text hints.
  'closingIssuesReferences',
].join(',');

function isoTimestamp(value, fallback) {
  const parsed = Date.parse(value || '');
  return Number.isFinite(parsed) ? parsed : fallback;
}

function login(value) {
  return typeof value?.login === 'string' ? value.login : null;
}

function reviewRequestTarget(request, index) {
  const user = login(request);
  if (user) return { userLogin: user, actor: user, reviewId: `request:${user}` };
  const slug = typeof request?.slug === 'string' && request.slug.trim() ? request.slug.trim() : null;
  const name = typeof request?.name === 'string' && request.name.trim() ? request.name.trim() : null;
  const team = slug || name;
  if (team) return { userLogin: null, actor: team.slice(0, 200), reviewId: `request:team:${team}`.slice(0, 200) };
  const id = typeof request?.id === 'string' && request.id.trim() ? request.id.trim() : null;
  return { userLogin: null, actor: null, reviewId: `request:${id || `unknown:${index}`}`.slice(0, 200) };
}

// The injected `run` (tests fake the transport) still gets the shared probe
// contract verbatim — argv prefix and spawn options both come from the leaf.
// This module used to set GIT_OPTIONAL_LOCKS and nothing else, so an ambient
// GIT_DIR could point the whole reconcile at another repository.
function runLocalGit(run, args, cwd) {
  return run('git', probeGitArgs(args), probeGitOptions({ cwd, timeoutMs: LOCAL_GIT_TIMEOUT_MS }));
}

// Deliberately not github-origin's exec helper: this module's git calls all
// go through the injectable `run` (tests fake the transport) under the
// bounded local-git env/timeout contract. Only the parse is shared.
function remoteRepository(cwd, run = execFileSync) {
  try {
    return parseGithubOriginUrl(runLocalGit(run, ['remote', 'get-url', 'origin'], cwd));
  } catch {
    return null;
  }
}

// Exported for tests only: PR-to-event derivation is pinned per state transition
// without standing up a `gh` transport.
export function eventsFromPullRequest(pr, {
  repository,
  repo,
  branch,
  worktree = repo,
  taskRef = null,
  viewer = null,
  tool = 'activity-cli',
  sessionId = null,
  verifiedAt = Date.now(),
} = {}) {
  if (!pr || !Number.isInteger(pr.number) || !repository) return [];
  const state = String(pr.state || '').toUpperCase();
  const author = login(pr.author);
  const taskRelationship = viewer && author
    ? viewer.toLowerCase() === author.toLowerCase() ? 'task-work' : 'external'
    : 'unknown';
  const base = {
    source: 'github-reconcile', tool, sessionId, repo, repository, branch, worktree, taskRef,
    entity: {
      type: 'pull-request', repository, number: pr.number,
      headSha: typeof pr.headRefOid === 'string' ? pr.headRefOid : null,
    },
  };
  const events = [];
  if (['OPEN', 'MERGED', 'CLOSED'].includes(state)) {
    events.push(createActivityEvent({
      ...base,
      kind: 'pr-opened',
      ts: isoTimestamp(pr.createdAt, verifiedAt),
      evidence: { state: 'OPEN', draft: Boolean(pr.isDraft), actor: author, relationship: taskRelationship, verifiedAt },
    }));
  }
  if (state === 'OPEN' && pr.isDraft === false) {
    events.push(createActivityEvent({
      ...base,
      kind: 'pr-ready',
      ts: isoTimestamp(pr.updatedAt, verifiedAt),
      evidence: { state: 'OPEN', draft: false, actor: author, relationship: taskRelationship, verifiedAt },
    }));
  }
  if (state === 'MERGED' || pr.mergedAt) {
    events.push(createActivityEvent({
      ...base,
      kind: 'pr-merged',
      ts: isoTimestamp(pr.mergedAt, verifiedAt),
      evidence: { state: 'MERGED', draft: false, actor: author, relationship: taskRelationship, verifiedAt },
    }));
  }

  for (const [index, request] of (Array.isArray(pr.reviewRequests) ? pr.reviewRequests : []).entries()) {
    const { userLogin, actor, reviewId } = reviewRequestTarget(request, index);
    const personal = Boolean(userLogin) && viewer && userLogin.toLowerCase() === viewer.toLowerCase() && taskRelationship !== 'task-work';
    events.push(createActivityEvent({
      ...base,
      kind: 'review-requested',
      ts: isoTimestamp(pr.updatedAt, verifiedAt),
      entity: { ...base.entity, reviewId },
      evidence: {
        state: 'REQUESTED', actor,
        relationship: personal
          ? 'personal-review'
          : taskRelationship === 'task-work' ? 'task-review' : taskRelationship,
        verifiedAt,
      },
    }));
  }

  for (const [index, review] of (Array.isArray(pr.reviews) ? pr.reviews : []).entries()) {
    const stateName = String(review?.state || '').toUpperCase();
    const kind = stateName === 'APPROVED'
      ? 'review-approved'
      : stateName === 'CHANGES_REQUESTED' ? 'review-changes-requested' : 'review-submitted';
    const actor = login(review?.author);
    const personal = viewer && actor && actor.toLowerCase() === viewer.toLowerCase() && taskRelationship !== 'task-work';
    const reviewId = String(review?.id || review?.databaseId || review?.url || `${actor || 'unknown'}:${review?.submittedAt || index}`);
    events.push(createActivityEvent({
      ...base,
      kind,
      ts: isoTimestamp(review?.submittedAt, verifiedAt),
      entity: { ...base.entity, reviewId },
      evidence: {
        state: ['COMMENTED', 'APPROVED', 'CHANGES_REQUESTED', 'DISMISSED', 'PENDING'].includes(stateName) ? stateName : 'COMMENTED',
        actor,
        relationship: personal
          ? 'personal-review'
          : taskRelationship === 'task-work' ? 'task-review' : taskRelationship,
        verifiedAt,
      },
    }));
  }

  const ciSummary = summarizeGithubChecks(pr.statusCheckRollup);
  const ci = ciSummary?.status === 'passing'
    ? 'passed'
    : ciSummary?.status === 'failing' ? 'failed' : null;
  if (ci && base.entity.headSha) {
    events.push(createActivityEvent({
      ...base,
      kind: ci === 'passed' ? 'ci-passed' : 'ci-failed',
      ts: isoTimestamp(pr.updatedAt, verifiedAt),
      evidence: { result: ci, actor: null, relationship: taskRelationship, verifiedAt },
    }));
  }
  return events;
}

function childOptions(cwd, timeoutMs) {
  return {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: timeoutMs,
    killSignal: 'SIGTERM',
    maxBuffer: 25 * 1024 * 1024,
  };
}

function runJson(command, args, cwd, run = execFileSync) {
  return JSON.parse(run(command, args, childOptions(cwd, REMOTE_TIMEOUT_MS)));
}

// The injected `run` throws on failure (execFileSync's contract); the shared
// reply reader wants a spawnSync-shaped result, and the failure output is on
// the thrown error.
function runChild(command, args, cwd, run, timeoutMs) {
  try {
    return { stdout: run(command, args, childOptions(cwd, timeoutMs)), stderr: '', error: null, status: 0, signal: null };
  } catch (error) {
    return {
      stdout: error?.stdout ?? '',
      stderr: error?.stderr ?? '',
      error,
      status: Number.isInteger(error?.status) ? error.status : null,
      signal: error?.signal ?? null,
    };
  }
}

function qualifyGithubRef(ref, repository, canonicalize = tryCanonicalTaskRef) {
  const normalized = canonicalize(ref);
  if (normalized?.provider === 'github' && normalized.key.startsWith('#') && repository) {
    return canonicalize({ provider: 'github', key: `${repository}${normalized.key}` });
  }
  return normalized;
}

const QUALIFIED_CANDIDATE_SOURCES = new Set([
  'github-url', 'github-key', 'github-branch',
  'markdown-ref', 'markdown-marker', 'markdown-branch',
  'url', 'prefix',
]);

function distinctInferredRefs(rawCandidates, { provider, repository }) {
  const distinct = new Map();
  for (const candidate of rawCandidates) {
    const rawRef = Object.hasOwn(candidate || {}, 'key')
      ? candidate
      : { provider: candidate?.provider || provider || 'clickup', key: candidate?.id };
    const qualified = qualifyGithubRef(rawRef, repository);
    if (!qualified || (provider && qualified.provider !== provider)) continue;
    distinct.set(taskRefIdentityKey(qualified), qualified);
  }
  return [...distinct.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, taskRef]) => taskRef);
}

function tierResult(source, rawCandidates, context) {
  const candidates = distinctInferredRefs(rawCandidates, context);
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return { taskRef: candidates[0], source, candidates, warnings: [] };
  return { taskRef: null, source: 'ambiguous', candidates, warnings: [] };
}

function closingIssueTier(pr, context) {
  if (!Array.isArray(pr?.closingIssuesReferences)) return null;
  const parsed = pr.closingIssuesReferences.map(githubIssueTaskRef);
  // Parse before filtering: malformed GitHub evidence is unusable, but only
  // blocks resolution when GitHub is a provider that could actually win.
  if (parsed.some((taskRef) => taskRef === null)) {
    return !context.provider || context.provider === 'github'
      ? { taskRef: null, source: 'unverified-closing-issue', candidates: [], warnings: [] }
      : null;
  }
  return tierResult('closing-issue', parsed, context);
}

function qualifiedFreeTextTier(source, rawCandidates, context) {
  const qualified = rawCandidates.filter((candidate) => QUALIFIED_CANDIDATE_SOURCES.has(candidate.source));
  const qualifiedResult = tierResult(source, qualified, context);
  return qualifiedResult;
}

function freeTextTier(source, rawCandidates, context) {
  const qualifiedResult = qualifiedFreeTextTier(source, rawCandidates, context);
  if (qualifiedResult) return qualifiedResult;
  return tierResult(source, rawCandidates.filter((candidate) => !QUALIFIED_CANDIDATE_SOURCES.has(candidate.source)), context);
}

// Exported for tests only: the evidence ladder is pure apart from loading the
// repository's bounded custom-pattern configuration at its final two tiers.
export function resolvePullRequestTaskRef({ explicitTaskRef, state = {}, branch, pr, repository, cwd }) {
  // An explicit CLI ref keeps the strict (throwing) contract — the caller
  // typed it and deserves the descriptive schema error. The cached ref is
  // hand-editable state and gets the tolerant contract: malformed entries
  // fall through to candidate extraction instead of aborting the reconcile.
  if (explicitTaskRef) {
    const taskRef = qualifyGithubRef(explicitTaskRef, repository, canonicalTaskRef);
    return { taskRef, source: 'explicit', candidates: [taskRef], warnings: [] };
  }
  const provider = loadProjectConfig(cwd).tracker?.provider;
  const context = { provider, repository };
  const cached = tryCanonicalTaskRef(state.taskRefByBranch?.[branch]);
  if (cached) {
    const taskRef = qualifyGithubRef(cached, repository);
    // Cached refs can intentionally use a provider other than the repository
    // default. Compare closing evidence in that cached provider's namespace.
    const closing = closingIssueTier(pr, { ...context, provider: taskRef.provider });
    const conflictingClosingRefs = closing?.candidates?.filter(
      (candidate) => taskRefIdentityKey(candidate) !== taskRefIdentityKey(taskRef),
    ) || [];
    const unverifiedClosingIssue = closing?.source === 'unverified-closing-issue';
    return {
      taskRef,
      source: 'cached',
      candidates: [taskRef],
      warnings: [],
      ...(conflictingClosingRefs.length > 0 ? { conflictingClosingRefs } : {}),
      ...(unverifiedClosingIssue ? { unverifiedClosingIssue } : {}),
    };
  }

  const closing = closingIssueTier(pr, context);
  if (closing) return closing;

  const branchTokens = tierResult(
    'branch-token',
    branchTaskRefs(branch).map(({ taskRef }) => taskRef),
    context,
  );
  if (branchTokens) return branchTokens;

  // Keep extraction lazy and batched: explicit, cached, closing-issue, and
  // conservative branch-token resolutions never spawn custom regex workers.
  const patterns = loadTaskIdPatterns(cwd);
  const extracted = extractTaskIdCandidatesBatch([
    branch || '',
    `${pr?.title || ''}\n${pr?.body || ''}`,
  ], patterns.patterns, { freeText: [false, true] });
  const warnings = [...patterns.warnings, ...extracted.warnings];
  // A qualified reference in the PR is stronger than loose branch text. In
  // particular, a branch's incidental ClickUp short ID must not override an
  // explicit PR reference and risk attributing a merged PR to the wrong task.
  const prQualifiedText = qualifiedFreeTextTier('pr-text', extracted.candidates[1], context);
  if (prQualifiedText) return { ...prQualifiedText, warnings };
  const branchText = freeTextTier('branch-text', extracted.candidates[0], context);
  if (branchText) return { ...branchText, warnings };
  const prText = tierResult(
    'pr-text',
    extracted.candidates[1].filter((candidate) => !QUALIFIED_CANDIDATE_SOURCES.has(candidate.source)),
    context,
  );
  if (prText) return { ...prText, warnings };
  return { taskRef: null, source: 'none', candidates: [], warnings };
}

// Spawning a sibling CLI, not calling a remote: the child gets its OWN full
// remote budget plus headroom. This used to allow exactly REMOTE_TIMEOUT_MS,
// so the parent killed a task-store child that legitimately spent all of it —
// a deadline the child could never meet. Reading the reply through the shared
// client also means a structured task-store failure is read from its envelope
// instead of being flattened into a generic transport throw.
function readTask(taskRef, cwd, run = execFileSync) {
  if (!taskRef) return null;
  const args = [TASK_STORE, 'get', taskRef.key, '--provider', taskRef.provider];
  const reply = readCliReply(
    runChild(process.execPath, args, cwd, run, TASK_STORE_TIMEOUT_MS),
    'task-store',
    TASK_STORE_TIMEOUT_MS,
  );
  if (!reply.ok || reply.envelope?.ok !== true || !reply.envelope.data?.ref) {
    const failure = reply.error || {};
    const error = new Error(failure.message || 'task-store returned an invalid task');
    error.code = failure.code || 'TASK_FETCH_FAILED';
    error.details = failure.details || {};
    throw error;
  }
  // The lookup ref is only evidence of how this read began. A successful
  // provider read is the boundary where downstream linkage switches to the
  // provider-returned task identity — notably, ClickUp custom IDs can resolve
  // to a distinct native task ID. Keep this validation here instead of
  // trusting a sibling CLI's envelope to be a canonical task-store response.
  let ref;
  try {
    ref = canonicalTaskRef(reply.envelope.data.ref);
  } catch {
    const error = new Error('task-store returned an invalid task reference');
    error.code = 'TASK_FETCH_FAILED';
    error.details = {};
    throw error;
  }
  return { ...reply.envelope.data, ref };
}

export function reconcileRemoteActivity({
  cwd = process.cwd(),
  branch = null,
  taskRef: explicitTaskRef = null,
  tool = 'activity-cli',
  sessionId = null,
  now = Date.now(),
  run = execFileSync,
} = {}) {
  let root;
  try {
    root = String(runLocalGit(run, ['rev-parse', '--show-toplevel'], cwd)).trim();
  } catch (error) {
    const failure = new Error('activity reconcile must be run from a Git worktree');
    failure.code = 'GIT_WORKTREE_REQUIRED';
    failure.details = { cause: transportErrorMetadata(error, 'git', LOCAL_GIT_TIMEOUT_MS, 'Git worktree lookup failed') };
    throw failure;
  }
  let currentBranch;
  if (branch != null) {
    if (typeof branch !== 'string' || !branch.trim()) {
      const failure = new Error('activity reconcile requires a non-empty Git branch name');
      failure.code = 'INVALID_INPUT';
      throw failure;
    }
    currentBranch = branch.trim();
  } else {
    try {
      currentBranch = String(runLocalGit(run, ['branch', '--show-current'], root)).trim();
    } catch (error) {
      const failure = new Error('activity reconcile could not determine the current Git branch');
      failure.code = 'GIT_BRANCH_UNAVAILABLE';
      failure.details = { cause: transportErrorMetadata(error, 'git', LOCAL_GIT_TIMEOUT_MS, 'Git branch lookup failed') };
      throw failure;
    }
    if (!currentBranch) {
      const failure = new Error('activity reconcile requires a checked-out Git branch or --branch (HEAD is detached)');
      failure.code = 'GIT_BRANCH_UNAVAILABLE';
      throw failure;
    }
  }
  const config = loadProjectConfig(root);
  const exclusions = createExclusionFilter({ root, config });
  const refuseExcluded = () => { throw Object.assign(new Error('This work is excluded from DALE'), { code: 'EXCLUDED' }); };
  if (exclusions.record({ repo: root, branch: currentBranch, taskRef: explicitTaskRef })) refuseExcluded();
  const configuredRepository = githubRepositoryFromConfig(config);
  const repository = configuredRepository || remoteRepository(root, run);
  if (!repository) throw new Error('A GitHub origin repository is required for remote reconciliation');
  if (exclusions.repository(repository)) refuseExcluded();
  let pr = null;
  let pullRequestError = null;
  try {
    pr = runJson('gh', ['pr', 'view', '--repo', repository, '--json', PR_FIELDS, '--', currentBranch], root, run);
    pr.statusCheckRollup = resolveGithubCheckAttempts(pr.statusCheckRollup, {
      repository, cwd: root, run, timeoutMs: REMOTE_TIMEOUT_MS,
    });
  } catch (error) {
    if (!ghReportedNoPullRequest(error)) {
      pullRequestError = transportErrorMetadata(error, 'gh', REMOTE_TIMEOUT_MS, 'GitHub pull-request lookup failed');
    }
  }
  let viewer = null;
  try {
    if (!pr) throw new Error('No pull request');
    viewer = String(run('gh', ['api', 'user', '--jq', '.login'], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: REMOTE_TIMEOUT_MS,
    })).trim() || null;
  } catch {
    // Missing viewer identity makes authorship-dependent suggestions fail
    // closed, while merge evidence remains useful and verifiable.
  }
  const { data: state } = readState(root);
  const taskRefResolution = resolvePullRequestTaskRef({
    explicitTaskRef, state, branch: currentBranch, pr, repository, cwd: root,
  });
  const { taskRef } = taskRefResolution;
  if (exclusions.task(taskRef)) refuseExcluded();
  let task = null;
  let taskError = null;
  try {
    task = readTask(taskRef, root, run);
  } catch (error) {
    if (error?.code === 'EXCLUDED') refuseExcluded();
    taskError = {
      code: error?.code || 'TASK_FETCH_FAILED',
      message: String(error?.message || 'Task lookup failed').slice(0, 1_000),
      details: error?.details || {},
    };
  }
  // Do not let an accepted lookup spelling remain authoritative after a
  // provider verified a different canonical identity. On a failed read, keep
  // the requested ref so the partial result can still explain the attempted
  // lookup without inventing a native reference.
  const effectiveTaskRef = task?.ref || taskRef;
  const verifiedAt = now;
  const taskSnapshot = task ? {
    ref: task.ref,
    status: task.status,
    state: task.state,
    capabilities: task.capabilities,
    verifiedAt,
  } : null;
  const events = pr ? eventsFromPullRequest(pr, {
    repository, repo: root, branch: currentBranch, worktree: root, taskRef: effectiveTaskRef,
    viewer, tool, sessionId, verifiedAt,
  }) : [];
  const pullRequest = pr ? {
    repository,
    number: pr.number,
    state: pr.mergedAt ? 'MERGED' : String(pr.state || '').toUpperCase(),
    isDraft: Boolean(pr.isDraft),
    headSha: pr.headRefOid || null,
    reviewDecision: pr.reviewDecision || null,
    authorLogin: login(pr.author),
    viewerLogin: viewer,
    verifiedAt,
  } : null;
  const reasoningCutoff = now - GLOBAL_ACTIVITY_DEFAULT_LOOKBACK_MS;
  // Stable remote-event IDs intentionally survive refreshed observations.
  // deduplicateActivityEvents keeps the first event for each ID, so put the
  // newly verified snapshot before historical ledger evidence.
  const reasoningEvents = [...events, ...readActivityEvents({ sinceTs: reasoningCutoff, beforeTs: now + 1 })];
  const reasoning = taskSnapshot
    ? deriveWorkflowSuggestions({
      events: reasoningEvents,
      task: taskSnapshot,
      pullRequest,
      now,
      statusAliases: config.tracker?.clickup?.statusAliases || {},
    })
    : {
      suggestions: [],
      limitations: [{
        code: 'TASK_UNRESOLVED',
        message: taskError
          ? `Current task state could not be verified: ${taskError.message}`
          : 'No provider-qualified task could be resolved and verified.',
        ...(taskError ? { cause: taskError.code } : {}),
      }],
    };
  const resolutionLimitations = [];
  const renderRefs = (refs) => refs.map((ref) => `${ref.provider}:${ref.key}`).join(', ');
  if (taskRefResolution.source === 'ambiguous') {
    resolutionLimitations.push({
      code: 'AMBIGUOUS_TASK_REFERENCE',
      message: `Multiple candidate task references are equally authoritative: ${renderRefs(taskRefResolution.candidates)}.`,
    });
  }
  if (taskRefResolution.source === 'unverified-closing-issue' || taskRefResolution.unverifiedClosingIssue) {
    resolutionLimitations.push({
      code: 'UNVERIFIED_CLOSING_ISSUE',
      message: 'GitHub reported closing-issue relationships, but at least one could not be read as a task reference.',
    });
  }
  if (taskRefResolution.conflictingClosingRefs?.length) {
    resolutionLimitations.push({
      code: 'CLOSING_ISSUE_CONFLICT',
      message: `Cached task ${renderRefs([taskRef])} conflicts with verified closing issue(s): ${renderRefs(taskRefResolution.conflictingClosingRefs)}.`,
    });
  }
  if (taskRefResolution.warnings.length > 0) {
    resolutionLimitations.push({
      code: 'TASK_ID_PATTERN_WARNINGS',
      message: taskRefResolution.warnings.join(' '),
    });
  }
  reasoning.limitations.unshift(...resolutionLimitations);
  if (pullRequestError) {
    reasoning.limitations.push({
      code: 'PULL_REQUEST_UNRESOLVED',
      message: `Pull-request state could not be verified: ${pullRequestError.message}`,
      cause: pullRequestError.code,
    });
  }
  return {
    repository,
    repo: root,
    branch: currentBranch,
    viewer,
    taskRef: effectiveTaskRef,
    taskRefResolution: {
      source: taskRefResolution.source,
      candidates: taskRefResolution.candidates,
      ...(taskRefResolution.conflictingClosingRefs?.length
        ? { conflictingClosingRefs: taskRefResolution.conflictingClosingRefs }
        : {}),
      ...(taskRefResolution.unverifiedClosingIssue ? { unverifiedClosingIssue: true } : {}),
    },
    task: taskSnapshot,
    taskError,
    pullRequest,
    pullRequestError,
    noPullRequest: !pr && !pullRequestError,
    partial: Boolean(
      taskError || pullRequestError
      || taskRefResolution.source === 'ambiguous'
      || taskRefResolution.source === 'unverified-closing-issue'
      || taskRefResolution.conflictingClosingRefs?.length
      || taskRefResolution.unverifiedClosingIssue,
    ),
    events,
    ...reasoning,
  };
}
