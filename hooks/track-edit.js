#!/usr/bin/env node
// DALE — PostToolUse hook (matcher: Edit|Write|MultiEdit|apply_patch)
// Appends touched files to a per-repo JSON-lines log, so check-progress.js can decide
// when to nudge without re-deriving it from git every turn. Uses an
// append log (see state.js) rather than a read-modify-write JSON blob:
// Claude Code can fire several Edit/Write calls in one turn, each spawning a
// concurrent instance of this script, and a read-modify-write loses entries
// under that race. State resets and appends share one repository lock.
//
// Each touched file is attributed to ITS OWN containing repo (resolved from
// the file's own directory), not the session's cwd. A single Claude Code
// session's cwd is pinned to whatever project it started in — if you edit
// files in a different repo during that session (e.g. building a tool in
// repo B while the session root is repo A), attributing everything to the
// session's cwd would silently misfile repo B's edits as repo A's drift.
//
// Also dual-writes to a global, cross-repo, cross-tool activity log (see
// scripts/activity-store.js's appendGlobalFileEdits) — this is what the "standup" skill
// command reads to discover work across every repo and every tool, not just
// whichever repo/tool you're currently sitting in. The `--tool=<name>` CLI
// arg is baked into each harness's hook command string at install time (see
// the plugin hook manifests), so this never has to guess which tool invoked it.
// Each entry is also tagged with the resolved session ID, so check-progress.js
// can nudge about drift in every repo touched THIS session, not just the
// session's current cwd repo (see readSessionRepos in scripts/activity-store.js).
//
// Touched-path extraction across the three hosts' payload shapes (including
// Codex apply_patch headers) is shared with guard-primary-writes.js — see
// collectTouchedFiles in state.js.
//
// Cursor's stop/afterFileEdit hooks don't document a cwd field (only
// beforeShellExecution does) — Cursor gives workspace_roots instead, so
// that's checked before falling back to this process's own cwd.
//
// Respects a session-level pause (see detect-pause-command.js) — if the user
// asked to pause dale for this session, this hook no-ops.

const { createExclusionPolicy } = require('../scripts/exclusions.js');
const path = require('node:path');
const {
  nearestExistingDirectory, currentBranch, currentHead, resolveCwd, resolveSessionId,
  resolveToolArg, collectTouchedFiles, isSessionPaused, appendDirtyFiles,
  readState,
} = require('./state');
const { appendGlobalFileEdits } = require('../scripts/activity-store.js');
const { repoRoot, loadProjectConfigAtRoot } = require('../scripts/project-config.js');
const { tryCanonicalTaskRef } = require('../scripts/task-refs.js');
const { ensureSessionCommitBaseline } = require('./reconcile-commits');

// The host kills this hook at five seconds (the track-edit timeout in all
// three manifests). One invocation can queue behind the activity ledger twice
// — once for the file edits, once more if a mid-turn branch switch makes the
// commit baseline reconcile the departed branch — and still owes time to its
// Git probes and the repo-state lock. The ledger's own four-second default was
// sized for a call that owns the whole budget, so cap this one below it. A
// bounded wait costs no evidence: the append persists a pending file instead,
// which readers include immediately.
const FILE_EDIT_LOCK_TIMEOUT_MS = 2_000;

let input = '';
// Decode as UTF-8 across chunk boundaries. Concatenating raw Buffers
// stringifies each chunk independently, so a multi-byte codepoint split
// across a pipe boundary (routine for a tool_input larger than ~64KiB)
// becomes U+FFFD. The JSON structure is ASCII, so the parse still
// succeeds and the corruption lands silently inside the values.
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  try {
    const hookDeadline = Date.now() + 4_500;
    const data = JSON.parse(input);
    const sessionId = resolveSessionId(data);
    if (isSessionPaused(sessionId)) return;
    const sessionCwd = resolveCwd(data);
    const tool = resolveToolArg(process.argv.slice(2));
    const ts = Date.now();

    const touched = collectTouchedFiles(data);
    if (touched.length === 0) return;

    const repositories = new Map();
    for (const f of touched) {
      const absPath = path.isAbsolute(f) ? f : path.resolve(sessionCwd, f);
      const fileDir = path.dirname(absPath);
      const lookupDir = nearestExistingDirectory(fileDir);
      if (!lookupDir) continue;
      const repo = repoRoot(lookupDir);
      if (!repo) continue; // not inside a git repo — nothing to log globally either
      if (!repositories.has(repo)) repositories.set(repo, []);
      repositories.get(repo).push(absPath);
    }

    // A MultiEdit commonly affects several paths in one checkout. Resolve
    // its configuration, branch, state, and commit baseline once per
    // repository, then append all dirty rows under one lock. This keeps the
    // per-file evidence intact without multiplying Git subprocesses.
    for (const [repo, files] of repositories) {
      const config = loadProjectConfigAtRoot(repo);
      const exclusions = createExclusionPolicy(config, { root: repo });
      if (config.enabled === false || exclusions.record({ repo })) continue;
      const branch = currentBranch(repo);
      const state = readState(repo).data;
      const taskRef = branch ? tryCanonicalTaskRef(state.taskRefByBranch?.[branch]) : null;
      if (exclusions.record({ repo, branch, taskRef })) continue;
      const includedFiles = files.filter((file) => !exclusions.folder(file));
      if (!includedFiles.length) continue;
      // A detached edit remains honest global activity (branch: null), but it
      // cannot become permanent drift evidence: no named branch may consume
      // or inherit it later.
      if (branch) appendDirtyFiles(repo, includedFiles, branch);
      // sessionId (null if unresolved) is what lets check-progress.js find
      // every repo touched in THIS session, not just whichever one the
      // session's cwd currently resolves to — see readSessionRepos in
      // scripts/activity-store.js.
      // Batch the same-shard file edits: one contended activity lock should
      // leave every path as pending evidence, not consume the hook timeout
      // once per file. The wait is bounded below the ledger's own default,
      // because this invocation also has to fund the reconcile underneath it
      // inside a single five-second host deadline.
      const activities = appendGlobalFileEdits(includedFiles.map((absPath) => ({
          kind: 'file-edit',
          ts,
          source: 'hook',
          tool,
          sessionId,
          repo,
          branch,
          worktree: repo,
          taskRef,
          evidence: { path: absPath },
      })), { lockTimeoutMs: FILE_EDIT_LOCK_TIMEOUT_MS });
      if (activities.some((activity) => !activity)) {
        process.stderr.write('DALE: could not persist file-edit activity evidence.\n');
      }

      // Deliberately LAST. When an edit lands after a mid-turn branch switch
      // this call reconciles the departed branch — Git plus a ledger write,
      // the only work here that can take real time. Running it first meant a
      // slow or contended reconcile could spend the host's five-second budget
      // and get this hook killed before the edit that TRIGGERED it was ever
      // recorded, trading a rare commit-attribution repair for routine loss of
      // the evidence this hook exists to capture. The order is otherwise free:
      // the baseline tracks commits, the appends above track files, and both
      // are stamped with the same `ts`.
      //
      // `tool` matters here: the recovered commits must carry real attribution
      // rather than 'unknown'.
      ensureSessionCommitBaseline(repo, sessionId, ts, {
        tool,
        context: { root: repo, config, branch, head: currentHead(repo), state, deadline: hookDeadline },
      });
    }
  } catch {
    // fail silent — never block or surface errors from a tracking hook
  }
});
