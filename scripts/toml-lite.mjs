// A deliberately minimal, line-oriented TOML scanner and surgical writer.
//
// CHARTER — narrow on purpose, and it must never grow into a TOML parser.
// This module answers exactly two questions about a Codex `config.toml`:
//
//   1. what does this file currently say about a named `[table] key`
//      (`sandbox_mode` at the root, `[sandbox_workspace_write] network_access`)?
//   2. is this file shaped such that ONE surgical edit to that key is safe?
//
// and then performs that one edit as a byte range. It does not build a value
// tree, does not normalize, does not round-trip through a serializer, and
// recognises only the value forms the two questions need: booleans and
// single-line strings. Everything else is SYNTAX-CHECKED and then carried
// verbatim as `raw`, never interpreted — which is what keeps
// `[projects."/Users/x/y"]`, `[features]`, `[notice.model_migrations]`,
// free-form comments, CRLF, `"""`/`'''` blocks, and multi-line arrays
// byte-identical across an edit.
//
// `ok: false` is a first-class EXPECTED outcome, not an error: it means "DALE
// will not touch this file", which is the safe answer and the one the planner
// acts on. Global problems are reserved for shapes the scanner genuinely
// cannot model (an unterminated multi-line construct, a line that is neither
// comment, header, nor `key = value`, a value nested deeper than it will
// descend) and for lines TOML itself rejects (a value or header followed by a
// stray token, a bare value of no TOML shape, a date or time outside the ranges
// the grammar admits, an array or inline table whose elements are not separated
// the way TOML separates them, a key or a table settled twice, a key assigned
// as both a value and a table, a table header naming a path an earlier key
// already settled, an array of tables claiming a path an earlier header already
// made a table, an escape no TOML string defines, a raw control character
// no TOML string or COMMENT admits). Ambiguities that are only fatal for a PARTICULAR
// target — an array-of-tables, an inline-table or top-level-dotted spelling of
// the target, a descendant table header that already defines the target key as
// a table — are recorded as data and reported by `tomlTargetProblem`, so an
// unrelated `[[array]]` section elsewhere in a user's file never blocks the
// edit.
//
// A `"""`/`'''` block's CONTENTS are still never INTERPRETED — no `[header]`
// and no `key = value` inside one is read — but they are syntax-checked like
// everything else, because Codex refuses the file over an undefined escape or
// a raw control character there just as readily as it does on an ordinary line.

const BARE_KEY_RE = /^[A-Za-z0-9_-]+$/;
const BARE_KEY_CHAR_RE = /[A-Za-z0-9_-]/;

// Inside an array or an inline table each of these ends the element in front of
// it, so a bare value stops there instead of running to the end of the line.
const COMPOSITE_TERMINATORS = new Set([',', ']', '}']);

// How deep a value may nest before the reader stops descending. Real files nest
// two or three deep; the cap is there because walking a composite value is the
// one recursive thing this module does, and a 256 KiB file of `[[[[…` should
// produce the same refusal every other unmodellable shape does, not a stack
// overflow.
const MAX_VALUE_DEPTH = 32;

// Every NON-DELIMITED value TOML 1.0.0 admits, and nothing else. This is a
// syntax gate, not a value parser: it recognises shapes and decodes nothing, so
// `nonsense` and `true garbage` — the forms that would otherwise sail through
// as an uninterpreted `other` — do not pass. A date or a time carries RANGES as
// well as a shape, which `temporalRangesOk` checks below.
const DECIMAL_INT = '[+-]?(?:0|[1-9](?:_?[0-9])*)';
const ZERO_PREFIXABLE_INT = '[0-9](?:_?[0-9])*';
const EXPONENT = `[eE][+-]?${ZERO_PREFIXABLE_INT}`;
const FLOAT = `${DECIMAL_INT}(?:\\.${ZERO_PREFIXABLE_INT}(?:${EXPONENT})?|${EXPONENT})`;
const DATE = '[0-9]{4}-[0-9]{2}-[0-9]{2}';
const TIME = '[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\\.[0-9]+)?';
const OFFSET = '(?:[Zz]|[+-][0-9]{2}:[0-9]{2})';
const BARE_VALUE_RE = new RegExp(`^(?:${[
  'true|false',
  '[+-]?(?:inf|nan)',
  FLOAT,
  DECIMAL_INT,
  '0x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*',
  '0o[0-7](?:_?[0-7])*',
  '0b[01](?:_?[01])*',
  // A date-time's `T` may be written as a space, so a bare value having
  // internal whitespace is not on its own evidence of a stray token.
  `${DATE}(?:[Tt ]${TIME}${OFFSET}?)?`,
  TIME,
].join('|')})$`);

// The shape above is only half of what TOML requires of a date or a time: RFC
// 3339's ranges are part of the grammar, so `1979-13-45`, `25:99:99`, and
// `…+99:99` all match the digits and are all files Codex REFUSES to load
// ("invalid date, expected month between 01 and 12"). Accepting them would let
// the planner append the network setting to a file no TOML parser reads and
// then report success — the same false success a stray token after a value
// produces.
//
// Every bound below was taken from Codex 0.150.1's own refusals rather than
// guessed, which is also why a LEAP SECOND is admitted: `07:32:60` loads there,
// and of the two ways to be wrong, refusing a file the user's Codex reads fine
// is the worse one.
const DAYS_IN_MONTH = Object.freeze([31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]);
const TEMPORAL_DATE_RE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})/;
const TEMPORAL_TIME_RE = /^([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]+)?/;
const TEMPORAL_OFFSET_RE = /^[+-]([0-9]{2}):([0-9]{2})$/;

function daysInMonth(year, month) {
  // The full Gregorian rule, not the four-year approximation: Codex rejects
  // 1900-02-29 and accepts 2000-02-29.
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return month === 2 && leap ? 29 : DAYS_IN_MONTH[month - 1];
}

