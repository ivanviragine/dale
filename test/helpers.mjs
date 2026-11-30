import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROJECT_ROOT = fileURLToPath(new URL('..', import.meta.url));

export function tempDir(prefix = 'dale-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function run(command, args = [], options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd || PROJECT_ROOT,
    env: { ...process.env, ...(options.env || {}) },
    input: options.input,
    encoding: 'utf8',
    timeout: options.timeout || 15_000,
    maxBuffer: options.maxBuffer || 1024 * 1024,
  });
  if (result.error) throw result.error;
  return result;
}

export function mustRun(command, args = [], options = {}) {
  const result = run(command, args, options);
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed (${result.status})\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  }
  return result;
}

export function write(path, contents, mode = null) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
  if (mode != null) chmodSync(path, mode);
}

export function activityShardPath(activityDir, timestamp) {
  return join(activityDir, `${new Date(timestamp).toISOString().slice(0, 10)}.jsonl`);
}

export function appendActivityLog(activityDir, contents) {
  const grouped = new Map();
  for (const line of String(contents).split('\n')) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line);
    const shard = activityShardPath(activityDir, entry.ts);
    if (!grouped.has(shard)) grouped.set(shard, []);
    grouped.get(shard).push(line);
  }
  mkdirSync(activityDir, { recursive: true });
  for (const [shard, lines] of grouped) appendFileSync(shard, `${lines.join('\n')}\n`);
}

export function readActivityLog(activityDir) {
  try {
    return readdirSync(activityDir)
      .filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
      .sort()
      .map((name) => readFileSync(join(activityDir, name), 'utf8'))
      .join('');
  } catch {
    return '';
  }
}

export function initRepo(parent, name = 'repo') {
  const repo = join(parent, name);
  mkdirSync(repo, { recursive: true });
  mustRun('git', ['init', '-q', repo]);
  mustRun('git', ['config', 'user.name', 'Test User'], { cwd: repo });
  mustRun('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  write(join(repo, 'README.md'), '# fixture\n');
  mustRun('git', ['add', 'README.md'], { cwd: repo });
  mustRun('git', ['commit', '-qm', 'initial'], { cwd: repo });
  return repo;
}

export function writeExecutable(binDir, name, body) {
  const file = join(binDir, name);
  write(file, `#!/bin/sh\n${body}\n`, 0o755);
  return file;
}

export function parseJsonOutput(result) {
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(`Expected JSON output, got:\n${result.stdout}\nstderr:\n${result.stderr}`, { cause: error });
  }
}
