import { createExclusionFilter, createExclusionPolicy } from './exclusions.js';
import { createHash } from 'node:crypto';
import { basename, resolve } from 'node:path';
import { realpathSync } from 'node:fs';

import { GLOBAL_ACTIVITY_DEFAULT_LOOKBACK_MS, readActivityEvents } from './activity-store.js';
import { githubRepositoryFromConfig, githubRepositoryFromOrigin } from './github-origin.js';
import { loadHandoffStore } from './handoff-store.mjs';
import { inspectLocalCheckout } from './local-git.mjs';
import { loadConfigLayers } from './project-config.js';
import { githubTaskParts, taskRefIdentityKey, tryCanonicalTaskRef } from './task-refs.js';
import {
  DEFAULT_WORKFLOW_STATUSES, normalizedStatusAliasValues, resolveWorkflowStatuses, STATUS_ALIAS_LIST_MAX,
  workflowStateForKey,
} from './clickup-status-aliases.mjs';
import { readState } from '../hooks/state.js';

export const GLOBAL_ACTIVITY_LIMIT = 2_000;
export const REPOSITORY_DISCOVERY_CAP = 24;
export const HANDOFF_DISCOVERY_CAP = 200;
export const LOCATION_DISCOVERY_CAP = 96;
export const LOCATION_VALIDATION_CAP = 48;
export const PROVIDER_QUERY_CAP = 8;
export const GLOBAL_GIT_DISCOVERY_BUDGET_MS = 8_000;
export const GLOBAL_GIT_INSPECTION_TIMEOUT_MS = 1_000;
export const GLOBAL_LIMITATION_CAP = 32;
export const STATUS_ALIAS_KEY_CAP = 32;
export const STATUS_ALIAS_TEXT_MAX = 120;
export { STATUS_ALIAS_LIST_MAX };

// Key spellings and defaults come from the shared workflow resolver, so the
// cockpit reads a configuration exactly as the hooks and suggestions do.
function canonicalStatusAliasKey(value) {
  const key = String(value || '').trim();
  return workflowStateForKey(key) || key.slice(0, STATUS_ALIAS_TEXT_MAX);
}

export function canonicalStatusAliasFallback(key) {
  const state = workflowStateForKey(key);
  return state ? DEFAULT_WORKFLOW_STATUSES[state] : key;
}


export function normalizedStatusAliases(value, onOverflow = null) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const aliases = {};
  const entries = Object.entries(value);
  if (entries.length > STATUS_ALIAS_KEY_CAP && typeof onOverflow === 'function') {
    for (const [overflowKey] of entries.slice(STATUS_ALIAS_KEY_CAP)) {
      onOverflow(overflowKey, entries.length);
    }
  }
  for (const [rawKey, rawValues] of entries.slice(0, STATUS_ALIAS_KEY_CAP)) {
    const key = canonicalStatusAliasKey(rawKey);
    if (!key) continue;
    const fallback = canonicalStatusAliasFallback(key);
    const values = normalizedStatusAliasValues(rawValues, fallback);
    if (!values.length) continue;
    const existing = aliases[key] || [];
    const seen = new Set();
    const combined = [];
    for (const item of [...existing, ...values]) {
      const norm = item.toLowerCase();
      if (!seen.has(norm)) {
        seen.add(norm);
        combined.push(norm);
      }
    }
    combined.sort();
    if (combined.length > STATUS_ALIAS_LIST_MAX && typeof onOverflow === 'function') {
      onOverflow(key, combined.length);
    }
    aliases[key] = combined.slice(0, STATUS_ALIAS_LIST_MAX);
  }
  return aliases;
}