// Called only for a `raw` BARE_VALUE_RE has already accepted, so a date or a
// time can only be spelled the way it is matched here; every other bare form —
// an integer, a float, `inf`, a radix literal — matches neither pattern and
// carries no ranges of its own to check.
function temporalRangesOk(raw) {
  let rest = raw;
  const date = TEMPORAL_DATE_RE.exec(rest);
  if (date) {
    const month = Number(date[2]);
    const day = Number(date[3]);
    if (month < 1 || month > 12) return false;
    if (day < 1 || day > daysInMonth(Number(date[1]), month)) return false;
    rest = rest.slice(date[0].length);
    if (rest === '') return true;
    // The `T`, `t`, or space delimiter BARE_VALUE_RE has already pinned.
    rest = rest.slice(1);
  }
  const time = TEMPORAL_TIME_RE.exec(rest);
  if (!time) return true;
  // A second of 60 is the leap second RFC 3339 and Codex both admit.
  if (Number(time[1]) > 23 || Number(time[2]) > 59 || Number(time[3]) > 60) return false;
  const offset = TEMPORAL_OFFSET_RE.exec(rest.slice(time[0].length));
  return !offset || (Number(offset[1]) <= 23 && Number(offset[2]) <= 59);
}

// The basic-string escape set as CODEX accepts it: TOML 1.0.0's, plus the 1.1
// draft's `\e` and `\xHH`, which Codex 0.150.1 loads (its own refusal names
// them: "expected `b`, `e`, `f`, `n`, `r`, `\`, `"`, `x`, `u`, `U`"). Read
// under the same trade-off as the inline-table separators below — of the two
// ways to be wrong, refusing a file the user's Codex loads fine is the worse
// one. Anything else after a backslash makes the string invalid TOML rather
// than a string this module guesses at.
const SIMPLE_ESCAPES = Object.freeze({
  b: '\b', e: '\u001B', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\',
});
// The same escape in three widths.
const HEX_ESCAPE_WIDTHS = Object.freeze({ x: 2, u: 4, U: 8 });
const HEX_DIGITS_RE = /^[0-9A-Fa-f]+$/;

// The value problems whose one-line explanation is not "a value is not one
// TOML admits"; every code still travels verbatim as the problem's `code`.
const VALUE_PROBLEM_TEXT = Object.freeze({
  TRAILING_VALUE_TOKENS: 'a value is followed by something other than whitespace or a comment',
  VALUE_TOO_DEEPLY_NESTED: 'a value nests deeper than this reader will descend',
  // Not a value problem, but it surfaces through the value path when the
  // comment sits between an array's or an inline table's elements.
  MALFORMED_COMMENT: 'a comment holds a control character no TOML comment admits',
});

export const ROOT_TABLE = '';

// Carries a machine-readable `code`; cliErrorEnvelope surfaces it verbatim.
export class TomlEditError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TomlEditError';
    this.code = code;
  }
}

// Line numbers are wanted at offsets the scanner reaches in ORDER, so the
// counter walks forward with it instead of recounting the prefix each time.
// Recounting made `scanToml` quadratic in the number of assignments — EVERY
// recorded key rescanned the whole file in front of it — and the largest input
// the caller hands this module reaches that worst case with a LEGITIMATE file:
// a 250 KiB `config.toml` of ordinary one-line assignments took seconds, and
// apply scans repeatedly with the setup lock held for the deterministic
// rebuild.
function newLineCounter(source) {
  let counted = 0;
  let line = 1;
  return (offset) => {
    // The scanner never asks backwards, but restarting keeps the answer right
    // rather than merely cheap.
    if (offset < counted) {
      counted = 0;
      line = 1;
    }
    const limit = Math.min(offset, source.length);
    while (counted < limit) {
      if (source[counted] === '\n') line++;
      counted++;
    }
    return line;
  };
}

function skipInlineWhitespace(source, from) {
  let i = from;
  while (i < source.length && (source[i] === ' ' || source[i] === '\t')) i++;
  return i;
}

// Past the newline, so the result is the first offset of the NEXT line.
function afterLine(source, from) {
  let i = from;
  while (i < source.length && source[i] !== '\n') i++;
  return i < source.length ? i + 1 : i;
}

function endOfLine(source, from) {
  let i = from;
  while (i < source.length && source[i] !== '\n') i++;
  return i;
}

// One escape sequence, starting at its backslash. Returns the offset just past
// it, or -1 when TOML defines no such escape. `allowContinuation` admits the
// LINE-ENDING backslash a multi-line basic string folds a line away with;
// nowhere else may a backslash be followed by anything but an escape.
function readEscape(source, start, allowContinuation) {
  const marker = source[start + 1];
  if (marker === undefined) return -1;
  if (SIMPLE_ESCAPES[marker] !== undefined) return start + 2;
  const width = HEX_ESCAPE_WIDTHS[marker];
  if (width !== undefined) {
    const digits = source.slice(start + 2, start + 2 + width);
    if (digits.length !== width || !HEX_DIGITS_RE.test(digits)) return -1;
    // TOML admits Unicode SCALAR values only, so a lone surrogate half — which
    // String.fromCodePoint would happily produce — is not a valid escape.
    const code = Number.parseInt(digits, 16);
    if (code > 0x10FFFF || (code >= 0xD800 && code <= 0xDFFF)) return -1;
    return start + 2 + width;
  }
  if (!allowContinuation) return -1;
  // A backslash with nothing but whitespace left on its line: the break, and
  // the indentation after it, are folded out of the string. Only LF or CRLF
  // ends the line; a bare CR is invalid in TOML.
  let i = start + 1;
  while (source[i] === ' ' || source[i] === '\t') i++;
  if (source[i] === '\r' && source[i + 1] === '\n') return i + 2;
  return source[i] === '\n' ? i + 1 : -1;
}

