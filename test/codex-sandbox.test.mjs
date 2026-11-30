// The READ-ONLY half of #90: the TOML scanner and surgical writer, the Codex
// sandbox posture reader, and doctor's `sandbox.codex-network` finding.
// Nothing here writes to a Codex configuration file — see
// test/setup-sandbox.test.mjs for the approval-gated planner.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { PROJECT_ROOT, initRepo, parseJsonOutput, run, tempDir, write, writeExecutable } from './helpers.mjs';
import { KEY, REAL_WORLD, TABLE, sha256 } from './codex-fixtures.mjs';
import {
  ROOT_TABLE, applyTomlEdit, canonicalTomlName, planBooleanEdit, scanToml, tomlEntry, tomlTargetProblem,
} from '../scripts/toml-lite.mjs';
import {
  MAX_CONFIG_BYTES, codexSandboxEnv, describeCodexNetworkPosture, readCodexConfig,
} from '../scripts/codex-sandbox.mjs';

const DOCTOR = join(PROJECT_ROOT, 'scripts', 'doctor.mjs');

// name → the configured posture it must yield and the edit shape (or refusal
// code) the writer must produce for it.
const CORPUS = [
  { name: 'empty file', text: '', networkAccess: 'absent', mode: 'absent', edit: 'append-table' },
  { name: 'comments only', text: '# nothing but a comment\n', networkAccess: 'absent', mode: 'absent', edit: 'append-table' },
  { name: 'real world', text: REAL_WORLD, networkAccess: 'absent', mode: 'absent', edit: 'append-table' },
  { name: 'CRLF real world', text: REAL_WORLD.replace(/\n/g, '\r\n'), networkAccess: 'absent', mode: 'absent', edit: 'append-table' },
  {
    name: 'no trailing newline',
    text: 'model = "gpt-5.1-codex"',
    networkAccess: 'absent',
    mode: 'absent',
    edit: 'append-table',
  },
  {
    name: 'table present, key absent',
    text: '[sandbox_workspace_write]\nexclude_tmpdir_env_var = true  # keep\n',
    networkAccess: 'absent',
    mode: 'absent',
    edit: 'insert-key',
  },
  {
    name: 'header is the last line without a newline',
    text: 'model = "x"\n[sandbox_workspace_write]',
    networkAccess: 'absent',
    mode: 'absent',
    edit: 'insert-key',
  },
  {
    name: 'header is the last line with a trailing comment',
    text: '[sandbox_workspace_write] # writable roots below',
    networkAccess: 'absent',
    mode: 'absent',
    edit: 'insert-key',
  },
  {
    name: 'key present and false with a trailing comment',
    text: 'sandbox_mode = "workspace-write"\n\n[sandbox_workspace_write]\nnetwork_access =   false   # deliberately off\nwritable_roots = ["/tmp"]\n',
    networkAccess: 'false',
    mode: 'workspace-write',
    edit: 'replace-value',
  },
  {
    name: 'CRLF table present, key absent',
    text: '[sandbox_workspace_write]\r\nexclude_tmpdir_env_var = true\r\n',
    networkAccess: 'absent',
    mode: 'absent',
    edit: 'insert-key',
  },
  {
    name: 'CRLF key present and false with a trailing comment',
    text: 'sandbox_mode = "workspace-write"\r\n\r\n[sandbox_workspace_write]\r\nnetwork_access = false  # off\r\n',
    networkAccess: 'false',
    mode: 'workspace-write',
    edit: 'replace-value',
  },
  {
    name: 'key present and true',
    text: '[sandbox_workspace_write]\nnetwork_access = true\n',
    networkAccess: 'true',
    mode: 'absent',
    edit: null,
  },
  // TOML reads an escaped quoted key as the key it DECODES to, so both of
  // these already assign the target and must be edited in place. Treating the
  // spelling as a distinct key would append a second one — a duplicate that
  // makes the file Codex loads invalid.
  {
    name: 'target table spelled with a quoted-key escape',
    text: '["sandbox_workspace_\\u0077rite"]\nnetwork_access = false\n',
    networkAccess: 'false',
    mode: 'absent',
    edit: 'replace-value',
  },
  {
    name: 'target key spelled with a quoted-key escape',
    text: 'sandbox_mode = "workspace-write"\n[sandbox_workspace_write]\n"network_\\u0061ccess" = false\n',
    networkAccess: 'false',
    mode: 'workspace-write',
    edit: 'replace-value',
  },
  {
    name: 'literal-string read-only mode',
    text: "sandbox_mode = 'read-only'\n",
    networkAccess: 'absent',
    mode: 'other',
    edit: 'append-table',
  },
  {
    name: 'unrelated array of tables repeated',
    text: '[[shell_environment_policy.rules]]\nname = "a"\n\n[[shell_environment_policy.rules]]\nname = "b"\n',
    networkAccess: 'absent',
    mode: 'absent',
    edit: 'append-table',
  },
  // TOML rejects the whole file over a repeated table or key, so these are
  // global problems rather than per-target ones — on the target or anywhere.
  {
    name: 'duplicate target table',
    text: '[sandbox_workspace_write]\nnetwork_access = false\n\n[sandbox_workspace_write]\nwritable_roots = []\n',
    scanOk: false,
    networkAccess: 'unknown',
    mode: 'unknown',
    edit: 'UNSCANNABLE',
  },
  {
    name: 'duplicate target key',
    text: '[sandbox_workspace_write]\nnetwork_access = false\nnetwork_access = false\n',
    scanOk: false,
    networkAccess: 'unknown',
    mode: 'unknown',
    edit: 'UNSCANNABLE',
  },
  {
    name: 'inline-table form',
    text: 'sandbox_workspace_write = { network_access = false }\n',
    networkAccess: 'unknown',
    mode: 'absent',
    edit: 'INLINE_TABLE',
  },
  {
    name: 'top-level dotted key',
    text: 'sandbox_workspace_write.network_access = false\n',
    networkAccess: 'unknown',
    mode: 'absent',
    edit: 'DOTTED_KEY',
  },
  {
    name: 'array-of-tables target',
    text: '[[sandbox_workspace_write]]\nnetwork_access = false\n',
    networkAccess: 'unknown',
    mode: 'absent',
    edit: 'ARRAY_OF_TABLES',
  },
  {
    name: 'non-boolean network_access',
    text: '[sandbox_workspace_write]\nnetwork_access = "yes"\n',
    networkAccess: 'unknown',
    mode: 'absent',
    edit: 'TARGET_NOT_BOOLEAN',
  },
  // A descendant table header already claims the key as a TABLE. Nothing is
  // malformed and the key is in no table, so the target merely looks ABSENT.
  {
    name: 'target key declared as a child table',
    text: '[sandbox_workspace_write.network_access]\nallowed_domains = ["example.com"]\n',
    networkAccess: 'unknown',
    mode: 'absent',
    edit: 'CONFLICTING_TABLE',
  },
  {
    name: 'target key declared as a child table beside the target table',
    text: '[sandbox_workspace_write]\nexclude_tmpdir_env_var = true\n\n[sandbox_workspace_write.network_access]\nallowed_domains = []\n',
    networkAccess: 'unknown',
    mode: 'absent',
    edit: 'CONFLICTING_TABLE',
  },
  {
    name: 'target key declared as an ancestor of a deeper table',
    text: '[sandbox_workspace_write.network_access.proxy]\nurl = "http://127.0.0.1:8080"\n',
    networkAccess: 'unknown',
    mode: 'absent',
    edit: 'CONFLICTING_TABLE',
  },
  {
    name: 'target key declared as an array of child tables',
    text: '[[sandbox_workspace_write.network_access]]\nallowed_domains = []\n',
    networkAccess: 'unknown',
    mode: 'absent',
    edit: 'CONFLICTING_TABLE',
  },
  // A SIBLING child table shares the target's table, not its key, so it is
  // ordinary TOML the edit must still land beside.
  {
    name: 'an unrelated child table of the target table',
    text: '[sandbox_workspace_write.unknown_subtable]\nx = 1\n',
    networkAccess: 'absent',
    mode: 'absent',
    edit: 'append-table',
  },
  {
    name: 'unterminated multi-line string',
    text: 'instructions = """\nnever closed\n',
    scanOk: false,
    networkAccess: 'unknown',
    mode: 'unknown',
    edit: 'UNSCANNABLE',
  },
  {
    name: 'unterminated multi-line array',
    text: 'writable_roots = [\n  "/tmp",\n',
    scanOk: false,
    networkAccess: 'unknown',
    mode: 'unknown',
    edit: 'UNSCANNABLE',
  },
  {
    name: 'a line that is not comment, header, or assignment',
    text: 'model = "x"\nthis line is nonsense\n',
    scanOk: false,
    networkAccess: 'unknown',
    mode: 'unknown',
    edit: 'UNSCANNABLE',
  },
  // Codex rejects each of these outright, so reading a value out of one and
  // then writing to the file would apply an edit that can never take effect.
  {
    name: 'a stray token after a quoted value',
    text: 'sandbox_mode = "workspace-write" trailing-garbage\n',
    scanOk: false,
    networkAccess: 'unknown',
    mode: 'unknown',
    edit: 'UNSCANNABLE',
  },
  {
    name: 'a stray token after an array value',
    text: '[sandbox_workspace_write]\nwritable_roots = ["/tmp"] oops\nnetwork_access = false\n',
    scanOk: false,
    networkAccess: 'unknown',
    mode: 'unknown',
    edit: 'UNSCANNABLE',
  },
  {
    name: 'a stray token after a table header',
    text: '[sandbox_workspace_write] garbage\nnetwork_access = false\n',
    scanOk: false,
    networkAccess: 'unknown',
    mode: 'unknown',
    edit: 'UNSCANNABLE',
  },
  {
    name: 'a bare value of no TOML shape',
    text: '[sandbox_workspace_write]\nexclude_tmpdir_env_var = true garbage\nnetwork_access = false\n',
    scanOk: false,
    networkAccess: 'unknown',
    mode: 'unknown',
    edit: 'UNSCANNABLE',
  },
  {
    name: 'an array whose elements carry no separator',
    text: '[sandbox_workspace_write]\nwritable_roots = ["/tmp" "/var"]\nnetwork_access = false\n',
    scanOk: false,
    networkAccess: 'unknown',
    mode: 'unknown',
    edit: 'UNSCANNABLE',
  },
];

function rawByTarget(scan) {
  const out = {};
  for (const [name, table] of Object.entries(scan.tables)) {
    for (const [key, entry] of Object.entries(table.keys)) out[`${name}::${key}`] = entry.raw;
  }
  return out;
}

test('the TOML scanner models a real Codex configuration without interpreting what it does not need', () => {
  const scan = scanToml(REAL_WORLD);
  assert.equal(scan.ok, true, JSON.stringify(scan.problems));
  // Quoted-dotted and plain headers alike, with their source spelling intact.
  assert.ok('projects."/Users/x/y with spaces"' in scan.tables);
  assert.ok('features' in scan.tables);
  assert.ok('notice.model_migrations' in scan.tables);
  assert.ok('mcp_servers.example.env' in scan.tables);
  // The `"""` block spells out the exact table this feature edits; skipping
  // over it rather than parsing it is the whole point.
  assert.equal(TABLE in scan.tables, false);
  assert.equal('not_a_real_table' in scan.tables, false);
  // Value forms: booleans and plain strings interpreted, everything else
  // carried verbatim.
  const webSearch = tomlEntry(scan, 'features', 'web_search_request');
  assert.deepEqual({ kind: webSearch.kind, value: webSearch.value }, { kind: 'boolean', value: true });
  assert.equal(tomlEntry(scan, '', 'model').value, 'gpt-5.1-codex');
  assert.equal(tomlEntry(scan, 'mcp_servers.example', 'args').kind, 'array');
  // The bracket inside the array's string did not end the value early.
  assert.match(tomlEntry(scan, 'mcp_servers.example', 'args').raw, /@example\/server\]/);
  assert.equal(canonicalTomlName(['projects', '/Users/x/y with spaces']), 'projects."/Users/x/y with spaces"');
});

