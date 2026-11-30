'use strict';

const path = require('node:path');

// Conservative shell-command lexer shared by the hooks that have to read a
// literal shell command: deny-destructive.js (what must never run) and
// track-lifecycle.js (which pull-request lifecycle commands did run). It was
// one file's private code until a second reader needed exactly the same
// quoting, separator, heredoc, and wrapper rules; two copies of a lexer drift
// the way two copies of a parser always have here, and a divergence would
// mean the guard and the observer disagree about what one command did.
//
// HONEST LIMITATION: this is a lexer over the raw shell command, not a shell
// evaluator. It understands quoting, command separators, simple environment
// prefixes, `env`/`command` wrappers, literal `sh -c` scripts, `eval`, and
// heredoc bodies (which are read out of the command flow, so a PR body that
// mentions a command never reads as one). It does NOT resolve variable
// indirection, command substitution outside the cases below, aliases or
// functions, sourced files, or encode-then-decode tricks.

const LEADING_SHELL_KEYWORDS = new Set([
  'if', 'then', 'elif', 'else', 'while', 'until', 'do', '!',
  'coproc', 'noglob', 'nocorrect',
]);


// Drop literal redirections before determining the executable/subcommand.
// This handles both separated (`< file`) and attached (`2>/tmp/log`) forms.
// Quoting has already been removed by shellSegments, which is acceptable for
// this conservative accident-prevention lexer: an unusual executable whose
// literal name begins with a redirection operator may be ignored.
function stripRedirections(words) {
  const out = [];
  const bare = /^(?:\d*|&)(?:<<<|<<-?|<>|>>|>\||>&|<&|>|<|&>|&>>)$/;
  const attached = /^(?:(?:\d*|&)(?:<<<|<<-?|<>|>>|>\||>|<|&>|&>>).+|\d*(?:>&|<&)(?:-|\d+))$/;
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (bare.test(word)) { i++; continue; }
    if (attached.test(word)) continue;
    out.push(word);
  }
  return out;
}

const SHELL_EXECUTABLES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'tcsh']);

function readHeredocBody(command, startIndex, { delimiter, stripTabs }) {
  let cursor = startIndex;
  const lines = [];
  while (cursor < command.length) {
    const lineEnd = command.indexOf('\n', cursor);
    const rawLine = lineEnd === -1 ? command.slice(cursor) : command.slice(cursor, lineEnd);
    let candidate = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (stripTabs) candidate = candidate.replace(/^\t+/, '');
    if (candidate === delimiter) {
      return {
        matched: true,
        body: lines.join('\n'),
        endIndex: lineEnd === -1 ? command.length - 1 : lineEnd,
      };
    }
    lines.push(candidate);
    if (lineEnd === -1) return { matched: false, body: '', endIndex: startIndex - 1 };
    cursor = lineEnd + 1;
  }
  return { matched: false, body: '', endIndex: startIndex - 1 };
}

function extractCommandSubstitutions(body) {
  const substitutions = [];
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '\\' && i + 1 < body.length) { i++; continue; }
    if (body[i] === '$' && body[i + 1] === '(') {
      let depth = 1;
      let quote = null;
      let j = i + 2;
      while (j < body.length && depth > 0) {
        const ch = body[j];
        if (quote === "'") { if (ch === "'") quote = null; j++; continue; }
        if (ch === '\\' && j + 1 < body.length) { j += 2; continue; }
        if (quote === '"') { if (ch === '"') quote = null; j++; continue; }
        if (ch === "'" || ch === '"') { quote = ch; j++; continue; }
        if (ch === '$' && body[j + 1] === '(') { depth++; j += 2; continue; }
        if (ch === '(') { depth++; j++; continue; }
        if (ch === ')') { depth--; j++; continue; }
        j++;
      }
      substitutions.push(body.slice(i + 2, depth === 0 ? j - 1 : j));
      i = j - 1;
      continue;
    }
    if (body[i] === '`') {
      let j = i + 1;
      while (j < body.length && body[j] !== '`') {
        if (body[j] === '\\' && j + 1 < body.length) { j += 2; continue; }
        j++;
      }
      substitutions.push(body.slice(i + 1, j));
      i = j;
    }
  }
  return substitutions;
}