export function mergeStatusAliases(target, source, onOverflow = null) {
  const merged = {};
  let totalKeys = 0;
  if (target && typeof target === 'object') {
    for (const [key, values] of Object.entries(target)) {
      if (totalKeys >= STATUS_ALIAS_KEY_CAP) {
        if (typeof onOverflow === 'function') {
          onOverflow(key, totalKeys + 1);
        }
        continue;
      }
      merged[key] = Array.isArray(values) ? [...values] : [];
      totalKeys += 1;
    }
  }
  const entries = Object.entries(normalizedStatusAliases(source, onOverflow));
  for (const [key, values] of entries) {
    if (!Object.prototype.hasOwnProperty.call(merged, key)) {
      if (totalKeys >= STATUS_ALIAS_KEY_CAP) {
        if (typeof onOverflow === 'function') {
          onOverflow(key, totalKeys + 1);
        }
        continue;
      }
      totalKeys += 1;
    }
    const existing = Array.isArray(merged[key]) ? merged[key] : [];
    const seen = new Set();
    const combined = [];
    for (const item of [...existing, ...values]) {
      if (typeof item !== 'string') continue;
      const clean = item.trim().slice(0, STATUS_ALIAS_TEXT_MAX);
      if (!clean) continue;
      const norm = clean.toLowerCase();
      if (!seen.has(norm)) {
        seen.add(norm);
        combined.push(norm);
      }
    }
    combined.sort();
    if (combined.length > STATUS_ALIAS_LIST_MAX && typeof onOverflow === 'function') {
      onOverflow(key, combined.length);
    }
    merged[key] = combined.slice(0, STATUS_ALIAS_LIST_MAX);
  }
  return merged;
}

export function canonicalPath(value) {
  try { return realpathSync(value); } catch { return resolve(value); }
}

export function isGlobalProvenance(provenance) {
  return /^(global|global configuration)$/i.test(String(provenance || '').trim());
}

export function stableId(kind, ...parts) {
  const digest = createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 20);
  return `${kind}:${digest}`;
}

function sortedObject(value) {
  if (Array.isArray(value)) return value.map(sortedObject);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortedObject(value[key])]));
}

function secretFree(value) {
  if (Array.isArray(value)) return value.map(secretFree);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !/(?:token|secret|password|credential|api[_-]?key)/i.test(key))
    .map(([key, child]) => [key, secretFree(child)]));
}

export function providerCollectionKey({ config = {}, root = null, gitTimeoutMs = undefined } = {}) {
  const policy = createExclusionPolicy(config, { root: root || process.cwd() });
  if (root && policy.record({ root })) return null;
  const tracker = config?.tracker || {};
  const provider = typeof tracker.provider === 'string' ? tracker.provider.toLowerCase() : null;
  if (!['clickup', 'github', 'markdown'].includes(provider)) return null;
  const providerConfig = secretFree(tracker[provider] || {});
  let identity;
  const taskIdPatterns = Array.isArray(config?.taskIdPatterns?.extra)
    ? config.taskIdPatterns.extra.filter((item) => typeof item === 'string')
    : [];
  let options = { taskIdPatterns, exclusions: config.exclusions || {} };
  if (provider === 'github') {
    const repository = githubRepositoryFromConfig(config)
      || (root ? githubRepositoryFromOrigin(root, { timeoutMs: gitTimeoutMs }) : null);
    if (!repository || policy.repository(repository)) return null;
    identity = { repository };
  } else if (provider === 'markdown') {
    if (!root) return null;
    identity = { root: canonicalPath(root), path: providerConfig.path || 'TODO.md' };
  } else {
    identity = { account: 'ambient-cup-account' };
    // Every done alias decides open/done normalization, so the whole set (not
    // just the primary write target) belongs in the collection identity;
    // otherwise configurations differing only in secondary aliases would be
    // deduplicated into one query and one of them would misclassify tasks.
    // The set is resolved exactly as the provider's done detection resolves
    // it — every accepted key spelling (`Done`, `done`), defaults included —
    // so two configurations share a query only when they classify alike.
    options = {
      ...options,
      doneStatusAliases: [...new Set(resolveWorkflowStatuses(providerConfig.statusAliases).done
        .map((name) => name.toLowerCase()))].sort(),
    };
  }
  const descriptor = sortedObject({ provider, identity, options });
  return {
    id: stableId('provider-query', descriptor),
    provider,
    identity,
    descriptor,
  };
}

