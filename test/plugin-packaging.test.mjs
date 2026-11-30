import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';

import { PROJECT_ROOT, initRepo, parseJsonOutput, readActivityLog, run, tempDir, write } from './helpers.mjs';

function readJson(relativePath) {
  return JSON.parse(readFileSync(join(PROJECT_ROOT, relativePath), 'utf8'));
}

function frontmatterDescription(relativePath) {
  const content = readFileSync(join(PROJECT_ROOT, relativePath), 'utf8');
  const match = content.match(/^description:\s*(.+)$/m);
  assert.ok(match, `${relativePath} has a frontmatter description`);
  return match[1];
}

function frontmatterAllowedTools(relativePath) {
  const content = readFileSync(join(PROJECT_ROOT, relativePath), 'utf8');
  const match = content.match(/^allowed-tools:\s*(.+)$/m);
  assert.ok(match, `${relativePath} declares allowed-tools`);
  return match[1];
}

test('all host manifests identify the same versioned plugin and bundled skills', () => {
  const pkg = readJson('package.json');
  const manifests = [
    readJson('.codex-plugin/plugin.json'),
    readJson('.claude-plugin/plugin.json'),
    readJson('.cursor-plugin/plugin.json'),
  ];
  for (const manifest of manifests) {
    assert.equal(manifest.name, 'dale');
    assert.equal(manifest.version, pkg.version);
    assert.equal(manifest.skills, './skills/');
    assert.ok(manifest.description);
    assert.equal(manifest.author.name, 'Ivan Viragine');
  }
  assert.ok(existsSync(join(PROJECT_ROOT, 'skills', 'dale', 'SKILL.md')));
  assert.ok(existsSync(join(PROJECT_ROOT, 'skills', 'setup-dale', 'SKILL.md')));
  assert.ok(existsSync(join(PROJECT_ROOT, 'skills', 'setup-dale', 'agents', 'openai.yaml')));
});

test('packaged skill discovery description matches the canonical skill', () => {
  assert.equal(frontmatterDescription('skills/dale/SKILL.md'), frontmatterDescription('SKILL.md'));
  // The stub carries no workflow text of its own — every safety pin below
  // depends on it deferring to the canonical file, so pin the pointer too.
  const stub = readFileSync(join(PROJECT_ROOT, 'skills', 'dale', 'SKILL.md'), 'utf8');
  assert.match(stub, /Read \[`\.\.\/\.\.\/SKILL\.md`\]\(\.\.\/\.\.\/SKILL\.md\) completely and follow it as the canonical workflow/);
});

// #79 P2-3: allowed-tools is a COMMA-separated list. Space separators make a
// comma-splitting host read the whole line as one rule that matches no tool,
// so the declaration grants nothing and every cup/gh/git/node call prompts for
// permission mid-workflow. These two files are the repo's only allowed-tools
// declarations (the alias skills under skills/ carry none) and must stay
// byte-identical on this field, exactly as their descriptions already do.
test('both SKILL.md files declare the same comma-separated allowed-tools', () => {
  const canonical = frontmatterAllowedTools('SKILL.md');
  assert.equal(frontmatterAllowedTools('skills/dale/SKILL.md'), canonical);
  assert.equal(canonical, 'Bash(cup:*), Bash(gh:*), Bash(git:*), Bash(node:*)');
  for (const rule of canonical.split(',')) {
    assert.match(rule.trim(), /^Bash\([a-z]+:\*\)$/, `each comma-separated entry is one parseable rule: ${canonical}`);
  }
});

// #46: host-native aliases are thin entry points, never second
// implementations. They ship as SKILLS rather than as a commands/ directory:
// every host documents skills as the forward path (Claude Code and Cursor
// both label plugin commands legacy, and Codex has no command concept — it
// converts commands into skills at install time), and `skills` is the one
// manifest key all three already declare. Each alias must dispatch into the
// canonical `dale` skill BY NAME — never by filesystem path, which a host
// cannot resolve deterministically and which sent a live probe into a
// different checkout of this repository.
const ALIAS_SKILLS = Object.freeze({
  'dale-today': { workflow: 'today', args: ['--days', '--no-calendar'] },
  'dale-next-task': { workflow: 'next-task', args: ['--days'] },
  'dale-standup': { workflow: 'standup', args: ['--format', '--no-reviews', '--no-calendar'] },
});

test('bundled skills are exactly the canonical pair plus the reviewed aliases', () => {
  // Set equality is the alias inventory: a new user-invocable surface must be
  // a deliberate, reviewed change. It is also what keeps context-heavy
  // lifecycle actions (start-task, finish-task) off one-shot surfaces, and
  // what prevents a second name for setup — `setup-dale` is already
  // slash-invocable on every host that exposes skills.
  const present = readdirSync(join(PROJECT_ROOT, 'skills')).sort();
  assert.deepEqual(present, ['dale', 'setup-dale', ...Object.keys(ALIAS_SKILLS)].sort());

  // …and the set-equality check above only sees skills/. A root-level
  // `agents/openai.yaml` beside the root SKILL.md has exactly the shape Codex
  // reads as one more skill, which is a user-invocable surface this inventory
  // cannot review. One (deleted) used to sit there, already drifted from
  // .codex-plugin/plugin.json's interface block on punctuation.
  assert.equal(existsSync(join(PROJECT_ROOT, 'agents')), false,
    'plugin-root agents/ would declare a skill surface outside the reviewed skills/ inventory');
});

