import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, symlinkSync, utimesSync } from 'node:fs';
import { join } from 'node:path';

import { PROJECT_ROOT, parseJsonOutput, run, tempDir, write } from './helpers.mjs';
import { fromRollouts } from '../scripts/codex-session.mjs';

const CODEX_SESSION = join(PROJECT_ROOT, 'scripts', 'codex-session.mjs');
const ENV_SESSION = '019fc8f0-1a56-7651-9b7d-74613f7e31bd';
const ROLLOUT_SESSION = '019fc8f0-1a56-7651-9b7d-74613f7e31be';

test('codex-session prefers a valid current-session environment value', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  write(join(scratch, 'session_index.jsonl'), `${JSON.stringify({ id: ENV_SESSION, thread_name: 'current-thread' })}\n`);
  const result = parseJsonOutput(run(process.execPath, [CODEX_SESSION, '--cwd', scratch], {
    env: { CODEX_HOME: scratch, CODEX_SESSION_ID: ENV_SESSION },
  }));
  assert.deepEqual(result, {
    ok: true, sessionId: ENV_SESSION, threadName: 'current-thread', source: 'env', cwd: scratch,
  });
});

test('codex-session selects the newest matching non-subagent rollout and fails cleanly otherwise', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const sessions = join(scratch, 'sessions', '2026', '08');
  mkdirSync(sessions, { recursive: true });
  const old = join(sessions, 'rollout-old.jsonl');
  const current = join(sessions, 'rollout-current.jsonl');
  const subagent = join(sessions, 'rollout-subagent.jsonl');
  const meta = (sessionId, extra = {}) => `${JSON.stringify({
    type: 'session_meta', payload: { session_id: sessionId, cwd: scratch, ...extra },
  })}\n{"later":"rows are ignored"}\n`;
  write(old, meta(ENV_SESSION));
  write(current, meta(ROLLOUT_SESSION));
  write(subagent, meta('019fc8f0-1a56-7651-9b7d-74613f7e31bf', { thread_source: 'subagent' }));
  utimesSync(old, new Date(1_000), new Date(1_000));
  utimesSync(current, new Date(2_000), new Date(2_000));
  const env = {
    CODEX_HOME: scratch,
    CODEX_SESSION_ID: '',
    CODEX_THREAD_ID: '',
    CODEX_CONVERSATION_ID: '',
  };
  const rollout = parseJsonOutput(run(process.execPath, [CODEX_SESSION, '--cwd', scratch], { env }));
  assert.equal(rollout.ok, true);
  assert.equal(rollout.sessionId, ROLLOUT_SESSION);
  assert.equal(rollout.source, 'rollout');

  const rolloutEquals = parseJsonOutput(run(process.execPath, [CODEX_SESSION, `--cwd=${scratch}`], { env }));
  assert.equal(rolloutEquals.ok, true);
  assert.equal(rolloutEquals.sessionId, ROLLOUT_SESSION);

  const missing = parseJsonOutput(run(process.execPath, [CODEX_SESSION, '--cwd', join(scratch, 'other')], { env }));
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /no rollout/i);
});

// #82 item 9: Codex records the launch cwd AS SPELLED while `--cwd` has only
// been path.resolve'd, which normalizes `..`/`.` but never follows a symbolic
// link. On macOS — the primary platform — /tmp IS a symlink to /private/tmp,
// so a session launched in a worktree reached through a link matched no
// rollout and silently degraded start-task to the manual `/rename` handoff.
test('codex-session matches a rollout whose launch cwd is the same checkout through a symlink', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const realCheckout = join(scratch, 'real-checkout');
  const linkedCheckout = join(scratch, 'linked-checkout');
  const elsewhere = join(scratch, 'elsewhere');
  mkdirSync(realCheckout);
  mkdirSync(elsewhere);
  symlinkSync(realCheckout, linkedCheckout, 'dir');

  const sessions = join(scratch, 'sessions', '2026', '08');
  mkdirSync(sessions, { recursive: true });
  const meta = (sessionId, cwd) => `${JSON.stringify({
    type: 'session_meta', payload: { session_id: sessionId, cwd },
  })}\n`;
  write(join(sessions, 'rollout-real.jsonl'), meta(ROLLOUT_SESSION, realCheckout));
  write(join(sessions, 'rollout-elsewhere.jsonl'), meta(ENV_SESSION, elsewhere));
  const env = {
    CODEX_HOME: scratch, CODEX_SESSION_ID: '', CODEX_THREAD_ID: '', CODEX_CONVERSATION_ID: '',
  };

  // Launched through the link, recorded at the real path…
  const throughLink = parseJsonOutput(run(process.execPath, [CODEX_SESSION, '--cwd', linkedCheckout], { env }));
  assert.equal(throughLink.ok, true, JSON.stringify(throughLink));
  assert.equal(throughLink.sessionId, ROLLOUT_SESSION);
  assert.equal(throughLink.source, 'rollout');

  // …and the reverse spelling, which is just as reachable.
  write(join(sessions, 'rollout-real.jsonl'), meta(ROLLOUT_SESSION, linkedCheckout));
  const recordedAsLink = parseJsonOutput(run(process.execPath, [CODEX_SESSION, '--cwd', realCheckout], { env }));
  assert.equal(recordedAsLink.ok, true, JSON.stringify(recordedAsLink));
  assert.equal(recordedAsLink.sessionId, ROLLOUT_SESSION);

  // A genuinely different directory is still not this session: the realpath
  // comparison must widen the match to the SAME checkout, nothing more.
  const other = parseJsonOutput(run(process.execPath, [CODEX_SESSION, '--cwd', join(scratch, 'unrelated')], { env }));
  assert.equal(other.ok, false);
});

test('codex-session fails closed when rollout discovery hits its scan bound', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const sessions = join(scratch, 'sessions');
  const firstDir = join(sessions, '2026', '01');
  const secondDir = join(sessions, '2026', '02');
  mkdirSync(firstDir, { recursive: true });
  mkdirSync(secondDir, { recursive: true });
  const meta = (sessionId) => `${JSON.stringify({
    type: 'session_meta', payload: { session_id: sessionId, cwd: scratch },
  })}\n`;
  write(join(firstDir, 'rollout-old.jsonl'), meta(ENV_SESSION));
  write(join(secondDir, 'rollout-new.jsonl'), meta(ROLLOUT_SESSION));
  const bounded = fromRollouts(scratch, { root: sessions, maxEntries: 3 });
  assert.equal(bounded.id, null);
  assert.match(bounded.reason, /exceeded its local bound/i);
});