function activityLocation(event) {
  const path = typeof event?.worktree === 'string' && event.worktree
    ? event.worktree
    : typeof event?.repo === 'string' && event.repo ? event.repo : null;
  if (!path) return null;
  return {
    path: canonicalPath(path),
    branch: typeof event.branch === 'string' && event.branch ? event.branch : null,
    taskRef: tryCanonicalTaskRef(event.taskRef),
    ts: Number.isFinite(event.ts) ? event.ts : 0,
    tool: event.tool || null,
    sessionId: event.sessionId || null,
    source: 'activity',
  };
}

function handoffLocation(snapshot) {
  return {
    path: canonicalPath(snapshot.worktree),
    branch: snapshot.branch,
    taskRef: tryCanonicalTaskRef(snapshot.taskRef),
    ts: snapshot.parkedAt,
    tool: snapshot.tool || null,
    sessionId: snapshot.sessionId || null,
    source: 'handoff',
    handoff: snapshot,
  };
}

function uniqueLocations(rawLocations) {
  const grouped = new Map();
  for (const location of rawLocations) {
    if (!location) continue;
    const key = JSON.stringify([location.path, location.branch]);
    if (!grouped.has(key)) grouped.set(key, {
      path: location.path,
      branch: location.branch,
      taskRefs: new Map(),
      sources: new Set(),
      evidence: [],
      latestAt: 0,
      handoff: null,
    });
    const entry = grouped.get(key);
    entry.sources.add(location.source);
    entry.latestAt = Math.max(entry.latestAt, location.ts || 0);
    entry.evidence.push(location);
    if (location.taskRef) entry.taskRefs.set(taskRefIdentityKey(location.taskRef), location.taskRef);
    if (location.handoff && (!entry.handoff || location.handoff.parkedAt > entry.handoff.parkedAt)) entry.handoff = location.handoff;
  }
  return [...grouped.values()].sort((a, b) => b.latestAt - a.latestAt
    || a.path.localeCompare(b.path) || String(a.branch || '').localeCompare(String(b.branch || '')));
}

function cachedTaskRef(path, branch, checkout) {
  if (!branch || !checkout?.ok) return null;
  try { return tryCanonicalTaskRef(readState(path, { gitDir: checkout.gitDir }).data?.taskRefByBranch?.[branch]); } catch { return null; }
}

function repositoryCandidates(locations) {
  const candidates = new Map();
  for (const location of locations) {
    if (!candidates.has(location.path)) candidates.set(location.path, {
      path: location.path,
      latestAt: location.latestAt,
      sources: new Set(location.sources),
    });
    const candidate = candidates.get(location.path);
    candidate.latestAt = Math.max(candidate.latestAt, location.latestAt);
    for (const source of location.sources) candidate.sources.add(source);
  }
  return [...candidates.values()].sort((a, b) => b.latestAt - a.latestAt || a.path.localeCompare(b.path));
}