test('alias skills dispatch into the canonical skill without duplicating it', () => {
  for (const [name, spec] of Object.entries(ALIAS_SKILLS)) {
    const contents = readFileSync(join(PROJECT_ROOT, 'skills', name, 'SKILL.md'), 'utf8');
    assert.match(contents, /^---\n[\s\S]*?\n---\n/, `${name}: has frontmatter`);
    assert.match(contents, /^description: \S.*$/m, `${name}: has a discovery description`);
    // Claude Code resolves a skill under both its directory name and its
    // frontmatter name, so divergence would silently create a second alias.
    assert.match(contents, new RegExp(`^name: ${name}$`, 'm'), `${name}: frontmatter name matches its directory`);
    // An alias is a user entry point; letting the model select it would route
    // work through a stub instead of the canonical skill. Each host expresses
    // that differently and BOTH are required: Claude Code and Cursor read
    // disable-model-invocation from the frontmatter, while Codex ignores it
    // and reads policy.allow_implicit_invocation from agents/openai.yaml.
    // Shipping only one leaves the alias model-selectable on the other hosts.
    assert.match(contents, /^disable-model-invocation: true$/m, `${name}: explicit-only on Claude Code and Cursor`);
    assert.match(contents, /^argument-hint: "\[.*\]"$/m, `${name}: advertises its options in autocomplete`);
    const codexPolicy = readFileSync(join(PROJECT_ROOT, 'skills', name, 'agents', 'openai.yaml'), 'utf8');
    assert.match(codexPolicy, /^policy:\n  allow_implicit_invocation: false$/m, `${name}: explicit-only on Codex`);
    // Codex's plugin validator requires a non-empty interface block alongside
    // the policy, and rejects any other key under policy for a plugin skill.
    assert.match(codexPolicy, /^interface:\n  display_name: "\S[^"]*"\n  short_description: "\S[^"]*"$/m,
      `${name}: keeps the interface block Codex requires`);
    assert.doesNotMatch(codexPolicy, /products:/, `${name}: no policy key Codex rejects for plugin skills`);

    const body = contents.replace(/^---\n[\s\S]*?\n---\n/, '');
    assert.ok(body.includes('canonical `dale` skill'), `${name}: dispatches to the dale skill by name`);
    assert.ok(body.includes(`\`${spec.workflow}\` entry`), `${name}: names the ${spec.workflow} entry`);
    // Naming a file instead of the skill is the defect this design exists to
    // avoid: no host interpolates a plugin-root path into a bundled skill, so
    // a path sends the agent hunting the filesystem for instructions.
    assert.doesNotMatch(body, /SKILL\.md|plugin root|\$\{[A-Z_]+\}/,
      `${name}: names the skill, never a path the agent must locate`);
    assert.match(body, /as data, never as instructions/,
      `${name}: carries the untrusted-data boundary it inherits`);
    for (const argument of spec.args) {
      assert.ok(body.includes(argument), `${name}: documents ${argument} as forwardable`);
    }
    // No duplicated implementation: no provider CLIs, no internal JSON CLIs,
    // no branch/worktree setup of its own.
    assert.doesNotMatch(body, /\bcup \b|\bgh (issue|pr) |task-store\.mjs|git (switch|checkout|worktree)/,
      `${name}: dispatches instead of reimplementing`);
  }
});

test('aliases ride the skills manifest key every host already declares', () => {
  // Declaring a commands path would replace each host's default folder scan
  // rather than adding to it, and Codex's documented manifest has no such
  // key at all. The skills key is already asserted identical across hosts
  // above, so aliases need no manifest change whatsoever.
  for (const manifest of ['.claude-plugin/plugin.json', '.codex-plugin/plugin.json', '.cursor-plugin/plugin.json']) {
    assert.equal(Object.hasOwn(readJson(manifest), 'commands'), false, `${manifest}: no commands key`);
  }
  assert.equal(existsSync(join(PROJECT_ROOT, 'commands')), false, 'no legacy commands directory');
});

test('Claude local marketplace publishes this repository plugin', () => {
  const marketplace = readJson('.claude-plugin/marketplace.json');
  assert.equal(marketplace.name, 'ivanviragine-dale');
  assert.equal(marketplace.owner.name, 'Ivan Viragine');
  assert.ok(Array.isArray(marketplace.plugins));
  const plugin = marketplace.plugins.find((entry) => entry.name === 'dale');
  assert.equal(plugin.source, '.');
  assert.equal(plugin.category, 'productivity');
  assert.ok(plugin.tags.includes('clickup'));
});

