'use strict';

const { PROVIDERS } = require('./task-refs.js');
const { mergeExclusions } = require('./exclusions.js');
const { CLICKUP_LIST_KEYS, GITHUB_REPOSITORY_KEYS } = require('./tracker-config.js');
const { isRecord } = require('./records.js');
const { workflowStateForKey } = require('./clickup-status-aliases.js');

const PROVIDER_ALIAS_GROUPS = Object.freeze({
  github: [GITHUB_REPOSITORY_KEYS],
  clickup: [CLICKUP_LIST_KEYS],
});

// When a repository sets one spelling of an aliased field (e.g. `repo`), clear
// any competing spelling inherited from the global layer (e.g. `repository`)
// so repository-wins holds regardless of alias preference order in readers.
function mergeProviderConfig(provider, globalProvider, repositoryProvider) {
  const base = { ...globalProvider };
  for (const aliasKeys of PROVIDER_ALIAS_GROUPS[provider] || []) {
    if (aliasKeys.some((key) => Object.hasOwn(repositoryProvider, key) && repositoryProvider[key] !== undefined)) {
      for (const key of aliasKeys) delete base[key];
    }
  }
  return { ...base, ...repositoryProvider };
}

// ClickUp statusAliases merge per WORKFLOW STATE, not per key. The resolver
// reads every accepted spelling of a state (`inProgress`, `in_progress`,
// `Done`) as that state, so a plain key merge would let an inherited global
// spelling survive beside the repository's own — global `inProgress:
// "working"` plus repository `in_progress: "doing"` would resolve to
// `working` first, and a global `Done: "qa"` would keep classifying `qa` as
// done despite the repository's `done: "shipped"`. A repository key for a
// state therefore drops every inherited spelling of that state; shortcut
// keys (no workflow state) still merge by exact key.
function mergeStatusAliases(globalAliases, repositoryAliases) {
  const global = isRecord(globalAliases) ? globalAliases : {};
  const repository = isRecord(repositoryAliases) ? repositoryAliases : {};
  const overridden = new Set(Object.keys(repository).map(workflowStateForKey).filter(Boolean));
  const inherited = Object.fromEntries(Object.entries(global)
    .filter(([key]) => !overridden.has(workflowStateForKey(key))));
  return { ...inherited, ...repository };
}

// Configuration is intentionally deep only where the public schema defines
// independently overridable maps. Other values remain repository-wins so new
// fields do not acquire accidental merge semantics.
function mergeConfigLayers(globalConfig = {}, repositoryConfig = {}) {
  const global = isRecord(globalConfig) ? globalConfig : {};
  const repository = isRecord(repositoryConfig) ? repositoryConfig : {};
  const globalTracker = isRecord(global.tracker) ? global.tracker : {};
  const repositoryTracker = isRecord(repository.tracker) ? repository.tracker : {};
  const globalStandup = isRecord(global.standup) ? global.standup : {};
  const repositoryStandup = isRecord(repository.standup) ? repository.standup : {};
  const globalTemplate = isRecord(globalStandup.template) ? globalStandup.template : {};
  const repositoryTemplate = isRecord(repositoryStandup.template) ? repositoryStandup.template : {};
  const providerConfig = (tracker, provider) => (isRecord(tracker[provider]) ? tracker[provider] : {});
  const globalClickup = providerConfig(globalTracker, 'clickup');
  const repositoryClickup = providerConfig(repositoryTracker, 'clickup');

  return {
    ...global,
    ...repository,
    exclusions: mergeExclusions(global.exclusions, repository.exclusions),
    tracker: {
      ...globalTracker,
      ...repositoryTracker,
      ...Object.fromEntries(PROVIDERS.map((provider) => [
        provider,
        mergeProviderConfig(provider, providerConfig(globalTracker, provider), providerConfig(repositoryTracker, provider)),
      ])),
      clickup: {
        ...mergeProviderConfig('clickup', globalClickup, repositoryClickup),
        statusAliases: mergeStatusAliases(globalClickup.statusAliases, repositoryClickup.statusAliases),
      },
    },
    standup: {
      ...globalStandup,
      ...repositoryStandup,
      template: {
        ...globalTemplate,
        ...repositoryTemplate,
        headings: {
          ...(isRecord(globalTemplate.headings) ? globalTemplate.headings : {}),
          ...(isRecord(repositoryTemplate.headings) ? repositoryTemplate.headings : {}),
        },
        optionalSections: {
          ...(isRecord(globalTemplate.optionalSections) ? globalTemplate.optionalSections : {}),
          ...(isRecord(repositoryTemplate.optionalSections) ? repositoryTemplate.optionalSections : {}),
        },
      },
    },
  };
}

module.exports = { mergeConfigLayers, mergeStatusAliases };