// TOML admits TAB but no other C0 control, and never DEL, as a RAW character
// inside a string, a quoted key, or a COMMENT — Codex answers one with
// "invalid basic string, expected non-double-quote visible characters" and
// "invalid comment character, expected printable characters" respectively. A
// line break is content only inside a `"""`/`'''` block and at the end of a
// comment, which is where `allowLineBreaks` is set.
function forbiddenControl(source, i, allowLineBreaks) {
  const code = source.charCodeAt(i);
  if (code > 0x1F) return code === 0x7F;
  if (code === 0x09) return false;
  if (!allowLineBreaks) return true;
  if (code === 0x0A) return false;
  // Even where a break is content, TOML's break is LF or CRLF: Codex answers a
  // lone CR with "carriage return must be followed by newline".
  return !(code === 0x0D && source[i + 1] === '\n');
}

// One comment, starting at its `#`. Returns the offset of the line break that
// ends it, or -1 when it holds a character TOML admits nowhere.
//
// A comment is the one span this scanner SKIPS rather than reads, so nothing
// else would ever look at these bytes: `x = 1 # note<U+0001>` scanned clean,
// setup appended the network setting, and apply reported success on a file
// Codex answers with "invalid comment character". The rule is the string rule —
// TAB yes, every other control and DEL no — and a lone CR is refused there too,
// because TOML's break is LF or CRLF and Codex says so ("carriage return must
// be followed by newline").
function readComment(source, start) {
  let i = start;
  while (i < source.length && source[i] !== '\n') {
    if (forbiddenControl(source, i, true)) return -1;
    i++;
  }
  return i;
}

// The escaped spelling of a basic string, resolved to the characters it
// denotes. Returns null for an escape TOML does not define, which makes the
// string malformed rather than something to carry through half-read.
function decodeBasicString(inner) {
  let out = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    // A single-line string folds no lines, so a backslash owes a real escape.
    const end = readEscape(inner, i, false);
    if (end < 0) return null;
    const simple = SIMPLE_ESCAPES[inner[i + 1]];
    out += simple !== undefined
      ? simple
      : String.fromCodePoint(Number.parseInt(inner.slice(i + 2, end), 16));
    i = end - 1;
  }
  return out;
}

// A single-line basic (`"…"`) or literal (`'…'`) string. Returns null when it
// does not terminate on its own line or holds a character TOML forbids inside
// one — both mean the file is malformed, never a value this module will guess
// at. `value` is the DECODED string (null when an escape is not one TOML
// defines); `raw` is the source spelling, and `escaped` says whether the two
// can differ.
function readSingleLineString(source, start) {
  const quote = source[start];
  let i = start + 1;
  let escaped = false;
  while (i < source.length) {
    const ch = source[i];
    // The line break that ends the line is itself one of these, so this is
    // also what stops an unterminated string at its own line.
    if (forbiddenControl(source, i, false)) return null;
    if (quote === '"' && ch === '\\') {
      escaped = true;
      i += 2;
      continue;
    }
    if (ch === quote) {
      const inner = source.slice(start + 1, i);
      return {
        value: escaped ? decodeBasicString(inner) : inner,
        raw: source.slice(start, i + 1),
        end: i + 1,
        escaped,
      };
    }
    i++;
  }
  return null;
}

// `"""` / `'''` blocks are not INTERPRETED: their contents can contain
// anything, `[headers]` and `key = value` lines included, and mis-parsing one
// would corrupt an unrelated part of the file. They are still SYNTAX-CHECKED,
// the same way an array is walked without its elements being read. Skipping a
// backslash and whatever followed it accepted `note = """\q"""`, and skipping
// every character accepted a raw U+0001 — both files Codex refuses to load
// ("missing escaped value", "invalid multi-line basic string"), so the scan
// stayed clean, setup appended the network setting, and apply reported success
// on a file that still will not load.
function readMultilineString(source, start) {
  const delimiter = source.slice(start, start + 3);
  const basic = delimiter === '"""';
  let i = start + 3;
  while (i < source.length) {
    if (basic && source[i] === '\\') {
      const escape = readEscape(source, i, true);
      if (escape < 0) return { problem: 'MALFORMED_VALUE' };
      i = escape;
      continue;
    }
    if (source.startsWith(delimiter, i)) {
      i += 3;
      // TOML permits up to two extra closing quotes as content.
      let extra = 0;
      while (extra < 2 && source[i] === delimiter[0]) {
        i++;
        extra++;
      }
      return { end: i };
    }
    // A `'''` block defines no escapes, so its backslashes reach here as the
    // ordinary content they are; only the control characters are checked.
    if (forbiddenControl(source, i, true)) return { problem: 'MALFORMED_VALUE' };
    i++;
  }
  return { problem: 'UNTERMINATED_MULTILINE_STRING' };
}

// Whitespace, newlines, and comments — everything TOML lets you put between an
// array's elements that carries no meaning of its own. Returns -1 for a
// malformed comment and -2 for a bare CR outside CRLF.
function skipCompositeFiller(source, from) {
  let i = from;
  while (i < source.length) {
    const ch = source[i];
    if (ch === ' ' || ch === '\t' || ch === '\n') {
      i++;
      continue;
    }
    if (ch === '\r') {
      if (source[i + 1] === '\n') {
        i += 2;
        continue;
      }
      return -2;
    }
    if (ch === '#') {
      const comment = readComment(source, i);
      // -1, so the caller's own `i >= source.length` guard cannot swallow it.
      if (comment < 0) return -1;
      i = comment;
      continue;
    }
    break;
  }
  return i;
}

// A bare (`true`, `12`, `2024-01-01T00:00:00Z`) value runs to the end of the
// line or to a comment; trailing whitespace is excluded so the value span the
// writer replaces never swallows the spacing before a `#`. Inside a composite a
// `,`, `]`, or `}` ends it too — but a SPACE does not, because a date-time may
// be spelled `1979-05-27 07:32:00Z`. `[1 2]` therefore reads as ONE bare value
// of no TOML shape, which BARE_VALUE_RE refuses, rather than as two elements.
function readBareValue(source, start, inComposite) {
  let i = start;
  while (i < source.length
    && source[i] !== '\n'
    && source[i] !== '#'
    && !(inComposite && COMPOSITE_TERMINATORS.has(source[i]))) i++;
  let end = i;
  if (end > start && source[end - 1] === '\r' && source[end] === '\n') end--;
  while (end > start && (source[end - 1] === ' ' || source[end - 1] === '\t')) end--;
  return end === start ? null : { end };
}