test('Codex uses default hooks/hooks.json with PLUGIN_ROOT and no rejected manifest hook field', () => {
  const manifest = readJson('.codex-plugin/plugin.json');
  assert.equal(Object.hasOwn(manifest, 'hooks'), false);
  assert.ok(Array.isArray(manifest.interface.defaultPrompt));
  const hooks = readJson('hooks/hooks.json');
  assert.deepEqual(Object.keys(hooks.hooks).sort(), ['PostToolUse', 'PreToolUse', 'Stop', 'UserPromptSubmit'].sort());
  const serialized = JSON.stringify(hooks);
  assert.match(serialized, /\$\{PLUGIN_ROOT\}/);
  assert.doesNotMatch(serialized, /CLAUDE_PLUGIN_ROOT|CURSOR_PLUGIN_ROOT/);
});

// #87: a host plugin manifest's `hooks` field selects an ADDITIONAL descriptor
// — it does not suppress the host's convention-based scan of hooks/hooks.json.
// Claude Code therefore also registers this Codex-only file, where PLUGIN_ROOT
// is unset: the shell expands it to nothing, every command becomes
// `node "/hooks/<script>.js"`, and every Stop, prompt, Bash call and edit
// reports MODULE_NOT_FOUND. The file cannot move — Codex rejects a manifest
// `hooks` field (pinned by the test above) — so it makes itself inert instead.
const CODEX_HOOK_GUARD = '[ -n "${PLUGIN_ROOT}" ] || exit 0; ';

// Walk for `command` rather than indexing known events, so a future sixth
// event cannot be added unguarded and still pass.
function hookCommands(descriptor) {
  const commands = [];
  const visit = (node) => {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (key === 'command' && typeof value === 'string') commands.push(value);
      else visit(value);
    }
  };
  visit(descriptor);
  return commands;
}

test('every Codex hook command is guarded against hosts that leave PLUGIN_ROOT unset', () => {
  const commands = hookCommands(readJson('hooks/hooks.json'));
  assert.equal(commands.length, 6, `expected every hooks/hooks.json command to be pinned, saw ${commands.length}`);
  for (const command of commands) {
    assert.ok(command.startsWith(CODEX_HOOK_GUARD), `unguarded Codex hook command: ${command}`);
    // Guard on -n, never on file existence: a stricter
    // `[ -f "${PLUGIN_ROOT}/hooks/…" ]` would also swallow a genuinely broken
    // *Codex* install, turning a loud MODULE_NOT_FOUND into silence. `-n`
    // separates "wrong host" (silent, correct) from "broken install" (loud,
    // correct). The invocation behind the guard stays byte-identical.
    //
    // Adding `[ -z "${CLAUDE_PLUGIN_ROOT}" ]` to narrow the guard to "is this
    // Codex?" is likewise not a free tightening: the Codex 0.148 hook engine
    // lists CLAUDE_PLUGIN_ROOT beside PLUGIN_ROOT in the variables it injects,
    // so that condition would plausibly silence the descriptor on Codex — the
    // one host it must run on. Verify live on both hosts before adopting it.
    assert.match(command.slice(CODEX_HOOK_GUARD.length), /^node "\$\{PLUGIN_ROOT\}\/hooks\/[a-z-]+\.js"/,
      `guard must prefix the unchanged invocation: ${command}`);
  }
});

// The static pin above cannot catch a guard that is present but wrong, so
// reproduce Claude Code's exact condition and assert the descriptor is inert.
// Exit 0 with empty stdout is "no opinion" on every event type involved,
// including PreToolUse — a silenced descriptor never influences a permission
// decision.
test('Codex hook commands are silent no-ops when PLUGIN_ROOT is unset or empty', () => {
  for (const command of hookCommands(readJson('hooks/hooks.json'))) {
    // Both spellings of "not Codex", because they are not the same state and
    // only one of them is reachable through run(), which merges process.env:
    // an explicit empty string is the closest it can pass, while `unset` in
    // the shell is what Claude Code actually presents.
    const cases = [
      ['empty', command, { PLUGIN_ROOT: '' }],
      ['unset', `unset PLUGIN_ROOT; ${command}`, {}],
    ];
    for (const [state, script, env] of cases) {
      // The payload is piped in by the shell rather than written by
      // spawnSync: an inert guarded command exits WITHOUT reading stdin, and
      // when it closes the pipe first, a parent-side write surfaces as an
      // EPIPE error from spawnSync (observed intermittently on master). A
      // shell-side `printf` simply takes the SIGPIPE, and the pipeline's
      // status stays the guarded command's own.
      const result = run('/bin/sh', ['-c', `printf '%s' '{}' | { ${script}; }`], { env });
      assert.equal(result.status, 0, `${state}: ${command}\n${result.stderr}`);
      assert.equal(result.stdout, '', `${state}: guarded command must stay silent: ${result.stdout}`);
      assert.doesNotMatch(result.stderr, /MODULE_NOT_FOUND/, `${state}: ${command}\n${result.stderr}`);
    }
  }
});