function shellSegments(command) {
  const segments = [];
  const heredocRecords = [];
  let words = [];
  let word = '';
  let inWord = false;
  let wordHadQuotesOrEscape = false;
  let wordIsUnquotedHeredoc = false;
  let mode = 'normal';
  let escaped = false;
  let expectHeredocDelimiter = false;
  let expectHeredocStripTabs = false;
  const pendingHeredocs = [];
  let lineSegmentStart = 0;
  const pushWord = () => {
    if (inWord) {
      if (expectHeredocDelimiter) {
        pendingHeredocs.push({
          delimiter: word,
          stripTabs: expectHeredocStripTabs,
          quoted: wordHadQuotesOrEscape,
        });
        expectHeredocDelimiter = false;
        expectHeredocStripTabs = false;
      } else if (wordIsUnquotedHeredoc) {
        const bareHeredoc = /^(?:\d*)<<(-?)$/.exec(word);
        const attachedHeredoc = !bareHeredoc ? /^(?:\d*)<<(-?)(?!<)(.+)$/.exec(word) : null;
        if (bareHeredoc) {
          expectHeredocDelimiter = true;
          expectHeredocStripTabs = bareHeredoc[1] === '-';
        } else if (attachedHeredoc) {
          pendingHeredocs.push({
            delimiter: attachedHeredoc[2],
            stripTabs: attachedHeredoc[1] === '-',
            quoted: wordHadQuotesOrEscape,
          });
        }
      }
      if (word !== '') words.push(word);
    }
    word = '';
    inWord = false;
    wordHadQuotesOrEscape = false;
    wordIsUnquotedHeredoc = false;
  };
  // The control operators that END each pushed segment, aligned with
  // `segments` (an additive property, like `heredocs`: the segment arrays the
  // destructive guard reads are unchanged). Operators seen before any segment
  // has been pushed carry no information about a command and are dropped.
  const separators = [];
  const pushSegment = () => {
    pushWord();
    if (words.length) {
      segments.push(words);
      separators.push([]);
    }
    words = [];
  };
  const noteSeparator = (operator) => {
    if (separators.length) separators[separators.length - 1].push(operator);
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escaped) {
      escaped = false;
      if (ch === '\n') continue;
      if (ch === '\r' && command[i + 1] === '\n') { i++; continue; }
      word += ch;
      inWord = true;
      wordHadQuotesOrEscape = true;
      continue;
    }
    if (mode === 'single') {
      if (ch === "'") mode = 'normal';
      else word += ch;
      continue;
    }
    if (mode === 'double') {
      if (ch === '"') mode = 'normal';
      else if (ch === '\\') escaped = true;
      else word += ch;
      continue;
    }
    if (ch === "'") { mode = 'single'; inWord = true; wordHadQuotesOrEscape = true; continue; }
    if (ch === '"') { mode = 'double'; inWord = true; wordHadQuotesOrEscape = true; continue; }
    if (ch === '\\') { escaped = true; continue; }
    if (ch === '#' && !inWord) {
      while (i + 1 < command.length && command[i + 1] !== '\n') i++;
      continue;
    }
    if (/\s/.test(ch)) {
      pushWord();
      if (ch === '\n') {
        pushSegment();
        noteSeparator('\n');
        const lineSegments = segments.slice(lineSegmentStart);
        while (pendingHeredocs.length > 0 && i + 1 < command.length) {
          const spec = pendingHeredocs.shift();
          const result = readHeredocBody(command, i + 1, spec);
          // Fail closed: if a heredoc delimiter never terminates, do not skip
          // the rest of the command (so trailing destructive lines stay visible).
          if (!result.matched) {
            pendingHeredocs.length = 0;
            break;
          }
          heredocRecords.push({ body: result.body, quoted: spec.quoted, lineSegments });
          i = result.endIndex;
        }
        lineSegmentStart = segments.length;
      }
      continue;
    }
    // Preserve balanced `$(...)` inside a heredoc delimiter (e.g. `cat <<$(echo)`)
    // instead of splitting at `(` and misparsing the delimiter.
    if ((expectHeredocDelimiter || wordIsUnquotedHeredoc) && ch === '$' && command[i + 1] === '(') {
      let depth = 1;
      let j = i + 2;
      while (j < command.length && depth > 0) {
        if (command[j] === '\\' && j + 1 < command.length) { j += 2; continue; }
        if (command[j] === '(') depth++;
        else if (command[j] === ')') depth--;
        j++;
      }
      word += command.slice(i, j);
      inWord = true;
      i = j - 1;
      continue;
    }
    // Redirection operators are shell tokens even without surrounding spaces:
    // `cup>/tmp/log delete` is `cup`, `>/tmp/log`, `delete`, not one word.
    // Preserve the full operator (including fd duplication and noclobber
    // forms) so stripRedirections can remove it without losing the command on
    // either side. A numeric word immediately before < or > is an io_number.
    if (ch === '<' || ch === '>') {
      let prefix = '';
      if (/^\d+$/.test(word) && !wordHadQuotesOrEscape) {
        prefix = word;
        word = '';
      } else {
        pushWord();
      }
      let operator = ch;
      const next = command[i + 1];
      const afterNext = command[i + 2];
      if (ch === '<' && next === '<') {
        operator = afterNext === '<' ? '<<<' : (afterNext === '-' ? '<<-' : '<<');
      } else if (ch === '<' && (next === '>' || next === '&')) {
        operator += next;
      } else if (ch === '>' && (next === '>' || next === '|' || next === '&')) {
        operator += next;
      }
      word = prefix + operator;
      inWord = true;
      wordIsUnquotedHeredoc = operator === '<<' || operator === '<<-';
      i += operator.length - 1;
      continue;
    }
    // Bash/zsh spell combined stdout+stderr redirection as &> / &>>. It is a
    // redirection token, not the background-command separator handled below.
    if (ch === '&' && command[i + 1] === '>') {
      pushWord();
      const operator = command[i + 2] === '>' ? '&>>' : '&>';
      word = operator;
      inWord = true;
      i += operator.length - 1;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '(' || ch === ')' || ch === '{' || ch === '}') {
      pushSegment();
      const doubled = command[i + 1] === ch;
      if (doubled) i++;
      noteSeparator(doubled ? ch + ch : ch);
      continue;
    }
    if (ch === '&') {
      pushSegment();
      const doubled = command[i + 1] === '&';
      if (doubled) i++;
      noteSeparator(doubled ? '&&' : '&');
      continue;
    }
    word += ch;
    inWord = true;
  }
  pushSegment();
  segments.heredocs = heredocRecords;
  segments.separators = separators;
  return segments;
}

