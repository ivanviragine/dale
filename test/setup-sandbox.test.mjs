// The WRITE half of #90: the approval-gated `plan` / `apply` pair for
// `[sandbox_workspace_write] network_access`. The read-only scanner, posture
// reader, and doctor finding are covered in test/codex-sandbox.test.mjs.

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { PROJECT_ROOT, parseJsonOutput, run, tempDir, write } from './helpers.mjs';
import { applyTomlEdit, scanToml } from '../scripts/toml-lite.mjs';
import { KEY, REAL_WORLD, SECRET, TABLE, sha256 } from './codex-fixtures.mjs';

const SETUP_SANDBOX = join(PROJECT_ROOT, 'scripts', 'setup-sandbox.mjs');

function sandboxFixture(t, prefix = 'dale-setup-sandbox-') {
  const scratch = tempDir(prefix);
  const codex = join(scratch, 'codex');
  const home = join(scratch, 'home');
  mkdirSync(codex);
  mkdirSync(home);
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const config = join(codex, 'config.toml');
  return {
    scratch,
    codex,
    home,
    config,
    seed: (text, mode = 0o644) => write(config, text, mode),
    // The sandbox markers are pinned so the fixture, not the ambient host,
    // decides the posture: this suite has to pass from inside a real Codex
    // sandbox too.
    plan: (env = {}, args = []) => run(process.execPath, [
      SETUP_SANDBOX, 'plan', '--codex-home', codex, '--user-home', home, ...args,
    ], { env: { CODEX_SANDBOX: '', CODEX_SANDBOX_NETWORK_DISABLED: '', ...env } }),
    apply: (plan, env = {}) => run(process.execPath, [SETUP_SANDBOX, 'apply'], {
      input: JSON.stringify(plan),
      env: { CODEX_SANDBOX: '', CODEX_SANDBOX_NETWORK_DISABLED: '', ...env },
    }),
  };
}

function resign(plan) {
  const { planHash, ...unsigned } = plan;
  return { ...unsigned, planHash: sha256(JSON.stringify(unsigned)) };
}

test('the planner proposes the change with full evidence and no unrelated file contents', (t) => {
  const fixture = sandboxFixture(t);
  fixture.seed(REAL_WORLD);
  const result = fixture.plan();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const plan = parseJsonOutput(result);

  assert.equal(plan.operation, 'apply-codex-sandbox-network');
  assert.equal(plan.readOnly, true);
  assert.equal(plan.restartRequired, true);
  assert.equal(plan.writes.length, 1);
  const [proposed] = plan.writes;
  assert.equal(proposed.path, fixture.config);
  assert.equal(proposed.existed, true);
  assert.equal(proposed.beforeSha256, sha256(REAL_WORLD));
  assert.equal(proposed.beforeMode, '0644');
  assert.equal(proposed.afterMode, '0644');
  assert.deepEqual(proposed.changes, { table: TABLE, key: KEY, before: 'absent', after: true });
  assert.equal(proposed.edit.replacement, '\n[sandbox_workspace_write]\nnetwork_access = true\n');
  assert.equal(proposed.afterSha256, sha256(applyTomlEdit(REAL_WORLD, proposed.edit)));
  assert.ok(Number.isInteger(proposed.beforeIdentity.device) && Number.isInteger(proposed.beforeIdentity.inode));

  // NOTHING from the file itself — an `[mcp_servers.*.env]` API key least of
  // all — reaches the plan the agent will hold in its transcript.
  for (const leak of [SECRET, 'gpt-5.1-codex', 'trust_level', 'web_search_request', 'not_a_real_table']) {
    assert.equal(result.stdout.includes(leak), false, `plan stdout leaked ${leak}`);
  }
});

