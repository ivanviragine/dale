import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { createSessionEvidenceReader } from '../scripts/session-evidence.mjs';
import { tempDir, write } from './helpers.mjs';

test('session evidence distinguishes available, stale, missing, and unverifiable sessions', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const codexHome = join(scratch, 'codex');
  const claudeHome = join(scratch, 'claude');
  const codexId = '019fc8f0-1a56-7651-9b7d-74613f7e31bd';
  const claudeId = 'claude-session';
  write(join(codexHome, 'sessions', '2026', `rollout-2026-08-08-${codexId}.jsonl`), '');
  write(join(claudeHome, 'projects', 'workspace', `${claudeId}.jsonl`), '');
  const inspect = createSessionEvidenceReader({
    env: { CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeHome },
  });

  assert.equal(inspect({ tool: 'codex', sessionId: codexId }).available, true);
  assert.equal(inspect({ tool: 'claude-code', sessionId: claudeId }).available, true);
  assert.equal(inspect({ tool: 'codex', sessionId: 'stale-session' }).available, false);
  assert.equal(inspect({ tool: 'codex', sessionId: null }).status, 'missing');
  assert.deepEqual(
    { available: inspect({ tool: 'cursor', sessionId: 'conversation' }).available, status: inspect({ tool: 'cursor', sessionId: 'conversation' }).status },
    { available: null, status: 'unverified' },
  );

  const missingStore = createSessionEvidenceReader({
    env: { CODEX_HOME: join(scratch, 'missing-codex') },
  });
  assert.deepEqual(missingStore({ tool: 'codex', sessionId: codexId }), {
    ok: false,
    available: null,
    status: 'unverified',
    reason: `Codex session store is unavailable at ${join(scratch, 'missing-codex', 'sessions')}`,
  });
});

test('session evidence remains unverified when a scan stops inside its final directory', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const codexHome = join(scratch, 'codex');
  const codexId = '019fc8f0-1a56-7651-9b7d-74613f7e31bd';
  write(join(codexHome, 'sessions', '2026', `rollout-2026-08-08-${codexId}.jsonl`), '');
  const inspect = createSessionEvidenceReader({
    env: { CODEX_HOME: codexHome },
    maxEntries: 1,
  });

  assert.deepEqual(inspect({ tool: 'codex', sessionId: codexId }), {
    ok: false,
    available: null,
    status: 'unverified',
    reason: 'Codex session lookup exceeded its local scan bound',
  });
});

test('session evidence continues scanning readable siblings when one subdirectory is unreadable', (t) => {
  if (process.getuid?.() === 0) return;
  const scratch = tempDir();
  const locked = join(scratch, 'claude', 'projects', 'zzz-unreadable');
  t.after(() => {
    try { chmodSync(locked, 0o700); } catch { /* best effort */ }
    rmSync(scratch, { recursive: true, force: true });
  });
  const claudeHome = join(scratch, 'claude');
  mkdirSync(locked, { recursive: true });
  write(join(claudeHome, 'projects', 'aaa-readable', 'found-session.jsonl'), '');
  chmodSync(locked, 0o000);
  const inspect = createSessionEvidenceReader({
    env: { CLAUDE_CONFIG_DIR: claudeHome },
  });
  assert.equal(inspect({ tool: 'claude-code', sessionId: 'found-session' }).available, true);
  assert.deepEqual(inspect({ tool: 'claude-code', sessionId: 'missing-session' }), {
    ok: false,
    available: null,
    status: 'unverified',
    reason: 'Claude Code session store could not be read',
  });
});
