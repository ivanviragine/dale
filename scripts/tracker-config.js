'use strict';

// THE reading of the per-provider `tracker.<provider>` settings, in one
// place. The adapters accepted two spellings for two of them
// (`repository`/`repo`, `listId`/`list`) while doctor and config-validation
// knew only the long ones, so a configuration the adapters happily served
// was reported FAIL/WARN by the diagnostics and validated by nobody:
//
//   tracker.github.repo   -> `task-store list/get` worked, doctor said
//                            "GitHub repository cannot be inferred"
//   tracker.clickup.list  -> creation worked, doctor warned that creation
//                            "needs an explicit project"
//
// Both spellings stay supported (retiring them would break existing
// configurations); this module is what keeps every reader agreeing on which
// spellings exist. CommonJS so config-validation.js and the hooks can
// require it and the ESM CLIs and adapters can import it.

const GITHUB_REPOSITORY_RE = /^[^#/\s]+\/[^#/\s]+$/;

function trimmedString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

// The accepted spellings, exported so validators can report on each one it
// actually reads rather than hard-coding a list that drifts from this file.
const GITHUB_REPOSITORY_KEYS = Object.freeze(['repository', 'repo']);
const CLICKUP_LIST_KEYS = Object.freeze(['listId', 'list']);

function firstConfigured(providerConfig, keys) {
  if (!providerConfig || typeof providerConfig !== 'object') return null;
  for (const key of keys) {
    const value = trimmedString(providerConfig[key]);
    if (value) return value;
  }
  return null;
}

// What the configuration DECLARES, under any accepted spelling, trimmed and
// otherwise untouched. Callers that diagnose a configuration need the
// declared value even when it is malformed, so they can say "this is wrong"
// instead of silently falling back to the origin remote and targeting a
// different repository.
function githubRepositoryDeclared(providerConfig) {
  return firstConfigured(providerConfig, GITHUB_REPOSITORY_KEYS);
}

// The declared repository, validated. Case is not preserved: GitHub
// repository identity is case-insensitive and every producer here
// lowercases (see github-origin.js).
function githubRepositoryConfig(providerConfig) {
  const configured = githubRepositoryDeclared(providerConfig);
  return configured && GITHUB_REPOSITORY_RE.test(configured) ? configured.toLowerCase() : null;
}

// The same grammar as a predicate, for callers holding a candidate that has
// not been through the config readers — setup's `--github-repo` argument and
// doctor's origin-derived name. setup-core.mjs used to re-declare this regex.
function validGithubRepository(value) {
  return typeof value === 'string' && GITHUB_REPOSITORY_RE.test(value);
}

function clickupListConfig(providerConfig) {
  return firstConfigured(providerConfig, CLICKUP_LIST_KEYS);
}

// The configured or requested Markdown section name, trimmed exactly once.
// doctor and config-validation already trimmed before accepting one, but the
// adapter matched and appended the raw value: a leading-space section
// (" Next") validated, reported "section Next exists" PASS, and then had
// `create` append a SECOND `##  Next` heading below the real one, because
// the heading regex tolerates trailing whitespace and not leading.
// Strings only, matching what validation and the CLI's create-field check
// already require: a hand-edited non-string section stays "no section" here
// rather than being coerced into a heading nobody configured.
function markdownSectionName(value) {
  return trimmedString(value);
}

module.exports = {
  CLICKUP_LIST_KEYS,
  GITHUB_REPOSITORY_KEYS,
  GITHUB_REPOSITORY_RE,
  clickupListConfig,
  githubRepositoryConfig,
  githubRepositoryDeclared,
  markdownSectionName,
  validGithubRepository,
};
