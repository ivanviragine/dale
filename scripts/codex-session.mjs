#!/usr/bin/env node
// DALE — resolve the CURRENT Codex session id, for the worktree
// handoff (start-task, Codex + "worktree" mode). Codex can't move its root
// mid-session, so the flow is: create the worktree, then hand off with
//   codex resume <sessionId> --cd <worktree>
// which resumes THIS conversation (context kept) AND relocates the root into
// the worktree (hooks then track it correctly).
//
// Why not `codex resume --last --cd <worktree>`? `--last` is scoped to the
// TARGET cwd — a freshly-created worktree has no prior session there, so
// `--last` starts a brand-new session and drops all context (confirmed live).
// Resuming by explicit id (or thread name) is the only variant that keeps it.
//
// Getting the id without asking the user to hunt for it:
//   1. Current Codex exposes CODEX_SESSION_ID to the shell it spawns; use it
//      when present (unambiguous). Keep the older candidate names as benign
//      compatibility probes and only trust UUID-shaped values.
//   2. Otherwise, scan the rollout store (~/.codex/sessions/**): each session's
//      first JSONL line is `session_meta` carrying `payload.session_id` and the
//      launch `payload.cwd`. The current session's launch cwd equals this
//      process's cwd, and its rollout is being written right now (freshest
//      mtime). So: newest non-subagent rollout whose payload.cwd === cwd.
//      Proven against real data; the one ambiguity is two live sessions
//      launched from the SAME cwd — newest-mtime wins, which is the active one.
//
// Output: single JSON line on stdout.
//   { "ok": true, "sessionId": "...", "threadName": "..."|null, "source": "env"|"rollout", "cwd": "..." }
//   { "ok": false, "reason": "...", "cwd": "..." }
// Never throws; a resolution failure is a clean {ok:false} so start-task can
// fall back to the manual `/rename` + `codex resume <name> --cd` path.

import fs from 'node:fs';
import path from 'node:path';
import { isCliEntry } from './cli-entry.mjs';
import { codexHome, codexRolloutStore } from './session-evidence.mjs';

// Codex session ids are UUIDv7-shaped (e.g. 019fc8f0-1a56-7651-9b7d-74613f7e31bd).
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAX_SCAN_ENTRIES = 50_000;
const SCAN_TIMEOUT_MS = 1_500;

function argCwd() {
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--cwd' && argv[i + 1]) return path.resolve(argv[i + 1]);
    if (argv[i].startsWith('--cwd=') && argv[i].length > '--cwd='.length) {
      return path.resolve(argv[i].slice('--cwd='.length));
    }
  }
  return process.cwd();
}

// Best-effort env probe. CODEX_SESSION_ID is current; the other names are
// compatibility guesses. UUID validation prevents trusting an unrelated value.
function fromEnv() {
  for (const k of ['CODEX_SESSION_ID', 'CODEX_THREAD_ID', 'CODEX_CONVERSATION_ID']) {
    const v = process.env[k];
    if (typeof v === 'string' && SESSION_ID_RE.test(v.trim())) return v.trim();
  }
  return null;
}

// Read a file's first line without slurping the whole (potentially huge) log.
function firstLine(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const CH = 65536;
    const buf = Buffer.alloc(CH);
    let acc = '';
    let pos = 0;
    while (true) {
      const n = fs.readSync(fd, buf, 0, CH, pos);
      if (n <= 0) break;
      acc += buf.toString('utf8', 0, n);
      pos += n;
      const nl = acc.indexOf('\n');
      if (nl !== -1) return acc.slice(0, nl);
      if (acc.length > 5_000_000) break; // sanity cap — a first line this big isn't ours
    }
    return acc;
  } finally {
    fs.closeSync(fd);
  }
}