function querySpecs(repositories, globalLayers, limitations, { clock, inspectionDeadline }) {
  const candidates = [];
  const add = (layers, root, provenance, reportUnavailable = true) => {
    const policy = createExclusionPolicy(layers.config, { root: root || process.cwd() });
    if ((root && policy.record({ root })) || (layers.config?.tracker?.provider === 'github'
      && policy.repository(layers.config.tracker.github?.repository || layers.config.tracker.github?.repo))) return;
    const github = layers.config?.tracker?.provider === 'github'
      ? layers.config.tracker.github || {}
      : null;
    const githubNeedsOrigin = root && github
      && !(typeof (github.repository || github.repo) === 'string' && (github.repository || github.repo).trim());
    const remaining = inspectionDeadline - clock();
    if (githubNeedsOrigin && remaining < 50) {
      limitations.push({
        scope: 'task-provider', code: 'GIT_DISCOVERY_BUDGET_EXHAUSTED',
        message: `${provenance} GitHub tracker identity was not probed after the global Git-inspection budget was exhausted.`,
      });
      return;
    }
    const key = providerCollectionKey({
      config: layers.config,
      root,
      gitTimeoutMs: githubNeedsOrigin ? Math.min(GLOBAL_GIT_INSPECTION_TIMEOUT_MS, remaining) : undefined,
    });
    if (!key) {
      if (reportUnavailable && typeof layers.config?.tracker?.provider === 'string') limitations.push({
        scope: 'task-provider', code: 'QUERY_IDENTITY_UNAVAILABLE',
        message: `${provenance} tracker configuration could not be given a bounded collection identity.`,
      });
      return;
    }
    const rawStatusAliases = layers.config?.tracker?.clickup?.statusAliases;
    let rawAliasOverflow = false;
    const statusAliases = key.provider === 'clickup'
      ? normalizedStatusAliases(rawStatusAliases, () => { rawAliasOverflow = true; })
      : {};
    if (key.provider === 'clickup' && rawStatusAliases && typeof rawStatusAliases === 'object'
      && (rawAliasOverflow
        || Object.keys(rawStatusAliases).length > STATUS_ALIAS_KEY_CAP
        || Object.entries(rawStatusAliases).some(([name, value]) => name.length > STATUS_ALIAS_TEXT_MAX
          || (typeof value === 'string' && value.trim().length > STATUS_ALIAS_TEXT_MAX)
          || (Array.isArray(value) && (value.length > STATUS_ALIAS_LIST_MAX
            || value.some((item) => typeof item === 'string' && item.trim().length > STATUS_ALIAS_TEXT_MAX)))))) {
      limitations.push({
        scope: 'task-provider', code: 'STATUS_ALIAS_BOUND',
        message: `${provenance} ClickUp workflow aliases exceeded the ${STATUS_ALIAS_KEY_CAP}-key/${STATUS_ALIAS_LIST_MAX}-entry/${STATUS_ALIAS_TEXT_MAX}-character evidence bound.`,
      });
    }
    candidates.push({ ...key, provenance, root, problems: layers.problems, config: layers.config, statusAliases });
  };
  // Markdown and origin-derived GitHub configuration require a repository
  // identity. They are queried through effective known-repository layers;
  // the rootless global layer is not itself missing evidence.
  add(globalLayers, null, 'Global configuration', false);
  for (const repository of repositories.filter((item) => item.checkout?.ok)) {
    add(loadConfigLayers(repository.root), repository.root, repository.name);
  }
  const deduped = new Map();
  for (const candidate of candidates) {
    if (!deduped.has(candidate.id)) {
      const query = {
        id: candidate.id,
        provider: candidate.provider,
        identity: candidate.identity,
        provenance: [],
        roots: [],
        problems: [],
        statusAliases: {},
        statusAliasesByRoot: {},
        statusAliasesByRepoName: {},
        globalStatusAliases: {},
      };
      Object.defineProperty(query, 'config', { value: candidate.config });
      Object.defineProperty(query, 'executionRoot', { value: candidate.root });
      deduped.set(candidate.id, query);
    }
    const query = deduped.get(candidate.id);
    query.provenance.push(candidate.provenance);
    if (candidate.root) {
      query.roots.push(candidate.root);
      const canonicalRoot = canonicalPath(candidate.root);
      query.statusAliasesByRoot[canonicalRoot] = mergeStatusAliases(
        query.statusAliasesByRoot[canonicalRoot] || {},
        candidate.statusAliases,
      );
    } else {
      query.globalStatusAliases = mergeStatusAliases(
        query.globalStatusAliases,
        candidate.statusAliases,
      );
    }
    if (candidate.provenance && !isGlobalProvenance(candidate.provenance)) {
      const repoName = String(candidate.provenance).toLowerCase().trim();
      query.statusAliasesByRepoName[repoName] = mergeStatusAliases(
        query.statusAliasesByRepoName[repoName] || {},
        candidate.statusAliases,
      );
    }
    query.problems.push(...candidate.problems);
    let aliasOverflow = false;
    query.statusAliases = mergeStatusAliases(query.statusAliases, candidate.statusAliases, () => {
      aliasOverflow = true;
    });
    if (aliasOverflow) {
      limitations.push({
        scope: 'task-provider', code: 'STATUS_ALIAS_BOUND',
        message: `${candidate.provenance} ClickUp workflow aliases exceeded the ${STATUS_ALIAS_KEY_CAP}-key/${STATUS_ALIAS_LIST_MAX}-entry/${STATUS_ALIAS_TEXT_MAX}-character evidence bound.`,
      });
    }
  }
  const all = [...deduped.values()].sort((a, b) => a.id.localeCompare(b.id));
  if (all.length > PROVIDER_QUERY_CAP) limitations.push({
    scope: 'task-provider', code: 'QUERY_FANOUT_CAPPED',
    message: `${all.length - PROVIDER_QUERY_CAP} distinct tracker collection${all.length - PROVIDER_QUERY_CAP === 1 ? '' : 's'} exceeded the ${PROVIDER_QUERY_CAP}-query global bound.`,
  });
  return all.slice(0, PROVIDER_QUERY_CAP);
}