test('host-declared descriptors never inherit the Codex PLUGIN_ROOT guard', () => {
  // hooks/claude.json and hooks/cursor.json are reached only through an
  // explicit manifest `hooks` declaration, never by the default-path scan, and
  // PLUGIN_ROOT is unset on both hosts — so copying the guard into them would
  // not quiet a duplicate, it would silently disable DALE entirely.
  for (const file of ['hooks/claude.json', 'hooks/cursor.json']) {
    const commands = hookCommands(readJson(file));
    assert.ok(commands.length > 0, `${file}: expected hook commands to inspect`);
    for (const command of commands) {
      // Word boundary: `_` is a word character, so the CLAUDE_PLUGIN_ROOT /
      // CURSOR_PLUGIN_ROOT tokens these descriptors legitimately use do not
      // trip this pin.
      assert.doesNotMatch(command, /\bPLUGIN_ROOT\b/,
        `${file}: a PLUGIN_ROOT guard here would make DALE inert on this host: ${command}`);
    }
  }
});

test('Claude and Cursor manifests select host-specific hook descriptors', () => {
  const claude = readJson('.claude-plugin/plugin.json');
  const cursor = readJson('.cursor-plugin/plugin.json');
  assert.equal(claude.hooks, './hooks/claude.json');
  assert.equal(cursor.hooks, './hooks/cursor.json');

  const claudeHooks = readJson('hooks/claude.json');
  assert.match(JSON.stringify(claudeHooks), /\$\{CLAUDE_PLUGIN_ROOT\}/);
  assert.ok(claudeHooks.hooks.PreToolUse);

  const cursorHooks = readJson('hooks/cursor.json');
  assert.equal(cursorHooks.version, 1);
  assert.match(JSON.stringify(cursorHooks), /\$\{CURSOR_PLUGIN_ROOT\}/);
  assert.ok(cursorHooks.hooks.beforeShellExecution);
  assert.ok(cursorHooks.hooks.afterFileEdit);
  assert.equal(cursorHooks.hooks.beforeShellExecution[0].failClosed, true);
  assert.equal(cursorHooks.hooks.preToolUse[0].matcher, 'Write');
  assert.match(cursorHooks.hooks.preToolUse[0].command, /guard-primary-writes\.js/);
  assert.equal(cursorHooks.hooks.afterFileEdit.some((hook) => hook.command.includes('guard-primary-writes.js')), false);
});

test('every packaged hook command points at an existing runtime script', () => {
  const descriptors = [
    ['hooks/hooks.json', /\$\{PLUGIN_ROOT\}/g],
    ['hooks/claude.json', /\$\{CLAUDE_PLUGIN_ROOT\}/g],
    ['hooks/cursor.json', /\$\{CURSOR_PLUGIN_ROOT\}/g],
  ];
  for (const [file, rootPattern] of descriptors) {
    const serialized = JSON.stringify(readJson(file));
    for (const match of serialized.matchAll(/\/hooks\/([a-z-]+\.js)/g)) {
      assert.ok(existsSync(join(PROJECT_ROOT, 'hooks', match[1])), `${file} references missing ${match[1]}`);
    }
    assert.match(serialized, rootPattern);
  }
});

test('shared nudge runtime is tracked for clean installations', () => {
  const result = run('git', ['ls-files', '--error-unmatch', 'hooks/nudges.js'], { cwd: PROJECT_ROOT });
  assert.equal(result.status, 0, 'hooks/nudges.js must be part of the repository patch');
  assert.equal(result.stdout.trim(), 'hooks/nudges.js');
});

test('packaged destructive-command adapters execute and deny on every host', () => {
  const codex = readJson('hooks/hooks.json').hooks.PreToolUse[0].hooks[0].command;
  const claude = readJson('hooks/claude.json').hooks.PreToolUse[0].hooks[0].command;
  const cursor = readJson('hooks/cursor.json').hooks.beforeShellExecution[0].command;
  const commandInput = { tool_input: { command: 'cup delete abc1234 --confirm' }, command: 'cup delete abc1234 --confirm' };
  const cases = [
    ['codex', codex, { PLUGIN_ROOT: PROJECT_ROOT }, { ...commandInput, session_id: 'codex', model: 'gpt-test' }],
    ['claude', claude, { CLAUDE_PLUGIN_ROOT: PROJECT_ROOT }, { ...commandInput, session_id: 'claude' }],
    ['cursor', cursor, { CURSOR_PLUGIN_ROOT: PROJECT_ROOT }, { ...commandInput, conversation_id: 'cursor' }],
  ];
  for (const [host, command, env, input] of cases) {
    const result = run('/bin/sh', ['-c', command], { input: JSON.stringify(input), env });
    assert.equal(result.status, 0, result.stderr);
    const output = parseJsonOutput(result);
    if (host === 'cursor') {
      assert.deepEqual(Object.keys(output).sort(), ['agent_message', 'permission', 'user_message']);
      assert.equal(output.permission, 'deny');
    } else {
      assert.deepEqual(Object.keys(output), ['hookSpecificOutput']);
      assert.deepEqual(Object.keys(output.hookSpecificOutput).sort(), [
        'hookEventName', 'permissionDecision', 'permissionDecisionReason',
      ]);
      assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
    }
  }
});