// Arrays and inline tables, walked element by element. Strings are read by
// their own reader and comments skipped, so a `]` inside a quoted path or a `#`
// in a comment still cannot end the value early — and this stays a SYNTAX GATE
// in the sense BARE_VALUE_RE is: it proves the punctuation BETWEEN elements is
// TOML's and records nothing about what it saw, so the value is still carried
// verbatim as `raw` and never interpreted.
//
// Counting brackets alone was not enough. `foo = [1 2]` balances, so the
// scanner called the file valid, setup appended the network setting, and apply
// reported success on a file Codex still refuses to load — the same false
// success a stray token after a value used to produce.
//
// Two shapes TOML 1.0.0 rejects are accepted here deliberately: a trailing
// comma inside an inline table, and a newline between its braces. The 1.1 draft
// admits both and parsers already differ, and of the two ways to be wrong,
// refusing a file the user's Codex loads fine is the worse one — it blocks
// someone DALE could have helped, where accepting it only leaves a file that
// was already broken before DALE read it.
function readArray(source, start, depth) {
  let i = start + 1;
  let expectValue = true;
  while (true) {
    i = skipCompositeFiller(source, i);
    if (i === -1) return { problem: 'MALFORMED_COMMENT' };
    if (i === -2) return { problem: 'MALFORMED_VALUE' };
    if (i >= source.length) return { problem: 'UNTERMINATED_ARRAY' };
    if (source[i] === ']') return { end: i + 1, kind: 'array', value: null };
    if (source[i] === ',') {
      // `[,]`, `[1,,2]` — a separator with no element in front of it.
      if (expectValue) return { problem: 'MALFORMED_VALUE' };
      expectValue = true;
      i++;
      continue;
    }
    // `["a" "b"]` — two elements with no separator between them.
    if (!expectValue) return { problem: 'MALFORMED_VALUE' };
    const value = readValueAt(source, i, true, depth + 1);
    if (value.problem) return value;
    i = value.end;
    expectValue = false;
  }
}

// TOML settles a key ONCE within its scope, as a value or as a table and never
// as both: no two keys may name the same path, and none may name a path another
// already occupies. `{ enabled = true, enabled = false }` and `{ a = 1, a.b = 2 }`
// are both files Codex refuses to load — the second asks for `a` to be an
// integer and a table at once — and so is the same clash spelled across two
// lines of a real `[table]`.
//
// Both scopes are tracked by the tree below, and BOTH refuse globally. An
// inline table's braces are one scope, a real `[table]`'s lines the other, and
// TOML rejects the whole FILE either way: `[other] a = 1` then `a = 2` is
// `duplicate key` to Codex however unrelated `[other]` is to the target, so
// deferring it to a per-target report left the scan clean, let setup append the
// network setting, and reported success on a file that will not load.
//
// The paths are tracked COMPONENT BY COMPONENT, which settles both the identity
// question and the cost question at once.
//
// Identity: a component is compared as what it DECODES to, the same rule
// `parseKeyPath` already applies, so `{ a.b = 1, "a".b = 2 }` is one key twice
// while `{ "a.b" = 1, a.b = 2 }` — one key NAMED `a.b` beside `b` nested in
// `a`, genuinely two different keys — stays two. Comparing whole path strings
// would need the canonical spelling to say the same thing.
//
// Cost: a key costs its own DEPTH in single-component lookups. Both string
// spellings of this check are quadratic — comparing each key against every
// earlier one, or hashing each of a key's prefixes — and the caller hands this
// module files up to 256 KiB: one inline table there holds either ~30,000
// distinct keys or one key ~130,000 components deep. The first cost 3.5
// seconds with the apply lock held; the second exhausted the heap.
function newKeyNode() {
  // `settled`: a key was assigned AT this path. `table`: a dotted key ran
  // THROUGH it, so TOML has already made it a table. Either mark forbids the
  // other — `{ a = 1, a.b = 2 }` asks `a` to be an integer and a table at once,
  // and `{ a.b = 1, a = 2 }` is the same clash written the other way round.
  return { settled: false, table: false, children: new Map() };
}

// Walks one key path into the tree, marking what TOML settles along the way,
// and says how it relates to what the scope already holds:
//
//   'ok'        — a path nothing in this scope has claimed
//   'duplicate' — the SAME path settled twice (`a = 1, a = 2`)
//   'conflict'  — one path settled as a scalar and as a table at once
//                 (`a = 1, a.b = 2`, or the same clash written backwards)
//
// TOML rejects all but the first, and both callers refuse on either. They part
// company only over WHICH problem to record: an inline table has one code for
// everything between its braces, while a real `[table]` tells a duplicate from
// a scalar-versus-table clash by name.
function trackKeyPath(root, components) {
  let node = root;
  for (let i = 0; i < components.length; i++) {
    let child = node.children.get(components[i]);
    if (!child) {
      child = newKeyNode();
      node.children.set(components[i], child);
    }
    const leaf = i === components.length - 1;
    if (child.settled) return leaf ? 'duplicate' : 'conflict';
    if (leaf) {
      if (child.table) return 'conflict';
      child.settled = true;
    } else {
      child.table = true;
    }
    node = child;
  }
  return 'ok';
}