test('the planner never manufactures a change when the file already says true', (t) => {
  const fixture = sandboxFixture(t);
  fixture.seed('[sandbox_workspace_write]\nnetwork_access = true\n');
  const plan = parseJsonOutput(fixture.plan());
  assert.deepEqual(plan.writes, []);
  // A plan that changes nothing does not require a restart either.
  assert.equal(plan.restartRequired, false);

  const applied = fixture.apply(plan);
  assert.equal(applied.status, 0, applied.stdout);
  const result = parseJsonOutput(applied);
  assert.deepEqual(
    { noChanges: result.noChanges, applied: result.applied, restartRequired: result.restartRequired },
    { noChanges: true, applied: [], restartRequired: false },
  );
});

test('the direct desired-state planner may plan absent or false settings without observable denial', (t) => {
  const cases = [
    ['absent', 'model = "x"\n', 1],
    ['false', '[sandbox_workspace_write]\nnetwork_access = false\n', 1],
    ['true', '[sandbox_workspace_write]\nnetwork_access = true\n', 0],
  ];
  for (const [name, source, writeCount] of cases) {
    const fixture = sandboxFixture(t, 'dale-setup-sandbox-direct-');
    fixture.seed(source);
    const plan = parseJsonOutput(fixture.plan());
    assert.equal(plan.posture.state, 'not-observable', name);
    assert.equal(plan.writes.length, writeCount, name);
  }
});

test('BOM-bearing sandbox plans preserve retained-source spans, hashes, bytes, and idempotence', (t) => {
  const bom = '\uFEFF';
  const cases = [
    ['absent', `${bom}model = "x"\n# unrelated\n`, 'append-table'],
    ['false', `${bom}[sandbox_workspace_write]\nnetwork_access = false # keep\n`, 'replace-value'],
    ['true', `${bom}[sandbox_workspace_write]\nnetwork_access = true\n`, null],
  ];
  for (const [name, source, kind] of cases) {
    const fixture = sandboxFixture(t, 'dale-setup-sandbox-bom-');
    fixture.seed(source, 0o600);
    const beforeBytes = Buffer.from(source, 'utf8');
    const plan = parseJsonOutput(fixture.plan());
    assert.equal(readFileSync(fixture.config).subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), true, name);

    if (!kind) {
      assert.deepEqual(plan.writes, [], name);
      assert.equal(fixture.apply(plan).status, 0, name);
      assert.deepEqual(readFileSync(fixture.config), beforeBytes, name);
      continue;
    }

    const [write] = plan.writes;
    assert.equal(write.edit.kind, kind, name);
    assert.equal(write.beforeSha256, sha256(source), name);
    assert.equal(write.afterSha256, sha256(applyTomlEdit(source, write.edit)), name);
    assert.equal(write.edit.offset, kind === 'append-table' ? source.length : source.indexOf('false'), name);

    assert.equal(fixture.apply(plan).status, 0, name);
    const expected = Buffer.from(applyTomlEdit(source, write.edit), 'utf8');
    assert.deepEqual(readFileSync(fixture.config), expected, name);
    assert.equal(statSync(fixture.config).mode & 0o777, 0o600, name);

    const noOp = parseJsonOutput(fixture.plan());
    assert.deepEqual(noOp.writes, [], `${name} second plan`);
    assert.equal(fixture.apply(noOp).status, 0, `${name} second apply`);
    assert.deepEqual(readFileSync(fixture.config), expected, `${name} second apply bytes`);
  }
});

// A no-op plan is not "nothing to do" — it ASSERTS the key is already true,
// and that evidence goes stale the same way a write plan's does. Reporting
// `noChanges: true` for a file that no longer says true is a success an agent
// relays as "already enabled" when it is not.
test('apply revalidates a no-op plan and refuses it once the file no longer says true', (t) => {
  const disturbances = {
    'the key was set back to false': '[sandbox_workspace_write]\nnetwork_access = false\n',
    'the key was removed': '[sandbox_workspace_write]\nwritable_roots = ["/tmp"]\n',
    'the file was emptied': '',
    'the sandbox mode became inert': 'sandbox_mode = "read-only"\n',
  };
  for (const [name, replacement] of Object.entries(disturbances)) {
    const fixture = sandboxFixture(t, 'dale-setup-sandbox-noop-');
    fixture.seed('[sandbox_workspace_write]\nnetwork_access = true\n');
    const plan = parseJsonOutput(fixture.plan());
    assert.deepEqual(plan.writes, [], name);

    fixture.seed(replacement);
    const rejected = fixture.apply(plan);
    assert.equal(rejected.status, 2, `${name} was accepted: ${rejected.stdout}`);
    assert.equal(parseJsonOutput(rejected).ok, false, name);
    assert.equal(readFileSync(fixture.config, 'utf8'), replacement, `${name} wrote to the file`);
  }
});