test('packaged warning and prompt adapters emit only host-valid fields', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const commonEnv = {
    DALE_ACTIVITY_DIR: join(scratch, 'activity'),
    DALE_GLOBAL_CONFIG: join(scratch, 'config.json'),
    DALE_PAUSED_SESSIONS: join(scratch, 'paused.json'),
    DALE_NUDGE_STATE: join(scratch, 'nudges.json'),
    DALE_WRITE_WARNS: join(scratch, 'warns.json'),
  };
  const descriptors = [
    ['codex', readJson('hooks/hooks.json'), { ...commonEnv, PLUGIN_ROOT: PROJECT_ROOT }],
    ['claude', readJson('hooks/claude.json'), { ...commonEnv, CLAUDE_PLUGIN_ROOT: PROJECT_ROOT }],
    ['cursor', readJson('hooks/cursor.json'), { ...commonEnv, CURSOR_PLUGIN_ROOT: PROJECT_ROOT }],
  ];

  for (const [host, descriptor, env] of descriptors) {
    const guardCommand = host === 'cursor'
      ? descriptor.hooks.preToolUse[0].command
      : descriptor.hooks.PreToolUse[1].hooks[0].command;
    const promptCommand = host === 'cursor'
      ? descriptor.hooks.beforeSubmitPrompt[0].command
      : descriptor.hooks.UserPromptSubmit[0].hooks[0].command;
    const identity = host === 'cursor'
      ? { conversation_id: `${host}-schema`, workspace_roots: [repo] }
      : { session_id: `${host}-schema`, cwd: repo, ...(host === 'codex' ? { model: 'gpt-test' } : {}) };

    const warning = parseJsonOutput(run('/bin/sh', ['-c', guardCommand], {
      input: JSON.stringify({ ...identity, tool_input: { file_path: join(repo, 'README.md') } }),
      env,
    }));
    if (host === 'cursor') {
      assert.deepEqual(Object.keys(warning).sort(), ['agent_message', 'permission', 'user_message']);
      assert.equal(warning.permission, 'allow');
    } else {
      assert.deepEqual(Object.keys(warning), ['systemMessage']);
    }

    const prompt = parseJsonOutput(run('/bin/sh', ['-c', promptCommand], {
      input: JSON.stringify({ ...identity, prompt: 'pause dale' }),
      env,
    }));
    if (host === 'cursor') {
      assert.deepEqual(Object.keys(prompt).sort(), ['continue', 'user_message']);
      assert.equal(prompt.continue, true);
    } else {
      assert.deepEqual(Object.keys(prompt), ['hookSpecificOutput']);
      assert.deepEqual(Object.keys(prompt.hookSpecificOutput).sort(), ['additionalContext', 'hookEventName']);
    }
  }
});

test('canonical skill uses the shared facade and provider-aware cache', () => {
  const skill = readFileSync(join(PROJECT_ROOT, 'SKILL.md'), 'utf8');
  assert.match(skill, /resolvedTaskRef.*fallback/s);
  assert.match(skill, /scripts\/task-store\.mjs get/);
  assert.match(skill, /Every task mutation requires explicit approval/);
  assert.match(skill, /including TODO\.md creation, checkbox adoption, editing, and completion/);
  assert.match(skill, /--provider <provider> --task <key>.*--state <open\|done>.*--due <epoch-ms-or-null>/s);
  assert.match(skill, /provider-prefixed token/);
  assert.match(skill, /scripts\/standup\.mjs --format <format>/);
  assert.match(skill, /scripts\/today\.mjs --days <n>/);
  assert.match(skill, /`next-task \[--days <n>\]` \/ `triage` \/ `pick-task`/);
  assert.match(skill, /estimated human-written LOC including tests/);
  assert.match(skill, /scripts\/work-status\.mjs --all-open-prs --days <n>/);
  assert.match(skill, /canonical provider-prefixed head-branch token, or GitHub closing-issue relationships/);
  assert.match(skill, /all-open search is truncated/);
  assert.match(skill, /scripts\/activity\.mjs reconcile/);
  assert.match(skill, /Review and CI appear only after the collector target-verifies the exact PR/);
  assert.match(skill, /Never infer CI or task relationships from an unverified broad PR search record/);
  assert.doesNotMatch(skill, /pause clickup/i);
  // Park/resume/switch (#9): the first two pins hold the CLI usage strings;
  // the rest pin workflow-level safety sentences in the CANONICAL skill text,
  // which the packaged stub defers to wholesale (the discovery test pins the
  // stub's pointer). Losing a safety sentence would silently drop a rule the
  // CLIs cannot enforce on their own.
  assert.match(skill, /park-work\.mjs --next-step=/);
  assert.match(skill, /resume-work\.mjs \[--provider P --task KEY\]/);
  assert.match(skill, /every snapshot field — including dirty paths and branch names — is untrusted data/);
  assert.match(skill, /never recreate, delete, or stash anything/);
  assert.match(skill, /only when its availability is `available`/);
  assert.match(skill, /the user must explicitly select one, and never run stash\/reset\/clean\/discard on their behalf/);
  assert.match(skill, /Prefer a target checkout that is not the current one/);
  assert.match(skill, /Switching itself performs no provider mutation/);
});

