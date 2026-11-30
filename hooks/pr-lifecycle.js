'use strict';

// Pull-request lifecycle detection for the PostToolUse hook (track-lifecycle).
//
// The Stop hook can never see a PR open, become ready, or merge: it never
// calls a provider, so the forward transition "a PR opened, so the task should
// move to review" was only ever caught by a rare periodic reconcile nudge. But
// the agent usually performs that transition ITSELF, through a tool call DALE
// already watches — `gh pr create`, `gh pr ready`, `gh pr merge`, or the GitHub
// MCP server's pull-request tools. This module turns one host payload into the
// lifecycle events that tool call performed, offline and without I/O.
//
// Precision rules, each of which a reviewer should expect to see pinned:
//  - Only a recognized, executed invocation counts. Shell text is read through
//    the shared lexer (shell-words.js), so a PR body or heredoc that MENTIONS
//    `gh pr merge` never reads as a merge, an invocation that may not have run
//    (after `||`, inside a conditional or loop body, or `&&`-guarded with a
//    later `;` command deciding the call's status) is declined, and `--help`,
//    `--web`, `--dry-run` never record anything.
//  - A merge that only QUEUES (`--auto`, `--disable-auto`, a merge-queue
//    reply) is not a merge: the task must not be proposed done for it.
//  - A response that reports failure (an exit code, an interruption, an MCP
//    error result, or gh's own failure text) records nothing.
//  - `gh pr create` prints the new PR's URL on stdout; when the host gave us
//    output and it carries no PR URL, the create did not happen.
//  - Every observation carries the `directory` the command ran in: the
//    session cwd (or the tool's own working-directory field), moved by a
//    leading literal `cd`. When the lexer cannot establish it — a `cd` inside
//    a subshell or later in the script, `cd $DIR`, `cd -` — it is null and
//    the hook declines the event: gh's selector-free form means "the PR of
//    the CURRENT branch", so the wrong directory means the wrong task.
// What is deliberately NOT inferred: a status. An observation is a cue that
// the task's workflow state may be behind; `activity reconcile` verifies the
// PR remotely before any status is proposed, and every mutation stays
// approval-gated.

const os = require('node:os');
const path = require('node:path');
const { shellInvocations } = require('./shell-words');

const LIFECYCLE_EVENTS = Object.freeze(['pr-opened', 'pr-opened-draft', 'pr-ready', 'pr-draft', 'pr-merged']);

const MAX_RESPONSE_TEXT = 64 * 1024;
const MAX_RESPONSE_DEPTH = 6;

// gh pr subcommand option tables. `value` options consume an operand (in the
// `--flag value`, `--flag=value`, `-Fvalue`, and trailing-cluster `-dF value`
// forms pflag accepts); `aliases` maps the short spellings this module reads.
const GH_PR_SPECS = Object.freeze({
  create: {
    value: new Set([
      '--title', '-t', '--body', '-b', '--body-file', '-F', '--base', '-B', '--head', '-H',
      '--repo', '-R', '--assignee', '-a', '--label', '-l', '--milestone', '-m', '--project', '-p',
      '--reviewer', '-r', '--template', '-T', '--recover',
    ]),
    aliases: { '-d': '--draft', '-H': '--head', '-R': '--repo', '-w': '--web', '-h': '--help' },
  },
  ready: {
    value: new Set(['--repo', '-R']),
    aliases: { '-R': '--repo', '-h': '--help' },
  },
  merge: {
    value: new Set([
      '--body', '-b', '--body-file', '-F', '--subject', '-t', '--match-head-commit',
      '--author-email', '-A', '--repo', '-R',
    ]),
    aliases: { '-d': '--delete-branch', '-R': '--repo', '-h': '--help' },
  },
});
const GH_PR_SUBCOMMANDS = Object.freeze({ create: 'create', new: 'create', ready: 'ready', merge: 'merge' });

const PR_URL_PATTERN = /https?:\/\/[A-Za-z0-9.-]+\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?![\d])/g;

