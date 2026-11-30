#!/usr/bin/env node
// DALE — PreToolUse / beforeShellExecution hook
// Denies destructive ClickUp and GitHub issue commands at the permission
// layer, so this isn't just a SKILL.md instruction the model could ignore.
//
// Claude Code/Codex and Cursor use different response schemas. The host adapter
// below emits exactly the fields accepted by the invoking host; Codex rejects
// unknown fields instead of ignoring a cross-host superset.
//
// HONEST LIMITATION (read before trusting this more than it deserves): this
// is a conservative lexer over the raw shell command, not a shell evaluator.
// It understands quoting, command separators, simple environment prefixes,
// `env`/`command` wrappers, and literal `sh -c` scripts. It does NOT resolve
// variable indirection, command substitution, aliases/functions, sourced
// files, or encode-then-decode tricks. No static filter can close that gap
// without executing shell semantics. Treat this as a safety net for accidents and
// good-faith mistakes, not a hard boundary against an adversarial prompt
// injection determined to evade it. `cup delete`/`list-delete`/etc. also
// require their own `--confirm` flag to skip an interactive prompt, which
// is a second (equally weak, equally bypassable) layer — not a substitute
// for review before any destructive or credential-touching action.

const DESTRUCTIVE_SUBCOMMANDS = new Set([
  'delete', 'list-delete', 'folder-delete', 'space-delete',
  'comment-delete', 'tag-delete', 'archive',
]);
const { preToolAllow, preToolDeny } = require('./host-output');
const { isSessionPaused, resolveCwd, resolveSessionId } = require('./state');
const { isDaleDisabled } = require('../scripts/project-config.js');
const {
  SHELL_EXECUTABLES, extractCommandSubstitutions, shellCScript, shellSegments, unwrapWrappers,
} = require('./shell-words');

const GH_VALUE_FLAGS = new Set([
  '--repo', '-R', '--hostname', '--body', '-b', '--body-file', '-F',
  '--title', '-t', '--assignee', '-a', '--label', '-l', '--milestone', '-m',
  '--project', '-p', '--jq', '-q', '--template',
]);

const CUP_VALUE_FLAGS = new Set([
  '--config', '--team', '--token', '--name', '-n', '--description', '-d',
  '--status', '-s', '--priority', '-p', '--due-date', '--start-date',
  '--time-estimate', '--assignee', '--parent', '--list', '--tag', '--comment',
  '--custom-field', '--format', '--output',
]);

function hasHelpFlag(args, valueFlags) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') return false;
    if (arg === '--help' || arg === '-h') return true;
    if (valueFlags.has(arg)) { i++; continue; }
  }
  return false;
}

function isDeniedWords(words, depth) {
  const { executable, args } = unwrapWrappers(words);
  if (executable === 'eval' && depth < 2 && args.length > 0) {
    const evalArgs = args[0] === '--' ? args.slice(1) : args;
    if (evalArgs.length > 0) return isDenied(evalArgs.join(' '), depth + 1);
  }
  if (SHELL_EXECUTABLES.has(executable) && depth < 2) {
    const script = shellCScript(args);
    if (script && isDenied(script, depth + 1)) return true;
  }
  if (executable === 'gh') {
    if (hasHelpFlag(args, GH_VALUE_FLAGS)) return false;
    const positionals = [];
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === '--') { positionals.push(...args.slice(i + 1)); break; }
      if (['--repo', '-R', '--hostname'].includes(arg)) { i++; continue; }
      if (arg.startsWith('-')) continue;
      positionals.push(arg);
    }
    if (positionals[0] === 'issue' && positionals[1] === 'delete') return true;
    return positionals[0] === 'issue' && positionals[1] === 'comment'
      && args.some((arg) => arg === '--delete-last' || arg.startsWith('--delete-last='));
  }
  if (executable !== 'cup') return false;
  // Never let the agent run any cup invocation that carries a live token —
  // that's a human-only, install-time action (see install.sh).
  if (args.some((arg) => arg === '--token' || arg.startsWith('--token='))) return true;
  if (hasHelpFlag(args, CUP_VALUE_FLAGS)) return false;
  let subcommand = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') { subcommand = args[i + 1] || null; break; }
    if (['--config', '--team'].includes(arg)) { i++; continue; }
    if (arg.startsWith('-')) continue;
    subcommand = arg;
    break;
  }
  if (DESTRUCTIVE_SUBCOMMANDS.has(subcommand)) return true;
  return subcommand === 'update' && args.some((arg) => arg === '--archive' || arg.startsWith('--archive='));
}

function isDeniedHeredoc({ body, quoted, lineSegments }, depth) {
  if (!body || depth >= 2) return false;
  const feedsShell = lineSegments.some((words) => {
    const { executable } = unwrapWrappers(words);
    return SHELL_EXECUTABLES.has(executable) || executable === 'eval';
  });
  if (feedsShell) return isDenied(body, depth + 1);
  if (!quoted) {
    for (const substitution of extractCommandSubstitutions(body)) {
      if (isDenied(substitution, depth + 1)) return true;
    }
  }
  return false;
}

function isDenied(command, depth = 0) {
  const segments = shellSegments(String(command || ''));
  if (segments.some((words) => isDeniedWords(words, depth))) return true;
  return (segments.heredocs || []).some((heredoc) => isDeniedHeredoc(heredoc, depth));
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
    // A session pause or repository-level `enabled: false` turns off every
    // DALE hook for this invocation. Cursor still needs a valid allow response
    // here because its failClosed hook configuration rejects an empty stdout.
    if (isSessionPaused(resolveSessionId(data)) || isDaleDisabled(resolveCwd(data))) {
      const response = preToolAllow();
      if (response) process.stdout.write(JSON.stringify(response));
      return;
    }
    // Claude Code / Codex: tool_name === "Bash". Cursor: tool_name === "Shell"
    // (generic preToolUse) or absent entirely (beforeShellExecution, command
    // is at the top level instead of nested under tool_input).
    const command = (data.tool_input && data.tool_input.command) || data.command || '';
    if (!command) {
      const response = preToolAllow();
      if (response) process.stdout.write(JSON.stringify(response));
      return;
    }

    if (isDenied(command)) {
      const reason = 'DALE: destructive task command is blocked. This includes ClickUp deletion/archive/token commands and GitHub issue/comment deletion. This is a policy, not something to work around — stop and ask the user.';
      process.stdout.write(JSON.stringify(preToolDeny(reason)));
      return;
    }
    // Cursor requires valid JSON for every successful permission hook result.
    // With failClosed enabled, a silent no-match response becomes a denied
    // command because Cursor treats it as invalid JSON. Other hosts accept the
    // silent no-op response, so emit an explicit allow only for Cursor.
    const response = preToolAllow();
    if (response) process.stdout.write(JSON.stringify(response));
  } catch {
    // Fail open while preserving Cursor's required valid JSON allow response.
    const response = preToolAllow();
    if (response) process.stdout.write(JSON.stringify(response));
  }
});