test('the scanner accepts exactly one leading BOM while retaining original edit spans', () => {
  const bom = '\uFEFF';
  const source = `${bom}model = "x"\n[sandbox_workspace_write]\nnetwork_access = false # keep\n`;
  const scan = scanToml(source);
  assert.equal(scan.ok, true, JSON.stringify(scan.problems));

  const entry = tomlEntry(scan, TABLE, KEY);
  assert.equal(entry.line, 3);
  assert.equal(entry.valueOffset, source.indexOf('false'));
  assert.equal(entry.raw, 'false');

  const edit = planBooleanEdit(source, TABLE, KEY, true);
  assert.deepEqual(edit, {
    kind: 'replace-value',
    offset: source.indexOf('false'),
    length: 'false'.length,
    replacement: 'true',
  });
  assert.equal(applyTomlEdit(source, edit), `${bom}model = "x"\n[sandbox_workspace_write]\nnetwork_access = true # keep\n`);

  // A BOM is content where TOML allows content; it is not globally stripped.
  assert.equal(scanToml(`note = "${bom}"\n# ${bom}\n`).ok, true);
  for (const invalid of [
    `${bom}${bom}model = "x"\n`,
    `model = "x"\n${bom}[sandbox_workspace_write]\n`,
    `[sandbox_workspace_write]\nnetwork_access = ${bom}false\n`,
  ]) {
    assert.equal(scanToml(invalid).ok, false, JSON.stringify(invalid));
  }
});

test('each corpus entry reports the configured posture the planner acts on', () => {
  for (const entry of CORPUS) {
    const scan = scanToml(entry.text);
    assert.equal(scan.ok, entry.scanOk ?? true, `${entry.name}: ${JSON.stringify(scan.problems)}`);
    const posture = describeCodexNetworkPosture({
      env: {},
      config: { path: '/x/config.toml', exists: true, readable: true, raw: entry.text, scan, problem: null, mode: 0o600 },
    });
    assert.equal(posture.networkAccess, entry.networkAccess, `${entry.name} networkAccess`);
    assert.equal(posture.mode, entry.mode, `${entry.name} mode`);
  }
});