// The likely first-run shape: Codex has a home from earlier sessions but has
// never written a config.toml. Creating the file inside an EXISTING Codex home
// is allowed; creating the home itself is not.
test('a Codex home with no configuration file gets one at 0600', (t) => {
  const fixture = sandboxFixture(t);
  const plan = parseJsonOutput(fixture.plan());
  const [proposed] = plan.writes;
  assert.equal(proposed.existed, false);
  assert.equal(proposed.beforeSha256, null);
  assert.equal(proposed.beforeMode, null);
  assert.equal(proposed.afterMode, '0600');
  assert.equal(proposed.edit.kind, 'append-table');
  assert.equal(proposed.edit.replacement, '[sandbox_workspace_write]\nnetwork_access = true\n');

  assert.equal(fixture.apply(plan).status, 0);
  assert.equal(readFileSync(fixture.config, 'utf8'), '[sandbox_workspace_write]\nnetwork_access = true\n');
  // The file can hold `[mcp_servers.*.env]` secrets later, so a file DALE
  // creates starts owner-only.
  assert.equal(statSync(fixture.config).mode & 0o777, 0o600);
});

test('the planner refuses every shape it will not write, and writes nothing', (t) => {
  const cases = [
    ['sandbox_workspace_write = { network_access = false }\n', {}, 'CODEX_CONFIG_INLINE_TABLE'],
    ['sandbox_workspace_write.network_access = false\n', {}, 'CODEX_CONFIG_DOTTED_KEY'],
    ['[sandbox_workspace_write.network_access]\nallowed_domains = []\n', {}, 'CODEX_CONFIG_CONFLICTING_TABLE'],
    ['[sandbox_workspace_write]\nnetwork_access = "yes"\n', {}, 'CODEX_CONFIG_TARGET_NOT_BOOLEAN'],
    ['instructions = """\nunterminated\n', {}, 'CODEX_CONFIG_UNSCANNABLE'],
    // A duplicated table or key makes the whole file one TOML rejects, so it
    // reaches the user through the scan gate rather than as a target problem.
    ['[sandbox_workspace_write]\nnetwork_access = false\n\n[sandbox_workspace_write]\n', {}, 'CODEX_CONFIG_UNSCANNABLE'],
    ['[other]\na = 1\na = 2\n', {}, 'CODEX_CONFIG_UNSCANNABLE'],
    ['sandbox_mode = "read-only"\n', {}, 'CODEX_SANDBOX_MODE_INERT'],
    ['sandbox_mode = 12\n', {}, 'CODEX_SANDBOX_MODE_UNKNOWN'],
    [
      '[sandbox_workspace_write]\nnetwork_access = true\n',
      { CODEX_SANDBOX: 'seatbelt', CODEX_SANDBOX_NETWORK_DISABLED: '1' },
      'CODEX_SANDBOX_OVERRIDE',
    ],
  ];
  for (const [text, env, code] of cases) {
    const fixture = sandboxFixture(t, 'dale-setup-sandbox-refuse-');
    fixture.seed(text);
    const result = fixture.plan(env);
    // A refusal is a FAILURE exit, so a plan that will not be applied can
    // never be piped into apply and reported as a success.
    assert.equal(result.status, 2, `${code}: ${result.stdout}`);
    const body = parseJsonOutput(result);
    assert.equal(body.ok, false);
    assert.equal(body.error.code, code, result.stdout);
    assert.ok(body.posture, `${code} must carry its posture evidence`);
    assert.equal(readFileSync(fixture.config, 'utf8'), text, `${code} must leave the file untouched`);
  }
});

