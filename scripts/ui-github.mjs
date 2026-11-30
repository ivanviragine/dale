import { createExclusionFilter } from './exclusions.js';
import { mapWithConcurrency, normalizeExecError, runBoundedSubprocess } from './exec-async.mjs';
import { summarizeGithubChecks } from './github-checks.mjs';
import { isRecord } from './records.js';
import { remoteTimeoutMs, timeoutMetadata, transportErrorMetadata } from './remote-timeout.mjs';
import { githubRepositoryIdentity, integrationBranch, matchesLiveCheckout, verifiedPrHead } from './pr-checkout-linkage.mjs';

const SEARCH_FIELDS = 'number,title,url,state,isDraft,repository,updatedAt';
const VIEW_FIELDS = 'number,title,url,state,isDraft,updatedAt,headRefName,headRepository,isCrossRepository,reviewDecision,reviewRequests,statusCheckRollup,mergeable,mergeStateStatus';
const LIMIT = 100;

function repositoryFor(pr) {
  const repository = typeof pr?.repository === 'string' ? pr.repository : pr?.repository?.nameWithOwner;
  return typeof repository === 'string' && /^[^#\/\s]+\/[^#\/\s]+$/.test(repository) ? repository : null;
}

async function readJson(args, cwd, timeoutMs) {
  const result = await runBoundedSubprocess('gh', args, { cwd, timeoutMs });
  if (result.timedOut) return { ok: false, error: timeoutMetadata('gh', timeoutMs, result.error) };
  if (result.error) {
    return { ok: false, error: transportErrorMetadata(normalizeExecError(result.error, result.stdout, result.stderr), 'gh', timeoutMs) };
  }
  try { return { ok: true, data: JSON.parse(result.stdout) }; } catch (error) {
    return { ok: false, error: { code: 'INVALID_JSON', message: error.message } };
  }
}

export async function collectIncomingReviews({ cwd = process.cwd(), timeoutMs = remoteTimeoutMs(), read = readJson, now = Date.now } = {}) {
  const deadline = now() + timeoutMs;
  const viewerResult = await read(['api', 'user'], cwd, timeoutMs);
  if (!viewerResult.ok) {
    return { ok: false, partial: true, reviews: [], limitations: [{ scope: 'github-reviews', ...viewerResult.error }] };
  }
  const viewerLogin = typeof viewerResult.data?.login === 'string' ? viewerResult.data.login.trim().toLowerCase() : '';
  if (!viewerLogin) {
    return {
      ok: false, partial: true, reviews: [],
      limitations: [{ scope: 'github-reviews', code: 'INVALID_SHAPE', message: 'GitHub viewer identity returned an unexpected shape' }],
    };
  }
  const searchRemaining = deadline - now();
  if (!Number.isFinite(searchRemaining) || searchRemaining < 1) {
    return {
      ok: false, partial: true, reviews: [],
      limitations: [{ scope: 'github-reviews', code: 'VERIFICATION_BUDGET_EXHAUSTED', message: 'The bounded incoming-review verification window was exhausted' }],
    };
  }
  const searched = await read([
    'search', 'prs', '--review-requested=@me', '--state=open',
    '--json', SEARCH_FIELDS, '--limit', String(LIMIT),
  ], cwd, searchRemaining);
  if (!searched.ok) {
    return { ok: false, partial: true, reviews: [], limitations: [{ scope: 'github-reviews', ...searched.error }] };
  }
  if (!Array.isArray(searched.data) || !searched.data.every(isRecord)) {
    return {
      ok: false, partial: true, reviews: [],
      limitations: [{ scope: 'github-reviews', code: 'INVALID_SHAPE', message: 'GitHub review search returned an unexpected shape' }],
    };
  }
  const exclusions = createExclusionFilter();
  const hydrated = await mapWithConcurrency(searched.data.filter((pr) => !exclusions.record(pr)), 3, async (summary) => {
    const repository = repositoryFor(summary);
    if (!repository || !Number.isInteger(summary.number)) return { ok: false, summary, error: { code: 'INVALID_PR_IDENTITY', message: 'Pull request identity is incomplete' } };
    const remaining = deadline - now();
    if (!Number.isFinite(remaining) || remaining < 1) return {
      ok: false,
      summary,
      error: {
        code: 'VERIFICATION_BUDGET_EXHAUSTED',
        message: 'The bounded incoming-review verification window was exhausted',
      },
    };
    const result = await read([
      'pr', 'view', String(summary.number), '--repo', repository, '--json', VIEW_FIELDS,
    ], cwd, remaining);
    if (!result.ok) return { ok: false, summary, error: result.error };
    const raw = result.data;
    if (!isRecord(raw) || Number(raw.number) !== summary.number
      || !Array.isArray(raw.statusCheckRollup) || !Array.isArray(raw.reviewRequests)) {
      return { ok: false, summary, error: { code: 'INVALID_SHAPE', message: 'GitHub pull-request verification returned an unexpected shape' } };
    }
    return {
      ok: true,
      review: {
        verified: true,
        repository,
        number: summary.number,
        title: typeof raw.title === 'string' ? raw.title : summary.title,
        url: typeof raw.url === 'string' ? raw.url : summary.url,
        state: String(raw.state || summary.state || '').toLowerCase(),
        isDraft: Boolean(raw.isDraft),
        updatedAt: raw.updatedAt || summary.updatedAt || null,
        headRefName: raw.headRefName || null,
        headRepository: typeof raw.headRepository?.nameWithOwner === 'string' ? raw.headRepository.nameWithOwner : null,
        isCrossRepository: typeof raw.isCrossRepository === 'boolean' ? raw.isCrossRepository : null,
        reviewDecision: typeof raw.reviewDecision === 'string' ? raw.reviewDecision.toUpperCase() : null,
        reviewRequestCount: raw.reviewRequests.length,
        reviewRequestedFromViewer: raw.reviewRequests.some((request) => (
          typeof request?.login === 'string' && request.login.trim().toLowerCase() === viewerLogin
        )),
        ci: summarizeGithubChecks(raw.statusCheckRollup),
        mergeable: typeof raw.mergeable === 'string' ? raw.mergeable.toUpperCase() : null,
        mergeStateStatus: typeof raw.mergeStateStatus === 'string' ? raw.mergeStateStatus.toUpperCase() : null,
      },
    };
  });
  const limitations = hydrated.filter((item) => !item.ok).map((item) => ({
    scope: `github-reviews:${repositoryFor(item.summary) || 'unknown'}#${item.summary?.number || '?'}`,
    ...item.error,
  }));
  const truncated = searched.data.length >= LIMIT;
  if (truncated) limitations.push({
    scope: 'github-reviews',
    code: 'TRUNCATED_RESULTS',
    message: `GitHub review-request search reached the ${LIMIT}-item limit; additional review requests may be omitted.`,
  });
  return {
    ok: limitations.length === 0,
    partial: limitations.length > 0,
    reviews: hydrated.filter((item) => item.ok && item.review.reviewRequestedFromViewer && !exclusions.record(item.review)).map((item) => item.review),
    limitations,
    truncated,
  };
}

export const PR_DEFAULT_BRANCH_LIMIT = 24;
export const PR_DEFAULT_BRANCH_BUDGET_MS = 8_000;

// Only candidate checkout joins need repository metadata. Deduplicate the
// authored/review sources and bound both query count and total elapsed time.
export async function collectPrDefaultBranches({
  prs = [], locations = [], cwd = process.cwd(),
  timeoutMs = Math.min(remoteTimeoutMs(), PR_DEFAULT_BRANCH_BUDGET_MS),
  read = readJson, now = Date.now,
} = {}) {
  const repositories = [...new Set(prs.flatMap((pr) => {
    const head = verifiedPrHead(pr);
    return head && !integrationBranch(head.branch) && locations.some((location) => matchesLiveCheckout(location, head))
      ? [head.repository] : [];
  }))].sort();
  const deadline = now() + timeoutMs;
  const results = await mapWithConcurrency(repositories.slice(0, PR_DEFAULT_BRANCH_LIMIT), 3, async (repository) => {
    const remaining = deadline - now();
    let result = null;
    if (remaining > 0) {
      try { result = await read(['repo', 'view', repository, '--json', 'nameWithOwner,defaultBranchRef'], cwd, remaining); }
      catch { /* Missing metadata keeps branch-only links separate. */ }
    }
    const branch = result?.data?.defaultBranchRef?.name;
    if (result?.ok && githubRepositoryIdentity(result.data?.nameWithOwner) === repository
      && typeof branch === 'string' && branch) return { repository, branch };
    return { limitation: {
      scope: `github-checkout-linkage:${repository}`, code: 'DEFAULT_BRANCH_UNAVAILABLE',
      message: `The default branch for ${repository} could not be verified; branch-only PR/checkout links remain separate.`,
    } };
  });
  const limitations = results.flatMap((result) => result.limitation ? [result.limitation] : []);
  if (repositories.length > PR_DEFAULT_BRANCH_LIMIT) limitations.push({
    scope: 'github-checkout-linkage', code: 'DEFAULT_BRANCH_QUERY_BOUND',
    message: `${repositories.length - PR_DEFAULT_BRANCH_LIMIT} repository default-branch lookups exceeded the ${PR_DEFAULT_BRANCH_LIMIT}-repository bound; their branch-only links remain separate.`,
  });
  return {
    defaultBranches: Object.fromEntries(results.filter((result) => result.branch).map(({ repository, branch }) => [repository, branch])),
    limitations,
  };
}