function readInlineTable(source, start, depth) {
  let i = start + 1;
  let expectPair = true;
  // Scoped to THIS table's braces; a nested inline table gets its own root from
  // its own call, so `{ a = { x = 1 }, x = 2 }` is two separate `x` keys.
  const keys = newKeyNode();
  while (true) {
    i = skipCompositeFiller(source, i);
    if (i === -1) return { problem: 'MALFORMED_COMMENT' };
    if (i === -2) return { problem: 'MALFORMED_VALUE' };
    if (i >= source.length) return { problem: 'UNTERMINATED_INLINE_TABLE' };
    if (source[i] === '}') return { end: i + 1, kind: 'inline-table', value: null };
    if (source[i] === ',') {
      if (expectPair) return { problem: 'MALFORMED_VALUE' };
      expectPair = true;
      i++;
      continue;
    }
    if (!expectPair) return { problem: 'MALFORMED_VALUE' };
    const key = parseKeyPath(source, i);
    if (!key) return { problem: 'MALFORMED_VALUE' };
    if (trackKeyPath(keys, key.components) !== 'ok') return { problem: 'MALFORMED_VALUE' };
    const equals = skipInlineWhitespace(source, key.end);
    if (source[equals] !== '=') return { problem: 'MALFORMED_VALUE' };
    const value = readValueAt(source, skipInlineWhitespace(source, equals + 1), true, depth + 1);
    if (value.problem) return value;
    i = value.end;
    expectPair = false;
  }
}

// TOML permits nothing but whitespace and a comment between the end of a value
// (or a table header) and the end of its line.
//
// This check is what keeps a MALFORMED file from being reported as a
// configured one. The delimiter-terminated forms stop at their closing
// character, so `sandbox_mode = "workspace-write" garbage` would otherwise read
// as a clean `workspace-write` while the scanner silently skipped the rest of
// the line — Codex rejects that file outright, so DALE would plan and apply an
// edit that can never take effect and then report success.
//
// Bare values get the equivalent check from BARE_VALUE_RE instead: they
// already run to the comment or the newline, so a stray token cannot escape
// the span, but reading `foo = true garbage` as an uninterpreted `other` would
// still call a file Codex rejects a scannable one.
//
// A comment IS permitted there, and it owes the same control-character rule
// every other span does, so what the line ends with decides WHICH problem this
// is rather than whether there is one. Returns null for a line that ends the
// way TOML ends one.
function lineTailProblem(source, end) {
  const i = skipInlineWhitespace(source, end);
  const ch = source[i];
  if (ch === '#') return readComment(source, i) < 0 ? 'MALFORMED_COMMENT' : null;
  if (ch === undefined || ch === '\n') return null;
  if (ch === '\r') return source[i + 1] === '\n' ? null : 'TRAILING_VALUE_TOKENS';
  return 'TRAILING_VALUE_TOKENS';
}

// A value that ended at its own closing delimiter still owes the rest of its line.
function delimited(source, value) {
  const problem = lineTailProblem(source, value.end);
  return problem ? { problem } : value;
}

// One value, wherever it sits: on its own line, or as an element of a
// composite. `inComposite` decides only where a bare value may end.
function readValueAt(source, start, inComposite, depth) {
  if (depth > MAX_VALUE_DEPTH) return { problem: 'VALUE_TOO_DEEPLY_NESTED' };
  if (source.startsWith('"""', start) || source.startsWith("'''", start)) {
    const block = readMultilineString(source, start);
    if (block.problem) return block;
    return { end: block.end, kind: 'other', value: null };
  }
  if (source[start] === '"' || source[start] === "'") {
    const string = readSingleLineString(source, start);
    if (!string || string.value === null) return { problem: 'MALFORMED_VALUE' };
    // An escaped basic string VALUE stays uninterpreted even though it decoded
    // cleanly. Decoding is required for a KEY, whose decoded form is its
    // identity in TOML and therefore decides whether the target already
    // exists; a value is only ever compared, so the conservative answer —
    // `other`, which makes the caller refuse — costs nothing and keeps this
    // module out of the business of ruling on what a value means.
    return {
      end: string.end,
      kind: string.escaped ? 'other' : 'string',
      value: string.escaped ? null : string.value,
    };
  }
  if (source[start] === '[') return readArray(source, start, depth);
  if (source[start] === '{') return readInlineTable(source, start, depth);
  const bare = readBareValue(source, start, inComposite);
  if (!bare) return { problem: 'MALFORMED_VALUE' };
  const raw = source.slice(start, bare.end);
  if (raw === 'true') return { end: bare.end, kind: 'boolean', value: true };
  if (raw === 'false') return { end: bare.end, kind: 'boolean', value: false };
  if (!BARE_VALUE_RE.test(raw) || !temporalRangesOk(raw)) return { problem: 'MALFORMED_VALUE' };
  return { end: bare.end, kind: 'other', value: null };
}

// A value on its own line owes the rest of that line as well.
function readValue(source, start) {
  const value = readValueAt(source, start, false, 0);
  return value.problem ? value : delimited(source, value);
}

// `a.b."c"` — bare or quoted components, any number of them.
function parseKeyPath(source, start) {
  const components = [];
  let i = start;
  while (true) {
    i = skipInlineWhitespace(source, i);
    const ch = source[i];
    if (ch === '"' || ch === "'") {
      const string = readSingleLineString(source, i);
      // A quoted key's identity is what it DECODES to: TOML reads
      // `"network_access"` and `network_access` as the same key, so
      // recording the source spelling would hide the collision and let the
      // planner insert a second one — a duplicate that invalidates the file.
      if (!string || string.value === null) return null;
      components.push(string.value);
      i = string.end;
    } else {
      let j = i;
      while (j < source.length && BARE_KEY_CHAR_RE.test(source[j])) j++;
      if (j === i) return null;
      components.push(source.slice(i, j));
      i = j;
    }
    i = skipInlineWhitespace(source, i);
    if (source[i] === '.') {
      i++;
      continue;
    }
    return { components, end: i };
  }
}

export function canonicalTomlName(components) {
  return components
    .map((component) => (BARE_KEY_RE.test(component) ? component : JSON.stringify(component)))
    .join('.');
}