test('the override refusal names the exact remaining action instead of claiming success', (t) => {
  const fixture = sandboxFixture(t);
  fixture.seed('[sandbox_workspace_write]\nnetwork_access = true\n');
  const body = parseJsonOutput(fixture.plan({ CODEX_SANDBOX: 'seatbelt', CODEX_SANDBOX_NETWORK_DISABLED: '1' }));
  assert.match(body.error.message, /Start a new Codex session/);
  assert.match(body.error.message, /permission profile.*--profile layer.*managed policy.*--sandbox session flag/);
  assert.equal(body.posture.state, 'conflict');
});

test('the planner refuses a missing Codex home, a symlink, and never creates a Codex home', (t) => {
  const scratch = tempDir('dale-setup-sandbox-paths-');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const home = join(scratch, 'home');
  mkdirSync(home);
  const planFor = (codexHome) => run(process.execPath, [
    SETUP_SANDBOX, 'plan', '--codex-home', codexHome, '--user-home', home,
  ], { env: { CODEX_SANDBOX: '', CODEX_SANDBOX_NETWORK_DISABLED: '' } });

  const absentHome = join(scratch, 'nothing-here');
  const absent = planFor(absentHome);
  assert.equal(absent.status, 2);
  assert.equal(parseJsonOutput(absent).error.code, 'CODEX_HOME_MISSING');
  assert.equal(run('/bin/sh', ['-c', `test -e "${absentHome}" && echo yes || echo no`]).stdout.trim(), 'no');

  const codex = join(scratch, 'codex');
  mkdirSync(codex);
  writeFileSync(join(scratch, 'elsewhere.toml'), 'model = "x"\n');
  symlinkSync(join(scratch, 'elsewhere.toml'), join(codex, 'config.toml'));
  const linked = planFor(codex);
  assert.equal(linked.status, 2);
  assert.equal(parseJsonOutput(linked).error.code, 'CODEX_CONFIG_SYMLINK');
  assert.equal(readFileSync(join(scratch, 'elsewhere.toml'), 'utf8'), 'model = "x"\n');

  // An undecodable byte is a refusal and not a plan. Reading it as a `utf8`
  // string turned it into U+FFFD, so the planner would have proposed a write
  // that rewrote it as `EF BF BD` — on a file Codex refuses to load anyway.
  rmSync(join(codex, 'config.toml'));
  const undecodable = Buffer.concat([Buffer.from('# note '), Buffer.from([0xff]), Buffer.from('\nmodel = "x"\n')]);
  writeFileSync(join(codex, 'config.toml'), undecodable);
  const invalid = planFor(codex);
  assert.equal(invalid.status, 2);
  assert.equal(parseJsonOutput(invalid).error.code, 'CODEX_CONFIG_NOT_UTF8');
  assert.deepEqual(readFileSync(join(codex, 'config.toml')), undecodable);
});

test('apply preserves every unrelated setting, the file mode, and rejects a replay', (t) => {
  const fixture = sandboxFixture(t);
  fixture.seed(REAL_WORLD, 0o600);
  const plan = parseJsonOutput(fixture.plan());
  const applied = fixture.apply(plan);
  assert.equal(applied.status, 0, applied.stdout);
  const result = parseJsonOutput(applied);
  assert.equal(result.noChanges, false);
  assert.equal(result.restartRequired, true);
  assert.deepEqual(result.applied, [{ path: fixture.config, mode: '0600' }]);

  const after = readFileSync(fixture.config, 'utf8');
  assert.equal(after, `${REAL_WORLD}\n[sandbox_workspace_write]\nnetwork_access = true\n`);
  assert.equal(after.startsWith(REAL_WORLD), true, 'unrelated bytes must survive verbatim');
  assert.equal(statSync(fixture.config).mode & 0o777, 0o600);

  // The same plan cannot be replayed: the file it described is gone.
  const replay = fixture.apply(plan);
  assert.equal(replay.status, 2);
  assert.match(parseJsonOutput(replay).error.message, /run plan again/);
});

