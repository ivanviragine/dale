#!/usr/bin/env node
// DALE — UserPromptSubmit hook
// Detects natural-language "pause"/"resume" requests and toggles this
// session's paused state directly — no model/Bash-command involvement, same
// pattern as this environment's existing caveman-mode-tracker.js. Doing this
// in the hook (not via the agent running some command) is what makes it
// reliable: the agent has no clean way to introspect its own session_id, but
// every hook invocation already receives it in stdin.
//
// A pause disables all DALE hooks for the session, including the destructive
// command filter. This hook remains active while paused solely so `resume
// dale` can clear that state.
//
// Claude Code, Codex, and Cursor all document the prompt field as `prompt`,
// and that is the only field read (B-R67 removed the historical/alternate
// fallbacks). An absent field simply never fires (fails toward "no pause
// detected").

const {
  currentBranch, isSessionPaused, resolveCwd, resolveSessionId, resolveToolArg, setSessionPaused,
} = require('./state');
const { isDaleDisabled, repoRoot } = require('../scripts/project-config.js');
const path = require('node:path');
const { ensureSessionCommitBaseline, reconcileSessionCommits } = require('./reconcile-commits');
const {
  PAUSE_RECONCILE_BUDGET_MS, PAUSE_TRANSITION_LOCK_TIMEOUT_MS,
} = require('../scripts/hook-limits.js');
const { promptContext } = require('./host-output');
const {
  activeFindings, formatFinding, snoozeActiveFindings, snoozeBranch, ignoreActiveFindings,
  parseSnoozeDuration, formatDuration,
} = require('./nudges');

// This hook changes session state, so require the whole prompt to look like a
// command rather than matching an arbitrary mention. That keeps quoted
// examples, questions, and negations such as "do not pause dale" inert.
// A small set of polite command prefixes/suffixes preserves the natural forms
// documented by the skill without turning this into sentiment analysis.
const COMMAND_PREFIX = String.raw`(?:please\s+)?(?:(?:can|could|would)\s+you\s+|i\s+(?:want|need)\s+you\s+to\s+|let(?:'s|\s+us)\s+)?`;
const TARGET = String.raw`dale`;
const COMMAND_SUFFIX = String.raw`(?:\s+(?:for\s+now|for\s+this\s+session|in\s+this\s+session))?[.!?]*`;
const PAUSE_RE = new RegExp(String.raw`^${COMMAND_PREFIX}(?:pause|disable|turn\s+off|stop(?:\s+tracking)?)\s+${TARGET}${COMMAND_SUFFIX}$`, 'i');
const RESUME_RE = new RegExp(String.raw`^${COMMAND_PREFIX}(?:resume|re-?enable|turn\s+on|start(?:\s+tracking)?)\s+${TARGET}${COMMAND_SUFFIX}$`, 'i');
const EXPLAIN_RE = new RegExp(String.raw`^${COMMAND_PREFIX}(?:explain\s+${TARGET}|why\s+am\s+i\s+being\s+nudged)${COMMAND_SUFFIX}$`, 'i');
const SNOOZE_RE = new RegExp(String.raw`^${COMMAND_PREFIX}snooze\s+(?:(this\s+branch)|this(?:\s+finding)?|finding\s+(nudge-[a-f0-9]{20}))\s+for\s+(.+?)[.!?]*$`, 'i');
const IGNORE_RE = new RegExp(String.raw`^${COMMAND_PREFIX}ignore\s+(?:this(?:\s+finding)?|finding\s+(nudge-[a-f0-9]{20}))(?:\s+once)?[.!?]*$`, 'i');
const DISABLE_REPO_NUDGES_RE = new RegExp(String.raw`^${COMMAND_PREFIX}(?:disable|turn\s+off)\s+(?:dale\s+)?nudges\s+for\s+(?:(?:this\s+(?:repository|repo))|(?:(?:the\s+)?(?:repository|repo)\s+(?:in|for)\s+finding\s+(nudge-[a-f0-9]{20})))[.!?]*$`, 'i');
const WAIT_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function waitUntil(timestamp, deadline) {
  while (Number.isFinite(timestamp) && Date.now() < timestamp && Date.now() < deadline) {
    Atomics.wait(WAIT_ARRAY, 0, 0, Math.min(timestamp - Date.now(), deadline - Date.now()));
  }
}