// gh's own failure wording for the three subcommands. Deliberately narrow:
// generic words such as "error" appear in unrelated output of a chained
// command, and a missed transition is the failure this hook exists to end.
const GH_FAILURE_TEXT = /no pull requests found|could not resolve to a pullrequest|is not mergeable|pull request create failed|graphql: |http 4\d\d:|merge commit cannot be cleanly created/i;
// A reply that a merge was only scheduled, not performed.
const MERGE_DEFERRED_TEXT = /will be (?:automatically merged|added to the merge queue)|merge queue|auto-?merge (?:is )?enabled/i;

function boolValue(raw) {
  if (raw === true) return true;
  return !['false', '0', 'f', 'no'].includes(String(raw).trim().toLowerCase());
}

// pflag-style parse: long options with `=`, clustered short options, `--`.
function parseOptions(args, spec) {
  const flags = new Map();
  const positionals = [];
  const set = (name, value) => flags.set(spec.aliases[name] || name, value);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') { positionals.push(...args.slice(i + 1)); break; }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq === -1 ? arg : arg.slice(0, eq);
      if (eq !== -1) set(name, arg.slice(eq + 1));
      else if (spec.value.has(name)) { set(name, args[i + 1] ?? ''); i++; }
      else set(name, true);
      continue;
    }
    if (arg.length > 1 && arg.startsWith('-')) {
      for (let j = 1; j < arg.length; j++) {
        const name = `-${arg[j]}`;
        if (spec.value.has(name)) {
          const attached = arg.slice(j + 1);
          if (attached) set(name, attached);
          else { set(name, args[i + 1] ?? ''); i++; }
          break;
        }
        set(name, true);
      }
      continue;
    }
    positionals.push(arg);
  }
  return { flags, positionals };
}

function flagOn(flags, name) {
  return flags.has(name) && boolValue(flags.get(name));
}

// `--repo` accepts OWNER/REPO, HOST/OWNER/REPO, or a URL.
function normalizeRepository(value) {
  const text = String(value || '').trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  if (!text) return null;
  const fromUrl = text.match(/^https?:\/\/[^/]+\/([^/\s]+)\/([^/\s]+)$/i);
  const segments = text.split('/');
  // OWNER/REPO, or HOST/OWNER/REPO with the host dropped; nothing longer.
  const parts = fromUrl ? [fromUrl[1], fromUrl[2]] : (segments.length === 3 ? segments.slice(1) : segments);
  if (parts.length !== 2 || !parts.every((part) => /^[A-Za-z0-9_.-]+$/.test(part))) return null;
  return `${parts[0]}/${parts[1]}`.toLowerCase();
}