test('every planned edit changes exactly its own span and leaves the rest byte-identical', () => {
  for (const entry of CORPUS) {
    if (typeof entry.edit === 'string' && entry.edit === entry.edit.toUpperCase()) {
      assert.throws(
        () => planBooleanEdit(entry.text, TABLE, KEY, true),
        (error) => error.code === entry.edit,
        `${entry.name} must refuse with ${entry.edit}`,
      );
      continue;
    }
    if (entry.edit === null) {
      // Already true: the planner never manufactures a change, so this entry
      // is never handed to the writer. Assert the writer would still be a
      // no-op-shaped value replacement rather than a duplicate insertion.
      assert.equal(planBooleanEdit(entry.text, TABLE, KEY, true).kind, 'replace-value');
      continue;
    }

    const edit = planBooleanEdit(entry.text, TABLE, KEY, true);
    assert.equal(edit.kind, entry.edit, `${entry.name} edit kind`);
    const after = applyTomlEdit(entry.text, edit);

    // Exactly the intended span: putting the original bytes back restores the
    // input, so nothing outside `[offset, offset + length)` moved.
    assert.equal(
      after.slice(0, edit.offset)
        + entry.text.slice(edit.offset, edit.offset + edit.length)
        + after.slice(edit.offset + edit.replacement.length),
      entry.text,
      `${entry.name}: the edit touched bytes outside its span`,
    );

    const rescanned = scanToml(after);
    assert.equal(rescanned.ok, true, `${entry.name}: the result no longer scans`);
    assert.equal(tomlEntry(rescanned, TABLE, KEY).value, true, `${entry.name}: the result does not read as true`);
    assert.equal(tomlTargetProblem(rescanned, TABLE, KEY), null, `${entry.name}: the result is no longer safely editable`);

    // Every unrelated table and key keeps its exact source value, comments and
    // spacing included.
    const before = rawByTarget(scanToml(entry.text));
    const afterRaw = rawByTarget(rescanned);
    for (const [target, raw] of Object.entries(before)) {
      if (target === `${TABLE}::${KEY}`) continue;
      assert.equal(afterRaw[target], raw, `${entry.name}: ${target} changed`);
    }
    for (const comment of entry.text.match(/#[^\n\r]*/g) || []) {
      assert.ok(after.includes(comment), `${entry.name}: comment ${JSON.stringify(comment)} was lost`);
    }
    // A CRLF file stays a CRLF file; an LF file never gains a CR.
    if (entry.text.includes('\r\n')) assert.match(edit.replacement, /\r\n|^true$/);
    else assert.doesNotMatch(after, /\r/);
  }
});

test('applying the writer twice is idempotent and keeps the second run a no-op', () => {
  const once = applyTomlEdit(REAL_WORLD, planBooleanEdit(REAL_WORLD, TABLE, KEY, true));
  const twice = applyTomlEdit(once, planBooleanEdit(once, TABLE, KEY, true));
  assert.equal(twice, once);
});

// Balanced delimiters are not TOML syntax. `foo = [1 2]` balances, so the file
// scanned clean, the writer appended the network setting, and apply reported
// success on a file Codex still REFUSES to load — the same false success a
// stray token after a value used to produce.
test('a composite value whose elements are not separated the way TOML separates them is refused', () => {
  for (const [name, text] of Object.entries({
    'an array missing a comma': 'writable_roots = ["/tmp" "/var"]\n',
    'bare array elements missing a comma': 'retries = [1 2]\n',
    'an empty array element': 'writable_roots = ["/tmp",,"/var"]\n',
    'a comma with no element at all': 'writable_roots = [,]\n',
    'an inline table missing a comma': 'shell_environment_policy = { inherit = "all" ignore = true }\n',
    'an inline-table entry missing its `=`': 'shell_environment_policy = { inherit "all" }\n',
    'an inline-table entry missing its value': 'shell_environment_policy = { inherit = }\n',
    'a nested array missing a comma': 'x = [[1 2], [3]]\n',
    'a nested inline table missing a comma': 'x = [{ a = 1 b = 2 }]\n',
  })) {
    const scan = scanToml(text);
    assert.equal(scan.ok, false, `${name} was accepted`);
    assert.equal(scan.problems[0].code, 'MALFORMED_VALUE', name);
  }

  // A composite that never closes stays the unterminated construct it was.
  for (const [name, [text, code]] of Object.entries({
    'an unterminated array': ['writable_roots = [\n  "/tmp",\n', 'UNTERMINATED_ARRAY'],
    'an unterminated inline table': ['shell_environment_policy = { inherit = "all"\n', 'UNTERMINATED_INLINE_TABLE'],
  })) {
    assert.equal(scanToml(text).problems[0].code, code, name);
  }

  // Walking a composite is the one recursive thing this module does, so a
  // pathological file gets the refusal every other unmodellable shape gets
  // rather than a stack overflow.
  const deep = scanToml(`x = ${'['.repeat(200)}${']'.repeat(200)}\n`);
  assert.equal(deep.ok, false);
  assert.equal(deep.problems[0].code, 'VALUE_TOO_DEEPLY_NESTED');

  // The regression guard that matters for a syntax gate: every composite form a
  // real `config.toml` uses must still scan. Refusing a legitimate file is the
  // worse failure — it blocks a user DALE could have helped.
  for (const [name, text] of Object.entries({
    'an empty array and an empty inline table': 'a = []\nb = {}\n',
    'a trailing comma in an array': 'writable_roots = ["/tmp", "/var",]\n',
    'a multi-line array with comments': 'args = [\n  "-y",  # deliberate\n\n  "@example/server]",\n]\n',
    'nesting of both kinds': 'x = [[1], [2, 3], { a = [4], b = { c = 5 } }]\n',
    'a multi-line string as an element': 'x = ["""\n[not_a_table]\n"""]\n',
    'a date-time whose delimiter is a space': 'x = [1979-05-27 07:32:00Z, 1979-05-27]\n',
    'a dotted key inside an inline table': 'x = { a.b = 1 }\n',
    'CRLF between elements': 'x = [\r\n  1,\r\n  2,\r\n]\r\n',
    // TOML 1.0.0 rejects both of these and its 1.1 draft admits them; parsers
    // differ today, so DALE accepts them rather than refuse a file the user's
    // Codex may well load.
    'a trailing comma in an inline table': 'x = { a = 1, }\n',
    "a newline between an inline table's braces": 'x = {\n  a = 1\n}\n',
  })) {
    const scan = scanToml(text);
    assert.equal(scan.ok, true, `${name} must still scan: ${JSON.stringify(scan.problems)}`);
  }

  // Validating the contents changes nothing about what is RECORDED: a composite
  // value is still carried verbatim and never interpreted.
  const carried = tomlEntry(scanToml('args = [\n  "-y",\n  "@example/server]",\n]\n'), ROOT_TABLE, 'args');
  assert.deepEqual(
    { kind: carried.kind, value: carried.value, raw: carried.raw },
    { kind: 'array', value: null, raw: '[\n  "-y",\n  "@example/server]",\n]' },
  );
});

// Separating the elements correctly is not enough on its own: an inline table
// is self-contained, so `{ enabled = true, enabled = false }` is punctuated
// exactly the way TOML punctuates one and is still a file Codex REFUSES to
// load. Reading each pair and discarding its key left that scanning clean, so
// setup appended the network setting and apply reported success on it.
test('an inline table that settles the same key twice is refused', () => {
  for (const [name, text] of Object.entries({
    'the same key twice': 'shell_environment_policy = { inherit = "all", inherit = "none" }\n',
    'the same dotted key twice': 'x = { a.b = 1, a.b = 2 }\n',
    'a key a later dotted path claims as a table': 'x = { a = 1, a.b = 2 }\n',
    'a dotted path a later key claims as a scalar': 'x = { a.b = 1, a = 2 }\n',
    'an inline table a dotted key tries to extend': 'x = { a = { p = 1 }, a.q = 2 }\n',
    'a dotted path deepened after it was assigned': 'x = { a.b = 1, a.b.c = 2 }\n',
    'a dotted path assigned after it was deepened': 'x = { a.b.c = 1, a.b = 2 }\n',
    'the quoted spelling of a key already settled': 'x = { inherit = 1, "inherit" = 2 }\n',
    'a quoted component of a path already settled': 'x = { a.b = 1, "a".b = 2 }\n',
    'an escaped spelling of a component already settled': 'x = { a.b = 1, "\\u0061".b = 2 }\n',
    'a duplicate nested one brace deeper': 'x = { a = { p = 1, p = 2 } }\n',
    'a duplicate inside an array element': 'x = [{ p = 1, p = 2 }]\n',
  })) {
    const scan = scanToml(text);
    assert.equal(scan.ok, false, `${name} was accepted`);
    assert.equal(scan.problems[0].code, 'MALFORMED_VALUE', name);
  }

  // The regression guard: keys that only LOOK like they collide are distinct in
  // TOML, and refusing a file the user's Codex loads fine is the worse failure.
  for (const [name, text] of Object.entries({
    'sibling dotted keys under one prefix': 'x = { a.b = 1, a.c = 2 }\n',
    'sibling dotted keys two levels down': 'x = { a.b.c = 1, a.b.d = 2 }\n',
    'a bare key that prefixes another without a dot': 'x = { ab = 1, a.b = 2 }\n',
    // `"a.b"` is ONE key whose name contains a dot; `a.b` is `b` inside `a`.
    // Comparing component by component keeps them two keys, not one.
    'a quoted dotted name beside the nested path': 'x = { "a.b" = 1, a.b = 2 }\n',
    'the same key in sibling inline tables': 'x = { a = { p = 1 }, b = { p = 2 } }\n',
    'the same key in a sibling real table': '[a]\np = 1\n[b]\np = 2\n',
    // The tracking is keyed by component, so a name JavaScript treats specially
    // must be an ordinary TOML key.
    'keys named after Object.prototype members': 'x = { __proto__ = 1, constructor = 2, toString = 3 }\n',
  })) {
    const scan = scanToml(text);
    assert.equal(scan.ok, true, `${name} must still scan: ${JSON.stringify(scan.problems)}`);
  }

  // Validating the keys changes nothing about what is RECORDED: an inline table
  // is still carried verbatim and never interpreted.
  const carried = tomlEntry(scanToml('x = { a.b = 1, a.c = 2 }\n'), ROOT_TABLE, 'x');
  assert.deepEqual(
    { kind: carried.kind, value: carried.value, raw: carried.raw },
    { kind: 'inline-table', value: null, raw: '{ a.b = 1, a.c = 2 }' },
  );

  // Both STRING spellings of this check are quadratic, and the largest input
  // the caller hands the module — a 256 KiB `config.toml` — reaches each one's
  // worst case with a LEGITIMATE file. Comparing every key against every
  // earlier one took 3.5 SECONDS on the first shape, with the apply lock held;
  // hashing each of a key's path prefixes exhausted the heap on the second.
  // Both bounds are loose enough not to measure the host and tight enough that
  // quadratic work cannot pass them.
  const bounded = (name, text) => {
    const started = process.hrtime.bigint();
    assert.equal(scanToml(text).ok, true, `${name} must scan`);
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(elapsedMs < 1000, `${name} took ${elapsedMs}ms`);
  };
  const pairs = [];
  for (let size = 0; size < 256 * 1024; size += pairs[pairs.length - 1].length + 1) {
    pairs.push(`k${pairs.length} = 1`);
  }
  bounded(`${pairs.length} distinct inline-table keys`, `x = {${pairs.join(',')}}\n`);
  // The same budget spent on ONE key's depth instead of on the key count.
  const deep = new Array(Math.floor((256 * 1024) / 2) - 8).fill('a').join('.');
  bounded('one inline-table key of the same size in components', `x = { ${deep} = 1 }\n`);
});

// The same rule one line further out. A real `[table]` settles its keys exactly
// the way an inline table settles the ones between its braces, but the scanner
// recorded them in a map keyed by CANONICAL NAME, where `foo` and `foo.bar` are
// two unrelated entries. `foo = 1` followed by `foo.bar = 2` therefore scanned
// clean, the writer appended the network setting, and apply reported success on
// a file Codex still REFUSES to load ("cannot extend value of type integer with
// a dotted key"). Every case below was checked against Codex 0.150.1 itself.
test('a key assigned as both a value and a table makes the whole file unscannable', () => {
  for (const [name, text] of Object.entries({
    'a key a later dotted path claims as a table': '[other]\nfoo = 1\nfoo.bar = 2\n',
    'a dotted path a later key claims as a scalar': '[other]\nfoo.bar = 1\nfoo = 2\n',
    'the same clash in the root table': 'foo = 1\nfoo.bar = 2\n',
    'a dotted path deepened after it was assigned': '[other]\na.b = 1\na.b.c = 2\n',
    'a dotted path assigned after it was deepened': '[other]\na.b.c = 1\na.b = 2\n',
    // Identity is what a component DECODES to, exactly as inside an inline table.
    'the quoted spelling of a key already settled': '[other]\na = 1\n"a".b = 2\n',
    'the clash on the target key itself': '[sandbox_workspace_write]\nnetwork_access = false\nnetwork_access.x = 1\n',
  })) {
    const scan = scanToml(text);
    assert.equal(scan.ok, false, `${name} was accepted`);
    assert.equal(scan.problems[0].code, 'KEY_PATH_CONFLICT', name);
    // An unscannable file is one DALE will not touch, target or no target.
    assert.throws(() => planBooleanEdit(text, TABLE, KEY, true), (error) => error.code === 'UNSCANNABLE', name);
  }

  // The regression guard: keys that only LOOK like they collide are distinct in
  // TOML, and refusing a file the user's Codex loads fine is the worse failure.
  for (const [name, text] of Object.entries({
    'sibling dotted keys under one prefix': '[other]\nfoo.bar = 1\nfoo.baz = 2\n',
    'a bare key that prefixes another without a dot': '[other]\nab = 1\na.b = 2\n',
    // `"a.b"` is ONE key whose name contains a dot; `a.b` is `b` inside `a`.
    'a quoted dotted name beside the nested path': '[other]\n"a.b" = 1\na.b = 2\n',
    'the same key in sibling tables': '[a]\np = 1\n[b]\np = 2\n',
    'an array of tables repeating its keys': '[[r]]\nname = "a"\n[[r]]\nname = "b"\n',
    'keys named after Object.prototype members': '[other]\n__proto__ = 1\nconstructor = 2\ntoString = 3\n',
  })) {
    const scan = scanToml(text);
    assert.equal(scan.ok, true, `${name} must still scan: ${JSON.stringify(scan.problems)}`);
  }

  // The tree belongs to the TABLE, so re-entering one keeps what it settled.
  // Re-entry is itself a duplicate table now, so both problems are recorded —
  // the second is the evidence that the first did not reset the tree.
  const reentered = scanToml('[other]\nfoo = 1\n[t]\nx = 1\n[other]\nfoo.bar = 2\n');
  assert.deepEqual(
    reentered.problems.map((problem) => problem.code),
    ['DUPLICATE_TABLE', 'KEY_PATH_CONFLICT'],
  );

  // A key costs its own depth, not the number of keys before it, in a real
  // table for the same reason it does inside an inline table.
  const dotted = [];
  for (let size = 0; size < 256 * 1024; size += dotted[dotted.length - 1].length + 1) {
    dotted.push(`prefix.k${dotted.length} = 1`);
  }
  const started = process.hrtime.bigint();
  assert.equal(scanToml(`[other]\n${dotted.join('\n')}\n`).ok, true, `${dotted.length} dotted keys must scan`);
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(elapsedMs < 1000, `${dotted.length} dotted keys took ${elapsedMs}ms`);
});

// The same rule again, between a table HEADER and the keys of an ancestor
// table. `[t]` with `a.b = 1` followed by `[t.a]` scanned clean and Codex
// answers "duplicate key": the dotted key already made `t.a` a table, and TOML
// closes a table created that way. The target key has its own protection
// (CONFLICTING_TABLE), so what leaked through was the UNRELATED table — where
// the writer would still append the network setting and apply would still
// report success on a file that cannot load. Every case checked against Codex
// 0.150.1, both directions.
test('a table header naming a path an earlier key already settled is refused', () => {
  for (const [name, text] of Object.entries({
    'a header claiming a scalar key': '[t]\na = 1\n[t.a]\nx = 2\n',
    'a header claiming a dotted key’s table': '[t]\na.b = 1\n[t.a]\nx = 2\n',
    'a header claiming a table two components down': '[t]\na.b.c = 1\n[t.a.b]\nx = 2\n',
    'a header claiming the shallow end of a deep dotted key': '[t]\na.b.c = 1\n[t.a]\nx = 2\n',
    'the same clash at the root': 'a.b = 1\n[a]\nx = 2\n',
    'a root scalar claimed by a header': 'a = 1\n[a]\nx = 2\n',
    'an array-of-tables header claiming a dotted key': '[t]\na.b = 1\n[[t.a]]\nx = 2\n',
    // A SCALAR stops the header wherever it is met, however much deeper the
    // header goes: "cannot extend value of type integer with a dotted key".
    // This is what separates the two ways a walk can end, and reading them as
    // the same rule let these three through.
    'a header extending past a scalar': '[t]\na = 1\n[t.a.b]\nx = 2\n',
    'a header extending past a dotted key’s leaf': '[t]\na.b = 1\n[t.a.b.c]\nx = 2\n',
    'the same past a root scalar': 'a = 1\n[a.b]\nx = 2\n',
  })) {
    const scan = scanToml(text);
    assert.equal(scan.ok, false, `${name} was accepted`);
    assert.equal(scan.problems[0].code, 'TABLE_HEADER_CONFLICT', name);
    assert.throws(() => planBooleanEdit(text, TABLE, KEY, true), (error) => error.code === 'UNSCANNABLE', name);
  }

  // The regression guard, and the reason this is not simply a shared-prefix
  // check: extending a dotted key's table DEEPER is ordinary valid TOML, and so
  // is defining a super-table after its child. Refusing either would block a
  // file the user's Codex loads fine.
  for (const [name, text] of Object.entries({
    'a header extending a dotted table deeper': '[t]\na.b = 1\n[t.a.c]\nx = 2\n',
    'the same one component further out': 'a.b = 1\n[a.c]\nx = 2\n',
    'a sub-table of a table whose keys never named it': '[t]\nx = 1\n[t.sub]\ny = 2\n',
    'a sibling of a dotted key': '[t]\na.b = 1\n[t.other]\nx = 2\n',
    'a super-table defined after its child': '[a.b]\nx = 1\n[a]\ny = 2\n',
    'the same name under an unrelated parent': '[t]\na.b = 1\n[u.a]\nx = 2\n',
    'an array of tables repeating its header': '[[r]]\nname = "a"\n[[r]]\nname = "b"\n',
  })) {
    const scan = scanToml(text);
    assert.equal(scan.ok, true, `${name} must still scan: ${JSON.stringify(scan.problems)}`);
  }

  // The pre-existing per-target answer is untouched: a descendant header that
  // claims the TARGET key still leaves the file scannable and is still reported
  // as CONFLICTING_TABLE, because no key assignment built a tree to collide with.
  const descendant = '[sandbox_workspace_write]\nexclude_tmpdir_env_var = true\n\n[sandbox_workspace_write.network_access]\nallowed_domains = []\n';
  assert.equal(scanToml(descendant).ok, true);
  assert.equal(tomlTargetProblem(scanToml(descendant), TABLE, KEY)?.code, 'CONFLICTING_TABLE');

  // Ancestors are walked through the declared-table tree, not looked up by
  // name: building each prefix's canonical name to index `tables` cost a header
  // its depth SQUARED, and the maximal single header a 256 KiB file admits took
  // 130 seconds — the same quadratic that counting line numbers from zero had.
  const deep = new Array(Math.floor((256 * 1024) / 2) - 8).fill('a').join('.');
  const started = process.hrtime.bigint();
  assert.equal(scanToml(`[${deep}]\nx = 1\n`).ok, true, 'one maximal header must scan');
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(elapsedMs < 1000, `one header of ${deep.length} bytes took ${elapsedMs}ms`);
});

// The mirror of the above, and the last direction this clash can be written: a
// KEY claiming a path a table header already declared. Codex answers "duplicate
// key" to every one of these, and the scan reported them clean.
test('a key claiming a path a table header already declared is refused', () => {
  for (const [name, text] of Object.entries({
    'a scalar naming a declared table': '[a.b]\nx = 1\n[a]\nb = 2\n',
    'a dotted key extending a declared table': '[a.b]\nx = 1\n[a]\nb.c = 2\n',
    'a dotted key under a declared child': '[t.a]\nx = 1\n[t]\na.b = 2\n',
    // A header creates its ancestors on the way past, and TOML treats those
    // implicit super-tables exactly like the one it named outright.
    'a scalar naming an implicit super-table': '[a.b.c]\nx = 1\n[a]\nb = 2\n',
    'a dotted key beside an implicit super-table': '[a.b.c]\nx = 1\n[a]\nb.d = 2\n',
    'a dotted key extending a declared deep table': '[a.b.c]\nx = 1\n[a]\nb.c.e = 2\n',
  })) {
    const scan = scanToml(text);
    assert.equal(scan.ok, false, `${name} was accepted`);
    assert.equal(scan.problems[0].code, 'KEY_PATH_CONFLICT', name);
  }

  // The regression guard: a component no header ever mentioned is an ordinary
  // sibling key, whatever else the table holds.
  for (const [name, text] of Object.entries({
    'an unrelated sibling key': '[a.b]\nx = 1\n[a]\nc = 2\n',
    'a key whose name merely starts the same way': '[a.b]\nx = 1\n[a]\nb2 = 2\n',
    'a super-table defined after its child': '[a.b]\nx = 1\n[a]\ny = 2\n',
    // Order is what TOML judges: the header here comes after the key, which is
    // the shape the per-target CONFLICTING_TABLE answer already owns.
    'a descendant header declared after the key': '[sandbox_workspace_write]\nexclude_tmpdir_env_var = true\n\n[sandbox_workspace_write.network_access]\nallowed_domains = []\n',
  })) {
    const scan = scanToml(text);
    assert.equal(scan.ok, true, `${name} must still scan: ${JSON.stringify(scan.problems)}`);
  }
});

// Recording a key's line number by counting newlines from the START of the file
// made scanning quadratic in the number of assignments, and the shape that
// reaches that worst case is the most ORDINARY file there is — no composite, no
// nesting, nothing unusual to blame. A 256 KiB `config.toml` of one-line
// assignments took SECONDS, and apply rescans with the setup lock held for its
// deterministic rebuild.
test('a file of ordinary assignments scans in time linear in its size', () => {
  const lines = [];
  for (let size = 0; size < 256 * 1024; size += lines[lines.length - 1].length + 1) {
    lines.push(`k${lines.length} = ${lines.length}`);
  }
  const text = `${lines.join('\n')}\n`;
  const started = process.hrtime.bigint();
  const scan = scanToml(text);
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.equal(scan.ok, true, `${lines.length} assignments must scan`);
  assert.equal(Object.keys(scan.tables[ROOT_TABLE].keys).length, lines.length);
  // Loose enough not to measure the host, tight enough that recounting the
  // prefix cannot pass it: that version took seconds on exactly this input.
  assert.ok(elapsedMs < 1000, `${lines.length} assignments took ${elapsedMs}ms`);

  // Counting forward instead of from zero must not move a single line number —
  // for an entry, for a problem, or across the CRLF a real file may use.
  const numbered = scanToml('a = 1\r\n\r\n# comment\r\n[t]\r\nb = 2\r\nbad =\r\n');
  assert.equal(numbered.tables[ROOT_TABLE].keys.a.line, 1);
  assert.equal(numbered.tables.t.keys.b.line, 5);
  assert.equal(numbered.problems[0].line, 6);
});

// A value that stops at its own closing delimiter leaves the rest of the line
// unread. Accepting it would classify a file Codex REFUSES to load as a
// correctly configured one, and DALE would then report a plan applied to it as
// a success that changed nothing.
test('a stray token after a delimited value or header makes the whole file unscannable', () => {
  const rejected = {
    'after a basic string': 'sandbox_mode = "workspace-write" nonsense\n',
    'after a literal string': "sandbox_mode = 'workspace-write' nonsense\n",
    'immediately after the closing quote': 'sandbox_mode = "workspace-write"nonsense\n',
    'after a multi-line string': 'instructions = """\ntext\n""" nonsense\n',
    'after an array': 'writable_roots = ["/tmp"] nonsense\n',
    'after an inline table': 'shell_environment_policy = { inherit = "all" } nonsense\n',
    'a second value on the line': 'sandbox_mode = "workspace-write" other = "x"\n',
  };
  for (const [name, text] of Object.entries(rejected)) {
    const scan = scanToml(text);
    assert.equal(scan.ok, false, `${name} was accepted`);
    assert.equal(scan.problems[0].code, 'TRAILING_VALUE_TOKENS', name);
  }
  for (const [name, text] of Object.entries({
    'after a table header': '[sandbox_workspace_write] nonsense\n',
    'after an array-of-tables header': '[[shell_environment_policy.rules]] nonsense\n',
  })) {
    const scan = scanToml(text);
    assert.equal(scan.ok, false, `${name} was accepted`);
    assert.equal(scan.problems[0].code, 'MALFORMED_TABLE_HEADER', name);
  }

  // What TOML does allow after a value or a header still scans: whitespace, a
  // comment, CRLF, and EOF with no newline at all.
  for (const [name, text] of Object.entries({
    'a trailing comment': 'sandbox_mode = "workspace-write"  # deliberate\n',
    'a commented header': '[sandbox_workspace_write] # writable roots below\n',
    'trailing whitespace': 'sandbox_mode = "workspace-write"\t \n[sandbox_workspace_write]\t \n',
    'CRLF': 'sandbox_mode = "workspace-write"\r\n[sandbox_workspace_write]\r\nwritable_roots = ["/tmp"]  # ok\r\n',
    'no trailing newline': 'sandbox_mode = "workspace-write"',
  })) {
    assert.equal(scanToml(text).ok, true, `${name} must still scan`);
  }
});

// A bare value stops at the comment or the newline, so a stray token can never
// escape its span the way one after a closing quote could — but reading
// `true garbage` as an uninterpreted `other` would still classify a file Codex
// REFUSES to load as a scannable one, and DALE would append a setting to it
// that can never take effect.
test('a bare value of no TOML shape makes the whole file unscannable', () => {
  for (const [name, text] of Object.entries({
    'a stray token after a boolean': 'exclude_tmpdir_env_var = true garbage\n',
    'an unquoted word': 'sandbox_mode = workspace-write\n',
    'a second bare token': 'retries = 3 4\n',
    'a leading-zero integer': 'retries = 0755\n',
    'an unquoted path': 'cwd = /Users/x/y\n',
  })) {
    const scan = scanToml(text);
    assert.equal(scan.ok, false, `${name} was accepted`);
    assert.equal(scan.problems[0].code, 'MALFORMED_VALUE', name);
  }

  // The regression guard that matters for a syntax gate: every bare form the
  // TOML v1.0.0 spec spells out, verbatim from its own examples, must still
  // scan. A gate that refuses a legitimate `config.toml` is the worse failure —
  // it blocks a user DALE could have helped.
  for (const [name, text] of Object.entries({
    'integers': 'a = +99\nb = 0\nc = -17\nd = 1_000\ne = 5_349_221\n',
    'hex, octal, and binary': 'a = 0xDEADBEEF\nb = 0xdead_beef\nc = 0o01234567\nd = 0o755\ne = 0b11010110\n',
    'floats': 'a = +1.0\nb = 3.1415\nc = -0.01\nd = 5e+22\ne = 1e06\nf = -2E-2\ng = 6.626e-34\nh = 224_617.445_991_228\n',
    'inf and nan': 'a = inf\nb = +inf\nc = -inf\nd = nan\ne = +nan\nf = -nan\n',
    'offset date-times': 'a = 1979-05-27T07:32:00Z\nb = 1979-05-27T00:32:00-07:00\nc = 1979-05-27T00:32:00.999999-07:00\n',
    // The delimiter TOML lets you write as a space: internal whitespace in a
    // bare value is not on its own evidence of a stray token.
    'a date-time delimited by a space': 'a = 1979-05-27 07:32:00Z\n',
    'local date-times, dates, and times': 'a = 1979-05-27T07:32:00\nb = 1979-05-27T00:32:00.999999\nc = 1979-05-27\nd = 07:32:00\ne = 00:32:00.999999\n',
    'a comment abutting the value': 'a = 1#no space before the comment\n',
  })) {
    const scan = scanToml(text);
    assert.equal(scan.ok, true, `${name} must still scan: ${JSON.stringify(scan.problems)}`);
  }
});

// RFC 3339's RANGES are part of TOML's grammar, not a semantic layer on top of
// it: `1979-13-45` has the digit shape and is still a file Codex refuses to
// load. Accepting it left the scan clean, so setup appended the network setting
// and apply reported success on a file no TOML parser reads — the same false
// success `foo = [1 2]` and a stray token after a value used to produce.
//
// Every case below was checked against Codex 0.150.1 itself, both directions.
test('a date or time outside the ranges TOML admits makes the whole file unscannable', () => {
  for (const [name, text] of Object.entries({
    // "invalid date, expected month between 01 and 12"
    'a month past 12': 'a = 1979-13-45\n',
    'a month of 00': 'a = 2024-00-01\n',
    // "invalid date, expected day between 01 and 29"
    'a day past the month': 'a = 2024-02-30\n',
    'the 31st of a 30-day month': 'a = 2024-04-31\n',
    'a day of 00': 'a = 2024-01-00\n',
    // The full Gregorian rule: a century is a leap year only every fourth one.
    'the 29th of February in a non-leap year': 'a = 2023-02-29\n',
    'the 29th of February in a skipped century': 'a = 1900-02-29\n',
    // "invalid time, expected hour between 00 and 23"
    'an hour past 23': 'a = 25:99:99\n',
    'a minute past 59': 'a = 07:60:00\n',
    'a second past the leap second': 'a = 07:32:61\n',
    // "invalid offset, expected hours between 00 and 23"
    'an offset hour past 23': 'a = 1979-05-27T07:32:00+99:99\n',
    'an offset minute past 59': 'a = 1979-05-27T07:32:00+00:60\n',
    'an out-of-range time inside a date-time': 'a = 1979-05-27T25:00:00Z\n',
  })) {
    const scan = scanToml(text);
    assert.equal(scan.ok, false, `${name} was accepted`);
    assert.equal(scan.problems[0].code, 'MALFORMED_VALUE', name);
  }

  // The regression guard: checking the ranges must not cost a legitimate file.
  // Refusing one the user's Codex loads fine is the worse way to be wrong.
  for (const [name, text] of Object.entries({
    'the 29th of February in a leap year': 'a = 2024-02-29\n',
    'the 29th of February in a leap century': 'a = 2000-02-29\n',
    'the last day of every month': 'a = 2024-01-31\nb = 2024-04-30\nc = 2024-12-31\n',
    // Codex accepts the leap second even though some parsers do not, and TOML's
    // own ABNF spells the range as 00-60.
    'a leap second': 'a = 07:32:60\nb = 1979-05-27T07:32:60Z\n',
    'the extremes of an offset': 'a = 1979-05-27T07:32:00-23:59\nb = 1979-05-27T07:32:00+00:00\n',
    'a year of all zeroes': 'a = 0000-01-01\n',
    // Neither pattern matches these, so none of them acquires a range to fail.
    'numbers that are not dates at all': 'a = -17\nb = 1_000\nc = 5e+22\nd = 0xDEADBEEF\ne = 224_617.445_991_228\nf = -inf\n',
  })) {
    const scan = scanToml(text);
    assert.equal(scan.ok, true, `${name} must still scan: ${JSON.stringify(scan.problems)}`);
  }
});

// TOML reads `"network_\u0061ccess"` and `network_access` as the SAME key.
// Recording the source spelling as the identity hid that collision from the
// planner, which then inserted a second assignment — a duplicate key or table
// that makes the file Codex loads invalid.
test('a quoted key is identified by what it decodes to, never by its spelling', () => {
  for (const [name, text] of Object.entries({
    'an escaped table header': '["sandbox_workspace_\\u0077rite"]\nnetwork_access = false\n',
    'an escaped key': '[sandbox_workspace_write]\n"network_\\u0061ccess" = false\n',
  })) {
    const scan = scanToml(text);
    assert.equal(scan.ok, true, name);
    assert.equal(tomlEntry(scan, TABLE, KEY).value, false, `${name} is not read as the target`);
    // The edit lands on the assignment already there instead of adding a second.
    const edit = planBooleanEdit(text, TABLE, KEY, true);
    assert.equal(edit.kind, 'replace-value', name);
    const after = applyTomlEdit(text, edit);
    assert.ok(after.includes('\\u00'), `${name}: the source spelling was rewritten`);
    assert.equal(scanToml(after).ok, true, `${name}: the result no longer scans`);
  }

  // Two spellings of one key are now the collision TOML says they are.
  for (const [name, [text, code]] of Object.entries({
    'a key repeated in both spellings': [
      '[sandbox_workspace_write]\nnetwork_access = false\n"network_\\u0061ccess" = true\n', 'DUPLICATE_KEY'],
    'a table repeated in both spellings': [
      '[sandbox_workspace_write]\nx = 1\n["sandbox_workspace_\\u0077rite"]\ny = 2\n', 'DUPLICATE_TABLE'],
  })) {
    assert.equal(scanToml(text).problems[0].code, code, name);
    assert.throws(() => planBooleanEdit(text, TABLE, KEY, true), (error) => error.code === 'UNSCANNABLE', name);
  }

  // Decoding, not refusing: an escaped key in an UNRELATED table never blocks
  // the edit, the same way an unrelated array of tables does not.
  const unrelated = '[projects."/Users/x/caf\\u00e9"]\ntrust_level = "trusted"\n';
  assert.equal(scanToml(unrelated).ok, true);
  assert.ok('projects."/Users/x/café"' in scanToml(unrelated).tables);
  assert.equal(planBooleanEdit(unrelated, TABLE, KEY, true).kind, 'append-table');

  // An escape TOML does not define makes the line malformed — never a key of
  // its own, and never a value read past.
  for (const [name, [text, code]] of Object.entries({
    'an undefined escape in a key': ['"net\\qwork" = false\n', 'MALFORMED_KEY'],
    'an undefined escape in a header': ['["net\\qwork"]\n', 'MALFORMED_TABLE_HEADER'],
    'an undefined escape in a value': ['sandbox_mode = "workspace\\qwrite"\n', 'MALFORMED_VALUE'],
    'a truncated unicode escape': ['sandbox_mode = "\\u12"\n', 'MALFORMED_VALUE'],
    'a lone surrogate half': ['sandbox_mode = "\\ud800"\n', 'MALFORMED_VALUE'],
  })) {
    const scan = scanToml(text);
    assert.equal(scan.ok, false, `${name} was accepted`);
    assert.equal(scan.problems[0].code, code, name);
  }

  // A LITERAL string defines no escapes at all, so a backslash inside one is
  // content and never a reason to refuse.
  const literal = scanToml("'a\\qb' = true\n");
  assert.equal(literal.ok, true);
  assert.deepEqual(Object.values(literal.tables[''].keys).map((entry) => entry.components), [['a\\qb']]);
});

// A `"""` block was SKIPPED rather than syntax-checked, so a backslash and
// whatever followed it were stepped over unread: `instructions = """\q"""`
// scanned clean, the writer appended the network setting, and apply reported
// success on a file Codex answers with "missing escaped value". Checking the
// block also had to fix the opposite error already in the single-line readers,
// which would otherwise have been carried into it — Codex 0.150.1 accepts the
// TOML 1.1 draft's `\e` and `\xHH`, and they were being refused outright.
test('an escape no TOML string defines is refused wherever it is written', () => {
  for (const [name, text] of Object.entries({
    'an undefined escape in a block': 'instructions = """\\q"""\n',
    'a truncated \\u escape in a block': 'instructions = """\\u12"""\n',
    'a truncated \\x escape in a block': 'instructions = """\\x4"""\n',
    'a non-hex \\x escape in a block': 'instructions = """\\xZZ"""\n',
    'a lone surrogate half in a block': 'instructions = """\\ud800"""\n',
    'a scalar past the last one in a block': 'instructions = """\\U00110000"""\n',
    'a backslash with content still left on its line': 'instructions = """a\\ x\nb"""\n',
    'a backslash with nothing after it at all': 'instructions = """a\\',
    // The shape most likely to reach a real file, and the one worth being sure
    // about: `\U` opens the eight-digit escape, so Codex answers a Windows path
    // in a BASIC block with "too few unicode value digits". Refusing it is
    // agreement with Codex, not a new false refusal — the literal spelling
    // below is the one that loads, and it still scans.
    'a Windows path in a basic block': 'instructions = """Use C:\\Users\\me"""\n',
    'a regex in a basic block': 'instructions = """match \\d+ digits"""\n',
  })) {
    const scan = scanToml(text);
    assert.equal(scan.ok, false, `${name} was accepted`);
    assert.equal(scan.problems[0].code, 'MALFORMED_VALUE', name);
  }

  // The regression guard, and the direction this module calls the worse one to
  // be wrong in: every shape here loads in Codex 0.150.1.
  for (const [name, text] of Object.entries({
    'every simple escape in a block': 'instructions = """\\b\\e\\t\\n\\f\\r\\"\\\\"""\n',
    'the three hex widths in a block': 'instructions = """\\x41\\u0041\\U00000041"""\n',
    'the last scalar value': 'instructions = """\\U0010FFFF"""\n',
    'a folded line with spaces before the break': 'instructions = """a\\   \n   b"""\n',
    'a folded line with a tab before the break': 'instructions = """a\\\t\n   b"""\n',
    'a folded line in a CRLF file': 'instructions = """a\\\r\n   b"""\r\n',
    'an escaped quote before the closing delimiter': 'instructions = """a\\""""\n',
    'a backslash in a literal block, which defines no escapes': "instructions = '''a\\qb'''\n",
    'a Windows path in a literal block': "instructions = '''Use C:\\Users\\me'''\n",
    'a regex in a literal block': "instructions = '''match \\d+ digits'''\n",
    'ordinary prose in a basic block': 'instructions = """\nBe concise.\nUse tools.\n"""\n',
    '`\\e` in a single-line string': 'model = "a\\eb"\n',
    '`\\xHH` in a single-line string': 'model = "a\\x41b"\n',
    '`\\e` in a quoted key': '"a\\eb" = 1\n',
    '`\\xHH` in a quoted key': '"a\\x41b" = 1\n',
  })) {
    const scan = scanToml(text);
    assert.equal(scan.ok, true, `${name} must still scan: ${JSON.stringify(scan.problems)}`);
  }

  // A key's identity is what it DECODES to, so the widened set widens that too.
  assert.deepEqual(Object.keys(scanToml('"\\x41" = 1\n"\\u0042" = 2\n').tables[ROOT_TABLE].keys), ['A', 'B']);
});

// Every string form stepped over a raw control character as ordinary content,
// so `model = "a\u0001b"` scanned clean while Codex answers "invalid basic
// string, expected non-double-quote visible characters" — the same false
// success one more time. TAB is the single C0 control TOML admits anywhere; a
// line break is content only inside a block. Both bounds measured against
// Codex 0.150.1 rather than read off the spec.
test('a raw control character no TOML string admits is refused', () => {
  const forms = {
    'a basic string': (ch) => `model = "a${ch}b"\n`,
    'a literal string': (ch) => `model = 'a${ch}b'\n`,
    'a multi-line basic block': (ch) => `instructions = """a${ch}b"""\n`,
    'a multi-line literal block': (ch) => `instructions = '''a${ch}b'''\n`,
    'a quoted key': (ch) => `"a${ch}b" = 1\n`,
  };
  const sweep = (codes, expected) => {
    for (const code of codes) {
      for (const [form, build] of Object.entries(forms)) {
        const label = `U+${code.toString(16).toUpperCase().padStart(4, '0')} in ${form}`;
        assert.equal(scanToml(build(String.fromCharCode(code))).ok, expected, `${label} was not ${expected}`);
      }
    }
  };
  sweep([0x00, 0x01, 0x08, 0x0b, 0x0c, 0x1f, 0x7f], false);
  // Tab, the first printable character, and the first character above the C0
  // range all load in Codex and must all keep scanning.
  sweep([0x09, 0x20, 0x80], true);

  // Each refusal is the problem its own line is, never a value read past.
  for (const [name, [text, code]] of Object.entries({
    'in a value': ['model = "a\u0001b"\n', 'MALFORMED_VALUE'],
    'in a key': ['"a\u0001b" = 1\n', 'MALFORMED_KEY'],
    'in a table header': ['["a\u0001b"]\n', 'MALFORMED_TABLE_HEADER'],
    'in a block': ['instructions = """a\u0001b"""\n', 'MALFORMED_VALUE'],
  })) {
    assert.equal(scanToml(text).problems[0].code, code, name);
  }

  // The non-obvious coupling: a basic string steps over TWO characters on a
  // backslash, so a control character written directly after one never reaches
  // the check above — it is the escape reader that refuses it, as an escape
  // TOML does not define. Both readers must keep answering, or a control
  // character gains a way in through the one door that skips ahead.
  for (const [name, text] of Object.entries({
    'after a backslash in a string': 'x = "a\\\u0001b"\n',
    'after a backslash in a quoted key': '"a\\\u0001b" = 1\n',
    'after a backslash in a block': 'x = """a\\\u0001b"""\n',
    'after a valid escape in a string': 'x = "a\\t\u0001b"\n',
    'after a valid escape in a block': 'x = """a\\t\u0001b"""\n',
    'inside a folded line in a block': 'x = """a\\   \n\u0001b"""\n',
  })) {
    assert.equal(scanToml(text).ok, false, `${name} was accepted`);
  }

  // A line break is content inside a block and nowhere else — and TOML's break
  // is LF or CRLF, so a lone CR is refused even there ("carriage return must be
  // followed by newline").
  assert.equal(scanToml('instructions = """a\nb"""\n').ok, true);
  assert.equal(scanToml('instructions = """a\r\nb"""\r\n').ok, true);
  assert.equal(scanToml("instructions = '''a\r\nb'''\r\n").ok, true);
  assert.equal(scanToml('instructions = """a\rb"""\n').ok, false);
  assert.equal(scanToml('model = "a\nb"\n').ok, false);
});

// A COMMENT is the one span the scanner skips rather than reads, so its bytes
// reached no other check: `x = 1 # note\u0001` scanned clean, setup appended
// the network setting, and apply reported success on a file Codex answers with
// "invalid comment character, expected printable characters". Skipping happens
// in three places — a whole line, the tail of a value or header line, and the
// filler between an array's or an inline table's elements — and a rule enforced
// in two of them is a rule with a door left open. Every bound below was
// measured against Codex 0.150.1.
test('a raw control character no TOML comment admits is refused wherever the comment sits', () => {
  const forms = {
    'a whole-line comment': (ch) => `# note${ch}\nmodel = "x"\n`,
    'a comment after a value': (ch) => `model = "x" # note${ch}\n`,
    'a comment after a table header': (ch) => `[t] # note${ch}\nmodel = "x"\n`,
    'a comment between array elements': (ch) => `roots = [1, # note${ch}\n2]\n`,
    'a comment before an array closes': (ch) => `roots = [1 # note${ch}\n]\n`,
    'a comment between inline-table pairs': (ch) => `t = { a = 1, # note${ch}\nb = 2 }\n`,
    'a comment on the last line, unterminated': (ch) => `model = "x"\n# note${ch}`,
  };
  const sweep = (codes, expected) => {
    for (const code of codes) {
      for (const [form, build] of Object.entries(forms)) {
        const label = `U+${code.toString(16).toUpperCase().padStart(4, '0')} in ${form}`;
        assert.equal(scanToml(build(String.fromCharCode(code))).ok, expected, `${label} was not ${expected}`);
      }
    }
  };
  // DEL is not a C0 control and is refused in a comment all the same; TOML
  // admits `%x09 / %x20-7E / non-ascii` there and nothing else.
  sweep([0x00, 0x01, 0x08, 0x0b, 0x0c, 0x1f, 0x7f], false);
  // Tab, a printable character, and the first character above the C0 range all
  // load in Codex and must all keep scanning.
  sweep([0x09, 0x20, 0x80], true);

  // TOML's break is LF or CRLF, so a CR ENDS a comment only in front of an LF.
  // A lone one is "carriage return must be followed by newline" to Codex.
  assert.equal(scanToml('# note\r\nmodel = "x"\r\n').ok, true);
  assert.equal(scanToml('model = "x" # note\r\n').ok, true);
  assert.equal(scanToml('# note\rmodel = "x"\n').ok, false);

  // Each refusal is named for what it is — a comment — and never mistaken for
  // the value, header, or unterminated composite it sits next to.
  for (const [name, [text, code]] of Object.entries({
    'on its own line': ['# note\u0001\n', 'MALFORMED_COMMENT'],
    'after a value': ['model = "x" # note\u0001\n', 'MALFORMED_COMMENT'],
    'after a table header': ['[t] # note\u0001\n', 'MALFORMED_COMMENT'],
    'inside an array': ['roots = [1, # note\u0001\n2]\n', 'MALFORMED_COMMENT'],
    'inside an inline table': ['t = { a = 1, # note\u0001\nb = 2 }\n', 'MALFORMED_COMMENT'],
  })) {
    assert.equal(scanToml(text).problems[0].code, code, name);
  }

  // A header whose COMMENT is malformed still parses as a header, so the lines
  // under it are read against it rather than against whatever came before.
  const scan = scanToml('[sandbox_workspace_write] # note\u0001\nnetwork_access = true\n');
  assert.equal(scan.ok, false);
  assert.equal(scan.problems.length, 1);
  assert.equal(tomlEntry(scan, TABLE, KEY)?.value, true);

  // And an unscannable file is one DALE will not touch, target or no target.
  assert.throws(
    () => planBooleanEdit('# note\u0001\n', TABLE, KEY, true),
    (error) => error.code === 'UNSCANNABLE',
  );
});

// A duplicated key or table is fatal to the WHOLE file in TOML, not only to a
// target that happens to name it. `[other] a = 1` then `a = 2` was recorded as
// a per-target fact and deferred to `tomlTargetProblem`, so the scan stayed
// clean, setup appended the network setting, and apply reported success on a
// file Codex answers with "duplicate key". Every shape below was checked
// against Codex 0.150.1 in both directions.
test('a key or a table settled twice makes the whole file unscannable', () => {
  for (const [name, [text, code]] of Object.entries({
    'a key repeated in an unrelated table': ['[other]\na = 1\na = 2\n', 'DUPLICATE_KEY'],
    'a key repeated in the root table': ['a = 1\na = 2\n', 'DUPLICATE_KEY'],
    'a dotted key repeated': ['[other]\na.b = 1\na.b = 2\n', 'DUPLICATE_KEY'],
    'a key repeated in its other spelling': ['[other]\na = 1\n"\\u0061" = 2\n', 'DUPLICATE_KEY'],
    'the target key repeated': [
      '[sandbox_workspace_write]\nnetwork_access = false\nnetwork_access = true\n', 'DUPLICATE_KEY'],
    'an unrelated table repeated': ['[other]\nx = 1\n[other]\ny = 2\n', 'DUPLICATE_TABLE'],
    'a table repeated with nothing between': ['[other]\n[other]\n', 'DUPLICATE_TABLE'],
    'a table re-entered after a child of its own': ['[a]\nx = 1\n[a.b]\ny = 2\n[a]\nz = 3\n', 'DUPLICATE_TABLE'],
    'the target table repeated': [
      '[sandbox_workspace_write]\nx = 1\n[sandbox_workspace_write]\ny = 2\n', 'DUPLICATE_TABLE'],
    'a plain table then an array of tables': ['[f]\nx = 1\n[[f]]\ny = 2\n', 'DUPLICATE_TABLE'],
    'an array of tables then a plain table': ['[[f]]\nx = 1\n[f]\ny = 2\n', 'DUPLICATE_TABLE'],
  })) {
    const scan = scanToml(text);
    assert.equal(scan.ok, false, `${name} was accepted`);
    assert.equal(scan.problems[0].code, code, name);
    // An unscannable file is one DALE will not touch, target or no target.
    assert.throws(() => planBooleanEdit(text, TABLE, KEY, true), (error) => error.code === 'UNSCANNABLE', name);
  }

  // The repeats TOML DOES admit. Refusing one would block an edit on a file
  // the user's Codex loads fine, which is the worse way to be wrong.
  for (const [name, text] of Object.entries({
    'a repeated array-of-tables header': '[[f]]\nx = 1\n[[f]]\nx = 2\n',
    'a super-table defined after its child': '[a.b]\nx = 1\n[a]\ny = 2\n',
    'the same key in sibling tables': '[a]\np = 1\n[b]\np = 2\n',
    'the same key in sibling array elements': '[[r]]\nname = "a"\n[[r]]\nname = "b"\n',
    'sibling child tables': '[a.b]\nx = 1\n[a.c]\ny = 2\n',
    'a quoted dotted name beside the nested path': '[other]\n"a.b" = 1\na.b = 2\n',
  })) {
    const scan = scanToml(text);
    assert.equal(scan.ok, true, `${name} must still scan: ${JSON.stringify(scan.problems)}`);
    assert.equal(planBooleanEdit(text, TABLE, KEY, true).kind, 'append-table', name);
  }
});

// A table NAME is global; the scope it is settled in is not. Every `[[array]]`
// element holds its own child tables, so the TOML spec's own shape — a child
// repeated under successive elements — was read as one name declared twice and
// refused. That is the worse way to be wrong: it blocks setup on a file the
// user's Codex loads fine, taking the network setting down with an entirely
// unrelated `[[mcp_servers]]`-style section. Every shape below was measured
// against Codex 0.150.1 in both directions.
test('a child table is settled per array-of-tables element, not once for the file', () => {
  // A new element CLOSES the previous one: its child tables, and the paths its
  // keys made into tables, all stop existing at the next `[[header]]`.
  for (const [name, text] of Object.entries({
    'a child table under two elements': '[[p]]\nname = "a"\n[p.d]\nc = "r"\n[[p]]\nname = "b"\n[p.d]\nc = "b"\n',
    'a dotted key, then that child as a header': '[[p]]\nd.x = 1\n[[p]]\n[p.d]\ny = 2\n',
    'a scalar key, then that child as a header': '[[p]]\nd = 1\n[[p]]\n[p.d]\ny = 2\n',
    'a child header, then that name as a scalar': '[[p]]\n[p.d]\nx = 1\n[[p]]\nd = 1\n',
    'a child header, then that name as a dotted key': '[[p]]\n[p.d]\nx = 1\n[[p]]\nd.y = 2\n',
    'a grandchild header under two elements': '[[p]]\n[p.d.e]\nx = 1\n[[p]]\n[p.d.e]\nx = 2\n',
    'a nested array of tables under two elements': '[[p]]\n[[p.d]]\nx = 1\n[[p]]\n[[p.d]]\nx = 2\n',
    'a child of a NESTED array element': '[[p]]\n[[p.d]]\n[p.d.e]\nx = 1\n[[p.d]]\n[p.d.e]\nx = 2\n',
  })) {
    const scan = scanToml(text);
    assert.equal(scan.ok, true, `${name} must scan: ${JSON.stringify(scan.problems)}`);
    // Unrelated to the target, so the edit it was blocking still goes through.
    assert.equal(planBooleanEdit(text, TABLE, KEY, true).kind, 'append-table', name);
  }

  // WITHIN one element every rule still holds. Scoping a name to the element
  // must not stop it being settled once inside it.
  for (const [name, [text, code]] of Object.entries({
    'the same child header twice in one element': ['[[p]]\n[p.d]\nx = 1\n[p.d]\ny = 2\n', 'DUPLICATE_TABLE'],
    'the element header repeated as a plain table': ['[[p]]\nx = 1\n[p]\ny = 2\n', 'DUPLICATE_TABLE'],
    'a plain table then an array of tables': ['[p]\nx = 1\n[[p]]\ny = 2\n', 'DUPLICATE_TABLE'],
    'a dotted key then that child as a header': ['[[p]]\nd.x = 1\n[p.d]\ny = 2\n', 'TABLE_HEADER_CONFLICT'],
    'a scalar key then that child as a header': ['[[p]]\nd = 1\n[p.d]\ny = 2\n', 'TABLE_HEADER_CONFLICT'],
    'a key repeated inside one element': ['[[p]]\na = 1\na = 2\n', 'DUPLICATE_KEY'],
  })) {
    const scan = scanToml(text);
    assert.equal(scan.ok, false, `${name} was accepted`);
    assert.equal(scan.problems[0].code, code, name);
    assert.throws(() => planBooleanEdit(text, TABLE, KEY, true), (error) => error.code === 'UNSCANNABLE', name);
  }

  // The target itself is unmoved by any of this. `tables` keeps the FIRST
  // record under a name, so a repeated element's entries are not reachable
  // through it — and neither target can be lost that way: a child of an array
  // element carries the array's name as its first component, and a target
  // spelled as the array itself is refused before any entry is read.
  assert.equal(tomlTargetProblem(scanToml(`[[${TABLE}]]\nx = 1\n`), TABLE, KEY)?.code, 'ARRAY_OF_TABLES');
  assert.equal(
    tomlTargetProblem(scanToml(`[[${TABLE}]]\n[${TABLE}.${KEY}]\nx = 1\n[[${TABLE}]]\n[${TABLE}.${KEY}]\ny = 2\n`), TABLE, KEY)?.code,
    'CONFLICTING_TABLE',
  );
  assert.equal(tomlTargetProblem(scanToml('[[sandbox_mode]]\nx = 1\n'), ROOT_TABLE, 'sandbox_mode')?.code, 'CONFLICTING_TABLE');
  // A target-NAMED table nested under someone else's array element is a
  // different path and never blocks the edit.
  const nested = `[[p]]\n[p.${TABLE}]\n${KEY} = true\n`;
  assert.equal(scanToml(nested).ok, true);
  assert.equal(planBooleanEdit(nested, TABLE, KEY, true).kind, 'append-table');

  // A path an earlier header only IMPLIED, by naming something under it, is
  // already a table, and an array of tables may not take it over. Left
  // unchecked this was the familiar false success: the scan stayed clean, setup
  // appended the network setting, and apply reported success on a file Codex
  // answers with `duplicate key`. The PLAIN spelling is deliberately not the
  // same rule — defining a super-table late is ordinary TOML.
  for (const [name, [text, scans]] of Object.entries({
    'a child header, then its parent as an array': ['[p.d]\nx = 1\n[[p]]\ny = 2\n', false],
    'a child header, then its parent as a table': ['[p.d]\nx = 1\n[p]\ny = 2\n', true],
    'an array child, then its parent as an array': ['[[p.d]]\nx = 1\n[[p]]\ny = 2\n', false],
    'an array child, then its parent as a table': ['[[p.d]]\nx = 1\n[p]\ny = 2\n', true],
    'a grandchild header, then the grandparent as an array': ['[p.d.e]\nx = 1\n[[p]]\ny = 2\n', false],
    'a grandchild header, then the parent as an array': ['[p.d.e]\nx = 1\n[[p.d]]\ny = 2\n', false],
    'a parent header, then a child as an array': ['[p]\nx = 1\n[[p.d]]\ny = 2\n', true],
    'an array, then a child of it as an array': ['[[p]]\nx = 1\n[[p.d]]\ny = 2\n', true],
    'implied inside one element': ['[[p]]\n[p.d.e]\nx = 1\n[[p.d]]\ny = 2\n', false],
    'implied, then re-declared in the NEXT element': ['[[p]]\n[p.d.e]\nx = 1\n[[p]]\n[[p.d]]\ny = 2\n', true],
    'an unrelated implied path after an array': ['[[p]]\nx = 1\n[q.r]\ny = 2\n[[q]]\nz = 3\n', false],
    'an array re-opened after a child header': ['[[p]]\n[[p.d]]\n[p.d.e]\nx = 1\n[[p.d]]\ny = 2\n', true],
  })) {
    const scan = scanToml(text);
    assert.equal(scan.ok, scans, `${name} must ${scans ? 'scan' : 'be refused'}: ${JSON.stringify(scan.problems)}`);
    if (!scans) assert.equal(scan.problems[0].code, 'DUPLICATE_TABLE', name);
  }

  // Scoping costs a header its own DEPTH and nothing else. The obvious
  // alternative — keep the global `tables` map and delete every name under the
  // array when an element repeats — is quadratic, and the shape that reaches
  // its worst case is the one below: the map has to stay LARGE while the
  // repeats happen, so the unrelated tables sit OUTSIDE the array. Measured on
  // a 256 KiB file, that sweep took 8.6 SECONDS with the apply lock held, the
  // same cost the line counter and the inline-table key check each had once.
  const parts = [];
  let bytes = 0;
  let unrelated = 0;
  while (bytes < 128 * 1024) { const line = `[q${unrelated++}]\n`; parts.push(line); bytes += line.length; }
  let elements = 0;
  while (bytes < 256 * 1024) { const line = `[[p]]\n[p.d${elements++}]\n`; parts.push(line); bytes += line.length; }
  const text = parts.join('');
  const started = process.hrtime.bigint();
  const scan = scanToml(text);
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.equal(scan.ok, true, `${elements} elements must scan: ${JSON.stringify(scan.problems)}`);
  // Loose enough not to measure the host, tight enough that the sweep — three
  // orders of magnitude slower on exactly this input — cannot pass it.
  assert.ok(elapsedMs < 1000, `${unrelated} tables beside ${elements} array elements took ${elapsedMs}ms`);
});

// TOML defines a key ONCE — as a scalar or as a table, never both. A
// descendant table header is the one conflicting shape where the target looks
// plainly absent: the scan is clean and the key is in no table. Without this
// the writer appended `[sandbox_workspace_write] network_access = true`
// anyway, producing a file Codex rejects OUTRIGHT — every unrelated setting in
// it lost — while apply reported success.
test('a target key already declared as a table is refused, and a sibling table still is not', () => {
  for (const [name, text] of Object.entries({
    'the key as a child table': '[sandbox_workspace_write.network_access]\nallowed_domains = []\n',
    'the key as a child table beside the target table':
      '[sandbox_workspace_write]\nexclude_tmpdir_env_var = true\n\n[sandbox_workspace_write.network_access]\nallowed_domains = []\n',
    'the key as an ancestor of a deeper table': '[sandbox_workspace_write.network_access.proxy]\nurl = "http://127.0.0.1:8080"\n',
    'the key as an array of child tables': '[[sandbox_workspace_write.network_access]]\nallowed_domains = []\n',
  })) {
    // Nothing about the FILE is malformed; only this one target is unwritable.
    assert.equal(scanToml(text).ok, true, name);
    assert.equal(tomlTargetProblem(scanToml(text), TABLE, KEY)?.code, 'CONFLICTING_TABLE', name);
    assert.throws(
      () => planBooleanEdit(text, TABLE, KEY, true),
      (error) => error.code === 'CONFLICTING_TABLE',
      name,
    );
  }

  // The ROOT target gets the same protection: `[sandbox_mode]` leaves the file
  // with no scalar sandbox_mode, so the mode reads unknown rather than absent —
  // and `absent` is a value the planner proceeds on.
  const asTable = scanToml('[sandbox_mode]\nx = 1\n');
  assert.equal(tomlTargetProblem(asTable, ROOT_TABLE, 'sandbox_mode')?.code, 'CONFLICTING_TABLE');
  assert.equal(
    describeCodexNetworkPosture({
      env: {},
      config: { path: '/x/config.toml', exists: true, readable: true, raw: '[sandbox_mode]\nx = 1\n', scan: asTable, problem: null, mode: 0o600 },
    }).mode,
    'unknown',
  );

  // The prefix match is on canonical COMPONENTS, never on raw text: quoting
  // every non-bare component is what keeps a longer name or a quoted component
  // that merely begins with the key from reading as the key itself.
  for (const [name, text] of Object.entries({
    'a sibling child table': '[sandbox_workspace_write.unknown_subtable]\nx = 1\n',
    'a longer bare name': '[sandbox_workspace_write.network_access_list]\nx = 1\n',
    'a quoted component containing the key and a dot': '[sandbox_workspace_write."network_access.proxy"]\nx = 1\n',
    'the same name under an unrelated table': '[other.network_access]\nx = 1\n',
  })) {
    assert.equal(tomlTargetProblem(scanToml(text), TABLE, KEY), null, name);
    assert.equal(planBooleanEdit(text, TABLE, KEY, true).kind, 'append-table', name);
  }
});

test('an unrelated array of tables elsewhere never blocks the edit', () => {
  const text = '[[shell_environment_policy.rules]]\nname = "a"\n\n[[shell_environment_policy.rules]]\nname = "b"\n';
  assert.equal(scanToml(text).ok, true);
  assert.equal(tomlTargetProblem(scanToml(text), TABLE, KEY), null);
});

test('the sandbox environment reader never interprets the CODEX_SANDBOX value', () => {
  // `seatbelt` is only the macOS spelling. Any non-empty value means
  // "sandboxed"; an equality check would disable the feature off-macOS.
  for (const kind of ['seatbelt', 'linux-landlock', 'something-nobody-has-shipped-yet']) {
    assert.deepEqual(
      codexSandboxEnv({ CODEX_SANDBOX: kind, CODEX_SANDBOX_NETWORK_DISABLED: '1' }),
      { inSandbox: true, kind, networkDisabled: true },
    );
  }
  assert.deepEqual(codexSandboxEnv({}), { inSandbox: false, kind: null, networkDisabled: false });
  assert.deepEqual(codexSandboxEnv({ CODEX_SANDBOX: '   ' }), { inSandbox: false, kind: null, networkDisabled: false });
  // The denial marker only counts inside a sandbox, and never on its own.
  assert.equal(codexSandboxEnv({ CODEX_SANDBOX_NETWORK_DISABLED: '1' }).networkDisabled, false);
  assert.equal(codexSandboxEnv({ CODEX_SANDBOX: 'seatbelt', CODEX_SANDBOX_NETWORK_DISABLED: '0' }).networkDisabled, false);
});

function postureFor(env, text) {
  const config = text === null
    ? { path: '/x/config.toml', exists: false, readable: true, raw: '', scan: scanToml(''), problem: null, mode: null }
    : { path: '/x/config.toml', exists: true, readable: true, raw: text, scan: scanToml(text), problem: null, mode: 0o600 };
  return describeCodexNetworkPosture({ env, config });
}

test('posture precedence: the environment says what is true now, the file says what is next', () => {
  const denied = { CODEX_SANDBOX: 'seatbelt', CODEX_SANDBOX_NETWORK_DISABLED: '1' };
  const sandboxed = { CODEX_SANDBOX: 'seatbelt' };
  const enabledFile = '[sandbox_workspace_write]\nnetwork_access = true\n';
  const disabledFile = '[sandbox_workspace_write]\nnetwork_access = false\n';

  // env only
  assert.equal(postureFor(denied, null).state, 'disabled');
  // file only — no sandbox observed says NOTHING about network availability.
  assert.equal(postureFor({}, enabledFile).state, 'not-observable');
  assert.equal(postureFor({}, disabledFile).state, 'not-observable');
  // both agreeing
  assert.equal(postureFor(sandboxed, enabledFile).state, 'enabled');
  // both conflicting — the design centre
  const conflict = postureFor(denied, enabledFile);
  assert.equal(conflict.state, 'conflict');
  assert.equal(conflict.conflict, true);
  // neither: sandboxed, no denial marker, nothing corroborating it
  assert.equal(postureFor(sandboxed, null).state, 'unknown');
  assert.equal(postureFor(sandboxed, disabledFile).state, 'unknown');
  // An unscannable file can never produce `enabled`.
  assert.equal(postureFor(sandboxed, 'x = """\n').state, 'unknown');
  assert.equal(postureFor(sandboxed, 'x = """\n').networkAccess, 'unknown');
});

test('posture carries sandbox_mode as a classification and never as the file value', () => {
  const denied = { CODEX_SANDBOX: 'seatbelt', CODEX_SANDBOX_NETWORK_DISABLED: '1' };
  assert.equal(postureFor(denied, 'sandbox_mode = "workspace-write"\n').mode, 'workspace-write');
  assert.equal(postureFor(denied, 'sandbox_mode = "read-only"\n').mode, 'other');
  assert.equal(postureFor(denied, 'sandbox_mode = "danger-full-access"\n').mode, 'other');
  assert.equal(postureFor(denied, 'model = "x"\n').mode, 'absent');
  assert.equal(postureFor(denied, 'sandbox_mode = 12\n').mode, 'unknown');
  const posture = postureFor(denied, 'sandbox_mode = "read-only"\n');
  assert.equal(JSON.stringify(posture).includes('read-only'), false,
    'the configured value must not appear anywhere in the posture');
});

// A key that is PRESENT but not a boolean is unconfigurable, not unset: the
// planner refuses this exact file with TARGET_NOT_BOOLEAN, so a posture that
// carried no problem sent doctor to a command that answers "no" — and its
// evidence claimed the file "does not set" a key the file plainly sets.
test('a non-boolean network_access reads as unconfigurable rather than as absent', () => {
  const denied = { CODEX_SANDBOX: 'seatbelt', CODEX_SANDBOX_NETWORK_DISABLED: '1' };
  for (const text of [
    'sandbox_mode = "workspace-write"\n[sandbox_workspace_write]\nnetwork_access = "yes"\n',
    '[sandbox_workspace_write]\nnetwork_access = 1\n',
    '[sandbox_workspace_write]\nnetwork_access = ["example.com"]\n',
  ]) {
    const posture = postureFor(denied, text);
    assert.equal(posture.networkAccess, 'unknown', text);
    assert.equal(posture.state, 'disabled', text);
    assert.equal(posture.configProblem, 'NETWORK_ACCESS_NOT_BOOLEAN', text);
    assert.ok(posture.evidence.some((line) => /not true or false/.test(line)), text);
    assert.equal(posture.evidence.some((line) => /does not set/.test(line)), false, text);
    // Still a classification: the configured value never leaves the module.
    assert.equal(/yes|example\.com/.test(JSON.stringify(posture)), false, text);
    assert.throws(
      () => planBooleanEdit(text, TABLE, KEY, true),
      (error) => error.code === 'TARGET_NOT_BOOLEAN',
      text,
    );
  }
});

test('the configuration reader refuses a symlink, a non-regular file, and an oversized file', (t) => {
  const scratch = tempDir('dale-codex-config-');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  assert.equal(readCodexConfig(join(scratch, 'absent-home')).problem, 'HOME_MISSING');

  const home = join(scratch, 'codex');
  mkdirSync(home);
  const absent = readCodexConfig(home);
  assert.deepEqual(
    { exists: absent.exists, readable: absent.readable, sha256: absent.sha256, problem: absent.problem },
    { exists: false, readable: true, sha256: null, problem: null },
  );

  const target = join(home, 'config.toml');
  writeFileSync(join(scratch, 'real.toml'), 'model = "x"\n');
  symlinkSync(join(scratch, 'real.toml'), target);
  assert.equal(readCodexConfig(home).problem, 'SYMLINK');
  rmSync(target);

  mkdirSync(target);
  assert.equal(readCodexConfig(home).problem, 'NOT_REGULAR');
  rmSync(target, { recursive: true });

  writeFileSync(target, `# pad\n${'x'.repeat(MAX_CONFIG_BYTES)}\n`);
  assert.equal(readCodexConfig(home).problem, 'TOO_LARGE');

  writeFileSync(target, 'model = "x"\n');
  const read = readCodexConfig(home);
  assert.equal(read.sha256, sha256('model = "x"\n'));
  assert.equal(read.mode, statSync(target).mode & 0o777);
});

// A `utf8` string read SUBSTITUTES U+FFFD for an undecodable byte instead of
// failing, so the planner hashed and edited a string the file does not say and
// apply would have written that byte back as `EF BF BD` — unrelated content
// rewritten, which is the one thing the surgical writer promises never happens.
// Codex 0.150.1 refuses the file outright anyway ("invalid utf-8 sequence of 1
// bytes from index 5"), so the edit could never have taken effect either.
test('a configuration file that is not valid UTF-8 is refused rather than silently repaired', (t) => {
  const scratch = tempDir('dale-codex-utf8-');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const home = join(scratch, 'codex');
  mkdirSync(home);
  const target = join(home, 'config.toml');

  for (const [name, bytes] of Object.entries({
    'a lone continuation byte in a comment': Buffer.from([0x23, 0x20, 0xff, 0x0a]),
    'a truncated sequence in a string': Buffer.concat([Buffer.from('model = "a'), Buffer.from([0xe2, 0x82]), Buffer.from('"\n')]),
    'an overlong encoding of an ASCII byte': Buffer.concat([Buffer.from('x = 1\n'), Buffer.from([0xc0, 0xaf, 0x0a])]),
    'a surrogate half': Buffer.concat([Buffer.from('x = 1\n'), Buffer.from([0xed, 0xa0, 0x80, 0x0a])]),
  })) {
    writeFileSync(target, bytes);
    const read = readCodexConfig(home);
    assert.equal(read.problem, 'NOT_UTF8', name);
    // Nothing downstream may see a repaired string: no text, no hash, no scan.
    assert.deepEqual({ raw: read.raw, sha256: read.sha256, scan: read.scan }, { raw: null, sha256: null, scan: null }, name);
    assert.equal(describeCodexNetworkPosture({ env: {}, config: read }).configProblem, 'NOT_UTF8', name);
  }

  // A BOM is not an encoding error, and it survives the read the way every
  // other byte does — a decoder that dropped it would rewrite the file just as
  // silently. Codex loads such a file; DALE reads it back byte-for-byte.
  const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('model = "x"\n')]);
  writeFileSync(target, withBom);
  const bom = readCodexConfig(home);
  assert.equal(bom.problem, null);
  assert.deepEqual(Buffer.from(bom.raw, 'utf8'), withBom);
});

