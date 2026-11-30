'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { tryProbeGit } = require('./git-probe.js');
const { branchTaskRefs, githubTaskParts, tryCanonicalTaskRef } = require('./task-refs.js');
const { isRecord } = require('./records.js');

const EXCLUSION_KEYS = ['clickupTasks', 'clickupLists', 'githubRepositories', 'localFolders'];
const strings = (value) => Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim()) : [];
const taskKey = (value) => {
  const trimmed = String(value || '').trim().replace(/^clickup:/i, '');
  const urlMatch = trimmed.match(/^https?:\/\/app\.clickup\.com\/t\/(?:[^/?#\s]+\/)?([^/?#\s]+)/i);
  return (urlMatch ? urlMatch[1] : trimmed).replace(/[?#].*$/, '').toLowerCase();
};

// Resolve existing ancestors too: a new file below a symlink must have the
// same exclusion identity as its eventual physical path.
function physicalPath(value, base = process.cwd()) {
  const expanded = value === '~' ? os.homedir() : value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value;
  const target = path.resolve(base, expanded);
  let ancestor = target;
  const suffix = [];
  for (;;) {
    try { return path.join(fs.realpathSync(ancestor), ...suffix); } catch { /* missing ancestor */ }
    const parent = path.dirname(ancestor);
    if (parent === ancestor) return target;
    suffix.unshift(path.basename(ancestor));
    ancestor = parent;
  }
}
function normalizeExclusionPaths(config, base) {
  if (!isRecord(config.exclusions)) return config;
  return { ...config, exclusions: { ...config.exclusions,
    ...(Array.isArray(config.exclusions.localFolders) && config.exclusions.localFolders.every((folder) => typeof folder === 'string' && folder.trim())
      ? { localFolders: config.exclusions.localFolders.map((folder) => physicalPath(folder, base)) } : {}),
  } };
}
function mergeExclusions(global = {}, local = {}) {
  if (!isRecord(local)) return local;
  if (!isRecord(global)) return global;
  const merged = { ...global, ...local };
  for (const key of EXCLUSION_KEYS) {
    const invalid = [local[key], global[key]].find((value) => value !== undefined
      && (!Array.isArray(value) || !value.every((item) => typeof item === 'string' && item.trim())));
    merged[key] = invalid === undefined ? [...new Set([...strings(global[key]), ...strings(local[key])])] : invalid;
  }
  return merged;
}
function createExclusionPolicy(config = {}, { root = process.cwd() } = {}) {
  const rules = config.exclusions || {};
  const tasks = new Set(strings(rules.clickupTasks).map(taskKey));
  const lists = new Set(strings(rules.clickupLists));
  const repositories = new Set(strings(rules.githubRepositories).map((item) => item.toLowerCase()));
  const folders = strings(rules.localFolders).map((folder) => physicalPath(folder, root));
  const repositoryCache = new Map();
  const folder = (value) => {
    if (typeof value !== 'string' || !value || !folders.length) return false;
    const candidate = physicalPath(value, root);
    return folders.some((boundary) => {
      const relative = path.relative(boundary, candidate);
      return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
    });
  };
  const repository = (value) => repositories.has(String(typeof value === 'object' ? value?.nameWithOwner : value || '').trim().toLowerCase());
  const localRepository = (location) => {
    if (!repositories.size || typeof location !== 'string' || !location) return false;
    if (!repositoryCache.has(location)) {
      // Lazy import avoids a project-config/exclusions dependency cycle.
      const { githubRepositoryFromConfig, parseGithubOriginUrl } = require('./github-origin.js');
      const config = require('./project-config.js').loadConfigLayers(location).config;
      const declared = githubRepositoryFromConfig(config);
      const origin = tryProbeGit(['remote', 'get-url', 'origin'], { cwd: location, timeoutMs: 250 });
      const parsedOrigin = parseGithubOriginUrl(origin);
      repositoryCache.set(location, repository(declared) || repository(parsedOrigin));
    }
    return repositoryCache.get(location);
  };
  const task = (value, contextRoot = root) => {
    const ref = tryCanonicalTaskRef(value?.ref || value?.taskRef || value);
    if (ref?.provider === 'markdown') {
      const separator = ref.key.lastIndexOf('#');
      const file = separator >= 0 ? ref.key.slice(0, separator) : '';
      return folder(path.resolve(contextRoot, file || config.tracker?.markdown?.path || 'TODO.md'));
    }
    if (ref?.provider === 'github') return repository(githubTaskParts(ref)?.repository);
    if (ref?.provider !== 'clickup') return false;
    if (tasks.has(taskKey(ref.key))) return true;
    const membership = lists.size || tasks.size ? require('./clickup-task-lists.js').taskList(ref.key) : null;
    if (membership?.aliases?.some((alias) => tasks.has(taskKey(alias)))) return true;
    if (!lists.size) return false;
    const list = value?.project || value?.list?.id || value?.list_id || membership?.list;
    // Hooks never contact ClickUp. Unknown membership stays hidden until a
    // task-store read verifies its list, rather than leaking an excluded list.
    return !list || lists.has(String(list));
  };
  const record = (value) => {
    if (!value || typeof value !== 'object') return false;
    const paths = [value.repo, value.worktree, value.root, value.path, value.file, value.evidence?.path].filter((item) => typeof item === 'string' && item);
    if (paths.some(folder) || paths.some(localRepository)) return true;
    if (repository(value.repository) || repository(value.entity?.repository) || repository(value.githubRepository)) return true;
    const recordRoots = [...new Set([value.worktree, value.repo, value.root].filter((item) => typeof item === 'string' && item))];
    const contextRoots = recordRoots.length ? recordRoots : (typeof root === 'string' && root ? [root] : []);
    if (contextRoots.some((contextRoot) => task(value, contextRoot))) return true;
    const refs = [...(value.taskRefs || []), ...(value.taskRefCandidates || [])];
    if (refs.length && contextRoots.some((contextRoot) => refs.some((ref) => task(ref, contextRoot)))) return true;
    const branch = value.branch || value.headRefName || value.verification?.headRefName || null;
    if (branch && (tasks.size || lists.size || repositories.size || folders.length)) {
      let foundCached = false;
      for (const location of recordRoots) {
        let cached = null;
        try { cached = require('../hooks/state.js').readState(location).data?.taskRefByBranch?.[branch]; } catch { /* absent state */ }
        if (cached) {
          foundCached = true;
          if (contextRoots.some((contextRoot) => task(cached, contextRoot))) return true;
        }
      }
      if (!foundCached && branchTaskRefs(branch).some((candidate) => contextRoots.some((contextRoot) => task(candidate.taskRef, contextRoot)))) return true;
    }
    return false;
  };
  const gitPathspec = ['--', ':/', ...folders.flatMap((boundary) => {
    const relative = path.relative(physicalPath(root), boundary);
    return relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
      ? [`:(top,exclude,literal)${relative.split(path.sep).join('/')}`] : [];
  })];
  return { folder, repository, localRepository, task, record, gitPathspec, hasClickupLists: lists.size > 0,
    list: (id) => lists.has(String(id)), active: tasks.size + lists.size + repositories.size + folders.length > 0 };
}
// Fresh readers see configuration edits without a daemon restart. Repository
// and config probes are cached only within an operation.
function createExclusionFilter({ root = null, config = null } = {}) {
  const { loadConfigLayers } = require('./project-config.js');
  const policy = createExclusionPolicy(config || loadConfigLayers(root).config, { root: root || process.cwd() });
  const policies = new Map();
  return { ...policy, record(value) {
    if (policy.record(value)) return true;
    const locations = [...new Set([value?.worktree, value?.repo, value?.root].filter((item) => typeof item === 'string' && item))];
    for (const location of locations) {
      if (!policies.has(location)) policies.set(location, createExclusionPolicy(loadConfigLayers(location).config, { root: location }));
      if (policies.get(location).record(value)) return true;
    }
    return false;
  } };
}
module.exports = { EXCLUSION_KEYS, createExclusionPolicy, createExclusionFilter, mergeExclusions, normalizeExclusionPaths, physicalPath };
