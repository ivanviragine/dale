import { validGithubRepository } from './tracker-config.js';

export function githubRepositoryIdentity(value) {
  const name = typeof value === 'string' ? value : value?.nameWithOwner;
  return validGithubRepository(name) ? name.toLowerCase() : null;
}

// A branch name only identifies a PR's checkout inside its verified head
// repository. Search results, forks, and missing metadata cannot prove it.
export function verifiedPrHead(pr) {
  const evidence = pr.verification?.ok === true ? pr.verification
    : pr.verification == null && pr.verified === true ? pr : null;
  const repository = githubRepositoryIdentity(pr.repository);
  if (!evidence || String(pr.state).toLowerCase() !== 'open'
    || (evidence.state != null && String(evidence.state).toLowerCase() !== 'open')
    || evidence.isCrossRepository !== false || !repository
    || githubRepositoryIdentity(evidence.headRepository) !== repository
    || typeof evidence.headRefName !== 'string' || !evidence.headRefName) return null;
  return { repository, branch: evidence.headRefName };
}

export function integrationBranch(branch, defaultBranch = null) {
  const name = branch.toLowerCase();
  return name === defaultBranch?.toLowerCase()
    || /^(?:main|master|trunk|dev|develop|development|staging|stage|release|production|prod)(?:\/|$)/.test(name);
}

export function matchesLiveCheckout(location, head) {
  const checkout = location.checkout;
  return typeof (location.worktree || location.repo) === 'string'
    && Boolean(location.worktree || location.repo)
    && githubRepositoryIdentity(location.githubRepository) === head.repository
    && location.branch === head.branch
    && checkout?.ok === true && checkout.detachedHead !== true
    && checkout.checkedOutBranch === head.branch;
}