// ---------------------------------------------------------------------------
// doctor
// ---------------------------------------------------------------------------

function doctorFixture(t, tracker = { provider: 'markdown' }) {
  const scratch = tempDir('dale-doctor-sandbox-');
  const home = join(scratch, 'home');
  const bin = join(scratch, 'bin');
  const codex = join(scratch, 'codex');
  const repo = initRepo(scratch);
  mkdirSync(home);
  mkdirSync(bin);
  mkdirSync(codex);
  write(join(repo, '.dale.json'), `${JSON.stringify({ tracker, startTaskMode: 'branch', standup: { timeZone: 'UTC' } })}\n`);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  return {
    scratch,
    bin,
    codex,
    config: join(codex, 'config.toml'),
    doctor: (env = {}, extra = ['--json']) => run(process.execPath, [
      DOCTOR, '--repo', repo, '--user-home', home, ...extra,
    ], {
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        CODEX_HOME: codex,
        CODEX_SANDBOX: '',
        CODEX_SANDBOX_NETWORK_DISABLED: '',
        ...env,
      },
    }),
  };
}

const DENIED = { CODEX_SANDBOX: 'seatbelt', CODEX_SANDBOX_NETWORK_DISABLED: '1' };

function sandboxCheck(result) {
  return parseJsonOutput(result).checks.find((item) => item.id === 'sandbox.codex-network');
}