function listRollouts(root, { maxEntries = MAX_SCAN_ENTRIES, timeoutMs = SCAN_TIMEOUT_MS } = {}) {
  const out = [];
  const stack = [root];
  const deadline = Date.now() + timeoutMs;
  let visited = 0;
  let truncated = false;
  while (stack.length) {
    if (visited >= maxEntries || Date.now() > deadline) {
      truncated = true;
      break;
    }
    const d = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (visited >= maxEntries || Date.now() > deadline) {
        truncated = true;
        break;
      }
      visited++;
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) {
        let mtime = 0;
        try {
          mtime = fs.statSync(p).mtimeMs;
        } catch {
          continue;
        }
        out.push({ file: p, mtime });
      }
    }
    if (truncated) break;
  }
  if (truncated) return { complete: false, rollouts: [] };
  out.sort((left, right) => right.mtime - left.mtime);
  return { complete: true, rollouts: out };
}

// id -> thread_name from session_index.jsonl (last write wins), best-effort.
function threadNames(home) {
  const map = new Map();
  const file = path.join(home, 'session_index.jsonl');
  try {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const o = JSON.parse(line);
        if (o && o.id) map.set(o.id, o.thread_name || null);
      } catch {}
    }
  } catch {}
  return map;
}

// Codex records the launch cwd AS SPELLED, while `--cwd`/process.cwd() has
// been through path.resolve — which normalizes `..` and `.` but never follows
// a symbolic link. On macOS, the primary platform, /tmp IS a symlink to
// /private/tmp, so a session launched in a worktree under /tmp recorded one
// spelling and compared against the other, matched nothing, and silently
// degraded start-task to the manual `/rename` handoff.
//
// Realpath is the FALLBACK, not the comparison: the literal match is free and
// correct for the common case, while realpath costs a syscall per distinct
// recorded cwd and answers nothing for a directory that has since been
// removed (a rollout outlives the worktree it was launched from).
function realPathOrNull(candidate) {
  try {
    return fs.realpathSync(candidate);
  } catch {
    return null;
  }
}

export function fromRollouts(cwd, {
  root = codexRolloutStore(),
  maxEntries = MAX_SCAN_ENTRIES,
  timeoutMs = SCAN_TIMEOUT_MS,
} = {}) {
  if (!fs.existsSync(root)) return { id: null, reason: null };
  const discovery = listRollouts(root, { maxEntries, timeoutMs });
  if (!discovery.complete) {
    return { id: null, reason: 'rollout scan exceeded its local bound; cannot determine the current session safely' };
  }
  const cwdReal = realPathOrNull(cwd);
  const resolvedRecorded = new Map();
  const sameCheckout = (recorded) => {
    if (typeof recorded !== 'string' || !recorded) return false;
    if (recorded === cwd) return true;
    if (cwdReal === null) return false;
    if (!resolvedRecorded.has(recorded)) resolvedRecorded.set(recorded, realPathOrNull(recorded));
    return resolvedRecorded.get(recorded) === cwdReal;
  };
  for (const { file: f } of discovery.rollouts) {
    let meta;
    try {
      meta = JSON.parse(firstLine(f));
    } catch {
      continue;
    }
    if (!meta || meta.type !== 'session_meta') continue;
    const pl = meta.payload || {};
    if (!sameCheckout(pl.cwd)) continue;
    if (pl.thread_source === 'subagent') continue; // judge/guardian etc., not the user's session
    if (!pl.session_id || !SESSION_ID_RE.test(pl.session_id)) continue;
    return { id: pl.session_id, reason: null };
  }
  return { id: null, reason: null };
}

function main() {
  const cwd = argCwd();
  const home = codexHome();
  const out = (o) => process.stdout.write(JSON.stringify({ ...o, cwd }) + '\n');

  try {
    const envId = fromEnv();
    if (envId) {
      const names = threadNames(home);
      return out({ ok: true, sessionId: envId, threadName: names.get(envId) || null, source: 'env' });
    }
    const rollout = fromRollouts(cwd);
    if (rollout.id) {
      const names = threadNames(home);
      return out({ ok: true, sessionId: rollout.id, threadName: names.get(rollout.id) || null, source: 'rollout' });
    }
    return out({
      ok: false,
      reason: rollout.reason || 'no rollout with a matching launch cwd (session store empty, or launched from a different dir)',
    });
  } catch (e) {
    return out({ ok: false, reason: `resolver error: ${e && e.message ? e.message : String(e)}` });
  }
}

if (isCliEntry(import.meta.url)) main();