function newTable(name, components, kind, headerOffset, bodyStart, headerTerminated) {
  return {
    name,
    components,
    kind,
    headerOffset,
    bodyStart,
    headerTerminated,
    keys: Object.create(null),
    // A real `[table]` settles its keys exactly the way an inline table settles
    // the ones between its braces, so it gets the same component tree. The
    // `keys` map above is keyed by CANONICAL NAME and therefore reads `foo` and
    // `foo.bar` as two unrelated entries; the tree is what sees that the second
    // asks TOML to extend a scalar.
    keyTree: newKeyNode(),
  };
}

// A table header may not run into anything an ancestor table's KEYS already
// settled. `[t]` with `a.b = 1` followed by `[t.a]` is a file Codex refuses to
// load ("duplicate key"): the dotted key already made `t.a` a table, and TOML
// closes a table created that way. `[t] a = 1` then `[t.a]` is the same clash
// against a scalar.
//
// The two ways to end are NOT the same, which is the whole subtlety. A scalar
// stops the header wherever it is met, however much deeper the header goes —
// `[t] a = 1` then `[t.a.b]` is "cannot extend value of type integer with a
// dotted key". A dotted key's TABLE only stops a header that names it exactly:
// `[t] a.b = 1` then `[t.a.c]` loads fine, because that is an ordinary new
// child. Every case was checked against Codex 0.150.1 in both directions.
//
// Only KEY assignments build a tree, so a header-declared table never collides
// with another header: `[a.b]` before `[a]` is the ordinary way to define a
// super-table late, and it still scans.
function keyPathClaims(tree, components, from) {
  let node = tree;
  for (let i = from; i < components.length; i++) {
    node = node.children.get(components[i]);
    if (!node) return false;
    if (node.settled) return true;
  }
  return true;
}

// The ancestors are walked through the DECLARED-TABLE tree rather than looked up
// by name, so a header costs its own depth in single-component lookups. Building
// each prefix's canonical name to index `tables` was quadratic in the header's
// depth, and the maximal single header a 256 KiB file admits — one path of
// ~130,000 components — took 130 SECONDS, reintroducing exactly the cost that
// counting line numbers from zero used to have.
function newDeclaredNode() {
  return { record: null, children: new Map() };
}

// Walks a header's path into the tree, creating what it passes through, and
// returns the node the header names. Whether that node was already SPOKEN FOR
// is the caller's question: `node.record` is the header that holds this path in
// the scope currently open, and null when nothing has claimed it yet.
function declarePath(declared, components) {
  let node = declared;
  for (const component of components) {
    let child = node.children.get(component);
    if (!child) {
      child = newDeclaredNode();
      node.children.set(component, child);
    }
    node = child;
  }
  return node;
}

// The mirror of `tableHeaderConflict`: a KEY may not claim a path a table header
// already declared. `[a.b]` followed by `[a]` and `b = 2` — or `b.c = 2`, or
// `b.d = 2` when only `[a.b.c]` was declared — are all "duplicate key" to Codex.
//
// The first component decides it on its own. The declared tree is a prefix
// tree, so if a header never put that component under this table, nothing
// deeper can be there either; and if it did, TOML has already made the path a
// table, whether the header named it outright or created it on the way to a
// deeper one. A component no header mentioned (`[a.b]` then `[a] c = 2`) is an
// ordinary sibling key and still scans.
function declaredTableClaimsKey(node, components) {
  return Boolean(node?.children.has(components[0]));
}

function tableHeaderConflict(declared, components) {
  let ancestor = declared;
  for (let split = 0; split < components.length; split++) {
    if (ancestor.record && keyPathClaims(ancestor.record.keyTree, components, split)) return true;
    ancestor = ancestor.children.get(components[split]);
    if (!ancestor) return false;
  }
  return false;
}

