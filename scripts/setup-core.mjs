// The setup planners' READ side: where the files a plan is built from live,
// what is in them right now, and the sha/mode identity a plan quotes so
// `apply` can prove nothing moved underneath it.
//
// This module used to be a grab-bag of five unrelated jobs. The others now
// live with their own kind: physical-path/symlink inspection in
// ./path-inspect.mjs, host-executable probing in ./exec-probe.mjs, config
// container assertions in ./config-validation.js, the owner/repo grammar in
// ./tracker-config.js, the atomic writer in ./atomic-write.js, the record
// predicate in ./records.js, and the install facts in ./install-spec.mjs.
// It also re-exported timezone/github-origin/task-refs symbols as a
// "convenience"; those are gone too, so every helper has exactly one import
// path and no runtime module has a reason to reach into the setup layer.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import { gitRepoRoot } from './git-probe.js';
import { isRecord } from './records.js';

// Stream stdin so an apply also works when the plan writer uses a
// non-blocking pipe, including on the supported Node 22.0.0 floor.
export async function readSetupPlanFromStdin(description) {
  if (process.stdin.isTTY) throw new Error(`apply requires ${description} plan JSON object on stdin`);
  const raw = await text(process.stdin);
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`invalid plan JSON: ${error.message}`);
  }
}

export function sha256Text(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function formatMode(mode) {
  return `0${(mode & 0o777).toString(8).padStart(3, '0')}`;
}

export function defaultGlobalConfigPath(userHome = os.homedir()) {
  return process.env.DALE_GLOBAL_CONFIG
    ? path.resolve(process.env.DALE_GLOBAL_CONFIG)
    : path.join(path.resolve(userHome), '.dale', 'config.json');
}

// setup/doctor are interactive: an unresolvable root is a hard error with a
// message the user can act on, not a null. That is the only difference from
// the shared probe, which this delegates to for the probe contract itself.
export function resolveRepositoryRoot(candidate = process.cwd()) {
  const resolved = path.resolve(candidate);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`${resolved} is not an existing repository directory`);
  }
  const root = gitRepoRoot(resolved);
  if (root) return path.resolve(root);
  throw new Error(`${resolved} is not a Git worktree`);
}

// A missing file is a valid snapshot (`exists: false`, empty value), because
// planning a first write is the normal case. Anything that exists but is not
// a plain JSON object throws instead: setup would otherwise have to guess
// what to preserve, and "leaving it untouched" is the safer answer.
export function inspectJsonObject(file) {
  const resolved = path.resolve(file);
  if (!fs.existsSync(resolved)) {
    return {
      path: resolved,
      exists: false,
      raw: null,
      value: {},
      sha256: null,
      mode: null,
    };
  }
  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink()) throw new Error(`${resolved} is a symbolic link; leaving it untouched`);
  if (!stat.isFile()) throw new Error(`${resolved} is not a regular file; leaving it untouched`);
  const raw = fs.readFileSync(resolved, 'utf8');
  let value;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${resolved} has invalid JSON; leaving it untouched: ${error.message}`);
  }
  if (!isRecord(value)) throw new Error(`${resolved} must contain a JSON object; leaving it untouched`);
  return {
    path: resolved,
    exists: true,
    raw,
    value,
    sha256: sha256Text(raw),
    mode: stat.mode & 0o777,
  };
}
