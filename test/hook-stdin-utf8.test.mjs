// #79 P2-2: every hook reads its JSON payload from stdin. Concatenating raw
// Buffers (`input += chunk`) stringifies each chunk independently, so a
// multi-byte codepoint split across a pipe boundary — routine once a
// tool_input exceeds one ~64KiB pipe chunk — decodes to U+FFFD on both sides
// of the tear. JSON structure is ASCII, so the parse still SUCCEEDS and the
// corruption lands silently inside the values: a mangled path mis-tracks or
// mis-guards an edit, and a mangled session id loses the pause that was meant
// to hold.
//
// Size-based tests of this are nondeterministic — whether a codepoint happens
// to straddle a boundary depends on the kernel's pipe scheduling. These tests
// tear on purpose instead: serialize the payload, find a UTF-8 continuation
// byte, and issue two explicit stdin writes split exactly there.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { PROJECT_ROOT, initRepo, mustRun, readActivityLog, run, tempDir, write } from './helpers.mjs';

// A directory name whose non-ASCII characters are load-bearing: they are part
// of the repository path and the session identity the hooks resolve.
const MULTIBYTE = 'dépôt-日本語';
const REPLACEMENT = '�';

function hookPath(name) {
  return join(PROJECT_ROOT, 'hooks', name);
}

// UTF-8 continuation bytes are 0b10xxxxxx. Splitting the buffer at one puts a
// codepoint's lead byte at the end of chunk 1 and its remainder at the start
// of chunk 2 — exactly the boundary a per-chunk decode corrupts.
function firstContinuationIndex(buffer) {
  for (let i = 0; i < buffer.length; i += 1) {
    if ((buffer[i] & 0xc0) === 0x80) return i;
  }
  return -1;
}

// Two writes separated by a real delay guarantee two `data` events in the
// child: the first chunk is consumed before the second is even queued.
function runHookWithTornStdin(hook, args, payload, env = {}) {
  const buffer = Buffer.from(JSON.stringify(payload), 'utf8');
  const tear = firstContinuationIndex(buffer);
  assert.ok(tear > 0, 'payload must contain a multi-byte codepoint to tear');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hookPath(hook), ...args], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.write(buffer.subarray(0, tear), (error) => {
      if (error) return reject(error);
      setTimeout(() => {
        child.stdin.write(buffer.subarray(tear), (writeError) => {
          if (writeError) return reject(writeError);
          child.stdin.end();
        });
      }, 250);
    });
  });
}

function hookEnv(scratch, suffix) {
  return {
    DALE_ACTIVITY_DIR: join(scratch, `activity-${suffix}`),
    DALE_GLOBAL_CONFIG: join(scratch, `config-${suffix}.json`),
    DALE_PAUSED_SESSIONS: join(scratch, `paused-${suffix}.json`),
    DALE_NUDGE_STATE: join(scratch, `nudges-${suffix}.json`),
  };
}

function parseHookJson(result) {
  assert.notEqual(result.stdout.trim(), '', `hook wrote no stdout (stderr: ${result.stderr})`);
  return JSON.parse(result.stdout);
}

test('track-edit records a torn multi-byte path byte-exactly', async (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch, MULTIBYTE);
  const env = hookEnv(scratch, 'track-edit');
  const filePath = join(repo, `${MULTIBYTE}.txt`);
  write(filePath, 'work\n');

  const result = await runHookWithTornStdin('track-edit.js', ['--tool=codex'], {
    // Only the file path carries non-ASCII, so the tear lands inside it.
    tool_input: { file_path: filePath },
    session_id: 'utf8-track-edit',
    cwd: repo,
  }, env);
  assert.equal(result.status, 0, result.stderr);

  const rows = readActivityLog(env.DALE_ACTIVITY_DIR).trim().split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((row) => row.kind === 'file-edit');
  // Under a per-chunk decode the path is corrupted, no git repository is found
  // at that location, and NO row is written at all — so the presence of the
  // row and the byte-exactness of its path are the same assertion.
  assert.equal(rows.length, 1, `expected one file-edit row, got ${rows.length}`);
  assert.equal(rows[0].evidence.path, filePath);
  assert.ok(!rows[0].evidence.path.includes(REPLACEMENT), 'path must not contain U+FFFD');
});

test('track-lifecycle attributes a torn multi-byte checkout path byte-exactly', async (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch, MULTIBYTE);
  mustRun('git', ['remote', 'add', 'origin', 'https://github.com/acme/widgets.git'], { cwd: repo });
  write(join(repo, '.dale.json'), JSON.stringify({ tracker: { provider: 'clickup' } }));
  mustRun('git', ['switch', '-qc', 'feat/cu-abc1234-torn'], { cwd: repo });
  const env = hookEnv(scratch, 'track-lifecycle');

  const result = await runHookWithTornStdin('track-lifecycle.js', ['--host=codex', '--tool=codex'], {
    // Only the checkout path carries non-ASCII, so the tear lands inside it.
    session_id: 'utf8-track-lifecycle',
    cwd: repo,
    tool_name: 'Bash',
    tool_input: { command: 'gh pr merge --squash' },
    tool_response: { stdout: '' },
  }, env);
  assert.equal(result.status, 0, result.stderr);
  // A corrupted cwd resolves to no repository, so no transition is written
  // anywhere — the transition's presence is the byte-exactness assertion.
  const gitDir = mustRun('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo }).stdout.trim();
  const state = JSON.parse(readFileSync(join(gitDir, 'dale', 'state.json'), 'utf8'));
  assert.equal(state.pendingTransitionsByBranch['feat/cu-abc1234-torn'].event, 'pr-merged');
});