export function scanToml(text) {
  const source = String(text ?? '');
  const problems = [];
  const tables = Object.create(null);
  const root = newTable(ROOT_TABLE, [], 'table', null, 0, true);
  tables[ROOT_TABLE] = root;
  const declared = newDeclaredNode();
  declared.record = root;
  root.declaredNode = declared;
  let current = root;
  // TextDecoder deliberately retains a UTF-8 BOM for callers that promise
  // byte-preserving edits. TOML permits exactly one of those bytes before the
  // document: start scanning after it, but retain `source` for every stored
  // span, line, hash, and edit. A second leading BOM or one in a syntactic
  // position reaches the normal parser and remains invalid rather than being
  // silently normalised away.
  let index = source.startsWith('\uFEFF') ? 1 : 0;
  const lineAt = newLineCounter(source);

  const fail = (code, offset, message) => {
    problems.push({ code, line: lineAt(offset), message });
  };

  while (index < source.length) {
    const start = skipInlineWhitespace(source, index);
    const ch = source[start];
    if (ch === undefined) break;
    if (ch === '#') {
      if (readComment(source, start) < 0) {
        fail('MALFORMED_COMMENT', start, VALUE_PROBLEM_TEXT.MALFORMED_COMMENT);
      }
      index = afterLine(source, start);
      continue;
    }
    if (ch === '\n') {
      index = start + 1;
      continue;
    }
    if (ch === '\r') {
      if (source[start + 1] === '\n') {
        index = start + 2;
        continue;
      }
      fail('UNEXPECTED_LINE', start, 'bare carriage return is not a valid TOML line break');
      index = afterLine(source, start);
      continue;
    }

    if (ch === '[') {
      const arrayOfTables = source[start + 1] === '[';
      const parsed = parseKeyPath(source, start + (arrayOfTables ? 2 : 1));
      const closing = arrayOfTables ? ']]' : ']';
      const bracket = parsed ? skipInlineWhitespace(source, parsed.end) : -1;
      // A header is delimiter-terminated for the same reason a bracketed value
      // is: `[sandbox_workspace_write] garbage` must be refused, not read as a
      // table DALE would then insert a key into.
      const closed = Boolean(parsed) && source.startsWith(closing, bracket);
      const tail = closed ? lineTailProblem(source, bracket + closing.length) : 'TRAILING_VALUE_TOKENS';
      if (!closed || tail === 'TRAILING_VALUE_TOKENS') {
        fail('MALFORMED_TABLE_HEADER', start, 'a table header could not be parsed');
        index = afterLine(source, start);
        continue;
      }
      // The header itself parsed; only its comment did not. Recording that and
      // reading the header on is what keeps the rest of the scan meaningful —
      // the file is refused either way, but every later line still answers for
      // itself instead of inheriting a header this one never opened.
      if (tail) fail(tail, start, VALUE_PROBLEM_TEXT[tail]);
      const bracketEnd = bracket + closing.length;
      // A header line that runs to EOF without a newline (with or without a
      // trailing comment) has no body line to insert into; the writer adds the
      // newline itself rather than appending onto the header.
      const headerTerminated = endOfLine(source, bracketEnd) < source.length;
      const bodyStart = afterLine(source, bracketEnd);
      const name = canonicalTomlName(parsed.components);
      if (tableHeaderConflict(declared, parsed.components)) {
        fail('TABLE_HEADER_CONFLICT', start, 'a table header runs into a path an earlier key already settled');
      }
      // WHETHER a name is already taken is asked of the declared TREE and not of
      // `tables`, because the name is global and the scope is not. Every
      // `[[array]]` element holds its own set of child tables, so
      // `[[p]] [p.d] [[p]] [p.d]` — the spec's own shape — is one child under
      // each of two elements, while `tables` saw `p.d` twice and called an
      // ordinary file duplicated. That refusal blocked setup on a file the
      // user's Codex loads fine, which is the worse of the two ways to be wrong.
      const node = declarePath(declared, parsed.components);
      const existing = node.record;
      // A repeat is TOML only when BOTH spellings are array-of-tables; every
      // other pairing — `[a]` twice, `[a]` then `[[a]]`, `[[a]]` then `[a]` —
      // is `duplicate key` to Codex, whatever table it names. `[a.b]` before
      // `[a]` is not a repeat at all: two names, and the ordinary way to
      // define a super-table late.
      const repeatedArray = Boolean(existing) && arrayOfTables && existing.kind === 'array-of-tables';
      if (existing && !repeatedArray) {
        fail('DUPLICATE_TABLE', start, 'a table is declared more than once');
      }
      // A path an earlier header only IMPLIED, by naming something under it, is
      // already a table — and TOML lets an array of tables take it over no more
      // than it lets one take over a table declared outright. `[p.d]` then
      // `[[p]]` is `duplicate key` to Codex, and so is `[p.d.e]` then `[[p.d]]`.
      //
      // The plain spelling is NOT the same: `[p.d]` then `[p]` is the ordinary
      // way to define a super-table late and loads, which is why only the array
      // spelling asks this. Children with no record of their own are exactly the
      // implied case — `declarePath` creates a node only along a header's path —
      // and a repeat is excluded above, so an element that re-opens its own
      // array (`[[p.d]]` after `[p.d.e]` in a LATER element) still scans.
      if (arrayOfTables && !existing && node.children.size > 0) {
        fail('DUPLICATE_TABLE', start, 'an array of tables claims a path an earlier table header already made a table');
      }
      if (existing && !arrayOfTables) {
        current = existing;
      } else {
        current = newTable(
          name,
          parsed.components,
          arrayOfTables ? 'array-of-tables' : 'table',
          start,
          bodyStart,
          headerTerminated,
        );
        if (repeatedArray) {
          // A new element CLOSES the previous one. Everything the last element
          // declared beneath this header — child tables, and the keys that made
          // paths into tables — stops existing here, so `[p.d]` is new again and
          // `d = 1` no longer collides with a `[p.d]` from an element ago.
          // Within ONE element every rule still holds: `[p.d]` twice between the
          // same pair of `[[p]]` headers is `duplicate key` to Codex too.
          node.children = new Map();
        }
        node.record = current;
        // The first declaration wins here, which keeps a repeated element's
        // throwaway record and its children out of a lookup that has no scope to
        // narrow by. Nothing the two targets need can be lost that way: a child
        // of an array element carries the array's name as its first component,
        // so it is never `sandbox_mode` or `sandbox_workspace_write` — and a
        // target spelled as the array itself is refused by `tomlTargetProblem`
        // before any entry is read (ARRAY_OF_TABLES, or CONFLICTING_TABLE when
        // an element also declares the key as a table of its own).
        if (!tables[name]) tables[name] = current;
      }
      current.declaredNode = node;
      index = bodyStart;
      continue;
    }

    const key = parseKeyPath(source, start);
    if (!key) {
      fail('MALFORMED_KEY', start, 'a line is neither a comment, a table header, nor a key assignment');
      index = afterLine(source, start);
      continue;
    }
    const equals = skipInlineWhitespace(source, key.end);
    if (source[equals] !== '=') {
      fail('MALFORMED_KEY', start, 'a key assignment is missing its `=`');
      index = afterLine(source, start);
      continue;
    }
    const valueOffset = skipInlineWhitespace(source, equals + 1);
    const value = readValue(source, valueOffset);
    if (value.problem) {
      fail(value.problem, valueOffset, VALUE_PROBLEM_TEXT[value.problem] || 'a value is not one TOML admits');
      break;
    }
    // TOML settles a key once per table, and the canonical-name map below
    // cannot see either way of breaking that rule: a plain duplicate is one
    // name recorded twice, and `foo = 1` followed by `foo.bar = 2` is two
    // different names asking for `foo` to be an integer and a table at once.
    // Codex refuses both files outright ("duplicate key", "cannot extend value
    // of type integer with a dotted key"), so left unchecked the scan stayed
    // clean, the writer appended the network setting, and apply reported
    // success on a file that still will not load.
    const settled = trackKeyPath(current.keyTree, key.components);
    if (settled === 'duplicate') {
      fail('DUPLICATE_KEY', start, 'a key is assigned more than once in the same table');
      index = afterLine(source, value.end);
      continue;
    }
    if (settled === 'conflict' || declaredTableClaimsKey(current.declaredNode, key.components)) {
      fail('KEY_PATH_CONFLICT', start, 'a key is assigned as both a value and a table');
      index = afterLine(source, value.end);
      continue;
    }
    // Nothing can already be recorded under this name: a second assignment of
    // it is exactly the 'duplicate' the line above refused.
    const keyName = canonicalTomlName(key.components);
    current.keys[keyName] = {
      key: keyName,
      components: key.components,
      dotted: key.components.length > 1,
      keyOffset: start,
      keyLength: key.end - start,
      valueOffset,
      valueLength: value.end - valueOffset,
      raw: source.slice(valueOffset, value.end),
      kind: value.kind,
      value: value.value,
      line: lineAt(start),
    };
    index = afterLine(source, value.end);
  }

  return { ok: problems.length === 0, problems, tables };
}