test('apply rejects every stale or tampered plan without writing', (t) => {
  const other = tempDir('dale-setup-sandbox-other-');
  t.after(() => rmSync(other, { recursive: true, force: true }));
  mkdirSync(join(other, 'codex'));
  writeFileSync(join(other, 'codex', 'config.toml'), 'model = "y"\n');

  const mutations = {
    'tampered plan hash': (plan) => ({ ...plan, planHash: sha256('not the plan') }),
    'mutated inputs with a consistent hash': (plan) => resign({
      ...plan, inputs: { ...plan.inputs, codexHome: join(other, 'codex') },
    }),
    'empty input path': (plan) => resign({ ...plan, inputs: { ...plan.inputs, codexHome: '' } }),
    'a target outside the declared Codex home': (plan) => resign({
      ...plan, writes: [{ ...plan.writes[0], path: join(other, 'codex', 'config.toml') }],
    }),
    'a tampered edit': (plan) => resign({
      ...plan,
      writes: [{
        ...plan.writes[0],
        edit: {
          ...plan.writes[0].edit,
          replacement: '\n[sandbox_workspace_write]\nnetwork_access = true\nwritable_roots = ["/"]\n',
        },
      }],
    }),
    'an unsupported operation': (plan) => resign({ ...plan, operation: 'apply-configuration' }),
    'an invalid result hash': (plan) => resign({ ...plan, writes: [{ ...plan.writes[0], afterSha256: 'nope' }] }),
  };

  for (const [name, mutate] of Object.entries(mutations)) {
    const fixture = sandboxFixture(t, 'dale-setup-sandbox-stale-');
    fixture.seed(REAL_WORLD);
    const plan = parseJsonOutput(fixture.plan());
    const rejected = fixture.apply(mutate(plan));
    assert.equal(rejected.status, 2, `${name} was accepted: ${rejected.stdout}`);
    assert.equal(parseJsonOutput(rejected).ok, false, name);
    assert.equal(readFileSync(fixture.config, 'utf8'), REAL_WORLD, `${name} wrote to the file`);
  }

  // The world changing between plan and apply, in each way the preflight pins.
  const changes = {
    'contents changed since planning': (fixture) => write(fixture.config, `${REAL_WORLD}# added\n`),
    'mode changed since planning': (fixture) => chmodSync(fixture.config, 0o600),
    'physical identity changed since planning': (fixture) => {
      const copy = `${fixture.config}.copy`;
      writeFileSync(copy, REAL_WORLD);
      run('/bin/sh', ['-c', `mv "${copy}" "${fixture.config}"`]);
    },
  };
  for (const [name, disturb] of Object.entries(changes)) {
    const fixture = sandboxFixture(t, 'dale-setup-sandbox-changed-');
    fixture.seed(REAL_WORLD);
    const plan = parseJsonOutput(fixture.plan());
    disturb(fixture);
    const before = readFileSync(fixture.config, 'utf8');
    const rejected = fixture.apply(plan);
    assert.equal(rejected.status, 2, `${name} was accepted: ${rejected.stdout}`);
    assert.match(parseJsonOutput(rejected).error.message, /run plan again/, name);
    assert.equal(readFileSync(fixture.config, 'utf8'), before, `${name} wrote to the file`);
  }
});

test("the apply lock lives in DALE's own directory, never inside the Codex home", (t) => {
  const fixture = sandboxFixture(t);
  fixture.seed(REAL_WORLD);
  const plan = parseJsonOutput(fixture.plan());
  assert.equal(fixture.apply(plan).status, 0);
  // withDirectoryLock creates a real `<lockPath>/owner` tree; DALE must not
  // leave artifacts in another tool's home.
  assert.deepEqual(
    run('/bin/sh', ['-c', `ls -A "${fixture.codex}"`]).stdout.trim().split('\n'),
    ['config.toml'],
  );
  assert.equal(
    run('/bin/sh', ['-c', `test -d "${join(fixture.home, '.dale', 'locks')}" && echo yes || echo no`]).stdout.trim(),
    'yes',
  );
});

