// A private baseline per task and worktree, never part of the activity ledger.
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from './atomic-write.js';
import { withFileLock } from './directory-lock.js';
import { gitDirectory, gitRepoRoot } from './git-probe.js';
import { createExclusionFilter } from './exclusions.js';
import { inspectContainedPath } from './path-inspect.mjs';
import { loadProjectConfigAtRoot } from './project-config.js';
import { prdDocument, prdError, prdHash, prdSource, PRD_CONTENT_LIMIT } from './prd-sources.mjs';

export function createPrdStore(repo, task) {
  const root = gitRepoRoot(repo);
  if (!root) throw prdError('REPOSITORY_REQUIRED', 'PRD context requires a Git worktree.');
  const config = loadProjectConfigAtRoot(root);
  if (config.enabled === false) {
    throw prdError('EXCLUDED', 'DALE is disabled for this repository or machine-wide (enabled: false).');
  }
  const exclusions = createExclusionFilter({ root, config });
  if (exclusions.record({ repo: root, taskRef: task.ref }) || exclusions.task(task.ref)) {
    throw prdError('EXCLUDED', 'This task or repository is excluded from DALE.');
  }
  const rawGitDir = gitDirectory(root);
  if (!rawGitDir) throw prdError('REPOSITORY_REQUIRED', 'PRD context requires a Git worktree.');
  const gitDir = fs.realpathSync(rawGitDir);
  const directory = path.join(gitDir, 'dale', 'prds');
  const key = prdHash(JSON.stringify(task.ref));
  const file = path.join(directory, `${key}.json`);
  const checkPath = () => {
    if (!inspectContainedPath(gitDir, file).ok) throw prdError('INVALID_STORE', 'PRD state escapes the worktree Git directory.');
    for (const entry of [path.join(gitDir, 'dale'), directory, file, `${file}.lock`]) {
      try {
        const stat = fs.lstatSync(entry);
        if (stat.isSymbolicLink() || (entry === file ? !stat.isFile() : !stat.isDirectory())) {
          throw prdError('INVALID_STORE', 'PRD state must use regular files and directories, without symbolic links.');
        }
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  };
  const read = () => {
    checkPath();
    let raw;
    let descriptor;
    try {
      descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
      const stat = fs.fstatSync(descriptor);
      if (!stat.isFile()) throw prdError('INVALID_STORE', 'PRD state must use regular files and directories, without symbolic links.');
      const maxBytes = PRD_CONTENT_LIMIT * 3;
      if (stat.size > maxBytes) throw prdError('INVALID_STORE', 'PRD state is too large.');
      const buffer = Buffer.alloc(maxBytes + 1);
      let count = 0;
      while (count < buffer.length) {
        const bytesRead = fs.readSync(descriptor, buffer, count, buffer.length - count, count);
        if (bytesRead <= 0) break;
        count += bytesRead;
      }
      if (count > maxBytes) throw prdError('INVALID_STORE', 'PRD state is too large.');
      raw = buffer.subarray(0, count).toString('utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      if (error.code === 'ELOOP' || error.code === 'EMLINK') throw prdError('INVALID_STORE', 'PRD state must use regular files and directories, without symbolic links.');
      throw error;
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor);
    }
    let record;
    try { record = JSON.parse(raw); } catch { throw prdError('INVALID_STORE', 'PRD state is malformed; leaving it untouched.'); }
    if (record?.schemaVersion !== 1 || JSON.stringify(record.taskRef) !== JSON.stringify(task.ref)
      || !/^[a-f\d]{64}$/.test(record.descriptionHash || '') || !Number.isFinite(record.savedAt)
      || !['document', 'selected', 'waived'].includes(record.kind)) {
      throw prdError('INVALID_STORE', 'PRD state has an unsupported shape; leaving it untouched.');
    }
    if (record.selectedSource || record.kind === 'selected') {
      record.selectedSource = prdSource(record.selectedSource?.locator);
    }
    if (record.kind === 'document') {
      const document = record.document;
      if (typeof document?.reader !== 'string' || !document.reader.trim() || document.reader.length > 100
        || !Number.isFinite(document.fetchedAt)) throw prdError('INVALID_STORE', 'PRD baseline has invalid retrieval metadata.');
      const source = prdSource(document?.source?.locator);
      const validated = prdDocument(source, document.content, { complete: document.complete, limitations: document.limitations,
        reader: document.reader, now: document.fetchedAt });
      if (!validated.complete || validated.hash !== document.hash) throw prdError('INVALID_STORE', 'PRD baseline failed integrity validation.');
      record.document = validated;
    }
    return record;
  };
  const change = (previous, next) => {
    checkPath();
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const locked = withFileLock(`${file}.lock`, () => {
      checkPath();
      if (JSON.stringify(read()) !== JSON.stringify(previous)) throw prdError('STALE_WRITE', 'PRD context changed in another session; rediscover before retrying.');
      if (next === null) { if (previous) fs.unlinkSync(file); return null; }
      const record = { schemaVersion: 1, taskRef: task.ref, descriptionHash: task.descriptionHash, savedAt: Date.now(), ...next };
      atomicWriteJson(file, record);
      return record;
    }, 1000);
    if (!locked.acquired) throw prdError('LOCK_TIMEOUT', 'PRD context is busy; retry the operation.');
    return locked.value;
  };
  return { root, file, read, change, exclusions };
}