export function tomlEntry(scan, table, key) {
  return scan.tables?.[table]?.keys?.[key] ?? null;
}

// Everything that makes ONE named target unsafe to read or edit, as a coded
// problem the caller can quote. Returns null when the target is safe.
export function tomlTargetProblem(scan, table, key) {
  if (!scan.ok) {
    return {
      code: 'UNSCANNABLE',
      message: `the file uses a construct this reader does not model (${scan.problems[0].code})`,
    };
  }
  const root = scan.tables[ROOT_TABLE];
  if (table !== ROOT_TABLE) {
    const shadowing = root?.keys?.[table];
    if (shadowing) {
      return shadowing.kind === 'inline-table'
        ? { code: 'INLINE_TABLE', message: `[${table}] is written as an inline table` }
        : { code: 'CONFLICTING_KEY', message: `${table} is defined as a plain top-level key` };
    }
    for (const entry of Object.values(root?.keys ?? {})) {
      if (entry.dotted && entry.components[0] === table) {
        return { code: 'DOTTED_KEY', message: `${table}.${key} is written as a top-level dotted key` };
      }
    }
  }
  // A DESCENDANT TABLE HEADER already defines the target key as a table
  // (`[sandbox_workspace_write.network_access]`, or anything nested under it),
  // and TOML lets no scalar assignment coexist with that. Checked before the
  // `!target` bail-out below, because the shape that matters most does not
  // declare `[sandbox_workspace_write]` at all: the scan is clean, the key is
  // in no table, so the target merely looks ABSENT and the writer would append
  // `[sandbox_workspace_write]` + `network_access = true` — producing a file
  // Codex rejects OUTRIGHT, taking every unrelated setting down with it, while
  // apply still reports success. Refusing is the safe answer.
  //
  // Matching on the canonical name is exact, not heuristic: `canonicalTomlName`
  // quotes every component that is not bare, so a bare-spelled prefix can only
  // match a path whose leading components ARE those keys —
  // `[sandbox_workspace_write."network_access.x"]` renders its quotes and
  // cannot collide. A SIBLING table (`[sandbox_workspace_write.writable_roots]`)
  // is not a prefix match and never blocks the edit.
  const targetPath = table === ROOT_TABLE ? key : `${table}.${key}`;
  const conflicting = Object.keys(scan.tables)
    .find((name) => name === targetPath || name.startsWith(`${targetPath}.`));
  if (conflicting !== undefined) {
    return {
      code: 'CONFLICTING_TABLE',
      message: `${targetPath} is already declared as a table, which no ${key} assignment can coexist with`,
    };
  }

  const target = scan.tables[table];
  if (!target) return null;
  // A duplicated table or key is not reported here: TOML rejects the whole
  // FILE over either, wherever it sits, so both are global problems the
  // `!scan.ok` bail-out above has already answered.
  if (target.kind === 'array-of-tables') {
    return { code: 'ARRAY_OF_TABLES', message: `${table} is an array of tables` };
  }
  for (const candidate of Object.values(target.keys)) {
    if (candidate.dotted && candidate.components[0] === key) {
      return { code: 'DOTTED_KEY', message: `${key} is written as a dotted key inside [${table}]` };
    }
  }
  return null;
}

// The three edit shapes, and nothing else. Never reorders, reformats,
// normalises whitespace, or rewrites comments: `replace-value` targets the
// value span alone, so the key's spacing and any trailing comment survive
// byte-for-byte.
export function planBooleanEdit(text, table, key, value) {
  if (typeof value !== 'boolean') {
    throw new TomlEditError('INVALID_VALUE', 'planBooleanEdit writes boolean values only');
  }
  const source = String(text ?? '');
  const scan = scanToml(source);
  const problem = tomlTargetProblem(scan, table, key);
  if (problem) throw new TomlEditError(problem.code, problem.message);

  const target = scan.tables[table];
  const entry = target?.keys?.[key];
  if (entry) {
    if (entry.kind !== 'boolean') {
      throw new TomlEditError('TARGET_NOT_BOOLEAN', `${key} in [${table}] is not a boolean`);
    }
    return {
      kind: 'replace-value',
      offset: entry.valueOffset,
      length: entry.valueLength,
      replacement: String(value),
    };
  }

  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  if (target) {
    return {
      kind: 'insert-key',
      offset: target.bodyStart,
      length: 0,
      // An unterminated header line (a file whose last line IS the header)
      // needs its own newline first, or the key would land on the header.
      replacement: `${target.headerTerminated ? '' : eol}${key} = ${value}${eol}`,
    };
  }

  const separator = source === '' ? '' : source.endsWith('\n') ? eol : `${eol}${eol}`;
  return {
    kind: 'append-table',
    offset: source.length,
    length: 0,
    replacement: `${separator}[${table}]${eol}${key} = ${value}${eol}`,
  };
}

export function applyTomlEdit(text, edit) {
  const source = String(text ?? '');
  return source.slice(0, edit.offset) + edit.replacement + source.slice(edit.offset + edit.length);
}