function executableName(word) {
  return String(word || '').split(/[\\/]/).pop();
}

function skipShortOrLongOptions(args, { longValueOptions, shortValueChars }) {
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === '--') { i++; break; }
    if (arg === '-' || !arg.startsWith('-')) break;
    if (arg.startsWith('--')) {
      if (arg.includes('=')) { i++; continue; }
      if (longValueOptions.has(arg)) { i += 2; continue; }
      i++;
      continue;
    }
    let consumesNext = false;
    for (let j = 1; j < arg.length; j++) {
      if (shortValueChars.has(arg[j])) {
        // Attached operand (`-uroot`) stays in this token; trailing char (`-nu root`) consumes next.
        consumesNext = j === arg.length - 1;
        break;
      }
    }
    i += consumesNext ? 2 : 1;
  }
  return i;
}

// `assignments` (additive; the guard reads only executable/args) lists the
// literal `NAME=value` words that apply to the command's environment: prefix
// assignments and `env NAME=value` operands, in order.
function unwrapCommand(words) {
  words = stripRedirections(words);
  const assignments = [];
  let i = 0;
  while (i < words.length && LEADING_SHELL_KEYWORDS.has(words[i])) i++;
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) assignments.push(words[i++]);
  let executable = executableName(words[i]);
  if (executable === 'env') {
    i++;
    const envLongValue = new Set(['--unset', '--chdir', '--argv0', '--default-signal', '--ignore-signal', '--block-signal']);
    const envShortValue = new Set(['u', 'C', 'P', 'a']);
    while (i < words.length) {
      const arg = words[i];
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) { assignments.push(arg); i++; continue; }
      if (arg === '--') { i++; break; }
      if (arg === '-') { i++; continue; }
      if (arg === '--split-string') {
        const splitWords = shellSegments(words[i + 1] || '').flat();
        words.splice(i, 2, ...splitWords);
        continue;
      }
      if (arg.startsWith('--split-string=')) {
        const splitWords = shellSegments(arg.slice('--split-string='.length)).flat();
        words.splice(i, 1, ...splitWords);
        continue;
      }
      if (arg.startsWith('--')) {
        if (arg.includes('=')) { i++; continue; }
        if (envLongValue.has(arg)) { i += 2; continue; }
        i++;
        continue;
      }
      if (arg.startsWith('-')) {
        let handledSplit = false;
        let consumesNext = false;
        for (let j = 1; j < arg.length; j++) {
          const ch = arg[j];
          if (ch === 'S') {
            const attached = arg.slice(j + 1);
            const rawSplit = attached || words[i + 1] || '';
            const splitWords = shellSegments(rawSplit).flat();
            words.splice(i, attached ? 1 : 2, ...splitWords);
            handledSplit = true;
            break;
          }
          if (envShortValue.has(ch)) {
            consumesNext = j === arg.length - 1;
            break;
          }
        }
        if (handledSplit) continue;
        i += consumesNext ? 2 : 1;
        continue;
      }
      break;
    }
    executable = executableName(words[i]);
  }
  if (executable === 'command' || executable === 'builtin') {
    i++;
    while (i < words.length && words[i].startsWith('-')) {
      if (words[i++] === '--') break;
    }
    executable = executableName(words[i]);
  }
  return { executable, args: words.slice(i + 1), assignments };
}

