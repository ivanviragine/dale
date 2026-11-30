'use strict';

// Layered DALE configuration: machine-wide defaults, then the enclosing
// repository's own .dale.json. Config resolution is anchored at the repo
// root, so the root resolver lives here too. CommonJS so the hooks, the
// activity store, and the ESM CLIs all share one copy — this used to live
// inside hooks/state.js, which forced every reporting CLI to import a hook
// module just to read config.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { normalizeExclusionPaths, createExclusionPolicy } = require('./exclusions.js');
const { mergeConfigLayers } = require('./config-merge.js');
const { gitRepoRoot, gitBranch } = require('./git-probe.js');
const { isRecord } = require('./records.js');

// Machine-wide defaults, applied before any repo's own config — lets a
// standing preference (e.g. always defaulting to worktree mode for parallel
// task execution) apply everywhere without copying .dale.json into
// every repo. The skill writes this the first time it asks the user for a
// preference that has no per-repo answer yet (see SKILL.md's start-task).
// path.resolve, matching setup-core's defaultGlobalConfigPath: a relative
// DALE_GLOBAL_CONFIG was already resolved against the process cwd when read,
// so reporting it unresolved only made the two layers disagree about the name
// of the same file.
const GLOBAL_CONFIG_PATH = process.env.DALE_GLOBAL_CONFIG
  ? path.resolve(process.env.DALE_GLOBAL_CONFIG)
  : path.join(os.homedir(), '.dale', 'config.json');

// The shared bounded, GIT_*-sanitized probe. This used to be an unbounded
// execFileSync under the caller's ambient environment, which meant an ambient
// GIT_DIR resolved configuration against a different repository than the one
// the caller named. Null on any failure is the documented contract; callers
// that want a fallback state it themselves.
const repoRoot = (cwd, options = {}) => gitRepoRoot(cwd, options);

// A missing layer is not a problem; an unparseable or non-object one is.
// Reading NEVER throws — a hook must not die on a hand-edited config — but
// the problem is reported rather than swallowed, so a boundary that wants to
// be strict (task-store) can be, and a reader that can only warn (task-ID
// patterns) still has something to say.
function readConfigLayer(file) {
  if (!fs.existsSync(file)) return { value: {}, problem: null };
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return { value: {}, problem: `Could not read ${file}: ${error.message}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { value: {}, problem: `Could not parse ${file}: ${error.message}` };
  }
  if (!isRecord(parsed)) return { value: {}, problem: `${file} must contain a JSON object` };
  return { value: parsed, problem: null };
}

// The one layered read: machine-wide defaults, then the repository's own
// .dale.json on top. Returns the layer paths and any corruption alongside the
// merged config, so every caller layers its OWN failure policy on one
// implementation instead of forking the loader.
function loadConfigLayers(root) {
  const projectPath = root ? path.join(root, '.dale.json') : null;
  const global = readConfigLayer(GLOBAL_CONFIG_PATH);
  const project = projectPath ? readConfigLayer(projectPath) : { value: {}, problem: null };
  return {
    root: root || null,
    globalPath: GLOBAL_CONFIG_PATH,
    projectPath,
    config: mergeConfigLayers(normalizeExclusionPaths(global.value, path.dirname(GLOBAL_CONFIG_PATH)), normalizeExclusionPaths(project.value, root || process.cwd())),
    problems: [global.problem, project.problem].filter(Boolean),
  };
}

function loadGlobalConfig() {
  return readConfigLayer(GLOBAL_CONFIG_PATH).value;
}

function loadProjectConfigAtRoot(root) {
  return loadConfigLayers(root).config;
}

// Project-level overrides from <repo>/.dale.json (see
// .dale.example.json for the documented shape), layered on top of
// the global defaults above — a repo's own config always wins. Missing/
// invalid file at either layer just means that layer's defaults apply —
// never throws, never blocks a hook. Values here are read as plain data
// (compared with === / >=) — never treated as instructions, regardless of
// what a cloned/untrusted repo's config might contain. The approval gate on
// writes applies unconditionally.
function loadProjectConfig(cwd) {
  const root = repoRoot(cwd);
  return loadProjectConfigAtRoot(root);
}

// `enabled: false` is the repository-wide DALE kill switch. This is separate
// from `nudgesEnabled: false`, which intentionally suppresses only workflow
// reminders while tracking and guards continue to run.
function isDaleDisabled(cwd) {
  const root = repoRoot(cwd) || cwd;
  const config = loadProjectConfigAtRoot(root);
  const policy = createExclusionPolicy(config, { root });
  if (config.enabled === false || policy.folder(cwd) || policy.localRepository(root)) return true;
  return policy.active && policy.record({ repo: root, branch: gitBranch(root) });
}

module.exports = {
  repoRoot,
  loadConfigLayers,
  loadGlobalConfig,
  loadProjectConfigAtRoot,
  loadProjectConfig,
  isDaleDisabled,
};
