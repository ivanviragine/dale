'use strict';

// Hook response schemas are host-specific. In particular, Codex rejects
// unknown JSON fields, while Cursor's permission hooks use a different wire
// shape. The host is always declared explicitly: every packaged manifest
// bakes --host=<claude|codex|cursor> into its command string
// (hooks/claude.json, hooks/hooks.json, hooks/cursor.json). Stdin-shape
// inference was removed (B-R67) once the Cursor IDE packaged-hook smoke
// test (2026-08-21) proved those manifests are the only live wiring; a
// missing or unrecognized --host falls back to the claude shape — the
// historical default and the least strict schema. The fallback is not
// uniformly benign: on Cursor's failClosed shell gate the silent claude
// no-op reads as a hook failure, so a Cursor manifest that loses --host
// fails closed (commands denied) — loud rather than silently permissive,
// and the packaging tests pin every manifest command string.
//
// hooks/hooks.json is the odd one out: Codex rejects a manifest `hooks`
// field, so it sits at the path every host scans by convention and is
// therefore ALSO loaded by Claude Code. Each of its commands carries a
// `[ -n "${PLUGIN_ROOT}" ] || exit 0;` guard so it stays inert off Codex —
// see "Installation and packaging" in docs/ARCHITECTURE.md. The other two
// descriptors must never copy that guard.
function resolveHost() {
  const arg = process.argv.slice(2).find((item) => item.startsWith('--host='));
  const configured = arg ? arg.slice('--host='.length) : null;
  return ['codex', 'claude', 'cursor'].includes(configured) ? configured : 'claude';
}

function preToolDeny(reason) {
  if (resolveHost() === 'cursor') {
    return { permission: 'deny', user_message: reason, agent_message: reason };
  }
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
}

// Cursor treats an empty stdout response from a successful gating hook as
// invalid JSON. That matters when failClosed is enabled: an allowed command
// would otherwise be blocked as a hook failure. Claude Code and Codex accept a
// silent no-op hook response, so preserve that behavior for those hosts.
function preToolAllow() {
  return resolveHost() === 'cursor' ? { permission: 'allow' } : null;
}

function preToolWarn(message) {
  if (resolveHost() === 'cursor') {
    return { permission: 'allow', user_message: message, agent_message: message };
  }
  // Codex supports systemMessage on PreToolUse, but explicitly rejects the
  // otherwise-common continue/stopReason fields for that event.
  return { systemMessage: message };
}

// UNVERIFIED FOR CODEX — do not "fix" this from the docs (#82 item 10).
// The non-Cursor branch emits Claude's UserPromptSubmit shape for BOTH claude
// and codex. This file documents, from live evidence, that Codex rejects
// unknown fields on PreToolUse and Stop; whether its UserPromptSubmit accepts
// `hookSpecificOutput.additionalContext` has NO in-repo evidence either way.
// As of 2026-08-23 nobody has run the check against a live Codex session, so
// the shape is left exactly as it is: changing it blind could turn a working
// context injection into a rejected response, and "it looks inconsistent" is
// not evidence. Confirm live first, then record the result here — the same
// gate #61's codex-session rollout-fallback item is waiting on for
// CODEX_THREAD_ID.
function promptContext(message) {
  if (resolveHost() === 'cursor') {
    // beforeSubmitPrompt supports only continue + user_message. Cursor shows
    // user_message when a prompt is blocked and currently has no per-prompt
    // agent-context injection field, so this is a valid best-effort
    // acknowledgement while the state toggle itself remains authoritative.
    return { continue: true, user_message: message };
  }
  return {
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: message,
    },
  };
}

// Mid-turn context after a tool call. Only Claude Code's PostToolUse shape is
// documented AND exercised here: hookSpecificOutput.additionalContext reaches
// the model with the tool result. Codex's PostToolUse response shape has no
// in-repo live evidence (see the promptContext note above — Codex rejects
// unknown fields on the events that do), and Cursor's afterShellExecution /
// afterMCPExecution are observational with no agent-context field. Both get
// null — print nothing — and the Stop hook, whose shapes are verified on all
// three hosts, carries the same finding instead.
function postToolContext(message) {
  if (resolveHost() !== 'claude') return null;
  return {
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      additionalContext: message,
    },
  };
}

module.exports = { resolveHost, preToolAllow, preToolDeny, preToolWarn, promptContext, postToolContext };