function unwrapWrappers(words) {
  let { executable, args, assignments: initial } = unwrapCommand(words);
  const assignments = [...initial];
  // Execution wrappers do not make a destructive cup invocation less
  // destructive. Iterate so literal chains such as `time sudo env cup ...`
  // are normalized too. Option parsing is intentionally conservative: an
  // unknown option is skipped as a flag, while known value-taking forms also
  // consume their following operand.
  for (let wrapperDepth = 0; wrapperDepth < 8; wrapperDepth++) {
    let i = 0;
    if (executable === 'sudo' || executable === 'doas') {
      i = skipShortOrLongOptions(args, {
        longValueOptions: new Set([
          '--chdir', '--chroot', '--close-from', '--command-timeout', '--group',
          '--host', '--other-user', '--prompt', '--role', '--type', '--user',
        ]),
        shortValueChars: new Set(['a', 'C', 'D', 'g', 'h', 'p', 'R', 'r', 'T', 't', 'U', 'u']),
      });
    } else if (executable === 'time') {
      i = skipShortOrLongOptions(args, {
        longValueOptions: new Set(['--format', '--output']),
        shortValueChars: new Set(['f', 'o']),
      });
    } else if (executable === 'exec') {
      i = skipShortOrLongOptions(args, {
        longValueOptions: new Set(),
        shortValueChars: new Set(['a']),
      });
    } else if (executable === 'nohup') {
      while (i < args.length && args[i].startsWith('-')) {
        if (args[i++] === '--') break;
      }
    } else if (executable === 'nice') {
      i = skipShortOrLongOptions(args, {
        longValueOptions: new Set(['--adjustment']),
        shortValueChars: new Set(['n']),
      });
    } else if (executable === 'timeout') {
      i = skipShortOrLongOptions(args, {
        longValueOptions: new Set(['--kill-after', '--signal']),
        shortValueChars: new Set(['k', 's']),
      });
      // Skip the DURATION positional operand before the wrapped command.
      if (i < args.length) i++;
    } else if (executable === 'xargs') {
      i = skipShortOrLongOptions(args, {
        longValueOptions: new Set([
          '--arg-file', '--delimiter', '--eof', '--replace', '--max-lines',
          '--max-args', '--max-procs', '--max-chars', '--process-slot-var',
        ]),
        shortValueChars: new Set(['a', 'd', 'E', 'e', 'I', 'J', 'L', 'l', 'n', 'P', 'R', 'S', 's']),
      });
    } else if (executable === 'env' || executable === 'command' || executable === 'builtin') {
      // unwrapCommand handles these, but a preceding wrapper can expose one
      // only after the initial call (for example `exec command env cup`).
      const next = unwrapCommand([executable, ...args]);
      if (next.executable === executable && next.args.length === args.length) break;
      ({ executable, args } = next);
      assignments.push(...next.assignments);
      continue;
    } else {
      break;
    }
    const next = unwrapCommand(args.slice(i));
    ({ executable, args } = next);
    assignments.push(...next.assignments);
  }
  return { executable, args, assignments };
}