test('doctor reports one fixed finding per Codex sandbox posture and never fails on any of them', (t) => {
  const fixture = doctorFixture(t);
  const cases = [
    ['no sandbox', {}, null, 'pass', /No Codex sandbox was detected/],
    ['denied', DENIED, null, 'warn', /Codex denies outbound network access/],
    ['enabled', { CODEX_SANDBOX: 'seatbelt' }, '[sandbox_workspace_write]\nnetwork_access = true\n', 'pass', /network access is enabled/],
    ['conflict', DENIED, '[sandbox_workspace_write]\nnetwork_access = true\n', 'warn', /already enables sandbox network access/],
    ['inert mode', DENIED, 'sandbox_mode = "read-only"\n', 'warn', /sandbox mode other than workspace-write/],
    ['unverifiable', { CODEX_SANDBOX: 'seatbelt' }, 'model = "x"\n', 'warn', /could not be verified/],
    // Denied, but the file is one DALE will not touch: the repair must not
    // point at a planner that would refuse it.
    ['unscannable', DENIED, 'x = """\nunterminated\n', 'warn', /will not read or edit its configuration file/],
    ['unreadable sandbox_mode', DENIED, 'sandbox_mode = 12\n', 'warn', /will not read or edit its configuration file/],
  ];
  const failures = new Set();
  for (const [name, env, config, status, message] of cases) {
    if (config === null) rmSync(fixture.config, { force: true });
    else write(fixture.config, config);
    const result = fixture.doctor(env);
    const check = sandboxCheck(result);
    assert.equal(check.status, status, `${name}: ${check.message}`);
    assert.match(check.message, message, name);
    assert.equal(check.category, 'sandbox');
    assert.ok(Array.isArray(check.details.limitations) && check.details.limitations.length, `${name} carries evidence`);
    // No configuration file bytes in either output mode.
    const rendered = fixture.doctor(env, []);
    for (const output of [result.stdout, rendered.stdout]) {
      assert.equal(output.includes('read-only'), false, `${name} leaked a configured value`);
      assert.equal(output.includes('unterminated'), false, `${name} leaked file contents`);
    }
    failures.add(parseJsonOutput(result).summary.fail);
  }
  // No posture may move the fail count, so no posture can make doctor exit 1.
  assert.equal(failures.size, 1, `summary.fail varied by posture: ${[...failures]}`);
});

