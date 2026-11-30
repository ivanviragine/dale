'use strict';

// The GitHub shorthand-widening rule: when a lookup names owner/repo#42 but
// the evidence only says #42, accept it if — and only if — the local checkout
// that evidence came from actually resolves to owner/repo.
//
// This is a THIRD matching rule, kept deliberately out of task-refs.js. That
// module documents exactly two (taskRefsMatch's asymmetric ledger rule and
// workflow-suggestions' symmetric event-filter rule) and is a dependency-free
// leaf; this one needs a repository identity for a filesystem path, which
// pulls in configuration. It lived twice — the activity ledger's lookup and
// resume-work's parked-snapshot filter, kept identical only by a comment
// asking the next editor to keep them identical — each with its own memo
// cache. The two must not drift: parked work must never be HARDER to find
// than never-parked work.

const { githubRepositoryForLocalRepo } = require('./github-origin.js');
const { githubTaskParts } = require('./task-refs.js');

// Bound to one expected ref, with a per-lookup memo cache: resolving a
// repository identity reads configuration and can shell out to git, and a
// ledger scan asks about the same handful of checkouts over and over.
function createGithubShorthandWidening(expectedRef, {
  resolveRepository = githubRepositoryForLocalRepo,
} = {}) {
  const expected = githubTaskParts(expectedRef);
  const cache = new Map();

  // A lookup that supplied no repository has nothing to narrow by, so it
  // stays intentionally broad — the same asymmetry taskRefsMatch documents.
  const resolvesToExpected = (candidatePaths) => {
    if (!expected?.repository) return true;
    for (const candidate of candidatePaths) {
      if (typeof candidate !== 'string' || !candidate) continue;
      if (!cache.has(candidate)) cache.set(candidate, resolveRepository(candidate));
      if (cache.get(candidate) === expected.repository) return true;
    }
    return false;
  };

  return {
    expected,
    // Evidence carrying a shorthand ref (#42): same issue number, and a
    // candidate checkout that resolves to the expected repository.
    acceptsShorthandRef(loggedRef, candidatePaths) {
      const logged = githubTaskParts(loggedRef);
      return Boolean(expected?.repository
        && logged?.repository == null
        && logged?.number === expected.number
        && resolvesToExpected(candidatePaths));
    },
    // Evidence matched only through a branch token, which carries no
    // repository identity at all.
    acceptsBranchMatch(candidatePaths) {
      return resolvesToExpected(candidatePaths);
    },
  };
}

module.exports = { createGithubShorthandWidening };