function extractPrompt(data) {
  return typeof data.prompt === 'string' ? data.prompt : '';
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
    const hookDeadline = Date.now() + 4_500;
    const data = JSON.parse(input);
    const prompt = extractPrompt(data).trim();
    if (!prompt) return;

    const sessionId = resolveSessionId(data);
    const snoozeMatch = prompt.match(SNOOZE_RE);
    if (!sessionId && !snoozeMatch?.[1]) return;
    const cwd = resolveCwd(data);
    if (isDaleDisabled(cwd)) return; // repository opted out of every DALE hook

    let message = null;
    const ignoreMatch = prompt.match(IGNORE_RE);
    const disableMatch = prompt.match(DISABLE_REPO_NUDGES_RE);
    if (EXPLAIN_RE.test(prompt)) {
      const findings = activeFindings(sessionId);
      message = findings.length > 0
        ? `DALE: the latest active finding${findings.length > 1 ? 's are' : ' is'}:\n${findings.map((finding) => {
          const evidence = finding.reasons.map((reason) => `  [${reason.code}] Evidence: ${JSON.stringify(reason.evidence)}`).join('\n');
          return `${formatFinding(finding)}\n${evidence}`;
        }).join('\n')}`
        : 'DALE: there is no current explainable finding for this session. It may have expired, been reconciled, or come from malformed/stale state that was ignored safely.';
    } else if (snoozeMatch) {
      const [, branchWide, findingId = null, duration] = snoozeMatch;
      const durationMs = parseSnoozeDuration(duration);
      if (!durationMs) {
        message = 'DALE: snooze duration must be between 1 minute and 7 days, for example "30 minutes", "2 hours", or "1 day". No nudge state changed.';
      } else if (branchWide) {
        const repository = repoRoot(cwd);
        const branch = repository ? currentBranch(repository) : null;
        if (!branch) {
          message = 'DALE: check out a named Git branch to snooze its nudges.';
        } else {
          const result = snoozeBranch(repository, branch, durationMs);
          message = result
            ? `DALE: snoozed all nudges on branch ${JSON.stringify(branch)} across sessions for ${formatDuration(durationMs)}. The snooze expires at ${new Date(result.expiresAt).toISOString()}.`
            : 'DALE: could not save the branch snooze.';
        }
      } else {
        const result = snoozeActiveFindings(sessionId, durationMs, Date.now(), findingId);
        if (result.ambiguous) {
          const findings = activeFindings(sessionId);
          const available = findings.map((finding) => `${finding.id} (${finding.scope.repository})`).join(', ');
          const example = findings[0]
            ? ` Repeat the exact finding-scoped action, for example \`snooze finding ${findings[0].id} for ${formatDuration(durationMs)}\`.`
            : '';
          message = `DALE: multiple active findings exist, so no finding was snoozed.${example} Active findings: ${available}.`;
        } else {
          message = result.ok
            ? `DALE: snoozed ${result.findings.length} finding for ${formatDuration(durationMs)}, scoped to this session, repository, branch, and reason code. It expires automatically at ${new Date(result.expiresAt).toISOString()}.`
            : `DALE: no active${findingId ? ` ${findingId}` : ''} finding was available to snooze. No nudge state changed.`;
        }
      }
    } else if (ignoreMatch) {
      const findingId = ignoreMatch[1] || null;
      const result = ignoreActiveFindings(sessionId, Date.now(), findingId);
      if (result.ambiguous) {
        const findings = activeFindings(sessionId);
        const available = findings.map((finding) => `${finding.id} (${finding.scope.repository})`).join(', ');
        const example = findings[0] ? ` Repeat the exact finding-scoped action, for example \`ignore finding ${findings[0].id} once\`.` : '';
        message = `DALE: multiple active findings exist, so no finding was ignored.${example} Active findings: ${available}.`;
      } else {
        message = result.ok
          ? 'DALE: ignored 1 selected finding occurrence. New evidence or a new baseline creates a new occurrence and can nudge again.'
          : `DALE: no active${findingId ? ` ${findingId}` : ''} finding was available to ignore. No nudge state changed.`;
      }
    } else if (disableMatch) {
      const findingId = disableMatch[1] || null;
      const findings = activeFindings(sessionId);
      const selected = findingId
        ? findings.find((finding) => finding.id === findingId)
        : (findings.length === 1 ? findings[0] : null);
      if (!selected) {
        const available = findings.map((finding) => `${finding.id} (${finding.scope.repository})`).join(', ');
        message = findings.length > 1 && !findingId
          ? `DALE: multiple active findings exist, so no repository was selected and no config change was proposed.${findings[0] ? ` Repeat the exact finding-scoped action, for example \`disable nudges for repository in finding ${findings[0].id}\`.` : ''} Active findings: ${available}.`
          : `DALE: no active${findingId ? ` ${findingId}` : ''} finding was available to select a repository. No config change was proposed.`;
      } else {
        const configPath = path.join(selected.scope.repository, '.dale.json');
        message = `DALE: repository nudge disable is a configuration mutation and has not been applied yet. Selected finding: ${selected.id}. Proposed complete payload: ${JSON.stringify({ operation: 'merge-repository-config', path: configPath, changes: { nudgesEnabled: false } })}. Show this payload to the user and require explicit approval immediately before editing it.`;
      }
    } else if (PAUSE_RE.test(prompt) && !RESUME_RE.test(prompt)) {
      // Import eligible work in the command's current checkout before the
      // pause boundary is published. Secondary checkouts apply the retained
      // epoch lazily on a later Stop; pause itself never enumerates them.
      const transitionStartedAt = Date.now();
      reconcileSessionCommits(resolveCwd(data), sessionId, resolveToolArg(process.argv.slice(2)), transitionStartedAt, {
        context: { deadline: Math.min(hookDeadline, transitionStartedAt + PAUSE_RECONCILE_BUDGET_MS) },
      });
      const transition = setSessionPaused(sessionId, true, {
        now: Date.now(), lockTimeoutMs: PAUSE_TRANSITION_LOCK_TIMEOUT_MS,
      });
      if (transition.ok) {
        message = 'DALE: paused for this session — DALE hooks are bypassed until you say "resume dale" (or start a new session).';
      }
    } else if (RESUME_RE.test(prompt)) {
      const transition = setSessionPaused(sessionId, false, {
        now: Date.now(), lockTimeoutMs: PAUSE_TRANSITION_LOCK_TIMEOUT_MS,
      });
      if (transition.ok) {
        // Git timestamps resolve only to seconds. Do not let the user create a
        // commit after the success response in the conservatively excluded
        // resume-boundary second.
        waitUntil(transition.eligibleFromSecond === null
          ? null
          : transition.eligibleFromSecond * 1_000, hookDeadline - 100);
        message = 'DALE: resumed for this session.';
      }
    }
    if (!message) {
      // Non-reset, so this call reconciles the departed branch when the prompt
      // arrives after a mid-turn switch. Pass the manifest's tool label (B-99)
      // so the recovered commits are attributed, not filed as 'unknown'.
      if (!isSessionPaused(sessionId)) {
        ensureSessionCommitBaseline(resolveCwd(data), sessionId, Date.now(), {
          tool: resolveToolArg(process.argv.slice(2)),
          context: { deadline: hookDeadline },
        });
      }
      return;
    }

    process.stdout.write(JSON.stringify(promptContext(message)));
  } catch {
    // fail silent
  }
});