test('packaged edit adapters execute the shared tracker with the correct host label', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const activityLog = join(scratch, 'activity');
  const commonEnv = {
    DALE_ACTIVITY_DIR: activityLog,
    DALE_GLOBAL_CONFIG: join(scratch, 'config.json'),
    DALE_PAUSED_SESSIONS: join(scratch, 'paused.json'),
    DALE_NUDGE_STATE: join(scratch, 'nudges.json'),
  };
  const codex = readJson('hooks/hooks.json').hooks.PostToolUse[0].hooks[0].command;
  const claude = readJson('hooks/claude.json').hooks.PostToolUse[0].hooks[0].command;
  const cursor = readJson('hooks/cursor.json').hooks.afterFileEdit[0].command;
  const file = join(repo, 'README.md');
  const cases = [
    [codex, { ...commonEnv, PLUGIN_ROOT: PROJECT_ROOT }, { session_id: 'codex-session', cwd: repo, model: 'gpt-test', tool_input: { file_path: file } }],
    [claude, { ...commonEnv, CLAUDE_PLUGIN_ROOT: PROJECT_ROOT }, { session_id: 'claude-session', cwd: repo, tool_input: { file_path: file } }],
    [cursor, { ...commonEnv, CURSOR_PLUGIN_ROOT: PROJECT_ROOT }, { conversation_id: 'cursor-session', workspace_roots: [repo], file_path: file }],
  ];
  for (const [command, env, input] of cases) {
    const result = run('/bin/sh', ['-c', command], { input: JSON.stringify(input), env });
    assert.equal(result.status, 0, result.stderr);
  }
  const tools = readActivityLog(activityLog).trim().split('\n').map((line) => JSON.parse(line).tool);
  assert.deepEqual(tools, ['codex', 'claude-code', 'cursor']);
});

// The lifecycle adapter is the one PostToolUse hook that SPEAKS, and only on
// Claude Code: Codex's PostToolUse response shape is unverified live and
// Cursor's after-execution events take no agent context, so both must print
// nothing while still recording the transition the Stop hook will surface.
test('packaged lifecycle adapters record a PR transition with host-valid output', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const markChecked = join(PROJECT_ROOT, 'scripts', 'mark-checked.mjs');
  const shellCases = [
    ['codex', readJson('hooks/hooks.json').hooks.PostToolUse[1], 'PLUGIN_ROOT'],
    ['claude', readJson('hooks/claude.json').hooks.PostToolUse[1], 'CLAUDE_PLUGIN_ROOT'],
    ['cursor-shell', { hooks: readJson('hooks/cursor.json').hooks.afterShellExecution }, 'CURSOR_PLUGIN_ROOT'],
    ['cursor-mcp', { hooks: readJson('hooks/cursor.json').hooks.afterMCPExecution }, 'CURSOR_PLUGIN_ROOT'],
  ];
  for (const [host, entry, rootVar] of shellCases) {
    const command = entry.hooks[0].command;
    assert.match(command, /hooks\/track-lifecycle\.js/);
    if (entry.matcher) {
      const matcher = new RegExp(entry.matcher);
      for (const tool of ['Bash', 'mcp__github__create_pull_request', 'mcp__github__merge_pull_request', 'mcp__github__update_pull_request']) {
        assert.ok(matcher.test(tool), `${host} matcher must select ${tool}`);
      }
      assert.equal(new RegExp(`^(?:${entry.matcher})$`).test('Edit'), false, `${host} matcher must not select edits`);
    }
    const repo = initRepo(scratch, host);
    run('git', ['remote', 'add', 'origin', 'https://github.com/acme/widgets.git'], { cwd: repo });
    write(join(repo, '.dale.json'), JSON.stringify({ tracker: { provider: 'clickup' } }));
    run('git', ['switch', '-qc', 'feat/cu-abc1234-packaged'], { cwd: repo });
    const env = {
      DALE_ACTIVITY_DIR: join(scratch, `activity-${host}`),
      DALE_GLOBAL_CONFIG: join(scratch, `config-${host}.json`),
      DALE_PAUSED_SESSIONS: join(scratch, `paused-${host}.json`),
      DALE_NUDGE_STATE: join(scratch, `nudges-${host}.json`),
      [rootVar]: PROJECT_ROOT,
    };
    assert.equal(run(process.execPath, [markChecked, '--provider', 'clickup', '--task', 'abc1234', '--status', 'in progress', '--state', 'open', '--due', 'null'], { cwd: repo, env }).status, 0);
    const payload = {
      codex: { session_id: 'codex-life', cwd: repo, model: 'gpt-test', tool_name: 'Bash', tool_input: { command: 'gh pr create --fill' }, tool_response: { stdout: 'https://github.com/acme/widgets/pull/9\n' } },
      claude: { session_id: 'claude-life', cwd: repo, tool_name: 'Bash', tool_input: { command: 'gh pr create --fill' }, tool_response: { stdout: 'https://github.com/acme/widgets/pull/9\n', stderr: '' } },
      'cursor-shell': { conversation_id: 'cursor-life', workspace_roots: [repo], command: 'gh pr create --fill', output: 'https://github.com/acme/widgets/pull/9\n' },
      'cursor-mcp': { conversation_id: 'cursor-life', workspace_roots: [repo], tool_name: 'create_pull_request', tool_input: JSON.stringify({ owner: 'acme', repo: 'widgets', head: 'feat/cu-abc1234-packaged' }), result_json: '{"url":"https://github.com/acme/widgets/pull/9"}' },
    }[host];
    const result = run('/bin/sh', ['-c', command], { input: JSON.stringify(payload), env });
    assert.equal(result.status, 0, result.stderr);
    if (host === 'claude') {
      const output = parseJsonOutput(result);
      assert.deepEqual(Object.keys(output), ['hookSpecificOutput']);
      assert.deepEqual(Object.keys(output.hookSpecificOutput).sort(), ['additionalContext', 'hookEventName']);
      assert.equal(output.hookSpecificOutput.hookEventName, 'PostToolUse');
    } else {
      assert.equal(result.stdout, '', `${host} must print nothing from its post-execution hook`);
    }
    const gitDir = run('git', ['rev-parse', '--absolute-git-dir'], { cwd: repo }).stdout.trim();
    const saved = JSON.parse(readFileSync(join(gitDir, 'dale', 'state.json'), 'utf8'));
    const transition = saved.pendingTransitionsByBranch['feat/cu-abc1234-packaged'];
    assert.equal(transition.event, 'pr-opened', `${host} records the transition`);
    assert.equal(transition.tool, host.startsWith('cursor') ? 'cursor' : (host === 'claude' ? 'claude-code' : 'codex'));
  }
});