// An automatic recommendation has a narrower evidence gate than the direct,
// intentional desired-state planner: only positive current-session denial plus
// a configurable file can point at a widening command.
test('doctor recommends setup-sandbox only for positive denied-and-configurable posture', (t) => {
  const cases = [
    ['missing setting', DENIED, null, 'warn', /setup-sandbox/, /approve it/],
    ['workspace-write setting absent', DENIED, 'sandbox_mode = "workspace-write"\n', 'warn', /setup-sandbox/, /approve it/],
    ['setting false', DENIED, '[sandbox_workspace_write]\nnetwork_access = false\n', 'warn', /setup-sandbox/, /approve it/],
    ['conflict', DENIED, '[sandbox_workspace_write]\nnetwork_access = true\n', 'warn', null, /Start a new Codex session/],
    ['inert mode', DENIED, 'sandbox_mode = "read-only"\n', 'warn', null, /Change sandbox_mode/],
    ['unscannable configuration', DENIED, 'x = """\nunterminated\n', 'warn', null, /Set \[sandbox_workspace_write\]/],
    ['unreadable configuration shape', DENIED, (fixture) => mkdirSync(fixture.config), 'warn', null, /Set \[sandbox_workspace_write\]/],
    ['unknown posture', { CODEX_SANDBOX: 'seatbelt' }, '[sandbox_workspace_write]\nnetwork_access = false\n', 'warn', null, /Review \[sandbox_workspace_write\]/],
    ['no observed sandbox', {}, '[sandbox_workspace_write]\nnetwork_access = false\n', 'pass', null, null],
  ];
  for (const [name, env, config, status, planner, repair] of cases) {
    const fixture = doctorFixture(t);
    if (config === null) rmSync(fixture.config, { force: true });
    else if (typeof config === 'function') config(fixture);
    else write(fixture.config, config);
    const finding = sandboxCheck(fixture.doctor(env));
    assert.equal(finding.status, status, name);
    if (planner) assert.match(finding.repair, planner, name);
    else assert.doesNotMatch(finding.repair || '', /setup-sandbox/, name);
    if (repair) assert.match(finding.repair || '', repair, name);
  }
});

