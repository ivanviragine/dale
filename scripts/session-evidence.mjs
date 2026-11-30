// Bounded, read-only verification for locally recorded AI session IDs. The
// cockpit uses this to avoid suggesting a resume command for a session that
// is no longer present in the host's local session store.

import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

const DEFAULT_MAX_ENTRIES = 50_000;
const DEFAULT_TIMEOUT_MS = 750;

function normalizedTool(value) {
  const tool = String(value || '').toLowerCase();
  if (tool === 'codex') return 'codex';
  if (tool === 'claude' || tool === 'claude-code') return 'claude';
  if (tool === 'cursor') return 'cursor';
  return null;
}

// Where each host keeps its local session store. Exported because
// codex-session.mjs resolves the SAME two Codex paths to find the current
// session; a host that moves its store must move for both readers at once.
export function codexHome(env = process.env, userHome = null) {
  return env.CODEX_HOME || join(userHome || homedir(), '.codex');
}

export function codexRolloutStore(env = process.env) {
  return join(codexHome(env), 'sessions');
}

function storeFor(tool, env) {
  if (tool === 'codex') return { root: codexRolloutStore(env), label: 'Codex' };
  if (tool === 'claude') {
    const root = env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
    return { root: join(root, 'projects'), label: 'Claude Code' };
  }
  return null;
}

function sessionIdFromFilename(tool, filename) {
  if (!filename.endsWith('.jsonl')) return null;
  const stem = basename(filename, '.jsonl');
  if (tool === 'claude') return stem;
  if (tool === 'codex') {
    const uuid = stem.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
    return uuid?.[1] || (stem.startsWith('rollout-') ? stem.slice('rollout-'.length) : null);
  }
  return null;
}

function scanSessionStore(tool, store, { maxEntries, timeoutMs }) {
  if (!existsSync(store.root)) {
    return {
      complete: false,
      ids: new Set(),
      unavailableReason: `${store.label} session store is unavailable at ${store.root}`,
    };
  }
  const deadline = Date.now() + timeoutMs;
  const stack = [store.root];
  const ids = new Set();
  let visited = 0;
  let unreadable = false;
  const boundedResult = () => ({
    complete: false,
    ids,
    unavailableReason: `${store.label} session lookup exceeded its local scan bound`,
  });
  while (stack.length) {
    if (visited >= maxEntries || Date.now() > deadline) {
      return boundedResult();
    }
    const directory = stack.pop();
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      unreadable = true;
      continue;
    }
    for (const entry of entries) {
      visited++;
      if (entry.isDirectory()) stack.push(join(directory, entry.name));
      else if (entry.isFile()) {
        const id = sessionIdFromFilename(tool, entry.name);
        if (id) ids.add(id);
      }
      if (visited >= maxEntries || Date.now() > deadline) return boundedResult();
    }
  }
  if (unreadable) {
    return { complete: false, ids, unavailableReason: `${store.label} session store could not be read` };
  }
  return { complete: true, ids, unavailableReason: null };
}

export function createSessionEvidenceReader({
  env = process.env,
  maxEntries = DEFAULT_MAX_ENTRIES,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const indexes = new Map();
  return (location) => {
    const tool = normalizedTool(location?.tool);
    const sessionId = typeof location?.sessionId === 'string' && location.sessionId.trim()
      ? location.sessionId.trim()
      : null;
    if (!sessionId) {
      return { ok: true, available: null, status: 'missing', reason: 'No session ID was recorded.' };
    }
    if (!tool || tool === 'cursor') {
      return {
        ok: true,
        available: null,
        status: 'unverified',
        reason: tool === 'cursor'
          ? 'Cursor does not expose a portable local conversation index.'
          : 'This tool has no supported local session verifier.',
      };
    }
    if (!indexes.has(tool)) {
      const store = storeFor(tool, env);
      indexes.set(tool, scanSessionStore(tool, store, { maxEntries, timeoutMs }));
    }
    const index = indexes.get(tool);
    if (index.ids.has(sessionId)) {
      return { ok: true, available: true, status: 'available', reason: null };
    }
    if (!index.complete) {
      return { ok: false, available: null, status: 'unverified', reason: index.unavailableReason };
    }
    return {
      ok: true,
      available: false,
      status: 'unavailable',
      reason: index.unavailableReason || `Session ${sessionId} was not found in the local ${storeFor(tool, env).label} store.`,
    };
  };
}