export function collectGlobalContext({
  now = Date.now(),
  generation = 1,
  events: suppliedEvents = null,
  reportingSinceTimestamp = null,
  handoffStore: suppliedStore = null,
  inspect = inspectLocalCheckout,
  readActivity = readActivityEvents,
  clock = Date.now,
} = {}) {
  const limitations = [];
  let events = suppliedEvents;
  let activityEvents = suppliedEvents;
  if (!events) {
    try {
      events = readActivity({
        sinceTs: now - GLOBAL_ACTIVITY_DEFAULT_LOOKBACK_MS,
        beforeTs: now + 1,
        newestFirst: true,
        limit: GLOBAL_ACTIVITY_LIMIT,
      });
    } catch (error) {
      events = [];
      limitations.push({ scope: 'activity', code: 'LEDGER_UNREADABLE', message: `The machine activity ledger could not be read: ${error.message}` });
    }
    activityEvents = events;
    if (Number.isFinite(reportingSinceTimestamp)
      && reportingSinceTimestamp < now - GLOBAL_ACTIVITY_DEFAULT_LOOKBACK_MS) {
      try {
        activityEvents = readActivity({
          sinceTs: reportingSinceTimestamp,
          beforeTs: now + 1,
          newestFirst: true,
        });
      } catch (error) {
        limitations.push({
          scope: 'activity', code: 'REPORTING_WINDOW_UNREADABLE',
          message: `Activity older than the discovery window could not be read: ${error.message}`,
        });
      }
    }
  }
  if (events.length >= GLOBAL_ACTIVITY_LIMIT) limitations.push({
    scope: 'activity', code: 'ACTIVITY_CAPPED',
    message: `Repository discovery used the newest ${GLOBAL_ACTIVITY_LIMIT} activity events; older known work may be omitted.`,
  });
  const exclusions = createExclusionFilter();
  events = events.filter((event) => !exclusions.record(event));
  activityEvents = activityEvents.filter((event) => !exclusions.record(event));
  const loadedHandoffs = suppliedStore || loadHandoffStore();
  const handoffStore = { ...loadedHandoffs, snapshots: loadedHandoffs.snapshots.filter((snapshot) => !exclusions.record(snapshot)) };
  if (!handoffStore.readable) limitations.push({
    scope: 'handoffs', code: handoffStore.reason === 'newer-schema' ? 'NEWER_SCHEMA' : 'STORE_UNREADABLE',
    message: handoffStore.reason === 'newer-schema'
      ? 'Parked-work evidence was written by a newer DALE and is not shown.'
      : 'The parked-work store exists but cannot be read.',
  });
  if (handoffStore.hiddenNewerEntries) limitations.push({
    scope: 'handoffs', code: 'NEWER_SCHEMA',
    message: `${handoffStore.hiddenNewerEntries} parked item${handoffStore.hiddenNewerEntries === 1 ? '' : 's'} written by a newer DALE are hidden.`,
  });
  if (handoffStore.snapshots.length > HANDOFF_DISCOVERY_CAP) limitations.push({
    scope: 'handoffs', code: 'HANDOFF_DISCOVERY_CAPPED',
    message: `${handoffStore.snapshots.length - HANDOFF_DISCOVERY_CAP} lower-recency parked item${handoffStore.snapshots.length - HANDOFF_DISCOVERY_CAP === 1 ? '' : 's'} exceeded the ${HANDOFF_DISCOVERY_CAP}-handoff discovery bound.`,
  });
  const snapshots = handoffStore.snapshots.slice(0, HANDOFF_DISCOVERY_CAP);
  for (const snapshot of snapshots) {
    if (snapshot.parkedAt < now - GLOBAL_ACTIVITY_DEFAULT_LOOKBACK_MS) limitations.push({
      scope: 'handoffs', code: 'STALE_HANDOFF',
      message: `Parked evidence for ${snapshot.branch} is older than 30 days and may no longer describe the checkout.`,
    });
  }

  const allLocations = uniqueLocations([
    ...events.map(activityLocation),
    ...snapshots.map(handoffLocation),
  ]);
  if (allLocations.length > LOCATION_DISCOVERY_CAP) limitations.push({
    scope: 'repositories', code: 'LOCATION_DISCOVERY_CAPPED',
    message: `${allLocations.length - LOCATION_DISCOVERY_CAP} lower-recency local workstream${allLocations.length - LOCATION_DISCOVERY_CAP === 1 ? '' : 's'} exceeded the ${LOCATION_DISCOVERY_CAP}-location evidence bound.`,
  });
  const locations = allLocations.slice(0, LOCATION_DISCOVERY_CAP);
  const candidates = repositoryCandidates(locations);
  if (candidates.length > REPOSITORY_DISCOVERY_CAP) limitations.push({
    scope: 'repositories', code: 'DISCOVERY_CAPPED',
    message: `${candidates.length - REPOSITORY_DISCOVERY_CAP} lower-recency repository path${candidates.length - REPOSITORY_DISCOVERY_CAP === 1 ? '' : 's'} exceeded the ${REPOSITORY_DISCOVERY_CAP}-repository discovery bound.`,
  });
  const selected = candidates.slice(0, REPOSITORY_DISCOVERY_CAP);
  const inspectionDeadline = clock() + GLOBAL_GIT_DISCOVERY_BUDGET_MS;
  let inspectionBudgetOmissions = 0;
  const inspectBounded = (location) => {
    const remaining = inspectionDeadline - clock();
    if (remaining < 50) {
      inspectionBudgetOmissions += 1;
      return {
        ok: false,
        repoAvailable: null,
        error: {
          code: 'GIT_DISCOVERY_BUDGET_EXHAUSTED',
          message: `The ${GLOBAL_GIT_DISCOVERY_BUDGET_MS}ms global Git-inspection budget was exhausted.`,
        },
      };
    }
    return inspect(location, { timeoutMs: Math.min(GLOBAL_GIT_INSPECTION_TIMEOUT_MS, remaining) });
  };
  const repositories = selected.map((candidate) => {
    const checkout = inspectBounded({ repo: candidate.path, branch: null });
    return {
      id: stableId('repository', candidate.path),
      name: checkout.ok ? checkout.repositoryName : basename(candidate.path),
      root: checkout.ok ? canonicalPath(checkout.repoRoot) : candidate.path,
      recordedPath: candidate.path,
      latestAt: candidate.latestAt,
      sources: [...candidate.sources].sort(),
      checkout,
    };
  });
  for (const repository of repositories.filter((item) => !item.checkout.ok)) limitations.push({
    scope: 'repositories', code: repository.checkout.error?.code || 'CHECKOUT_UNAVAILABLE',
    message: `${repository.name} could not be inspected: ${repository.checkout.error?.message || 'unknown Git error'}`,
  });

  const repositoryNames = new Map(repositories.filter((item) => item.checkout.ok).map((item) => [item.recordedPath, item.name]));
  let validationCount = 0;
  const projectedLocations = locations.map((location) => {
    let checkout = null;
    if (validationCount < LOCATION_VALIDATION_CAP) {
      validationCount += 1;
      checkout = inspectBounded({ repo: location.path, branch: location.branch });
    }
    const cached = cachedTaskRef(location.path, location.branch, checkout);
    const verifiedRefs = new Map(location.taskRefs);
    if (cached && !exclusions.task(cached)) verifiedRefs.set(taskRefIdentityKey(cached), cached);
    const taskRefs = [...verifiedRefs.values()];
    return {
      id: stableId('local', location.path, location.branch),
      repositoryId: stableId('repository', location.path),
      worktree: location.path,
      // Display identity only; graph joins and Markdown/PR scoping never read it.
      repositoryName: checkout?.ok ? checkout.repositoryName : repositoryNames.get(location.path) || null,
      branch: location.branch,
      latestAt: location.latestAt,
      sources: [...location.sources].sort(),
      taskRefs,
      taskRef: taskRefs.length === 1 ? taskRefs[0] : null,
      ambiguousTaskRefs: taskRefs.length > 1,
      handoff: location.handoff,
      checkout,
      evidence: location.evidence.map((item) => ({
        source: item.source, ts: item.ts, tool: item.tool, sessionId: item.sessionId,
      })),
    };
  });
  if (locations.length > LOCATION_VALIDATION_CAP) limitations.push({
    scope: 'repositories', code: 'VALIDATION_CAPPED',
    message: `${locations.length - LOCATION_VALIDATION_CAP} lower-recency local workstream${locations.length - LOCATION_VALIDATION_CAP === 1 ? '' : 's'} are shown without live Git validation.`,
  });
  if (inspectionBudgetOmissions) limitations.push({
    scope: 'repositories', code: 'GIT_DISCOVERY_BUDGET_EXHAUSTED',
    message: `${inspectionBudgetOmissions} lower-priority Git inspection${inspectionBudgetOmissions === 1 ? '' : 's'} were omitted after the ${GLOBAL_GIT_DISCOVERY_BUDGET_MS}ms global budget was exhausted.`,
  });

  const globalLayers = loadConfigLayers(null);
  limitations.push(...globalLayers.problems.map((message) => ({ scope: 'configuration', code: 'CONFIG_UNREADABLE', message })));
  const taskQueries = querySpecs(repositories, globalLayers, limitations, { clock, inspectionDeadline });
  for (const query of taskQueries) limitations.push(...query.problems.map((message) => ({
    scope: 'configuration', code: 'CONFIG_UNREADABLE', message,
  })));
  const locationRootFor = (location) => (location.checkout?.ok && typeof location.checkout.repoRoot === 'string'
    ? canonicalPath(location.checkout.repoRoot)
    : canonicalPath(location.worktree));
  const githubRepositoriesByRoot = new Map();
  // Reuse GitHub repositories already resolved by GitHub tracker queries so
  // shorthand refs qualify without spending extra Git-probe budget.
  for (const query of taskQueries) {
    if (query.provider === 'github' && typeof query.identity?.repository === 'string') {
      for (const root of query.roots || []) {
        githubRepositoriesByRoot.set(canonicalPath(root), query.identity.repository);
      }
    }
  }
  let githubScopeBudgetOmissions = 0;
  for (const repository of repositories) {
    if (!repository.checkout?.ok || githubRepositoriesByRoot.has(repository.root)) continue;
    // A checkout can be a fork or mirror while its configured GitHub
    // repository names the upstream where its issues and authored pull requests live.
    // Keep that configuration authoritative without spending Git-probe budget.
    const configuredGithubRepository = githubRepositoryFromConfig(loadConfigLayers(repository.root).config);
    if (configuredGithubRepository) {
      githubRepositoriesByRoot.set(repository.root, configuredGithubRepository);
      continue;
    }
    const remaining = inspectionDeadline - clock();
    if (remaining < 50) {
      githubScopeBudgetOmissions += 1;
      continue;
    }
    const githubRepository = githubRepositoryFromOrigin(repository.root, {
      timeoutMs: Math.min(GLOBAL_GIT_INSPECTION_TIMEOUT_MS, remaining),
    });
    if (githubRepository) githubRepositoriesByRoot.set(repository.root, githubRepository);
  }
  if (githubScopeBudgetOmissions) limitations.push({
    scope: 'repositories', code: 'GITHUB_SCOPE_BUDGET_EXHAUSTED',
    message: `${githubScopeBudgetOmissions} GitHub repository identit${githubScopeBudgetOmissions === 1 ? 'y' : 'ies'} could not be checked before the ${GLOBAL_GIT_DISCOVERY_BUDGET_MS}ms global Git-inspection budget expired.`,
  });
  for (const location of projectedLocations) {
    const root = locationRootFor(location);
    const githubRepository = githubRepositoriesByRoot.get(root) || null;
    if (githubRepository) location.githubRepository = githubRepository;
    // Qualify shorthand GitHub task refs (#N) against the checkout's verified
    // GitHub repository (or a unique already-qualified ref on the same location)
    // so they deduplicate with owner/repo#N instead of flagging ambiguity.
    if (location.taskRefs.some((ref) => ref?.provider === 'github' && githubTaskParts(ref)?.repository === null)) {
      const qualified = new Map();
      for (const ref of location.taskRefs) {
        const parts = ref?.provider === 'github' ? githubTaskParts(ref) : null;
        let resolved = ref;
        if (parts && !parts.repository) {
          if (githubRepository) {
            resolved = { provider: 'github', key: `${githubRepository}#${parts.number}` };
          } else {
            const matches = location.taskRefs.filter((candidate) => {
              const candidateParts = candidate?.provider === 'github' ? githubTaskParts(candidate) : null;
              return Boolean(candidateParts?.repository && candidateParts.number === parts.number);
            });
            if (matches.length === 1) resolved = matches[0];
          }
        }
        if (!exclusions.task(resolved)) qualified.set(taskRefIdentityKey(resolved), resolved);
      }
      location.taskRefs = [...qualified.values()];
      location.taskRef = location.taskRefs.length === 1 ? location.taskRefs[0] : null;
      location.ambiguousTaskRefs = location.taskRefs.length > 1;
    }
  }
  const allLimitations = [...new Map(limitations.map((item) => [JSON.stringify(item), item])).values()];
  const dedupedLimitations = allLimitations.length <= GLOBAL_LIMITATION_CAP
    ? allLimitations
    : [
      ...allLimitations.slice(0, GLOBAL_LIMITATION_CAP - 1),
      {
        scope: 'global-evidence', code: 'LIMITATION_BOUND',
        message: `${allLimitations.length - (GLOBAL_LIMITATION_CAP - 1)} additional source limitation${allLimitations.length - (GLOBAL_LIMITATION_CAP - 1) === 1 ? '' : 's'} exceeded the ${GLOBAL_LIMITATION_CAP}-item response bound.`,
      },
    ];
  const evidence = {
    schemaVersion: 2,
    generation,
    generatedAt: new Date(now).toISOString(),
    scope: 'global-known-work',
    discovery: {
      activityWindowDays: Math.round(GLOBAL_ACTIVITY_DEFAULT_LOOKBACK_MS / 86_400_000),
      activityEvents: events.length,
      repositoryCandidates: candidates.length,
      repositoriesInspected: repositories.length,
      filesystemScan: false,
    },
    repositories,
    locations: projectedLocations,
    parked: snapshots,
    limitations: dedupedLimitations,
    partial: dedupedLimitations.length > 0,
    completeness: [{
      source: 'Local DALE evidence',
      status: dedupedLimitations.some((item) => ['STORE_UNREADABLE', 'LEDGER_UNREADABLE'].includes(item.code))
        ? 'unavailable' : dedupedLimitations.length ? 'partial' : 'complete',
      message: dedupedLimitations.map((item) => item.message).join(' ') || 'Bounded activity and parked-work evidence loaded.',
    }],
    taskSources: taskQueries.map(({ id, provider, identity, provenance, roots, statusAliases, statusAliasesByRoot, statusAliasesByRepoName, globalStatusAliases }) => ({
      id, provider, identity, provenance: [...new Set(provenance)], repositoryCount: new Set(roots).size,
      statusAliases,
      statusAliasesByRoot: statusAliasesByRoot || {},
      statusAliasesByRepoName: statusAliasesByRepoName || {},
      globalStatusAliases: globalStatusAliases || {},
    })),
  };
  return {
    evidence,
    taskQueries,
    activityEvents,
    taskPatternRoots: [null, ...repositories.filter((item) => item.checkout?.ok).map((item) => item.root)],
  };
}

export function collectGlobalEvidence(options = {}) {
  return collectGlobalContext(options).evidence;
}