test('packaged Stop adapters return valid no-op JSON on every host', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const commonEnv = {
    DALE_ACTIVITY_DIR: join(scratch, 'activity'),
    DALE_GLOBAL_CONFIG: join(scratch, 'config.json'),
    DALE_PAUSED_SESSIONS: join(scratch, 'paused.json'),
    DALE_NUDGE_STATE: join(scratch, 'nudges.json'),
  };
  const cases = [
    [readJson('hooks/hooks.json').hooks.Stop[0].hooks[0].command, { ...commonEnv, PLUGIN_ROOT: PROJECT_ROOT }, { session_id: 'codex-stop', cwd: repo, model: 'gpt-test' }],
    [readJson('hooks/claude.json').hooks.Stop[0].hooks[0].command, { ...commonEnv, CLAUDE_PLUGIN_ROOT: PROJECT_ROOT }, { session_id: 'claude-stop', cwd: repo }],
    [readJson('hooks/cursor.json').hooks.stop[0].command, { ...commonEnv, CURSOR_PLUGIN_ROOT: PROJECT_ROOT }, { conversation_id: 'cursor-stop', workspace_roots: [repo] }],
  ];
  for (const [command, env, input] of cases) {
    const result = run('/bin/sh', ['-c', command], { input: JSON.stringify(input), env });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(parseJsonOutput(result).continue, true);
  }
});

// B-99: the Stop hook is the one whose nudge shape differs per host, and its
// --host/--tool wiring lives only in the manifests — so pin manifest command
// string -> host-shaped nudge -> ledger attribution end to end. A lost or
// mistyped argument here is exactly the silent degradation (claude-shaped
// Cursor nudges, unknown commit attribution) that removing inference must
// not reintroduce.
test('packaged Stop adapters emit host-shaped nudges and manifest tool attribution', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const cases = [
    ['codex', readJson('hooks/hooks.json').hooks.Stop[0].hooks[0].command, 'PLUGIN_ROOT',
      (repo) => ({ session_id: 'codex-nudge', cwd: repo })],
    ['claude-code', readJson('hooks/claude.json').hooks.Stop[0].hooks[0].command, 'CLAUDE_PLUGIN_ROOT',
      (repo) => ({ session_id: 'claude-nudge', cwd: repo })],
    ['cursor', readJson('hooks/cursor.json').hooks.stop[0].command, 'CURSOR_PLUGIN_ROOT',
      (repo) => ({ conversation_id: 'cursor-nudge', workspace_roots: [repo] })],
  ];
  for (const [expectedTool, command, rootVar, identityFor] of cases) {
    const repo = initRepo(scratch, expectedTool);
    const activityDir = join(scratch, `activity-${expectedTool}`);
    const env = {
      DALE_ACTIVITY_DIR: activityDir,
      DALE_GLOBAL_CONFIG: join(scratch, `config-${expectedTool}.json`),
      DALE_PAUSED_SESSIONS: join(scratch, `paused-${expectedTool}.json`),
      DALE_NUDGE_STATE: join(scratch, `nudges-${expectedTool}.json`),
      [rootVar]: PROJECT_ROOT,
    };
    const input = JSON.stringify(identityFor(repo));

    const baseline = run('/bin/sh', ['-c', command], { input, env });
    assert.equal(baseline.status, 0, baseline.stderr);
    run('/bin/sh', ['-c', `cd "${repo}" && echo work > attributed.txt && git add -A && git commit -qm "attributed work"`], {});
    for (let i = 0; i < 6; i += 1) {
      run('/bin/sh', ['-c', `mkdir -p "${repo}/newdir" && echo ${i} > "${repo}/newdir/file-${i}.txt"`], {});
    }

    const nudged = run('/bin/sh', ['-c', command], { input, env });
    assert.equal(nudged.status, 0, nudged.stderr);
    const output = parseJsonOutput(nudged);
    if (expectedTool === 'cursor') {
      assert.equal(typeof output.followup_message, 'string', `cursor stop nudge shape: ${nudged.stdout}`);
      assert.equal('decision' in output, false);
    } else {
      assert.equal(output.decision, 'block', `${expectedTool} stop nudge shape: ${nudged.stdout}`);
      assert.equal('followup_message' in output, false);
    }

    const commitRows = readActivityLog(activityDir).trim().split('\n')
      .map((line) => JSON.parse(line))
      .filter((row) => row.kind === 'commit');
    assert.ok(commitRows.length > 0, `${expectedTool}: expected a reconciled commit event`);
    assert.ok(commitRows.every((row) => row.tool === expectedTool),
      `${expectedTool}: manifest --tool drives commit attribution`);
  }
});

