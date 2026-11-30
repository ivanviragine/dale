#!/usr/bin/env node
// DALE — primary-checkout write guard
// PreToolUse on Claude Code, Codex, and current Cursor releases.
//
// Enforces "the primary checkout is worktree-only for code": in the PRIMARY
// working tree — not a linked .worktrees/ checkout — an edit to a configured
// blocked extension (default: none in code; the user's global config sets
// [".py"]) is DENIED, and an edit to any other file gets a debounced reminder.
// Linked worktrees are never touched. Work belongs in a worktree (start-task);
// this stops it landing on the primary checkout by accident — the exact class
// of problem behind the stale-main-cache and wrong-cwd incidents.
//
// This is a WORKFLOW guard, not a safety boundary. Like every DALE hook, it
// respects the session pause and enabled:false — "pause dale" is a legitimate
// this-session escape hatch, and a repo can opt out entirely. Fail-open on
// any error: a guard bug must never wedge editing.
//
// Current Claude Code, Codex, and Cursor releases all provide a real pre-tool
// gate. The legacy Cursor `--post` warn-only path was removed (B-R67): no
// installed legacy hook commands exist to stay compatible with, and the
// packaged manifests wire only pre-tool events.

const { createExclusionPolicy } = require('../scripts/exclusions.js');
const path = require('node:path');
const { realpathSync } = require('node:fs');
const {
  resolveCwd, resolveSessionId, collectTouchedFiles, isSessionPaused,
  nearestExistingDirectory, primaryWriteShouldWarn, currentBranch, readState,
} = require('./state');
const { repoRoot, loadProjectConfigAtRoot } = require('../scripts/project-config.js');
const { tryProbeGit } = require('../scripts/git-probe.js');
const { preToolAllow, preToolDeny, preToolWarn } = require('./host-output');
const { normalizePrimaryCheckoutGuard } = require('../scripts/config-validation');

// Primary checkout iff the resolved git dir equals the common git dir. A
// linked worktree's git dir is <main>/.git/worktrees/<name>, distinct from the
// common <main>/.git; the primary checkout's are one and the same. Fail-open
// (return false → not guarded) on any git error or non-repo path.
function isPrimaryCheckout(dir) {
  const gd = tryProbeGit(['rev-parse', '--absolute-git-dir'], { cwd: dir });
  // Keep the guard compatible with Git before 2.31, which has no
  // --path-format. git-common-dir may be relative to the subprocess cwd.
  const common = tryProbeGit(['rev-parse', '--git-common-dir'], { cwd: dir });
  if (!gd || !common) return false;
  try {
    return realpathSync(path.resolve(gd)) === realpathSync(path.resolve(dir, common));
  } catch {
    return false;
  }
}

function emitDeny(reason) {
  process.stdout.write(JSON.stringify(preToolDeny(reason)));
}

function emitWarn(message) {
  process.stdout.write(JSON.stringify(preToolWarn(message)));
}

function emitAllow() {
  const response = preToolAllow();
  if (response) process.stdout.write(JSON.stringify(response));
}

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
    const data = JSON.parse(input);
    const sessionId = resolveSessionId(data);
    if (isSessionPaused(sessionId)) return emitAllow(); // paused = get out of my way this session
    const sessionCwd = resolveCwd(data);

    const files = collectTouchedFiles(data);
    if (files.length === 0) return emitAllow();

    const groups = new Map(); // repository -> { cfg, blocked, warnable }
    const repositoryContext = new Map();

    for (const f of files) {
      const abs = path.isAbsolute(f) ? f : path.resolve(sessionCwd, f);
      const lookupDir = nearestExistingDirectory(path.dirname(abs));
      if (!lookupDir) continue;
      const guardedRepo = repoRoot(lookupDir);
      if (!guardedRepo) continue;
      if (!repositoryContext.has(guardedRepo)) {
        const projCfg = loadProjectConfigAtRoot(guardedRepo);
        const g = normalizePrimaryCheckoutGuard(projCfg);
        const branch = currentBranch(guardedRepo);
        const policy = createExclusionPolicy(projCfg, { root: guardedRepo });
        repositoryContext.set(guardedRepo, {
          cfg: g, policy,
          eligible: projCfg.enabled !== false && !policy.record({ repo: guardedRepo, branch, taskRef: readState(guardedRepo).data.taskRefByBranch?.[branch] }) && !g.disabled && isPrimaryCheckout(guardedRepo),
        });
      }
      const context = repositoryContext.get(guardedRepo);
      if (!context.eligible || context.policy.folder(abs)) continue;
      // Default block-list is empty (warn-only); user/global configuration can
      // opt into specific extensions. Doctor reports malformed values while
      // this hook keeps its availability-preserving fallback behavior.
      if (!groups.has(guardedRepo)) groups.set(guardedRepo, { cfg: context.cfg, blocked: [], warnable: [] });
      const group = groups.get(guardedRepo);
      const base = path.basename(abs);
      const baseLower = base.toLowerCase();
      const matchedExt = context.cfg.block
        .filter((ext) => baseLower.length > ext.length && baseLower.endsWith(ext))
        .sort((left, right) => right.length - left.length)[0];
      if (matchedExt) group.blocked.push({ base, ext: matchedExt });
      else if (context.cfg.warnOthers) group.warnable.push(abs);
    }

    const blocked = [...groups.values()].flatMap((group) => group.blocked);

    // Every current host adapter is a real pre-tool gate, so a blocked
    // extension always hard-denies.
    if (blocked.length > 0) {
      const names = [...new Set(blocked.map((b) => b.base))].join(', ');
      const exts = [...new Set(blocked.map((b) => b.ext))].join(', ');
      const reason = `DALE: direct writes to ${exts} files in the primary checkout are off — this repo is worktree-only for these. Blocked: ${names}. Set up a worktree first (run start-task, or \`git worktree add\`) and make the change there. To allow this repo, set \`primaryCheckoutGuard.disabled: true\` in its .dale.json; to allow just this session, "pause dale".`;
      emitDeny(reason);
      return;
    }

    const now = Date.now();
    const bits = [];
    for (const [guardedRepo, { cfg, warnable }] of groups) {
      if (warnable.length === 0) continue;
      const should = primaryWriteShouldWarn(sessionId, guardedRepo, {
        reeditCount: cfg.reeditCount,
        rewarnMs: cfg.rewarnMinutes * 60000,
        now,
      });
      if (!should) continue;
      const what = warnable.length === 1 ? path.basename(warnable[0]) : `${warnable.length} files`;
      const repoPrefix = groups.size > 1 ? `${guardedRepo}: ` : '';
      bits.push(`${repoPrefix}editing ${what} directly in the primary checkout — consider a worktree (start-task) so the work is isolated.`);
    }
    if (bits.length === 0) return emitAllow();
    emitWarn(`DALE: ${bits.join(' ')}`);
  } catch {
    // Fail open while preserving Cursor's required valid JSON allow response.
    emitAllow();
  }
});