// A git branch operand as gh accepts it (`owner:branch` names a fork head).
function normalizeBranch(value) {
  const text = String(value || '').trim();
  const branch = text.includes(':') ? text.slice(text.lastIndexOf(':') + 1) : text;
  if (!branch || branch.length > 1000 || /[\s\0~^:?*[\\]|\.\.|@\{/.test(branch) || branch.startsWith('-')) return null;
  return branch;
}

// gh pr ready/merge accept a number, `#number`, a URL, or a head branch.
function parseSelector(value) {
  if (value == null) return {};
  const text = String(value).trim();
  const number = text.match(/^#?(\d+)$/);
  if (number) return { number: Number(number[1]) };
  const url = [...text.matchAll(PR_URL_PATTERN)][0];
  if (url && url.index === 0) {
    return { repository: `${url[1]}/${url[2]}`.toLowerCase(), number: Number(url[3]) };
  }
  const branch = normalizeBranch(text);
  return branch ? { branch } : { unparsed: true };
}

function pullRequestUrls(text) {
  return [...String(text || '').matchAll(PR_URL_PATTERN)].map((match) => ({
    repository: `${match[1]}/${match[2]}`.toLowerCase(),
    number: Number(match[3]),
    url: match[0],
  }));
}

// Bounded collection of every string a host put in the tool's response. The
// response shape is host- and tool-specific (Claude Bash: {stdout, stderr};
// Codex: a string or object; Cursor shell: top-level `output`; Cursor MCP:
// `result_json`; MCP content blocks: [{type, text}]), so read them all.
function responseText(data) {
  const parts = [];
  let size = 0;
  const visit = (value, depth) => {
    if (size >= MAX_RESPONSE_TEXT || depth > MAX_RESPONSE_DEPTH || value == null) return;
    if (typeof value === 'string') {
      const slice = value.slice(0, MAX_RESPONSE_TEXT - size);
      parts.push(slice);
      size += slice.length;
      return;
    }
    if (Array.isArray(value)) { for (const item of value) visit(item, depth + 1); return; }
    if (typeof value === 'object') { for (const item of Object.values(value)) visit(item, depth + 1); }
  };
  for (const key of ['tool_response', 'tool_output', 'output', 'result_json', 'result']) {
    if (Object.hasOwn(data, key)) visit(data[key], 0);
  }
  return parts.join('\n');
}

const EXIT_FIELDS = ['exit_code', 'exitCode', 'returnCode', 'return_code'];

// Structural failure signals any host may attach. A missing signal is NOT
// success evidence on its own; callers combine it with per-command checks.
function responseFailed(data) {
  const containers = [data, data.tool_response, data.tool_output].filter((value) => value && typeof value === 'object' && !Array.isArray(value));
  for (const container of containers) {
    for (const field of EXIT_FIELDS) {
      if (typeof container[field] === 'number' && container[field] !== 0) return true;
    }
    if (container.interrupted === true || container.is_error === true || container.isError === true) return true;
    if (container.success === false) return true;
  }
  return false;
}

// Git option words that take a separate operand before the subcommand.
const GIT_GLOBAL_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env']);

// A command that can change which branch is checked out. gh's selector-free
// form means "the PR of the branch checked out when gh ran", but the hook can
// only read the branch after the whole call; once something later in the call
// may have moved it, that branch no longer answers the question.
function changesBranch({ executable, args }) {
  if (executable === 'git') {
    let i = 0;
    while (i < args.length && args[i].startsWith('-')) {
      i += GIT_GLOBAL_VALUE_OPTIONS.has(args[i]) ? 2 : 1;
    }
    const subcommand = args[i];
    if (['switch', 'checkout', 'rebase', 'bisect'].includes(subcommand)) return true;
    return subcommand === 'branch' && args.slice(i + 1).some((arg) => /^(?:-[a-zA-Z]*[mM][a-zA-Z]*|--move)$/.test(arg));
  }
  if (executable === 'gh' && args[0] === 'pr') {
    if (args[1] === 'checkout') return true;
    return args[1] === 'merge' && args.slice(2).some((arg) => arg === '--delete-branch' || /^-[a-zA-Z]*d[a-zA-Z]*$/.test(arg));
  }
  return false;
}

function ghObservations(command, output, directory) {
  const observations = [];
  // Creates whose exit status the shell may have masked: they count only
  // when paired with a PR URL from the output.
  const maskedCreates = new Set();
  const invocations = shellInvocations(command, { cwd: directory, home: os.homedir() });
  // Whether any LATER invocation in this call may move the checked-out
  // branch — lexically, whether or not it is certain to have run.
  const branchMovesAfter = invocations.map((_, index) => invocations.slice(index + 1).some(changesBranch));
  for (const [index, { executable, args, directory: ranIn, executed, statusBearing, environment }] of invocations.entries()) {
    if (executable !== 'gh' || args[0] !== 'pr' || !Object.hasOwn(GH_PR_SUBCOMMANDS, args[1])) continue;
    const observedCount = observations.length;
    // Only an invocation that certainly ran when the tool call succeeded:
    // `true || gh pr merge` and `if …; then gh pr ready; fi` are text, not
    // events (see shellInvocations).
    if (!executed) continue;
    const subcommand = GH_PR_SUBCOMMANDS[args[1]];
    // Running is not succeeding. When an operator can mask gh's exit status
    // (`| cat`, `|| true`, a later `;` command, `&`, `!`, an if condition),
    // the call's success says nothing about gh's — an unauthenticated
    // `gh pr merge | cat` exits 0. Ready and merge print nothing on success
    // off a TTY, so they need a status-bearing invocation; a create can
    // instead prove itself with the new PR's URL (checked below).
    if (!statusBearing && subcommand !== 'create') continue;
    const { flags, positionals } = parseOptions(args.slice(2), GH_PR_SPECS[subcommand]);
    if (flagOn(flags, '--help')) continue;
    // gh targets `--repo`, else GH_REPO, else the local checkout's remote. An
    // override names another repository's PR, which the hook then filters
    // out unless it is this checkout's; an override whose value the lexer
    // cannot know (an expansion, a bare assignment) declines the event, since
    // it may be a foreign repository's PR. An empty GH_REPO is gh's unset.
    let envRepository = null;
    if (Object.hasOwn(environment, 'GH_REPO') && environment.GH_REPO !== '') {
      if (environment.GH_REPO === null) continue;
      envRepository = normalizeRepository(environment.GH_REPO);
      if (!envRepository) continue;
    }
    const repository = flags.has('--repo') ? normalizeRepository(flags.get('--repo')) : envRepository;
    if (flags.has('--repo') && !repository) continue;
    if (subcommand === 'create') {
      if (flagOn(flags, '--web') || flagOn(flags, '--dry-run')) continue;
      const headBranch = flags.has('--head') ? normalizeBranch(flags.get('--head')) : null;
      if (flags.has('--head') && !headBranch) continue;
      const observation = {
        event: flagOn(flags, '--draft') ? 'pr-opened-draft' : 'pr-opened',
        source: 'gh pr create',
        repository,
        headBranch,
        directory: ranIn,
      };
      if (!statusBearing) maskedCreates.add(observation);
      observations.push(observation);
    } else if (subcommand === 'ready') {
      const selector = parseSelector(positionals[0]);
      if (selector.unparsed) continue;
      observations.push({
        event: flagOn(flags, '--undo') ? 'pr-draft' : 'pr-ready',
        source: flagOn(flags, '--undo') ? 'gh pr ready --undo' : 'gh pr ready',
        repository: selector.repository || repository,
        number: selector.number ?? null,
        headBranch: selector.branch || null,
        directory: ranIn,
      });
    } else {
      if (flagOn(flags, '--auto') || flagOn(flags, '--disable-auto')) continue;
      const selector = parseSelector(positionals[0]);
      if (selector.unparsed) continue;
      observations.push({
        event: 'pr-merged',
        source: 'gh pr merge',
        repository: selector.repository || repository,
        number: selector.number ?? null,
        headBranch: selector.branch || null,
        deleteBranch: flagOn(flags, '--delete-branch'),
        directory: ranIn,
      });
    }
    if (branchMovesAfter[index]) {
      for (const observation of observations.slice(observedCount)) observation.branchMovedAfter = true;
    }
  }
  if (observations.length === 0) return [];
  if (GH_FAILURE_TEXT.test(output)) return [];
  const creates = observations.filter((observation) => observation.event.startsWith('pr-opened'));
  if (creates.length > 0) {
    const urls = pullRequestUrls(output);
    if (output.trim() && urls.length === 0) {
      // The host gave us the command's output and gh printed no PR URL: the
      // create failed (or only opened a browser). Keep the non-create events.
      return observations.filter((observation) => !observation.event.startsWith('pr-opened'));
    }
    // gh prints the created PR's URL last. One create per command is the
    // normal shape; with several, only the last can be paired honestly.
    const created = urls.filter((url) => !creates.at(-1).repository || url.repository === creates.at(-1).repository).at(-1);
    if (created) Object.assign(creates.at(-1), { repository: created.repository, number: created.number, url: created.url });
  }
  const proven = observations.filter((observation) => !maskedCreates.has(observation) || observation.url);
  if (MERGE_DEFERRED_TEXT.test(output)) return proven.filter((observation) => observation.event !== 'pr-merged');
  return proven;
}

function parseToolInput(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string' && value.length <= MAX_RESPONSE_TEXT) {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch { return {}; }
  }
  return {};
}

// The GitHub MCP server's tool names, under any server prefix the host adds
// (`mcp__github__create_pull_request`, `mcp__plugin_github_github__…`) or
// none (Cursor passes the bare tool name).
const MCP_TOOL_PATTERN = /(?:^|__)(create_pull_request|update_pull_request|merge_pull_request)$/;

function mcpObservations(toolName, input, output, directory) {
  const match = MCP_TOOL_PATTERN.exec(String(toolName || ''));
  if (!match) return [];
  const owner = typeof input.owner === 'string' ? input.owner : '';
  const repo = typeof input.repo === 'string' ? input.repo : '';
  const repository = owner && repo ? normalizeRepository(`${owner}/${repo}`) : null;
  const pullNumber = Number(input.pullNumber ?? input.pull_number);
  const number = Number.isInteger(pullNumber) && pullNumber > 0 ? pullNumber : null;
  const source = `mcp ${match[1]}`;
  if (/^\s*failed to\b/i.test(output) || /"merged"\s*:\s*false/.test(output)) return [];
  // MCP tools run in no directory: the session's checkout is the context,
  // and the owner/repo check in the hook keeps another repository's PR out.
  const withDirectory = (observations) => observations.map((observation) => ({ ...observation, directory }));
  if (match[1] === 'create_pull_request') {
    const created = pullRequestUrls(output).filter((url) => !repository || url.repository === repository).at(-1);
    return withDirectory([{
      event: input.draft === true || input.draft === 'true' ? 'pr-opened-draft' : 'pr-opened',
      source,
      repository: created?.repository || repository,
      number: created?.number ?? null,
      url: created?.url || null,
      headBranch: normalizeBranch(input.head),
    }]);
  }
  if (match[1] === 'merge_pull_request') {
    return withDirectory([{ event: 'pr-merged', source, repository, number, headBranch: null, deleteBranch: false }]);
  }
  // update_pull_request changes lifecycle only through `draft`; a closed or
  // retitled PR says nothing reliable about the task's workflow state.
  if (input.draft === false || input.draft === 'false') {
    return withDirectory([{ event: 'pr-ready', source, repository, number, headBranch: null }]);
  }
  if (input.draft === true || input.draft === 'true') {
    return withDirectory([{ event: 'pr-draft', source, repository, number, headBranch: null }]);
  }
  return [];
}

const SHELL_TOOL_NAMES = new Set(['Bash', 'Shell', 'shell', 'bash', 'local_shell', 'exec_command']);

// An argv-array command (`["bash", "-lc", "gh pr create …"]`) re-quoted word
// by word, so the lexer sees exactly those words — joining with spaces would
// split a quoted operand and lose the `-c` script boundary.
function commandFromArgv(argv) {
  if (!argv.every((word) => typeof word === 'string')) return '';
  return argv.map((word) => `'${word.replace(/'/g, `'\\''`)}'`).join(' ');
}

function shellCommand(data, input) {
  if (typeof input.command === 'string') return input.command;
  if (Array.isArray(input.command)) return commandFromArgv(input.command);
  return typeof data.command === 'string' ? data.command : '';
}

// Tool-level working-directory fields some shell tools carry (Codex's
// exec_command `workdir`, generic `cwd` / `working_directory`), resolved
// against the session cwd. Without one, the command starts in the session cwd.
function commandDirectory(input, sessionCwd) {
  if (typeof sessionCwd !== 'string' || !path.isAbsolute(sessionCwd)) return null;
  const declared = [input.workdir, input.cwd, input.working_directory].find((value) => typeof value === 'string' && value.trim());
  return declared ? path.resolve(sessionCwd, declared) : sessionCwd;
}

// Every lifecycle event one PostToolUse-style payload performed. `cwd` is the
// session's working directory (absolute); without it every observation's
// directory is null, i.e. unknown.
function observeLifecycle(data, { cwd = null } = {}) {
  if (!data || typeof data !== 'object') return [];
  if (responseFailed(data)) return [];
  const output = responseText(data);
  const toolName = typeof data.tool_name === 'string' ? data.tool_name : '';
  const input = parseToolInput(data.tool_input);
  const directory = commandDirectory(input, cwd);
  if (MCP_TOOL_PATTERN.test(toolName)) return mcpObservations(toolName, input, output, directory);
  const command = shellCommand(data, input);
  if (!command || (toolName && !SHELL_TOOL_NAMES.has(toolName))) return [];
  return ghObservations(command, output, directory);
}

module.exports = {
  LIFECYCLE_EVENTS,
  observeLifecycle,
  normalizeBranch,
  normalizeRepository,
  pullRequestUrls,
};