test('an unreadable Codex configuration keeps its manual non-widening repair', (t) => {
  const fixture = doctorFixture(t);
  // An overlong path makes the local config stat fail deterministically without
  // relying on permission semantics that differ for root test runners.
  const unreadableHome = join(fixture.scratch, 'x'.repeat(300));
  const finding = sandboxCheck(fixture.doctor({ ...DENIED, CODEX_HOME: unreadableHome }));
  assert.equal(finding.status, 'warn');
  assert.doesNotMatch(finding.repair, /setup-sandbox/);
  assert.match(finding.repair, /Set \[sandbox_workspace_write\]/);
});

test('a "no Codex sandbox" pass makes no claim about network availability', (t) => {
  const fixture = doctorFixture(t);
  write(fixture.config, '[sandbox_workspace_write]\nnetwork_access = false\n');
  const check = sandboxCheck(fixture.doctor({}));
  assert.equal(check.status, 'pass');
  assert.equal(check.repair, undefined);
  assert.doesNotMatch(check.message, /network access is (available|enabled)/i);
  assert.match(check.message, /No Codex sandbox was detected/);
});

test('offline skips provider authentication probes while retaining the sandbox finding', (t) => {
  const fixture = doctorFixture(t, { provider: 'github', github: { repository: 'owner/repository' } });
  const log = join(fixture.scratch, 'gh-invocations.log');
  writeExecutable(fixture.bin, 'gh', `echo "$*" >> "${log}"\nexit 1`);
  const result = fixture.doctor(DENIED, ['--offline', '--json']);
  const report = parseJsonOutput(result);
  const check = report.checks.find((item) => item.id === 'sandbox.codex-network');
  const provider = report.checks.find((item) => item.id === 'provider.github.auth');
  assert.equal(check.status, 'warn');
  assert.match(check.message, /Codex denies outbound network access/);
  assert.equal(provider.status, 'warn');
  assert.equal(provider.message, 'Authentication check skipped in offline mode.');
  // `gh --version` is a local tool-floor probe; the auth probe itself never runs.
  assert.equal(existsSync(log) && readFileSync(log, 'utf8').includes('auth status'), false);
});