// The script operand of a literal `sh -c '<script>'` (any shell in
// SHELL_EXECUTABLES), or null when the invocation carries no -c script.
// Option parsing is the guard's historical rule set verbatim: clustered short
// flags may carry the `c`, -o/+o/-O/+O and the rcfile options consume an
// operand, and the first non-option word after `c` is the script.
function shellCScript(args) {
  let hasC = false;
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === '--' || arg === '-') { i++; break; }
    if (['-o', '+o', '-O', '+O', '--rcfile', '--init-file'].includes(arg)) { i += 2; continue; }
    if (/^-[^-]/.test(arg)) {
      if (arg.includes('c')) hasC = true;
      i += (arg.endsWith('o') || arg.endsWith('O')) ? 2 : 1;
      continue;
    }
    if (/^\+[^+]/.test(arg)) {
      i += (arg.endsWith('o') || arg.endsWith('O')) ? 2 : 1;
      continue;
    }
    if (arg.startsWith('--')) { i++; continue; }
    break;
  }
  return hasC ? (args[i] ?? null) : null;
}

const MAX_NESTED_SHELL_DEPTH = 2;

const DIRECTORY_COMMANDS = new Set(['cd', 'pushd', 'popd', 'chdir']);

// The absolute directory a literal `cd` moves to, or null when it cannot be
// known from the text alone: `cd -`, an operand with expansions the lexer
// does not perform ($VAR, globs, `~user`), extra operands, or an unknown
// starting directory.
function cdDestination(args, current, home) {
  if (current === null) return null;
  let i = 0;
  while (i < args.length && /^-[LPe@]+$/.test(args[i])) i++;
  if (args[i] === '--') i++;
  if (args.length > i + 1) return null;
  const target = args[i];
  if (target === undefined) return home || null;
  if (target === '-' || /[$`*?[\]{}]/.test(target)) return null;
  if (target === '~' || target.startsWith('~/')) return home ? path.resolve(home, target.slice(2)) : null;
  if (target.startsWith('~')) return null;
  return path.resolve(current, target);
}

// Every simple command a literal shell command would run, unwrapped from
// execution wrappers, in source order — including the ones inside a literal
// `sh -c` script, an `eval`, or a heredoc fed to a shell, to the same nesting
// depth the destructive guard inspects. A heredoc that is only DATA for a
// non-shell command (a PR body passed with `--body-file - <<EOF`) is never
// read as commands. Bounded by the same depth as the guard, so a pathological
// nesting costs nothing extra.
//
// Each invocation also carries the `directory` it runs in, starting from
// `cwd`, or null when that cannot be established. A `cd` is trusted only as
// the LEADING command of its script (`cd /repo && gh pr ready`, including
// inside `bash -lc "…"`): this lexer does not preserve `( … )` grouping, so a
// `cd` anywhere else might sit inside a subshell whose directory change never
// reaches the commands after it, and every later command's directory becomes
// unknown instead of guessed. A child shell's `cd` stays inside the child; an
// `eval` that changes directory leaves the rest of its script unknown.
//
// Each invocation also says whether it certainly `executed` when the whole
// command succeeded. A lexical listing is not an execution trace: the right
// side of `||`, the body of an `if`/`for`/`while`/`case`, and a function body
// may never run, and the left of an `&&` can stop the right while a later
// `;` command still makes the whole call succeed. Those invocations are
// reported with `executed: false`, so an observer can decline them. Running
// is not succeeding, so each invocation is also `statusBearing` only when its
// own failure would have failed the whole command: an operator that masks
// its status (`| cat`, `|| true`, a later `;` command, `&`, `!`, an if or
// while condition) makes the command's success say nothing about it.
//
// Each invocation also carries the `environment` overrides the text itself
// establishes for it — prefix and `env` assignments, plus `export NAME=…`
// earlier in its script or a parent's — as { NAME: value }, where null means
// "set to something this lexer cannot know": an expansion, or a bare
// `NAME=value` assignment, which reaches the command only if the variable
// was already exported. `unset NAME` removes an override. Variables the
// agent's shell exported in an EARLIER tool call are invisible here.
function shellInvocations(command, { cwd = null, home = null } = {}) {
  const invocations = [];
  walkInvocations(String(command || ''), 0, cwd, home, invocations, true, {});
  return invocations;
}

function assignmentEntry(word) {
  const eq = word.indexOf('=');
  const value = word.slice(eq + 1);
  return [word.slice(0, eq), /[$`]/.test(value) ? null : value];
}