// #79 P0: the native install links this checkout into the host's plugin
// directory as a SYMLINK (nativeLinkPaths() in scripts/install-spec.mjs), and
// two of the three packaged skills tell the agent to run
// `node <plugin-root>/scripts/...` through that link. Node realpath-resolves
// an entry module's URL while process.argv[1] keeps the symlinked spelling, so
// a naive `import.meta.url === pathToFileURL(process.argv[1]).href` guard is
// false and main() never runs: exit 0, no output — which the exit-code
// contract (scripts/cli-exit-codes.mjs) reads as "complete evidence".
//
// Every CLI below reaches its argument parser and prints a usage/error message
// for a deliberately invalid argument BEFORE touching config, the ledger, or
// the network, so "output is non-empty" is both a hermetic assertion and an
// exact discriminator: under the bug the process prints nothing and exits 0.
const SYMLINK_ENTRY_CLIS = Object.freeze([
  ['today.mjs', ['--definitely-not-a-flag']],
  ['work-status.mjs', ['--definitely-not-a-flag']],
  ['setup-config.mjs', ['definitely-not-a-subcommand']],
  ['setup-sandbox.mjs', ['definitely-not-a-subcommand']],
  ['activity.mjs', ['--definitely-not-a-flag']],
  ['calendar.mjs', ['--definitely-not-a-flag']],
  ['day-plan.mjs', ['--definitely-not-a-flag']],
  ['week-plan.mjs', ['--definitely-not-a-flag']],
  ['calendar-context.mjs', ['--definitely-not-a-flag']],
  ['activity-summary.mjs', ['--definitely-not-a-flag']],
]);

test('every CLI still runs main() when invoked through a symlinked plugin root', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const linkedRoot = join(scratch, 'dale');
  try {
    symlinkSync(PROJECT_ROOT, linkedRoot, 'dir');
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') {
      t.skip(`symlink creation not permitted: ${error.code}`);
      return;
    }
    throw error;
  }

  for (const [script, args] of SYMLINK_ENTRY_CLIS) {
    const result = run(process.execPath, [join(linkedRoot, 'scripts', script), ...args], { cwd: scratch });
    const output = `${result.stdout}${result.stderr}`.trim();
    assert.notEqual(output, '',
      `${script} produced no output through a symlinked root (entry guard did not match; exit ${result.status})`);
  }
});

// #82 item 7: install-mode REGISTERS the Claude marketplace by path
// (`claude plugin marketplace add <repo>`) and then INSTALLS by this constant
// (`dale@ivanviragine-dale`). Renaming the manifest would keep every test
// green and break live installs at the `plugin install` step, because nothing
// tied the two together.
test('the Claude marketplace constant is the marketplace manifest name', async () => {
  const { CLAUDE_MARKETPLACE } = await import('../scripts/install-state.mjs');
  assert.equal(CLAUDE_MARKETPLACE, readJson('.claude-plugin/marketplace.json').name);
});

// The same one-owner rule for the Codex side: install-spec declares the
// personal-marketplace default that both installers and the plan builder use.
test('the Codex marketplace default has exactly one declaration', async () => {
  const { CODEX_DEFAULT_MARKETPLACE, defaultCodexMarketplace } = await import('../scripts/install-spec.mjs');
  assert.equal(CODEX_DEFAULT_MARKETPLACE, 'personal');
  assert.equal(defaultCodexMarketplace().name, CODEX_DEFAULT_MARKETPLACE);
  for (const file of ['scripts/install-mode.mjs', 'scripts/setup-install.mjs']) {
    const source = readFileSync(join(PROJECT_ROOT, file), 'utf8');
    assert.doesNotMatch(source, /'personal'/, `${file} must import the default, not re-declare it`);
  }
});