test('a disabled sandbox retargets the provider unreachable repair while a real rejection is untouched', (t) => {
  const unreachable = doctorFixture(t, { provider: 'clickup', clickup: { listId: 'list-1' } });
  writeExecutable(unreachable.bin, 'cup', "printf '%s\\n' '{\"authenticated\":false,\"error\":\"fetch failed\"}'\nexit 1");

  const sandboxed = parseJsonOutput(unreachable.doctor(DENIED)).checks
    .find((item) => item.id === 'provider.clickup.auth');
  assert.equal(sandboxed.status, 'warn');
  assert.match(sandboxed.repair, /sandbox\.codex-network/);
  // The whole point of #89/#91 still holds: never re-authentication advice.
  assert.doesNotMatch(`${sandboxed.message} ${sandboxed.repair}`, /cup init|cup auth|re-authenticat/i);

  // The GitHub-only conflict override must not change ClickUp's established
  // JSON/fallback classification or its ordinary unreachable repair.
  write(unreachable.config, '[sandbox_workspace_write]\nnetwork_access = true\n');
  const conflicted = parseJsonOutput(unreachable.doctor(DENIED)).checks
    .find((item) => item.id === 'provider.clickup.auth');
  assert.equal(conflicted.status, 'warn');
  assert.doesNotMatch(conflicted.repair, /sandbox\.codex-network/);
  assert.match(conflicted.repair, /Enable network access for the sandbox/);

  const unsandboxed = parseJsonOutput(unreachable.doctor({})).checks
    .find((item) => item.id === 'provider.clickup.auth');
  assert.equal(unsandboxed.status, 'warn');
  assert.doesNotMatch(unsandboxed.repair, /sandbox\.codex-network/);
  assert.match(unsandboxed.repair, /Enable network access for the sandbox/);

  const rejected = doctorFixture(t, { provider: 'clickup', clickup: { listId: 'list-1' } });
  writeExecutable(rejected.bin, 'cup', "printf '%s\\n' '{\"authenticated\":false,\"error\":\"HTTP 401 Unauthorized\"}'\nexit 1");
  const auth = parseJsonOutput(rejected.doctor(DENIED)).checks
    .find((item) => item.id === 'provider.clickup.auth');
  assert.equal(auth.status, 'fail');
  assert.match(auth.repair, /cup init/);
  assert.doesNotMatch(auth.repair, /sandbox\.codex-network/);
});

test('positive Codex denial makes GitHub authentication unverified without exposing gh output', (t) => {
  const fixture = doctorFixture(t, { provider: 'github', github: { repository: 'owner/repository' } });
  const token = 'ghp_provider_controlled_0123456789';
  const ghOutput = [
    'Failed to log in to github.com account fixture',
    `The token in the config is invalid token ${token}`,
    'To re-authenticate, run: gh auth login',
  ].join('\\n');
  writeExecutable(fixture.bin, 'gh', `printf '%s\\n' '${ghOutput}' >&2\nexit 1`);

  const sandboxed = fixture.doctor(DENIED);
  const sandboxedReport = parseJsonOutput(sandboxed);
  const sandboxFinding = sandboxedReport.checks.find((item) => item.id === 'sandbox.codex-network');
  const providerFinding = sandboxedReport.checks.find((item) => item.id === 'provider.github.auth');
  assert.equal(sandboxFinding.status, 'warn');
  assert.equal(providerFinding.status, 'warn');
  assert.match(providerFinding.message, /could not be reached, so authentication could not be verified/);
  assert.match(providerFinding.repair, /sandbox\.codex-network/);
  assert.match(providerFinding.repair, /outside the sandbox/);
  assert.doesNotMatch(`${providerFinding.message} ${providerFinding.repair}`, /gh auth login|re-authenticat/i);

  // Renderers receive only fixed findings, never provider-controlled text.
  const human = fixture.doctor(DENIED, []);
  for (const output of [sandboxed.stdout, human.stdout]) {
    for (const leak of [token, 'Failed to log in', 'invalid token', 'gh auth login']) {
      assert.equal(output.includes(leak), false, `doctor output leaked ${leak}`);
    }
  }

  // A file that already says true does not weaken the process-level denial:
  // this is a restart/override conflict, not evidence that gh reached GitHub.
  write(fixture.config, '[sandbox_workspace_write]\nnetwork_access = true\n');
  const conflicted = parseJsonOutput(fixture.doctor(DENIED)).checks;
  assert.equal(conflicted.find((item) => item.id === 'sandbox.codex-network').status, 'warn');
  const conflictFinding = conflicted.find((item) => item.id === 'provider.github.auth');
  assert.equal(conflictFinding.status, 'warn');
  assert.match(conflictFinding.repair, /sandbox\.codex-network/);
  assert.doesNotMatch(`${conflictFinding.message} ${conflictFinding.repair}`, /gh auth login|re-authenticat/i);

  const missing = doctorFixture(t, { provider: 'github', github: { repository: 'owner/repository' } });
  const missingBin = join(missing.scratch, 'missing-gh-bin');
  mkdirSync(missingBin);
  const realGit = run('/usr/bin/env', ['which', 'git']).stdout.trim();
  assert.ok(realGit, 'the fixture requires Git while intentionally omitting gh');
  symlinkSync(realGit, join(missingBin, 'git'));
  const missingFinding = parseJsonOutput(missing.doctor({ ...DENIED, PATH: missingBin })).checks
    .find((item) => item.id === 'provider.github.auth');
  assert.equal(missingFinding.status, 'fail');
  assert.match(missingFinding.repair, /Install gh, then run gh auth login/);

  const unsandboxed = doctorFixture(t, { provider: 'github', github: { repository: 'owner/repository' } });
  writeExecutable(unsandboxed.bin, 'gh', `printf '%s\\n' '${ghOutput}' >&2\nexit 1`);
  const rejected = parseJsonOutput(unsandboxed.doctor({})).checks
    .find((item) => item.id === 'provider.github.auth');
  assert.equal(rejected.status, 'fail');
  assert.equal(rejected.message, 'GitHub CLI authentication is missing or invalid.');
  assert.equal(rejected.repair, 'Run gh auth login; credentials must stay in the official CLI flow.');
});

test('doctor answers the sandbox question without asking codex anything', (t) => {
  const fixture = doctorFixture(t);
  const log = join(fixture.scratch, 'codex-invocations.log');
  writeExecutable(fixture.bin, 'codex', `echo "$*" >> "${log}"\nexit 0`);
  write(fixture.config, '[sandbox_workspace_write]\nnetwork_access = false\n');
  const check = sandboxCheck(fixture.doctor(DENIED, ['--offline', '--json']));
  assert.equal(check.status, 'warn');
  // `codex --version` is the pre-existing local tool-floor probe. What must
  // never appear is `codex doctor`, which answers the same question by running
  // live reachability probes against a third party — unusable from a read-only,
  // offline-capable doctor.
  assert.deepEqual([...new Set(readFileSync(log, 'utf8').trim().split('\n'))], ['--version']);
});