const CONSTRUCT_OPENERS = new Set(['if', 'while', 'until', 'for', 'select', 'case']);
const CONDITION_OPENERS = new Set(['if', 'while', 'until']);
const CONSTRUCT_CLOSERS = new Set(['fi', 'done', 'esac']);
const LIST_TERMINATORS = new Set([';', ';;', '\n', '&']);
// Operators that keep a command inside the and-list it is guarded by, so the
// whole call succeeding implies every member ran (grouping is neutral here).
const AND_LIST_OPERATORS = new Set(['&&', '|', '(', ')', '{', '}']);

// Operators after which a command's own exit status is still the call's:
// only an and-list (and grouping) carries a failure through to the end. A
// pipe hands the status to the next stage, `||` and `;` replace it, and `&`
// discards it.
const STATUS_OPERATORS = new Set(['&&', '(', ')', '{', '}']);

// Per segment of one script, given that the script as a whole succeeded:
//  - `executed`: the segment certainly ran;
//  - `bearing`: it also certainly SUCCEEDED, because its own failure would
//    have failed the script (it is not negated, not an if/while condition,
//    and nothing after it can mask its status).
// Command terminators that end a command without starting the next.
const STATEMENT_TERMINATORS = new Set([';', '\n']);
const CLOSERS = new Set(['}', ')']);

function executionCertainty(segments) {
  const separators = segments.separators || [];
  const last = separators.length - 1;
  // Whether every operator from segment `index` to the end is in `allowed`,
  // reading two shapes as the punctuation they are rather than as a later
  // command: a terminator directly before a closing `}`/`)` only ends the
  // group's last command (`{ gh pr ready; }`), and trailing terminators after
  // the script's final command (`gh pr merge 3;`, a final newline) start
  // nothing.
  const allFrom = (index, allowed) => {
    for (let j = index; j <= last; j++) {
      const operators = separators[j] || [];
      const meaningful = operators.filter((operator, k) => !(
        STATEMENT_TERMINATORS.has(operator) && CLOSERS.has(operators[k + 1])
      ));
      if (!meaningful.every((operator) => allowed.has(operator) || (j === last && STATEMENT_TERMINATORS.has(operator)))) {
        return false;
      }
    }
    return true;
  };
  const certain = [];
  let constructDepth = 0;
  let orTail = false;
  let andTail = false;
  let poisoned = false;
  const neither = { executed: false, bearing: false };
  segments.forEach((words, index) => {
    const before = index > 0 ? separators[index - 1] || [] : [];
    for (const operator of before) {
      if (operator === '||') orTail = true;
      else if (operator === '&&') andTail = true;
      else if (LIST_TERMINATORS.has(operator)) { orTail = false; andTail = false; }
    }
    const keyword = words[0];
    const unconditional = constructDepth === 0 && !orTail && !poisoned
      && (!andTail || allFrom(index, AND_LIST_OPERATORS));
    const statusReachesEnd = allFrom(index, STATUS_OPERATORS);
    if (CONSTRUCT_CLOSERS.has(keyword)) {
      constructDepth = Math.max(0, constructDepth - 1);
      certain.push(neither);
      return;
    }
    if (CONSTRUCT_OPENERS.has(keyword)) {
      // An if/while/until condition runs when the construct is reached, but
      // the construct consumes its status; the word list of for/select/case
      // runs nothing.
      certain.push({ executed: CONDITION_OPENERS.has(keyword) && unconditional, bearing: false });
      constructDepth++;
      return;
    }
    // `function name …` or `name() …` defines a body that runs only when it is
    // called, which this lexer cannot follow: nothing after it is certain.
    const operators = separators[index] || [];
    if (keyword === 'function' || operators.some((operator, i) => operator === '(' && operators[i + 1] === ')')) {
      poisoned = true;
      certain.push(neither);
      return;
    }
    certain.push({ executed: unconditional, bearing: unconditional && keyword !== '!' && statusReachesEnd });
  });
  return certain;
}

