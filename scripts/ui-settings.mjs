// The cockpit can edit only machine-global exclusion rules. Other settings
// stay private and are preserved, with the same lock as setup-config.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from './atomic-write.js';
import { workflowConfigProblems } from './config-validation.js';
import { withDirectoryLock } from './directory-lock.js';
import { EXCLUSION_KEYS } from './exclusions.js';
import { inspectPhysicalPath } from './path-inspect.mjs';
import { loadConfigLayers } from './project-config.js';
import { isRecord } from './records.js';

const fail = (code, message, status = 400) => { throw Object.assign(new Error(message), { code, status }); };
const empty = () => Object.fromEntries(EXCLUSION_KEYS.map((key) => [key, []]));

function exclusionRules(value, { partial = false } = {}) {
  if (!isRecord(value) || Object.keys(value).some((key) => !EXCLUSION_KEYS.includes(key))) {
    fail('INVALID_SETTINGS', 'Exclusions must contain only ClickUp tasks, ClickUp lists, GitHub repositories, and local folders.');
  }
  const rules = empty();
  for (const key of EXCLUSION_KEYS) {
    const items = partial && value[key] === undefined ? [] : value[key];
    if (!Array.isArray(items) || items.length > 200 || !items.every((item) => typeof item === 'string'
      && item.trim() && item.length <= 4096 && !/[\0\r\n]/.test(item))) {
      fail('INVALID_SETTINGS', `${key} must contain at most 200 non-empty entries, one per line (up to 4096 characters each).`);
    }
    rules[key] = [...new Set(items.map((item) => item.trim()))];
  }
  const problem = workflowConfigProblems({ exclusions: rules })[0];
  if (problem) fail('INVALID_SETTINGS', problem.message);
  if (Buffer.byteLength(JSON.stringify(rules)) > 60_000) fail('INVALID_SETTINGS', 'Exclusion rules exceed the cockpit settings size limit.');
  return rules;
}

export function createExclusionSettings({ configPath = loadConfigLayers(null).globalPath } = {}) {
  const file = path.resolve(configPath);
  const inspect = () => {
    const physical = inspectPhysicalPath(file);
    if (!physical.ok) fail('INVALID_CONFIG', 'The global configuration path cannot be read safely.', 409);
    let stat = null;
    let raw = null;
    let value = {};
    try { stat = fs.lstatSync(file); } catch (error) {
      if (error.code !== 'ENOENT') fail('INVALID_CONFIG', 'The global configuration file cannot be read.', 409);
    }
    if (stat) {
      if (!stat.isFile() || stat.isSymbolicLink()) fail('INVALID_CONFIG', 'The global configuration must be a regular file, not a symbolic link.', 409);
      if (stat.size > 1024 * 1024) fail('INVALID_CONFIG', 'The global configuration exceeds the settings size limit.', 409);
      let descriptor;
      try {
        descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        const opened = fs.fstatSync(descriptor);
        if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) fail('CONFIG_CHANGED', 'Configuration changed. Reload settings and try again.', 409);
        raw = fs.readFileSync(descriptor, 'utf8');
        value = JSON.parse(raw);
      } catch (error) {
        if (error.code === 'CONFIG_CHANGED') throw error;
        fail('INVALID_CONFIG', 'The global configuration must contain a readable, valid JSON object. Edit the file to repair it.', 409);
      } finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
      if (!isRecord(value)) fail('INVALID_CONFIG', 'The global configuration must contain a JSON object.', 409);
    }
    const mode = stat ? stat.mode & 0o777 : 0o600;
    const revision = createHash('sha256').update(JSON.stringify({ raw, mode, physical: physical.physicalPath,
      identity: stat ? [stat.dev, stat.ino] : null })).digest('hex');
    return { value, mode, revision, exclusions: exclusionRules(value.exclusions === undefined ? {} : value.exclusions, { partial: true }) };
  };
  const present = (snapshot) => ({ scope: 'global', path: file, revision: snapshot.revision, exclusions: snapshot.exclusions });
  return {
    read() { return present(inspect()); },
    save(body) {
      if (!isRecord(body) || Object.keys(body).some((key) => !['revision', 'exclusions'].includes(key))
        || typeof body.revision !== 'string' || !/^[a-f0-9]{64}$/.test(body.revision)) {
        fail('INVALID_SETTINGS', 'Save requires the displayed settings revision and exclusion rules.');
      }
      const exclusions = exclusionRules(body.exclusions);
      const locked = withDirectoryLock(path.join(path.dirname(file), '.dale-setup.lock'), () => {
        const snapshot = inspect();
        if (snapshot.revision !== body.revision) fail('CONFIG_CHANGED', 'Configuration changed since you opened it. Reload settings before saving.', 409);
        if (JSON.stringify(snapshot.exclusions) === JSON.stringify(exclusions)) return { ...present(snapshot), changed: false };
        // Recheck the physical file and complete config under the setup lock,
        // preserving changes to unrelated keys and refusing stale editors.
        if (inspect().revision !== snapshot.revision) fail('CONFIG_CHANGED', 'Configuration changed. Reload settings and try again.', 409);
        atomicWriteJson(file, { ...snapshot.value, exclusions }, snapshot.mode);
        return { ...present(inspect()), changed: true };
      }, { timeoutMs: 500 });
      if (!locked.acquired) fail('CONFIG_BUSY', 'Configuration is being updated. Try saving again.', 409);
      return locked.value;
    },
  };
}