// A refusal code is a CLI contract: the setup skill tells the agent what each
// one means and what to relay. A code the skill has never heard of reaches the
// user as a bare identifier with no guidance, which is how a "DALE refused and
// here is why" becomes "DALE failed".
test('every refusal code the planner can emit is documented in the setup skill', () => {
  const source = readFileSync(join(PROJECT_ROOT, 'scripts', 'setup-sandbox.mjs'), 'utf8');
  const skill = readFileSync(join(PROJECT_ROOT, 'skills', 'setup-dale', 'SKILL.md'), 'utf8');
  // A DIGIT is part of a code name — `CODEX_CONFIG_NOT_UTF8`. Matching letters
  // alone silently dropped that one from both directions of the check, which is
  // the one way a coverage guard fails: by passing.
  const codes = new Set([...source.matchAll(/'(CODEX_[A-Z0-9_]+)'/g)].map(([, code]) => code));
  assert.ok(codes.size >= 16, `expected the full refusal vocabulary, found ${codes.size}`);
  for (const code of codes) {
    assert.ok(skill.includes(code), `${code} is not documented in skills/setup-dale/SKILL.md`);
  }
  // And the reverse, which is the direction that actually drifted: promoting a
  // duplicated table or key to a GLOBAL scan problem left the skill still
  // promising `CODEX_CONFIG_DUPLICATE_TABLE` and `CODEX_CONFIG_DUPLICATE_KEY`,
  // which the planner can no longer emit. A refusal code an agent is told to
  // relay must be one it can actually receive.
  for (const code of new Set([...skill.matchAll(/(CODEX_[A-Z0-9_]+)/g)].map(([, code]) => code))) {
    assert.ok(codes.has(code), `${code} is documented but scripts/setup-sandbox.mjs never emits it`);
  }
});

test('setup-sandbox derives default codexHome from --user-home when --codex-home and CODEX_HOME are omitted', (t) => {
  const scratch = tempDir('dale-setup-sandbox-user-home-');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const home = join(scratch, 'custom-home');
  const codex = join(home, '.codex');
  mkdirSync(codex, { recursive: true });
  write(join(codex, 'config.toml'), 'model = "gpt-5"\n', 0o600);
  const result = run(process.execPath, [SETUP_SANDBOX, 'plan', '--user-home', home], {
    env: { CODEX_HOME: '', CODEX_SANDBOX: '', CODEX_SANDBOX_NETWORK_DISABLED: '' },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const plan = parseJsonOutput(result);
  assert.equal(plan.inputs.codexHome, codex);
  assert.equal(plan.configPath, join(codex, 'config.toml'));
});

test('setup-sandbox reports usage for an unknown subcommand and an unknown flag', () => {
  const result = run(process.execPath, [SETUP_SANDBOX, 'definitely-not-a-subcommand']);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /usage:/);
  const unknownFlag = run(process.execPath, [SETUP_SANDBOX, 'plan', '--definitely-not-a-flag']);
  assert.equal(unknownFlag.status, 2);
  assert.equal(parseJsonOutput(unknownFlag).ok, false);
});

test('toml-lite rejects bare carriage returns while continuing to accept valid CRLF', () => {
  const badSamples = [
    '[sandbox_workspace_write]\rnetwork_access = false\n',
    'sandbox_mode = "workspace-write"\rgarbage\n',
    '\rcompletely invalid line\n',
    'arr = [1,\r2]\n',
    'x = true\r # comment\n',
  ];
  for (const sample of badSamples) {
    const scan = scanToml(sample);
    assert.equal(scan.ok, false, `bare CR must be refused: ${JSON.stringify(sample)}`);
  }
  const goodCrlf = 'sandbox_mode = "workspace-write"\r\n[sandbox_workspace_write]\r\nnetwork_access = false\r\n';
  const scanGood = scanToml(goodCrlf);
  assert.equal(scanGood.ok, true);
});