function walkInvocations(script, depth, directory, home, invocations, inheritedExecuted, inheritedEnvironment, inheritedBearing = inheritedExecuted) {
  const segments = shellSegments(script);
  const certainty = executionCertainty(segments);
  let current = directory;
  let changed = false;
  const exported = { ...inheritedEnvironment };
  segments.forEach((words, index) => {
    const { executable, args, assignments } = unwrapWrappers(words);
    const executed = inheritedExecuted && certainty[index].executed;
    const statusBearing = inheritedBearing && certainty[index].bearing;
    if (!executable) {
      // A bare `NAME=value` segment: unknowable whether the command sees it.
      for (const word of assignments) exported[assignmentEntry(word)[0]] = null;
      return;
    }
    if (executable === 'export') {
      for (const word of args) {
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
          const [name, value] = assignmentEntry(word);
          exported[name] = value;
        }
      }
    } else if (executable === 'unset') {
      for (const name of args) delete exported[name];
    }
    const environment = { ...exported, ...Object.fromEntries(assignments.map(assignmentEntry)) };
    if (executable === 'eval' && depth < MAX_NESTED_SHELL_DEPTH && args.length > 0) {
      const evalArgs = args[0] === '--' ? args.slice(1) : args;
      if (evalArgs.length > 0 && walkInvocations(evalArgs.join(' '), depth + 1, current, home, invocations, executed, environment, statusBearing)) {
        current = null;
        changed = true;
      }
      return;
    }
    if (SHELL_EXECUTABLES.has(executable) && depth < MAX_NESTED_SHELL_DEPTH) {
      const inner = shellCScript(args);
      if (inner) walkInvocations(inner, depth + 1, current, home, invocations, executed, environment, statusBearing);
    }
    if (DIRECTORY_COMMANDS.has(executable)) {
      const leading = index === 0 && !/^\s*\(/.test(script);
      current = executable === 'cd' && leading ? cdDestination(args, current, home) : null;
      changed = true;
      return;
    }
    invocations.push({ executable, args, directory: current, executed, statusBearing, environment });
  });
  for (const { body, lineSegments } of segments.heredocs || []) {
    if (!body || depth >= MAX_NESTED_SHELL_DEPTH) continue;
    const feedsShell = lineSegments.some((words) => {
      const { executable } = unwrapWrappers(words);
      return SHELL_EXECUTABLES.has(executable) || executable === 'eval';
    });
    // The heredoc's line position relative to a `cd` is not tracked, so a
    // script that changed directory hands its fed shell an unknown one.
    // Likewise its position relative to a conditional: a fed shell is certain
    // only when nothing in the feeding script was conditional.
    if (feedsShell) {
      // Its status reaches the call only when the feeding shell is the
      // script's one and status-bearing command.
      walkInvocations(body, depth + 1, changed ? null : directory, home, invocations,
        inheritedExecuted && certainty.every((entry) => entry.executed), exported,
        inheritedBearing && segments.length === 1 && certainty[0].bearing);
    }
  }
  return changed;
}

module.exports = {
  LEADING_SHELL_KEYWORDS,
  MAX_NESTED_SHELL_DEPTH,
  SHELL_EXECUTABLES,
  extractCommandSubstitutions,
  shellCScript,
  shellInvocations,
  shellSegments,
  stripRedirections,
  unwrapWrappers,
};