test('guard-primary-writes denies a torn multi-byte blocked path', async (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch, MULTIBYTE);
  write(join(repo, '.dale.json'), JSON.stringify({ primaryCheckoutGuard: { block: ['.py'] } }));
  const env = hookEnv(scratch, 'guard');
  const filePath = join(repo, `${MULTIBYTE}.py`);

  const result = await runHookWithTornStdin('guard-primary-writes.js', ['--host=codex'], {
    tool_input: { file_path: filePath },
    session_id: 'utf8-guard',
    cwd: repo,
  }, env);
  assert.equal(result.status, 0, result.stderr);
  const output = parseHookJson(result);
  // A corrupted path resolves outside any git repository, so the guard finds
  // nothing to protect and fails open with an allow.
  assert.equal(output.hookSpecificOutput.permissionDecision, 'deny', result.stdout);
  assert.ok(output.hookSpecificOutput.permissionDecisionReason.includes(`${MULTIBYTE}.py`),
    `deny reason names the file byte-exactly: ${output.hookSpecificOutput.permissionDecisionReason}`);
});

test('detect-pause-command pauses the torn multi-byte session byte-exactly', async (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch, 'plain-repo');
  const env = hookEnv(scratch, 'pause');
  const sessionId = `session-${MULTIBYTE}`;

  const result = await runHookWithTornStdin('detect-pause-command.js', ['--host=codex'], {
    session_id: sessionId,
    prompt: 'pause dale',
    cwd: repo,
  }, env);
  assert.equal(result.status, 0, result.stderr);

  const paused = JSON.parse(readFileSync(env.DALE_PAUSED_SESSIONS, 'utf8'));
  const keys = Object.entries(paused).filter(([, value]) => typeof value === 'number').map(([key]) => key);
  assert.deepEqual(keys, [sessionId], `paused session key must be byte-exact, got ${JSON.stringify(keys)}`);
  assert.ok(!keys[0].includes(REPLACEMENT), 'session key must not contain U+FFFD');
  assert.equal(paused.__dale_pause_epochs__.schemaVersion, 2);
});

test('check-progress resolves a torn multi-byte repository path', async (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch, MULTIBYTE);
  const env = hookEnv(scratch, 'progress');
  const payload = { session_id: 'utf8-progress', cwd: repo };

  // Establish the session baseline, then drift well past the dirty-file
  // threshold so the nudge is deterministic rather than threshold-marginal.
  const baseline = await runHookWithTornStdin('check-progress.js', ['--host=codex', '--tool=codex'], payload, env);
  assert.equal(baseline.status, 0, baseline.stderr);
  for (let i = 0; i < 8; i += 1) write(join(repo, 'drift', `file-${i}.txt`), `${i}\n`);

  const nudged = await runHookWithTornStdin('check-progress.js', ['--host=codex', '--tool=codex'], payload, env);
  assert.equal(nudged.status, 0, nudged.stderr);
  const output = parseHookJson(nudged);
  // A corrupted cwd names no repository, so the hook sees no work at all and
  // returns the bare {continue:true} no-op instead of the drift nudge.
  assert.equal(output.decision, 'block', `expected a drift nudge, got ${nudged.stdout}`);
  assert.ok(!JSON.stringify(output).includes(REPLACEMENT), 'nudge must not contain U+FFFD');
});

test('deny-destructive keeps its decision across a torn multi-byte payload', async (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const env = hookEnv(scratch, 'deny');

  // The fail-open case that matters most: a destructive command must stay
  // denied no matter where the payload was torn.
  const denied = await runHookWithTornStdin('deny-destructive.js', ['--host=codex'], {
    tool_input: { command: `cup delete abc1234 --confirm # ${MULTIBYTE}` },
    session_id: 'utf8-deny',
  }, env);
  assert.equal(denied.status, 0, denied.stderr);
  assert.equal(parseHookJson(denied).hookSpecificOutput.permissionDecision, 'deny', denied.stdout);

  // And the session identity the guard honors must survive the tear too: a
  // paused session bypasses the guard, which it can only do if the session id
  // it read matches the one that was paused byte-for-byte. Run this leg on the
  // cursor host, the one that emits an explicit allow rather than staying
  // silent — so the assertion distinguishes "allowed" from "wrote nothing".
  const sessionId = `session-${MULTIBYTE}`;
  write(env.DALE_PAUSED_SESSIONS, JSON.stringify({ [sessionId]: Date.now() }));
  const paused = await runHookWithTornStdin('deny-destructive.js', ['--host=cursor'], {
    conversation_id: sessionId,
    command: 'cup delete abc1234 --confirm',
  }, env);
  assert.equal(paused.status, 0, paused.stderr);
  assert.equal(parseHookJson(paused).permission, 'allow',
    `a paused multi-byte session must bypass the guard: ${paused.stdout}`);
});
