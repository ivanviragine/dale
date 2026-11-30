import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, rmdirSync, statSync, symlinkSync, unlinkSync, utimesSync } from 'node:fs';
import { join, relative } from 'node:path';

import { initRepo, parseJsonOutput, PROJECT_ROOT, run, tempDir, write, writeExecutable } from './helpers.mjs';
import { assigneeForCreate, readStdinJson, taskEnvelope } from '../scripts/task-store/common.mjs';
import { capabilities as clickupCapabilities, createAdapter as clickupAdapter, normalize as clickupNormalize, resolveClickupStatusTarget, resolveRef as clickupResolveRef } from '../scripts/task-store/clickup.mjs';
import { extractTaskIdCandidatesBatch } from '../scripts/task-ids.mjs';
import { capabilities as githubCapabilities } from '../scripts/task-store/github.mjs';
import { atomicReplace, capabilities as markdownCapabilities, parseMarkdown, withTaskFileLock } from '../scripts/task-store/markdown.mjs';

const CLI = join(PROJECT_ROOT, 'scripts', 'task-store.mjs');

function fixture(t, provider, providerConfig = {}) {
  const scratch = tempDir('dale-store-');
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = initRepo(scratch);
  const bin = join(scratch, 'bin');
  mkdirSync(bin);
  write(join(repo, '.dale.json'), JSON.stringify({ tracker: { provider, [provider]: providerConfig } }));
  return { scratch, repo, bin, env: { PATH: `${bin}:${process.env.PATH}` } };
}

test('task envelope accepts only numeric estimate primitives and non-blank numeric strings', () => {
  const base = { provider: 'test', key: '1', title: 'Task', status: 'open', state: 'open', capabilities: {} };
  for (const estimateMs of ['', '  ', false, true, [], {}, null, undefined]) {
    assert.equal(taskEnvelope({ ...base, estimateMs }).estimateMs, null);
  }
  assert.equal(taskEnvelope({ ...base, estimateMs: 0 }).estimateMs, 0);
  assert.equal(taskEnvelope({ ...base, estimateMs: '0' }).estimateMs, 0);
  assert.equal(taskEnvelope({ ...base, estimateMs: '3600000' }).estimateMs, 3_600_000);
});

test('creation assignees default, override, clear, and reject invalid values', () => {
  assert.equal(assigneeForCreate({}, '@me'), '@me');
  assert.equal(assigneeForCreate({ assignee: ' octocat ' }, '@me'), 'octocat');
  assert.equal(assigneeForCreate({ assignee: null }, '@me'), null);
  assert.throws(
    () => assigneeForCreate({ assignee: false }, '@me'),
    (error) => error?.code === 'INVALID_INPUT',
  );
});

test('JSON stdin commands fail fast when invoked interactively', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
  try {
    await assert.rejects(
      () => readStdinJson(),
      (error) => error?.code === 'INVALID_INPUT' && /JSON object on stdin/.test(error.message),
    );
  } finally {
    if (descriptor) Object.defineProperty(process.stdin, 'isTTY', descriptor);
    else delete process.stdin.isTTY;
  }
});

test('provider capabilities distinguish representable fields from editable payloads', () => {
  assert.equal(clickupCapabilities.assignee, true);
  assert.ok(clickupCapabilities.createFields.includes('assignee'));
  assert.ok(!clickupCapabilities.editFields.includes('assignee'));
  assert.equal(clickupCapabilities.estimate, true);
  assert.ok(clickupCapabilities.editFields.includes('estimateMs'), 'estimates are editable through cup update --time-estimate');

  assert.equal(githubCapabilities.parent, true);
  assert.ok(githubCapabilities.createFields.includes('parent'));
  assert.ok(!githubCapabilities.editFields.includes('parent'));
  assert.deepEqual(markdownCapabilities.editFields, ['title']);
});

test('mutation payload contracts reject before transports or local writes', (t) => {
  const github = fixture(t, 'github', { repository: 'acme/widgets' });
  const transportMarker = join(github.repo, 'gh-called');
  writeExecutable(github.bin, 'gh', `printf called > '${transportMarker}'`);

  let result = run(process.execPath, [CLI, 'create'], {
    cwd: github.repo,
    env: github.env,
    input: JSON.stringify({ title: 'Typo', descrption: 'misspelled' }),
  });
  let body = parseJsonOutput(result);
  assert.equal(result.status, 1);
  assert.equal(body.error.code, 'INVALID_INPUT');
  assert.equal(body.error.field, 'descrption');
  assert.equal(statExists(transportMarker), false);

  result = run(process.execPath, [CLI, 'create'], {
    cwd: github.repo,
    env: github.env,
    input: JSON.stringify({ title: {}, project: {} }),
  });
  body = parseJsonOutput(result);
  assert.equal(result.status, 1);
  assert.equal(body.error.code, 'INVALID_INPUT');
  assert.equal(body.error.field, 'title');
  assert.equal(statExists(transportMarker), false);

  result = run(process.execPath, [CLI, 'comment', '#42'], {
    cwd: github.repo,
    env: github.env,
    input: JSON.stringify({ body: '   ' }),
  });
  body = parseJsonOutput(result);
  assert.equal(result.status, 1);
  assert.equal(body.error.code, 'INVALID_INPUT');
  assert.match(body.error.message, /Comment body cannot be empty/);
  assert.equal(statExists(transportMarker), false);

  const markdown = fixture(t, 'markdown', { path: 'TODO.md' });
  const id = '0123456789abcdef0123456789abcdef';
  const original = `- [ ] Original <!-- dale:id=${id} -->\n`;
  const taskFile = join(markdown.repo, 'TODO.md');
  write(taskFile, original);
  result = run(process.execPath, [CLI, 'create'], {
    cwd: markdown.repo,
    env: markdown.env,
    input: JSON.stringify({ title: 'Invalid target', project: {} }),
  });
  body = parseJsonOutput(result);
  assert.equal(result.status, 1);
  assert.equal(body.error.code, 'INVALID_INPUT');
  assert.equal(body.error.field, 'project');
  assert.equal(readFileSync(taskFile, 'utf8'), original);

  result = run(process.execPath, [CLI, 'edit', `TODO.md#${id}`], {
    cwd: markdown.repo,
    env: markdown.env,
    input: JSON.stringify({ description: 'not supported' }),
  });
  body = parseJsonOutput(result);
  assert.equal(result.status, 1);
  assert.equal(body.error.code, 'INVALID_INPUT');
  assert.equal(body.error.field, 'description');
  assert.equal(readFileSync(taskFile, 'utf8'), original);

  result = run(process.execPath, [CLI, 'edit', `TODO.md#${id}`], {
    cwd: markdown.repo,
    env: markdown.env,
    input: '{}',
  });
  assert.equal(result.status, 1);
  assert.equal(parseJsonOutput(result).error.code, 'INVALID_INPUT');
  assert.equal(readFileSync(taskFile, 'utf8'), original);
});

test('Markdown parser ignores fenced checkboxes and reports unstable legacy tasks', () => {
  const parsed = parseMarkdown('- [ ] Real\n```md\n- [ ] Example\n```\n- [x] Done <!-- dale:id=0123456789abcdef0123456789abcdef -->\n');
  assert.equal(parsed.tasks.length, 2);
  assert.equal(parsed.tasks[0].stable, false);
  assert.equal(parsed.tasks[1].id, '0123456789abcdef0123456789abcdef');
  assert.equal(parsed.tasks[1].completed, true);

  const tick = String.fromCharCode(96);
  const longerFence = `${tick.repeat(4)}md\n${tick.repeat(3)}\n- [ ] Still an example\n${tick.repeat(4)}\n`;
  assert.deepEqual(parseMarkdown(longerFence).tasks, []);
});

test('Markdown adapter reads former task-work-helper markers and migrates them on approved writes', (t) => {
  const { repo, env } = fixture(t, 'markdown', { path: 'TODO.md' });
  const file = join(repo, 'TODO.md');
  const legacyId = '0123456789abcdef0123456789abcdef';
  write(file, `- [ ] Existing <!-- task-work-helper:id=${legacyId} -->\n`);

  let result = run(process.execPath, [CLI, 'get', `TODO.md#${legacyId}`], { cwd: repo, env });
  assert.equal(result.status, 0, result.stdout);
  assert.equal(parseJsonOutput(result).data.stable, true);

  result = run(process.execPath, [CLI, 'edit', `TODO.md#${legacyId}`], {
    cwd: repo,
    env,
    input: JSON.stringify({ title: 'Existing renamed' }),
  });
  assert.equal(result.status, 0, result.stdout);
  assert.match(readFileSync(file, 'utf8'), new RegExp(`Existing renamed <!-- dale:id=${legacyId} -->`));

  result = run(process.execPath, [CLI, 'create'], {
    cwd: repo,
    env,
    input: JSON.stringify({ title: 'New task' }),
  });
  assert.equal(result.status, 0, result.stdout);
  assert.match(readFileSync(file, 'utf8'), /New task <!-- dale:id=[a-f0-9]{32} -->/);
});

test('Markdown parser models indented code, HTML blocks, and ordered or nested task lists', () => {
  const stableId = '0123456789abcdef0123456789abcdef';
  const parsed = parseMarkdown([
    '# Tasks',
    '',
    '    - [ ] Root-level indented code',
    '',
    '<!--',
    '- [ ] Hidden in a comment',
    '-->',
    '<!-- - [ ] Hidden in a single-line comment -->',
    '<div>',
    '- [ ] Hidden in an HTML block',
    '</div>',
    '',
    '1. [ ] Ordered task',
    `2) [x] Ordered done <!-- dale:id=${stableId} -->`,
    '- Parent item',
    '    - [ ] Nested task',
    '',
  ].join('\n'));

  assert.deepEqual(parsed.tasks.map(({ title, completed, line, prefix }) => ({ title, completed, line, prefix })), [
    { title: 'Ordered task', completed: false, line: 13, prefix: '1. ' },
    { title: 'Ordered done', completed: true, line: 14, prefix: '2) ' },
    { title: 'Nested task', completed: false, line: 16, prefix: '    - ' },
  ]);
  assert.equal(parsed.tasks[1].id, stableId);
});

test('Markdown parser respects fenced and HTML blocks nested inside list items', () => {
  const parsed = parseMarkdown([
    '- Parent item',
    '  ```md',
    '  - [ ] Hidden in a nested fence',
    '  ```',
    '  <!--',
    '  - [ ] Hidden in a nested comment',
    '  -->',
    '- [ ] Real sibling',
    '- Nested parent',
    '  - Nested child',
    '    ~~~',
    '    1. [ ] Hidden in a deep fence',
    '    ~~~',
    '    1. [ ] Deep real task',
    '- Unclosed example',
    '  ```',
    '  still code',
    '- [ ] Real sibling after the container closes',
    '- ```md',
    '  - [ ] Hidden in a same-line list fence',
    '  ```',
    '- <!--',
    '  - [ ] Hidden in a same-line list comment',
    '  -->',
    '- [ ] Real final sibling',
  ].join('\n'));

  assert.deepEqual(parsed.tasks.map(({ title, line, prefix }) => ({ title, line, prefix })), [
    { title: 'Real sibling', line: 8, prefix: '- ' },
    { title: 'Deep real task', line: 14, prefix: '    1. ' },
    { title: 'Real sibling after the container closes', line: 18, prefix: '- ' },
    { title: 'Real final sibling', line: 25, prefix: '- ' },
  ]);
});

test('Markdown parser respects paragraph interruption rules for ordered tasks and type-7 HTML', () => {
  const parsed = parseMarkdown([
    'Root paragraph',
    '2. [ ] Ordered prose, not a task',
    '- ',
    '',
    'Another paragraph',
    '1. [ ] A starting-one ordered list may interrupt',
    '',
    'Inline HTML remains in this paragraph',
    '<span>',
    '- [ ] Real task after inline HTML',
  ].join('\n'));

  assert.deepEqual(parsed.tasks.map(({ title, line, prefix }) => ({ title, line, prefix })), [
    { title: 'A starting-one ordered list may interrupt', line: 6, prefix: '1. ' },
    { title: 'Real task after inline HTML', line: 10, prefix: '- ' },
  ]);
});

test('Markdown parser prefers an active list parent over root indentation', () => {
  const parsed = parseMarkdown([
    '- Parent',
    '  - Child',
    '  <div>',
    '- [ ] Real sibling',
    '- Parent with three-space children',
    '   - Child',
    '   <!--',
    '   - [ ] Hidden in the child comment',
    '   -->',
    '- [ ] Another real sibling',
  ].join('\n'));

  assert.deepEqual(parsed.tasks.map(({ title, line, prefix }) => ({ title, line, prefix })), [
    { title: 'Real sibling', line: 4, prefix: '- ' },
    { title: 'Another real sibling', line: 10, prefix: '- ' },
  ]);
});

test('Markdown parser treats bare list markers as empty parent containers', () => {
  const parsed = parseMarkdown([
    '-',
    '    - [ ] Nested below a bare bullet',
    '1.',
    '   2. [ ] Nested below a bare ordered marker',
    'Paragraph text',
    '-',
    '    - [ ] Indented code because the bare marker cannot interrupt the paragraph',
  ].join('\n'));

  assert.deepEqual(parsed.tasks.map(({ title, line, prefix }) => ({ title, line, prefix })), [
    { title: 'Nested below a bare bullet', line: 2, prefix: '    - ' },
    { title: 'Nested below a bare ordered marker', line: 4, prefix: '   2. ' },
  ]);
});

test('Markdown parser preserves excess list-marker padding as code indentation', () => {
  const parsed = parseMarkdown([
    '-     [ ] Same-line code example',
    '      - [ ] Nested code example',
    '- [ ] Real task',
    '1.     code',
    '       2. [ ] Ordered code example',
    '2. [ ] Real ordered task',
  ].join('\n'));

  assert.deepEqual(parsed.tasks.map(({ title, line, prefix }) => ({ title, line, prefix })), [
    { title: 'Real task', line: 3, prefix: '- ' },
    { title: 'Real ordered task', line: 6, prefix: '2. ' },
  ]);
});

test('Markdown parser recognizes thematic breaks before list items', () => {
  const parsed = parseMarkdown([
    '- - -',
    '    - [ ] Root indented code after the break',
    '',
    '- [ ] Real task',
  ].join('\n'));

  assert.deepEqual(parsed.tasks.map(({ title, line }) => ({ title, line })), [
    { title: 'Real task', line: 4 },
  ]);
});

test('Markdown parser discards list containers when a root block closes them', () => {
  const parsed = parseMarkdown([
    '- Parent',
    '```md',
    'example',
    '```',
    '    - [ ] Root indented code after the fence',
    '',
    '- [ ] Real task',
  ].join('\n'));

  assert.deepEqual(parsed.tasks.map(({ title, line }) => ({ title, line })), [
    { title: 'Real task', line: 7 },
  ]);
});

test('Markdown parser preserves list paragraphs across lazy continuation lines', () => {
  const parsed = parseMarkdown([
    '1. First item',
    'continued lazily',
    '2. [ ] Valid ordered sibling',
  ].join('\n'));

  assert.deepEqual(parsed.tasks.map(({ title, line, prefix }) => ({ title, line, prefix })), [
    { title: 'Valid ordered sibling', line: 3, prefix: '2. ' },
  ]);
});

test('Markdown parser recognizes type-7 HTML tags with quoted angle brackets', () => {
  const parsed = parseMarkdown([
    '<span title="1 > 0" data-note=plain>',
    '- [ ] Hidden inside the HTML block',
    '',
    '- [ ] Real task after the HTML block',
  ].join('\n'));

  assert.deepEqual(parsed.tasks.map(({ title, line }) => ({ title, line })), [
    { title: 'Real task after the HTML block', line: 4 },
  ]);
});

test('Markdown parser detects headings relative to their list container', () => {
  const parsed = parseMarkdown([
    '- Parent',
    '  # Subheading',
    '  2. [ ] Ordered task after the nested heading',
    '# Root heading',
  ].join('\n'));

  assert.deepEqual(parsed.tasks.map(({ title, line, prefix }) => ({ title, line, prefix })), [
    { title: 'Ordered task after the nested heading', line: 3, prefix: '  2. ' },
  ]);
  assert.deepEqual(parsed.headings, [{ line: 4, level: 1 }]);
});

test('Markdown adapter adopts and updates ordered tasks without changing their marker', (t) => {
  const { repo, env } = fixture(t, 'markdown', { path: 'TODO.md' });
  const file = join(repo, 'TODO.md');
  write(file, '1. [ ] Ordered task\n');

  let result = run(process.execPath, [CLI, 'adopt', 'TODO.md#line-1'], { cwd: repo, env });
  let body = parseJsonOutput(result);
  assert.equal(result.status, 0, result.stdout);
  const key = body.data.ref.key;
  assert.match(readFileSync(file, 'utf8'), /^1\. \[ \] Ordered task <!-- dale:id=/);

  result = run(process.execPath, [CLI, 'set-status', key, 'done'], { cwd: repo, env });
  body = parseJsonOutput(result);
  assert.equal(result.status, 0, result.stdout);
  assert.equal(body.data.state, 'done');
  assert.match(readFileSync(file, 'utf8'), /^1\. \[x\] Ordered task <!-- dale:id=/);
});

test('Markdown adapter adopts, edits, and completes without rewriting unrelated CRLF content', (t) => {
  const { repo, env } = fixture(t, 'markdown', { path: 'TODO.md' });
  const file = join(repo, 'TODO.md');
  write(file, '# Notes\r\n\r\nKeep this.\r\n\r\n- [ ] Ship it\r\n', 0o640);

  let result = run(process.execPath, [CLI, 'list'], { cwd: repo, env });
  let body = parseJsonOutput(result);
  assert.equal(result.status, 0, result.stdout);
  assert.equal(body.data[0].stable, false);
  assert.equal(body.data[0].ref.key, 'TODO.md#line-5');

  result = run(process.execPath, [CLI, 'adopt', 'TODO.md#line-5'], { cwd: repo, env });
  body = parseJsonOutput(result);
  assert.equal(result.status, 0, result.stdout);
  const stableKey = body.data.ref.key;
  assert.match(stableKey, /^TODO\.md#[a-f0-9]{32}$/);
  assert.match(readFileSync(file, 'utf8'), /Keep this\.\r\n\r\n- \[ \] Ship it <!-- dale:id=/);

  result = run(process.execPath, [CLI, 'edit', stableKey], {
    cwd: repo, env, input: JSON.stringify({ title: 'Ship safely' }),
  });
  assert.equal(result.status, 0, result.stdout);
  result = run(process.execPath, [CLI, 'set-status', stableKey, 'done'], { cwd: repo, env });
  body = parseJsonOutput(result);
  assert.equal(result.status, 0, result.stdout);
  assert.equal(body.data.state, 'done');
  assert.match(readFileSync(file, 'utf8'), /- \[x\] Ship safely/);
  assert.equal(statSync(file).mode & 0o777, 0o640);
});

test('Markdown list returns only open tasks while get still resolves completed tasks', (t) => {
  const { repo, env } = fixture(t, 'markdown', { path: 'TODO.md' });
  const openId = '0123456789abcdef0123456789abcdef';
  const doneId = 'fedcba9876543210fedcba9876543210';
  write(join(repo, 'TODO.md'), [
    `- [ ] Open <!-- dale:id=${openId} -->`,
    `- [x] Done <!-- dale:id=${doneId} -->`,
    '',
  ].join('\n'));

  let result = run(process.execPath, [CLI, 'list'], { cwd: repo, env });
  assert.equal(result.status, 0, result.stdout);
  assert.deepEqual(parseJsonOutput(result).data.map((task) => task.ref.key), [`TODO.md#${openId}`]);

  result = run(process.execPath, [CLI, 'get', `TODO.md#${doneId}`], { cwd: repo, env });
  assert.equal(result.status, 0, result.stdout);
  assert.equal(parseJsonOutput(result).data.state, 'done');
});

test('Markdown adapter creates under a configured section and rejects unsupported comments', (t) => {
  const { repo, env } = fixture(t, 'markdown', { path: 'TODO.md', section: 'Next' });
  write(join(repo, 'TODO.md'), '# TODO\n\n## Next\n\n## Later\n\nText\n');
  let result = run(process.execPath, [CLI, 'create'], { cwd: repo, env, input: JSON.stringify({ title: 'New task' }) });
  let body = parseJsonOutput(result);
  assert.equal(result.status, 0, result.stdout);
  let updated = readFileSync(join(repo, 'TODO.md'), 'utf8');
  assert.match(updated, /## Next\n\n- \[ \] New task .*\n\n## Later/);
  assert.equal(updated.endsWith('\n'), true, 'creation preserves the existing final newline');

  write(join(repo, 'TODO.md'), '# TODO\n\n## Next\n\n- [ ] Existing\n\n## Later\n\nText\n');
  result = run(process.execPath, [CLI, 'create'], { cwd: repo, env, input: JSON.stringify({ title: 'Together' }) });
  body = parseJsonOutput(result);
  assert.equal(result.status, 0, result.stdout);
  updated = readFileSync(join(repo, 'TODO.md'), 'utf8');
  assert.match(updated, /## Next\n\n- \[ \] Existing\n- \[ \] Together .*\n\n## Later/);

  write(join(repo, 'TODO.md'), '# TODO\n\n```md\n## Next\n## Later\n```\n\n## Later\n\nText\n');
  result = run(process.execPath, [CLI, 'create'], { cwd: repo, env, input: JSON.stringify({ title: 'Outside example' }) });
  body = parseJsonOutput(result);
  assert.equal(result.status, 0, result.stdout);
  updated = readFileSync(join(repo, 'TODO.md'), 'utf8');
  assert.match(updated, /```md\n## Next\n## Later\n```\n\n## Later\n\nText\n\n## Next\n\n- \[ \] Outside example/);
  assert.equal(body.data.state, 'open');

  result = run(process.execPath, [CLI, 'comment', body.data.ref.key], { cwd: repo, env, input: '{"body":"nope"}' });
  body = parseJsonOutput(result);
  assert.equal(result.status, 1);
  assert.equal(body.error.code, 'UNSUPPORTED_CAPABILITY');
});

test('Markdown creation trims a padded section instead of adding a second heading', (t) => {
  // A leading-space section passes config validation and doctor reports the
  // section as existing; create matched and appended the RAW value, so it
  // wrote a second `##  Next` heading below the real one. Trailing spaces
  // survived only because the heading regex tolerates them.
  const { repo, env } = fixture(t, 'markdown', { path: 'TODO.md', section: ' Next' });
  const original = '# TODO\n\n## Next\n\n## Later\n\nText\n';
  write(join(repo, 'TODO.md'), original);
  let result = run(process.execPath, [CLI, 'create'], { cwd: repo, env, input: JSON.stringify({ title: 'Padded config' }) });
  assert.equal(result.status, 0, result.stdout);
  let updated = readFileSync(join(repo, 'TODO.md'), 'utf8');
  assert.match(updated, /## Next\n\n- \[ \] Padded config .*\n\n## Later/);
  assert.equal(updated.match(/^## +Next\s*$/gm).length, 1, 'exactly one Next heading');

  // The same normalization for a per-call section, and a section that is
  // only padding is no section at all.
  write(join(repo, 'TODO.md'), original);
  result = run(process.execPath, [CLI, 'create'], {
    cwd: repo, env, input: JSON.stringify({ title: 'Padded payload', section: 'Later  ' }),
  });
  assert.equal(result.status, 0, result.stdout);
  updated = readFileSync(join(repo, 'TODO.md'), 'utf8');
  assert.equal(updated.match(/^## +Later\s*$/gm).length, 1);
  assert.match(updated, /## Later\n\nText\n- \[ \] Padded payload/, 'the task joins the existing Later content');

  // A configured section that is only padding is no section at all — the
  // task appends at the end rather than under an invented `##  ` heading.
  const blank = fixture(t, 'markdown', { path: 'TODO.md', section: '   ' });
  write(join(blank.repo, 'TODO.md'), original);
  result = run(process.execPath, [CLI, 'create'], {
    cwd: blank.repo, env: blank.env, input: JSON.stringify({ title: 'Blank section' }),
  });
  assert.equal(result.status, 0, result.stdout);
  updated = readFileSync(join(blank.repo, 'TODO.md'), 'utf8');
  assert.equal(updated.match(/^#{1,6} /gm).length, 3, 'no heading is invented for a blank section');
  assert.match(updated, /Text\n\n- \[ \] Blank section/);
});

test('provider config aliases the adapters accept are the ones doctor and validation read', (t) => {
  // tracker.github.repo and tracker.clickup.list were adapter-only
  // spellings: reads and creation worked while doctor reported FAIL/WARN
  // and config validation never looked at them at all.
  const github = fixture(t, 'github', { repo: 'Acme/App' });
  // No GitHub origin at all — the mirror/fork case where only the config
  // can name the repository.
  run('git', ['remote', 'remove', 'origin'], { cwd: github.repo });
  const argsFile = join(github.repo, 'gh-args.txt');
  writeExecutable(github.bin, 'gh', `printf '%s\\n' "$@" > '${argsFile}'
printf '%s\\n' '[]'`);
  const listed = run(process.execPath, [CLI, 'list'], { cwd: github.repo, env: github.env });
  assert.equal(listed.status, 0, listed.stdout);
  const ghArgs = readFileSync(argsFile, 'utf8').trim().split('\n');
  assert.deepEqual(ghArgs.slice(ghArgs.indexOf('--repo'), ghArgs.indexOf('--repo') + 2), ['--repo', 'acme/app']);

  const clickup = fixture(t, 'clickup', { list: 'aliased-list' });
  const cupArgs = join(clickup.repo, 'cup-args.txt');
  writeExecutable(clickup.bin, 'cup', `printf '%s\\n' "$@" > '${cupArgs}'
printf '%s\\n' '{"id":"abc123","name":"Task","status":{"status":"open"}}'`);
  const created = run(process.execPath, [CLI, 'create'], {
    cwd: clickup.repo, env: clickup.env, input: JSON.stringify({ title: 'Aliased' }),
  });
  assert.equal(created.status, 0, created.stdout);
  const args = readFileSync(cupArgs, 'utf8').trim().split('\n');
  assert.deepEqual(args.slice(args.indexOf('--list'), args.indexOf('--list') + 2), ['--list', 'aliased-list']);
});

test('Markdown adapter rejects duplicate stable IDs', (t) => {
  const { repo, env } = fixture(t, 'markdown');
  const marker = '<!-- dale:id=0123456789abcdef0123456789abcdef -->';
  write(join(repo, 'TODO.md'), `- [ ] One ${marker}\n- [ ] Two ${marker}\n`);
  const result = run(process.execPath, [CLI, 'list'], { cwd: repo, env });
  const body = parseJsonOutput(result);
  assert.equal(result.status, 1);
  assert.equal(body.error.code, 'DUPLICATE_ID');
});

test('Markdown adapter rejects paths outside the repository', (t) => {
  const { repo, env } = fixture(t, 'markdown', { path: '../outside.md' });
  const result = run(process.execPath, [CLI, 'list'], { cwd: repo, env });
  const body = parseJsonOutput(result);
  assert.equal(result.status, 1);
  assert.equal(body.error.code, 'INVALID_PATH');
});

test('Markdown adapter rejects symlink escapes and multiline titles', (t) => {
  const { scratch, repo, env } = fixture(t, 'markdown', { path: 'linked/TODO.md' });
  const outside = join(scratch, 'outside');
  mkdirSync(outside);
  symlinkSync(outside, join(repo, 'linked'), 'dir');
  let result = run(process.execPath, [CLI, 'list'], { cwd: repo, env });
  assert.equal(parseJsonOutput(result).error.code, 'INVALID_PATH');

  const target = join(repo, 'TODO.md');
  const linkedTaskFile = join(repo, 'linked-task.md');
  const stableId = '0123456789abcdef0123456789abcdef';
  write(target, `- [ ] Original <!-- dale:id=${stableId} -->\n`);
  symlinkSync('TODO.md', linkedTaskFile);
  write(join(repo, '.dale.json'), JSON.stringify({ tracker: { provider: 'markdown', markdown: { path: 'linked-task.md' } } }));
  result = run(process.execPath, [CLI, 'set-status', `linked-task.md#${stableId}`, 'done'], { cwd: repo, env });
  assert.equal(parseJsonOutput(result).error.code, 'INVALID_PATH');
  assert.equal(lstatSync(linkedTaskFile).isSymbolicLink(), true);
  assert.match(readFileSync(target, 'utf8'), /- \[ \] Original/);

  write(join(repo, '.dale.json'), JSON.stringify({ tracker: { provider: 'markdown', markdown: { path: 'TODO.md' } } }));
  result = run(process.execPath, [CLI, 'create'], {
    cwd: repo,
    env,
    input: JSON.stringify({ title: 'First line\n- [ ] injected' }),
  });
  assert.equal(parseJsonOutput(result).error.code, 'INVALID_INPUT');
});

test('Markdown atomic replacement rejects a stale concurrent edit', (t) => {
  const { repo } = fixture(t, 'markdown');
  const file = join(repo, 'TODO.md');
  const original = '- [ ] Original\n';
  write(file, original);
  const originalHash = createHash('sha256').update(original).digest('hex');
  write(file, '- [ ] Changed elsewhere\n');
  assert.throws(
    () => atomicReplace(file, originalHash, '- [x] Original\n'),
    (error) => error?.code === 'STALE_WRITE',
  );
  assert.equal(readFileSync(file, 'utf8'), '- [ ] Changed elsewhere\n');
});

test('Markdown stale-lock recovery never evicts a live owner', (t) => {
  const { repo } = fixture(t, 'markdown');
  const file = join(repo, 'TODO.md');
  const lock = `${file}.dale.lock`;
  const started = Date.now() - 60_000;
  const owner = `${process.pid}-${started}-still-live`;
  mkdirSync(lock);
  write(join(lock, 'owner'), owner);
  const stale = new Date(started);
  utimesSync(lock, stale, stale);

  let entered = false;
  assert.throws(
    () => withTaskFileLock(file, () => { entered = true; }, 25),
    (error) => error?.code === 'LOCK_TIMEOUT',
  );
  assert.equal(entered, false);
  assert.equal(readFileSync(join(lock, 'owner'), 'utf8'), owner);

  const deadOwner = `2147483647-${started}-abandoned`;
  write(join(lock, 'owner'), deadOwner);
  const value = withTaskFileLock(file, () => 'recovered', 100);
  assert.equal(value, 'recovered');
  assert.equal(statExists(lock), false);
});

test('Markdown replacement rechecks stale content after waiting for another writer', async (t) => {
  const { repo } = fixture(t, 'markdown');
  const file = join(repo, 'TODO.md');
  const original = '- [ ] Original\n';
  write(file, original);
  const originalHash = createHash('sha256').update(original).digest('hex');
  const lock = `${file}.dale.lock`;
  const lockOwner = `${process.pid}-${Date.now()}-test-owner`;
  mkdirSync(lock);
  const lockOwnerPath = join(lock, 'owner');
  write(lockOwnerPath, lockOwner);

  const adapterUrl = new URL('../scripts/task-store/markdown.mjs', import.meta.url).href;
  const worker = `
    import { atomicReplace } from ${JSON.stringify(adapterUrl)};
    process.stdout.write('READY\\n');
    try {
      atomicReplace(process.argv[1], process.argv[2], '- [x] Original\\n');
      process.stdout.write('REPLACED\\n');
      process.exitCode = 2;
    } catch (error) {
      process.stdout.write(String(error.code || error.message) + '\\n');
      process.exitCode = error.code === 'STALE_WRITE' ? 0 : 3;
    }
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', worker, file, originalHash], {
    cwd: PROJECT_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  await new Promise((resolve, reject) => {
    const ready = (chunk) => {
      if (String(chunk).includes('READY')) {
        child.stdout.off('data', ready);
        resolve();
      }
    };
    child.stdout.on('data', ready);
    child.once('error', reject);
  });

  write(file, '- [ ] Changed elsewhere\n');
  unlinkSync(lockOwnerPath);
  try { rmdirSync(lock); } catch { /* the waiting writer's reclaimer completes release */ }
  const status = await new Promise((resolve, reject) => {
    child.once('close', resolve);
    child.once('error', reject);
  });
  assert.equal(status, 0, stderr);
  assert.match(stdout, /STALE_WRITE/);
  assert.equal(readFileSync(file, 'utf8'), '- [ ] Changed elsewhere\n');
});

test('GitHub adapter normalizes issues and uses stdin for untrusted bodies', (t) => {
  const { repo, bin, env } = fixture(t, 'github', { repository: 'acme/widgets' });
  const argsFile = join(repo, 'gh-args.json');
  const stdinFile = join(repo, 'gh-stdin.txt');
  writeExecutable(bin, 'gh', `node -e 'const fs=require("fs"); fs.writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(3))); fs.writeFileSync(process.argv[2], fs.readFileSync(0)); if(process.argv.includes("create")) console.log("https://github.com/acme/widgets/issues/42"); else console.log(JSON.stringify({number:42,title:"Fix",body:"Body",state:"OPEN",assignees:[{login:"me"}],labels:[],url:"https://github.com/acme/widgets/issues/42"}))' '${argsFile}' '${stdinFile}' "$@"`);

  const payload = { title: 'Fix', description: 'literal $(touch nope) and `echo nope`' };
  const result = run(process.execPath, [CLI, 'create'], { cwd: repo, env, input: JSON.stringify(payload) });
  const body = parseJsonOutput(result);
  assert.equal(result.status, 0, result.stdout);
  assert.equal(body.data.ref.key, 'acme/widgets#42');
  assert.equal(body.data.estimateMs, null);
  assert.equal(readFileSync(stdinFile, 'utf8'), ''); // the follow-up view has no stdin
  const args = JSON.parse(readFileSync(argsFile, 'utf8'));
  assert.deepEqual(args.slice(0, 3), ['issue', 'view', '42']);
  assert.equal(existsNope(repo), true);
});

test('GitHub creation resolves shorthand parents against the target repository', (t) => {
  const { repo, bin, env } = fixture(t, 'github', { repository: 'default/repo' });
  const argsFile = join(repo, 'gh-create-args.txt');
  writeExecutable(bin, 'gh', `
if [ "$1" = "issue" ] && [ "$2" = "create" ]; then
  printf '%s\n' "$@" > '${argsFile}'
  printf '%s\n' 'https://github.com/target/repo/issues/9'
else
  printf '%s\n' '{"number":9,"title":"Child","body":"","state":"OPEN","assignees":[],"labels":[],"url":"https://github.com/target/repo/issues/9"}'
fi`);

  const result = run(process.execPath, [CLI, 'create'], {
    cwd: repo,
    env,
    input: JSON.stringify({ project: 'target/repo', title: 'Child', parent: '#42', assignee: 'octocat' }),
  });
  assert.equal(result.status, 0, result.stdout);
  assert.equal(parseJsonOutput(result).data.ref.key, 'target/repo#9');
  const args = readFileSync(argsFile, 'utf8').trim().split('\n');
  assert.deepEqual(args.slice(0, 5), ['issue', 'create', '--repo', 'target/repo', '--title']);
  assert.deepEqual(args.slice(args.indexOf('--parent'), args.indexOf('--parent') + 2), ['--parent', '42']);
  assert.deepEqual(args.slice(args.indexOf('--assignee'), args.indexOf('--assignee') + 2), ['--assignee', 'octocat']);
});

test('GitHub bare issue refs report a missing repository distinctly', (t) => {
  const { repo, env } = fixture(t, 'github');
  const result = run(process.execPath, [CLI, 'get', '#42'], { cwd: repo, env });
  assert.equal(result.status, 1);
  assert.equal(parseJsonOutput(result).error.code, 'PROJECT_REQUIRED');
});

test('GitHub rejects non-repository issue refs', (t) => {
  const { repo, env } = fixture(t, 'github', { repository: 'acme/widgets' });
  const result = run(process.execPath, [CLI, 'get', 'TODO.md#123'], { cwd: repo, env });
  assert.equal(result.status, 1);
  assert.equal(parseJsonOutput(result).error.code, 'INVALID_REF');
});

test('remote adapters reject blank titles on edit before calling their transports', (t) => {
  for (const [provider, config, ref] of [
    ['clickup', {}, 'abc123'],
    ['github', { repository: 'acme/widgets' }, '#42'],
  ]) {
    const { repo, env } = fixture(t, provider, config);
    const result = run(process.execPath, [CLI, 'edit', ref], {
      cwd: repo, env, input: JSON.stringify({ title: '   ' }),
    });
    assert.equal(result.status, 1);
    assert.equal(parseJsonOutput(result).error.code, 'INVALID_INPUT');
  }
});

test('remote adapters clear null descriptions instead of writing the text null', (t) => {
  const github = fixture(t, 'github', { repository: 'acme/widgets' });
  const githubBody = join(github.repo, 'github-edit-body.txt');
  writeExecutable(github.bin, 'gh', `
if [ "$1" = "issue" ] && [ "$2" = "edit" ]; then
  node -e 'const fs=require("fs"); fs.writeFileSync(process.argv[1], fs.readFileSync(0))' '${githubBody}'
else
  printf '%s\n' '{"number":42,"title":"Fix","body":"","state":"OPEN","assignees":[],"labels":[],"url":"https://github.com/acme/widgets/issues/42"}'
fi`);
  let result = run(process.execPath, [CLI, 'edit', '#42'], {
    cwd: github.repo, env: github.env, input: JSON.stringify({ description: null }),
  });
  assert.equal(result.status, 0, result.stdout);
  assert.equal(readFileSync(githubBody, 'utf8'), '');

  const clickup = fixture(t, 'clickup');
  const clickupArgs = join(clickup.repo, 'clickup-edit-args.json');
  // Record the update call; the adapter then reads the task back with `cup task`.
  writeExecutable(clickup.bin, 'cup', `
if [ "$1" = "update" ]; then node -e 'const fs=require("fs"); fs.writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)))' '${clickupArgs}' "$@"; fi
printf '%s\n' '{"id":"abc123","name":"Task","description":"","status":{"status":"open"}}'`);
  result = run(process.execPath, [CLI, 'edit', 'abc123'], {
    cwd: clickup.repo, env: clickup.env, input: JSON.stringify({ description: null }),
  });
  assert.equal(result.status, 0, result.stdout);
  const args = JSON.parse(readFileSync(clickupArgs, 'utf8'));
  assert.deepEqual(args.slice(args.indexOf('--description'), args.indexOf('--description') + 2), ['--description', '']);
});

function existsNope(repo) {
  // If shell interpolation occurred, this file would exist. The helper name is
  // intentionally positive so the assertion reads as "transport remained safe".
  try { readFileSync(join(repo, 'nope')); return false; } catch { return true; }
}

function statExists(path) {
  try { statSync(path); return true; } catch { return false; }
}

test('ClickUp normalization keeps the list name from both cup task shapes', () => {
  // `cup assigned --json` summarizes the list as its name; `cup task --json` returns the list object.
  const summarized = clickupNormalize({ id: '86e0ntdhm', name: 'Langfuse POC', status: 'to do', list: 'Evals Harness' });
  assert.equal(summarized.listName, 'Evals Harness');
  assert.equal(summarized.project, null);
  const full = clickupNormalize({ id: 'abc123', name: 'Task', status: { status: 'open' }, list: { id: 'list-1', name: 'Platform' } });
  assert.equal(full.listName, 'Platform');
  assert.equal(full.project, 'list-1');
  assert.equal(clickupNormalize({ id: 'abc124', name: 'Listless', status: { status: 'open' } }).listName, null);
});

test('ClickUp listing keeps list names from the grouped cup assigned payload', (t) => {
  const { repo, bin, env } = fixture(t, 'clickup', { listId: 'list-1' });
  writeExecutable(bin, 'cup', `printf '%s\\n' '{"to do":[{"id":"86e0ntdhm","name":"Langfuse POC","status":"to do","priority":"none","list":"Evals Harness","url":"https://app.clickup.com/t/86e0ntdhm"}],"in review":[{"id":"86e2d4c3a","name":"Force-fetch tags","status":"in review","priority":"none","list":"  CI  ","url":"https://app.clickup.com/t/86e2d4c3a"}]}'`);
  const result = run(process.execPath, [CLI, 'list'], { cwd: repo, env });
  const body = parseJsonOutput(result);
  assert.equal(result.status, 0, result.stdout);
  assert.deepEqual(body.data.map((task) => [task.ref.key, task.listName]), [['86e0ntdhm', 'Evals Harness'], ['86e2d4c3a', 'CI']]);
});

test('ClickUp adapter list separates open tasks and excluded done tasks', (t) => {
  const { repo, bin, env } = fixture(t, 'clickup', { listId: 'list-1', statusAliases: { done: ['complete', 'ready for qa'] } });
  writeExecutable(bin, 'cup', `printf '%s\\n' '{"open":[{"id":"t1","name":"Open task","status":"in progress","list":"Dev","url":"https://app.clickup.com/t/t1"}],"qa":[{"id":"t2","name":"QA task","status":"ready for qa","list":"Dev","url":"https://app.clickup.com/t/t2"}]}'`);
  const prevPath = process.env.PATH;
  process.env.PATH = env.PATH;
  try {
    const adapter = clickupAdapter({ root: repo, config: { tracker: { provider: 'clickup', clickup: { listId: 'list-1', statusAliases: { done: ['complete', 'ready for qa'] } } } } });
    const listed = adapter.list();
    assert.equal(listed.tasks.length, 1);
    assert.equal(listed.tasks[0].ref.key, 't1');
    assert.equal(listed.doneTasks.length, 1);
    assert.equal(listed.doneTasks[0].ref.key, 't2');
    assert.equal(listed.doneTasks[0].state, 'done');
  } finally {
    process.env.PATH = prevPath;
  }
});

test('providers without estimate edits reject estimateMs before any transport', (t) => {
  const { repo, env } = fixture(t, 'github', { repository: 'acme/widgets' });
  const result = run(process.execPath, [CLI, 'edit', 'acme/widgets#1'], { cwd: repo, env, input: JSON.stringify({ estimateMs: 60 * 60_000 }) });
  assert.notEqual(result.status, 0);
  assert.equal(parseJsonOutput(result).error.code, 'INVALID_INPUT');
});

test('ClickUp edits set and clear time estimates through cup update', (t) => {
  const { repo, bin, env } = fixture(t, 'clickup', { listId: 'list-1' });
  const argsFile = join(repo, 'cup-args.txt');
  // Like the real CLI, `update --json` reports only id and name; `task --json` returns the full task.
  writeExecutable(bin, 'cup', `if [ "$1" = "update" ]; then printf '%s\\n' "$@" > '${argsFile}'; printf '%s\\n' '{"id":"86e0ntdhm","name":"Langfuse POC"}'; exit 0; fi\nprintf '%s\\n' '{"id":"86e0ntdhm","name":"Langfuse POC","status":{"status":"to do"},"time_estimate":5400000}'`);
  const edit = (payload) => run(process.execPath, [CLI, 'edit', 'clickup:86e0ntdhm'], { cwd: repo, env, input: JSON.stringify(payload) });
  let result = edit({ estimateMs: 90 * 60_000 });
  assert.equal(result.status, 0, result.stdout);
  let args = readFileSync(argsFile, 'utf8').trim().split('\n');
  assert.deepEqual(args.slice(args.indexOf('--time-estimate'), args.indexOf('--time-estimate') + 2), ['--time-estimate', '1h30m']);
  assert.equal(parseJsonOutput(result).data.estimateMs, 5_400_000, 'the edit result is read back, not the sparse update response');
  assert.equal(parseJsonOutput(result).data.status, 'to do');
  result = edit({ estimateMs: null });
  args = readFileSync(argsFile, 'utf8').trim().split('\n');
  assert.deepEqual(args.slice(args.indexOf('--time-estimate'), args.indexOf('--time-estimate') + 2), ['--time-estimate', 'none']);
  result = edit({ estimateMs: 60 * 60_000 });
  args = readFileSync(argsFile, 'utf8').trim().split('\n');
  assert.equal(args[args.indexOf('--time-estimate') + 1], '1h', 'whole hours');
  result = edit({ estimateMs: 1_000 * 60 * 60_000 });
  args = readFileSync(argsFile, 'utf8').trim().split('\n');
  assert.equal(args[args.indexOf('--time-estimate') + 1], '1000h', 'the maximum');
  for (const invalid of [0, -60_000, 90_500, '90m', 1_001 * 60 * 60_000]) {
    result = edit({ estimateMs: invalid });
    assert.notEqual(result.status, 0, `rejects ${invalid}`);
    assert.equal(parseJsonOutput(result).error.code, 'INVALID_INPUT');
  }
});

test('ClickUp adapter preserves rich fields and creates assigned to me', (t) => {
  const { repo, bin, env } = fixture(t, 'clickup', { listId: 'list-1', statusAliases: { done: 'complete' } });
  const argsFile = join(repo, 'cup-args.txt');
  writeExecutable(bin, 'cup', `printf '%s\n' "$@" > '${argsFile}'\nprintf '%s\n' '{"id":"abc123","name":"Task","description":"Details","status":{"status":"in progress","type":"custom"},"assignees":[{"username":"me"}],"due_date":"1767225600000","time_estimate":3600000,"url":"https://app.clickup.com/t/abc123","list":{"id":"list-1"}}'`);

  let result = run(process.execPath, [CLI, 'get', 'abc123'], { cwd: repo, env });
  let body = parseJsonOutput(result);
  assert.equal(result.status, 0, result.stdout);
  assert.equal(body.data.estimateMs, 3600000);
  assert.equal(body.data.assignee, 'me');
  assert.equal(body.data.state, 'open');

  result = run(process.execPath, [CLI, 'create'], { cwd: repo, env, input: JSON.stringify({ title: 'Task' }) });
  body = parseJsonOutput(result);
  assert.equal(result.status, 0, result.stdout);
  const args = readFileSync(argsFile, 'utf8').trim().split('\n');
  assert.ok(args.includes('--assignee'));
  assert.ok(args.includes('me'));

  result = run(process.execPath, [CLI, 'create'], {
    cwd: repo, env, input: JSON.stringify({ title: 'Assigned task', assignee: 'user-42' }),
  });
  assert.equal(result.status, 0, result.stdout);
  const explicitArgs = readFileSync(argsFile, 'utf8').trim().split('\n');
  assert.deepEqual(
    explicitArgs.slice(explicitArgs.indexOf('--assignee'), explicitArgs.indexOf('--assignee') + 2),
    ['--assignee', 'user-42'],
  );
});

test('ClickUp same-list follow-ups resolve the parent list with explicit and default precedence', (t) => {
  const { repo, bin, env } = fixture(t, 'clickup', { listId: 'default-list' });
  write(join(repo, '.dale.json'), JSON.stringify({
    tracker: { provider: 'clickup', clickup: { listId: 'default-list' } },
    followUpTarget: 'same-list-as-parent',
  }));
  const argsFile = join(repo, 'cup-create-args.txt');
  writeExecutable(bin, 'cup', `
if [ "$1" = "task" ]; then
  if [ "$2" = "parent-with-list" ]; then
    printf '%s\n' '{"id":"parent-with-list","name":"Parent","status":{"status":"open"},"list":{"id":"parent-list"}}'
    exit 0
  fi
  if [ "$2" = "parent-no-list" ]; then
    printf '%s\n' '{"id":"parent-no-list","name":"Parent","status":{"status":"open"}}'
    exit 0
  fi
  exit 9
fi
printf '%s\n' "$@" > '${argsFile}'
printf '%s\n' '{"id":"child","name":"Child","status":{"status":"open"}}'`);

  let result = run(process.execPath, [CLI, 'create'], {
    cwd: repo, env, input: JSON.stringify({ title: 'Child', parent: 'parent-with-list' }),
  });
  assert.equal(result.status, 0, result.stdout);
  let args = readFileSync(argsFile, 'utf8').trim().split('\n');
  assert.deepEqual(args.slice(args.indexOf('--list'), args.indexOf('--list') + 2), ['--list', 'parent-list']);
  assert.deepEqual(args.slice(args.indexOf('--parent'), args.indexOf('--parent') + 2), ['--parent', 'parent-with-list']);

  result = run(process.execPath, [CLI, 'create'], {
    cwd: repo,
    env,
    input: JSON.stringify({ title: 'Explicit child', parent: 'parent-never-read', project: 'explicit-list' }),
  });
  assert.equal(result.status, 0, result.stdout);
  args = readFileSync(argsFile, 'utf8').trim().split('\n');
  assert.deepEqual(args.slice(args.indexOf('--list'), args.indexOf('--list') + 2), ['--list', 'explicit-list']);

  result = run(process.execPath, [CLI, 'create'], {
    cwd: repo, env, input: JSON.stringify({ title: 'Fallback child', parent: 'parent-no-list' }),
  });
  assert.equal(result.status, 0, result.stdout);
  args = readFileSync(argsFile, 'utf8').trim().split('\n');
  assert.deepEqual(args.slice(args.indexOf('--list'), args.indexOf('--list') + 2), ['--list', 'default-list']);

  const argsBeforeFailure = readFileSync(argsFile, 'utf8');
  result = run(process.execPath, [CLI, 'create'], {
    cwd: repo, env, input: JSON.stringify({ title: 'Orphaned child', parent: 'parent-unresolvable' }),
  });
  assert.equal(result.status, 1, result.stdout);
  const failure = parseJsonOutput(result);
  assert.equal(failure.error.code, 'TRANSPORT_ERROR');
  assert.equal(failure.error.exitCode, 9);
  assert.equal(readFileSync(argsFile, 'utf8'), argsBeforeFailure, 'creation must not run when parent lookup fails');
});

test('ClickUp list deduplicates tasks repeated across transport groups', (t) => {
  const { repo, bin, env } = fixture(t, 'clickup');
  const task = { id: 'abc123', name: 'Task', status: { status: 'open' } };
  writeExecutable(bin, 'cup', `printf '%s\\n' '${JSON.stringify({ todo: [task], open: [task] })}'`);
  const result = run(process.execPath, [CLI, 'list'], { cwd: repo, env });
  assert.equal(result.status, 0, result.stdout);
  assert.deepEqual(parseJsonOutput(result).data.map((item) => item.ref.key), ['abc123']);
});

test('task-store errors report the parsed command when provider options lead', (t) => {
  const { repo, env } = fixture(t, 'markdown');
  const result = run(process.execPath, [CLI, '--provider', 'markdown', 'comments', 'TODO.md#line-1'], { cwd: repo, env });
  const body = parseJsonOutput(result);
  assert.equal(result.status, 1);
  assert.equal(body.error.code, 'UNSUPPORTED_CAPABILITY');
  assert.equal(body.error.command, 'comments');
});

test('task-store emits structured transport failures', (t) => {
  const { repo, bin, env } = fixture(t, 'github', { repository: 'acme/widgets' });
  writeExecutable(bin, 'gh', 'echo "auth expired" >&2\nexit 4');
  const result = run(process.execPath, [CLI, 'get', '#42'], { cwd: repo, env });
  const body = parseJsonOutput(result);
  assert.equal(result.status, 1);
  assert.equal(body.error.code, 'TRANSPORT_ERROR');
  assert.equal(body.error.command, 'get');
  assert.equal(body.error.transport, 'gh');
  assert.equal(body.error.exitCode, 4);
  assert.match(body.error.message, /auth expired/);
});

test('task-store adds a network repair hint only to a network-classified transport failure', (t) => {
  const { repo, bin, env } = fixture(t, 'github', { repository: 'acme/widgets' });
  // `fetch failed` alone is accurate but not actionable, and it is what an
  // agent relays to the user (#89). The hint is additive at the CLI boundary;
  // transportErrorMetadata's shape is untouched.
  writeExecutable(bin, 'gh', 'echo "fetch failed" >&2\nexit 1');
  const unreachable = parseJsonOutput(run(process.execPath, [CLI, 'get', '#42'], { cwd: repo, env }));
  assert.equal(unreachable.error.code, 'TRANSPORT_ERROR');
  assert.equal(unreachable.error.transport, 'gh');
  assert.match(unreachable.error.repair, /Enable network access for the sandbox, or run provider operations outside it/);

  // Three things get no network advice: a credential rejection (auth markers
  // win over network markers here for the same reason they do in the
  // classifier — excusing a real 401 as "the network is down" hides a fix only
  // the user can make), a plain nonzero exit, and a response the service
  // actually sent, whose status proves the request arrived and so makes "the
  // request never reached the service" false.
  for (const stderr of [
    'HTTP 401: Bad credentials', 'could not resolve to an Issue', 'HTTP 401: Bad credentials (fetch failed)',
    'Request failed with status code 404', 'Request failed with status code 500',
  ]) {
    writeExecutable(bin, 'gh', `echo "${stderr}" >&2\nexit 1`);
    const body = parseJsonOutput(run(process.execPath, [CLI, 'get', '#42'], { cwd: repo, env }));
    assert.equal(body.error.repair, undefined, stderr);
  }
});

test('task-store refuses to run against a config layer it could not read', (t) => {
  const { scratch, repo, env } = fixture(t, 'markdown', { path: 'TODO.md' });
  write(join(repo, 'TODO.md'), '- [ ] fixture\n');

  // One layered loader, two documented failure policies: the shared reader
  // never throws (a hook must survive a hand-edited config) and reports the
  // problem instead, and this CLI — which mutates real provider state —
  // refuses rather than silently running with a layer missing.
  const brokenProject = run(process.execPath, [CLI, 'list'], { cwd: repo, env });
  assert.equal(brokenProject.status, 0, brokenProject.stdout);

  write(join(repo, '.dale.json'), '{ not json');
  const projectFailure = parseJsonOutput(run(process.execPath, [CLI, 'list', '--provider', 'markdown'], { cwd: repo, env }));
  assert.equal(projectFailure.error.code, 'INVALID_CONFIG');
  assert.match(projectFailure.error.message, /Could not parse .*\.dale\.json/);

  write(join(repo, '.dale.json'), JSON.stringify({ tracker: { provider: 'markdown', markdown: { path: 'TODO.md' } } }));
  // A RELATIVE DALE_GLOBAL_CONFIG resolves the same way in every layer now;
  // the two loaders used to disagree about whether to resolve it at all.
  const globalConfig = join(scratch, 'global-config.json');
  write(globalConfig, '{ also not json');
  const globalFailure = parseJsonOutput(run(process.execPath, [CLI, 'list', '--provider', 'markdown'], {
    cwd: repo,
    env: { ...env, DALE_GLOBAL_CONFIG: relative(repo, globalConfig) },
  }));
  assert.equal(globalFailure.error.code, 'INVALID_CONFIG');
  // Reported as an absolute path even though it was supplied relative.
  assert.match(globalFailure.error.message, /Could not parse \/.*\/global-config\.json/);
});

test('task-store bounds a flooding provider transport failure at 1000 characters', (t) => {
  const { repo, bin, env } = fixture(t, 'github', { repository: 'acme/widgets' });
  // A provider CLI that dumps an HTML error page (or a proxy banner) onto
  // stderr must not put all of it into the structured error envelope: this
  // was the one transport-error copy with no message bound.
  writeExecutable(bin, 'gh', 'head -c 5000 /dev/zero | tr "\\0" "x" >&2\nexit 4');
  const body = parseJsonOutput(run(process.execPath, [CLI, 'get', '#42'], { cwd: repo, env }));
  assert.equal(body.error.code, 'TRANSPORT_ERROR');
  assert.equal(body.error.message.length, 1_000);
});

test('task-store reports provider timeouts distinctly from transport failures', (t) => {
  const { repo, bin, env } = fixture(t, 'github', { repository: 'acme/widgets' });
  writeExecutable(bin, 'gh', 'while :; do :; done');
  const started = Date.now();
  const result = run(process.execPath, [CLI, 'get', '#42'], {
    cwd: repo,
    env: { ...env, DALE_REMOTE_TIMEOUT_MS: '50' },
  });
  const body = parseJsonOutput(result);
  assert.equal(result.status, 1);
  assert.equal(body.error.code, 'TRANSPORT_TIMEOUT');
  assert.equal(body.error.transport, 'gh');
  assert.equal(body.error.timeoutMs, 50);
  assert.ok(Date.now() - started < 2_000, 'provider timeout must bound the stalled process');
});

test('remote adapters reject malformed nested response shapes', (t) => {
  const clickup = fixture(t, 'clickup');
  writeExecutable(clickup.bin, 'cup', `printf '%s\n' '{"comments":{}}'`);
  let result = run(process.execPath, [CLI, 'comments', 'abc123'], { cwd: clickup.repo, env: clickup.env });
  assert.equal(parseJsonOutput(result).error.code, 'INVALID_SHAPE');

  const githubComments = fixture(t, 'github', { repository: 'acme/widgets' });
  writeExecutable(githubComments.bin, 'gh', `printf '%s\n' '{"comments":[null]}'`);
  result = run(process.execPath, [CLI, 'comments', '#42'], { cwd: githubComments.repo, env: githubComments.env });
  assert.equal(parseJsonOutput(result).error.code, 'INVALID_SHAPE');

  const githubLabels = fixture(t, 'github', { repository: 'acme/widgets' });
  writeExecutable(githubLabels.bin, 'gh', `printf '%s\n' '{"number":42,"title":"Fix","body":"","state":"OPEN","assignees":[],"labels":{}}'`);
  result = run(process.execPath, [CLI, 'get', '#42'], { cwd: githubLabels.repo, env: githubLabels.env });
  assert.equal(parseJsonOutput(result).error.code, 'INVALID_SHAPE');
});

test('GitHub list flags a saturated --limit page instead of truncating silently (B-103)', (t) => {
  const { scratch, repo, bin, env } = fixture(t, 'github', { repository: 'acme/widgets' });
  const argsFile = join(scratch, 'gh-args.json');
  writeExecutable(bin, 'gh', `node -e 'const fs = require("fs"); fs.writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(3))); const count = Number(process.argv[2]); console.log(JSON.stringify(Array.from({ length: count }, (unused, index) => ({ number: index + 1, title: "Task " + (index + 1), body: "", state: "OPEN", assignees: [], labels: [], url: "https://github.com/acme/widgets/issues/" + (index + 1) }))))' '${argsFile}' "$DALE_TEST_GH_LIST_COUNT" "$@"`);

  const saturated = run(process.execPath, [CLI, 'list'], {
    cwd: repo,
    env: { ...env, DALE_TEST_GH_LIST_COUNT: '1000' },
    // 1,000 pretty-printed task envelopes exceed spawnSync's 1MB default.
    maxBuffer: 32 * 1024 * 1024,
  });
  const saturatedBody = parseJsonOutput(saturated);
  assert.equal(saturated.status, 0, saturated.stdout);
  assert.equal(saturatedBody.data.length, 1000);
  assert.equal(saturatedBody.truncated, true, 'a full --limit page means possibly-more and must say so');
  // Saturation is detected as returned === requested; if the adapter ever
  // stopped issuing the --limit it compares against (gh would default to
  // 30), silent truncation would return while this test stayed green.
  const issuedArgs = JSON.parse(readFileSync(argsFile, 'utf8'));
  const limitIndex = issuedArgs.indexOf('--limit');
  assert.notEqual(limitIndex, -1, 'gh issue list must be given an explicit --limit');
  assert.equal(issuedArgs[limitIndex + 1], '1000');

  const partial = run(process.execPath, [CLI, 'list'], {
    cwd: repo, env: { ...env, DALE_TEST_GH_LIST_COUNT: '2' },
  });
  const partialBody = parseJsonOutput(partial);
  assert.deepEqual(partialBody.data.map((task) => task.ref.key), ['acme/widgets#1', 'acme/widgets#2']);
  assert.equal(partialBody.truncated, false);
});

test('GitHub create accepts a same-repository parent regardless of casing', (t) => {
  const { repo, bin, env } = fixture(t, 'github', { repository: 'Acme/Widgets' });
  writeExecutable(bin, 'gh', `node -e 'if (process.argv.includes("create")) console.log("https://github.com/Acme/Widgets/issues/43"); else console.log(JSON.stringify({ number: 43, title: "Child", body: "", state: "OPEN", assignees: [], labels: [], url: "https://github.com/Acme/Widgets/issues/43" }))' "$@"`);

  const result = run(process.execPath, [CLI, 'create'], {
    cwd: repo,
    env,
    input: JSON.stringify({ title: 'Child', project: 'Acme/Widgets', parent: 'Acme/Widgets#1' }),
  });
  const body = parseJsonOutput(result);
  assert.equal(result.status, 0, result.stdout);
  assert.equal(body.data.ref.key, 'acme/widgets#43');
});

test('task-store accepts =-form provider selection (B-104)', (t) => {
  const { repo, env } = fixture(t, 'markdown', { path: 'TODO.md' });
  write(join(repo, 'TODO.md'), '- [ ] Equals form <!-- dale:id=0123456789abcdef0123456789abcdef -->\n');
  const result = run(process.execPath, [CLI, 'list', '--provider=markdown'], { cwd: repo, env });
  assert.equal(result.status, 0, result.stdout);
  assert.equal(parseJsonOutput(result).data.length, 1);

  const missing = run(process.execPath, [CLI, 'list', '--provider='], { cwd: repo, env });
  assert.equal(missing.status, 1);
  assert.match(parseJsonOutput(missing).error.message, /--provider requires a value/);

  // The B-115 headline case: a bare space-form --provider used to leak
  // `true` into provider resolution ("Unknown provider: true").
  const bare = run(process.execPath, [CLI, 'list', '--provider'], { cwd: repo, env });
  const bareBody = parseJsonOutput(bare);
  assert.equal(bare.status, 1);
  assert.equal(bareBody.error.code, 'INVALID_INPUT');
  assert.match(bareBody.error.message, /--provider requires a value/);
  assert.equal(bareBody.error.command, 'list');

  const flagFirst = run(process.execPath, [CLI, '--bogus', 'list'], { cwd: repo, env });
  const flagFirstBody = parseJsonOutput(flagFirst);
  assert.equal(flagFirst.status, 1);
  assert.match(flagFirstBody.error.message, /Unknown option: --bogus/);
  assert.equal(flagFirstBody.error.command, null, 'an option token must not appear as the command');
});

// #79 P1-3: every resolved ClickUp key is handed to `cup` as a POSITIONAL
// argument, and resolveRef performed no validation at all. `clickup:-h`
// resolved to `-h` and produced `cup task -h --json`, which cup parses as an
// option; the URL capture class admitted a leading dash, so
// app.clickup.com/t/-h reached the same place. cli-args.mjs blocks only a
// BARE leading-dash argv token, so both spellings sailed past it — and
// task-ids.mjs can mint such a candidate from an untrusted branch name or PR
// body that a skill then "validates" by calling this adapter.
//
// The rejection has to land before the spawn, not at the transport, so the
// cup stub here records any invocation and the assertion is that it never ran.
test('ClickUp argument-injection refs are rejected before any cup subprocess spawns', (t) => {
  const { repo, bin, env } = fixture(t, 'clickup', { listId: 'list-1' });
  const spawnMarker = join(repo, 'cup-was-invoked.txt');
  writeExecutable(bin, 'cup', `printf '%s\\n' "$@" >> '${spawnMarker}'\nprintf '%s\\n' '{"id":"abc123","name":"Task","status":{"status":"open"}}'`);

  const injections = ['clickup:-h', 'https://app.clickup.com/t/-h'];
  const invocations = [
    (ref) => ({ args: ['get', ref] }),
    (ref) => ({ args: ['edit', ref], input: JSON.stringify({ title: 'Renamed' }) }),
    (ref) => ({ args: ['set-status', ref, 'done'] }),
    (ref) => ({ args: ['comment', ref], input: JSON.stringify({ body: 'hello' }) }),
    // link resolves BOTH arguments; poison each position in turn.
    (ref) => ({ args: ['link', ref, 'abc123'] }),
    (ref) => ({ args: ['link', 'abc123', ref] }),
  ];

  for (const ref of injections) {
    for (const build of invocations) {
      const { args, input } = build(ref);
      const result = run(process.execPath, [CLI, ...args, '--provider', 'clickup'], { cwd: repo, env, input });
      const body = parseJsonOutput(result);
      assert.equal(result.status, 1, `${args.join(' ')} must fail: ${result.stdout}`);
      assert.equal(body.ok, false);
      assert.equal(body.error.code, 'INVALID_REF', `${args.join(' ')}: ${result.stdout}`);
      assert.equal(existsSync(spawnMarker), false,
        `${args.join(' ')} with ${ref} spawned cup before validating the reference`);
    }
  }

  // …and the canonicalizer itself rejects both spellings, so no future caller
  // can reach `cup` through it either. (The CLI's `resolve` subcommand, which
  // used to be asserted here, was removed in #82 item 8 — it had no consumers
  // and meant something different per provider.)
  for (const ref of injections) {
    assert.throws(() => clickupResolveRef(ref), (error) => error.code === 'INVALID_REF', ref);
  }
  assert.equal(existsSync(spawnMarker), false);
});

// The new class must not reject a reference that works today: ClickUp native
// short IDs, custom IDs, and the URL form of each all start with an
// alphanumeric and must still resolve unchanged.
test('ClickUp reference validation still accepts native, custom, and URL-wrapped keys', () => {
  const cases = [
    ['86a1b2c3d', '86a1b2c3d'],
    ['clickup:86a1b2c3d', '86a1b2c3d'],
    ['ABC-123', 'ABC-123'],
    ['clickup:ABC-123', 'ABC-123'],
    ['https://app.clickup.com/t/86a1b2c3d', '86a1b2c3d'],
    ['https://app.clickup.com/t/ABC-123', 'ABC-123'],
    ['task_42', 'task_42'],
  ];
  for (const [ref, expected] of cases) assert.equal(clickupResolveRef(ref), expected, ref);
});


// #82 item 8: the owner/repository shape check now lives in github.mjs beside
// the `--repo` argv it protects, instead of in a cross-provider validator
// branching on `provider === 'github'`. It must still reject before `gh` runs,
// and must still leave the shared non-empty-string rule (which every provider
// shares) where it is.
test('GitHub creation rejects a malformed project repository before gh runs', (t) => {
  const { repo, bin, env } = fixture(t, 'github', { repository: 'acme/widgets' });
  const spawnMarker = join(repo, 'gh-was-invoked.txt');
  writeExecutable(bin, 'gh', `printf '%s\\n' "$@" >> '${spawnMarker}'`);

  for (const project of ['not-a-repo', 'owner/repo/extra', 'owner repo', 'acme/wid#gets']) {
    const result = run(process.execPath, [CLI, 'create'], {
      cwd: repo, env, input: JSON.stringify({ title: 'Child', project }),
    });
    const body = parseJsonOutput(result);
    assert.equal(result.status, 1, `${project}: ${result.stdout}`);
    assert.equal(body.error.code, 'INVALID_INPUT', project);
    assert.equal(body.error.field, 'project', project);
    assert.match(body.error.message, /must be an owner\/repository name/, project);
    assert.equal(existsSync(spawnMarker), false, `${project} reached gh`);
  }

  // Still the shared rule for the shared shape: a non-string project fails the
  // same way for every provider, with the same field attribution.
  const nonString = run(process.execPath, [CLI, 'create'], {
    cwd: repo, env, input: JSON.stringify({ title: 'Child', project: {} }),
  });
  assert.equal(parseJsonOutput(nonString).error.field, 'project');
  assert.equal(existsSync(spawnMarker), false);
});

// #82 item 8: the adapter-level "no editable fields" checks were dead —
// common.mjs rejects an empty edit payload for every provider before any
// adapter is reached. Removing them must not change what a caller sees.
test('an empty edit payload is rejected once, by the shared validator, for every provider', (t) => {
  for (const [provider, providerConfig, ref] of [
    ['clickup', { listId: 'list-1' }, 'abc123'],
    ['github', { repository: 'acme/widgets' }, '#42'],
  ]) {
    const { repo, bin, env } = fixture(t, provider, providerConfig);
    const spawnMarker = join(repo, 'transport-was-invoked.txt');
    writeExecutable(bin, provider === 'clickup' ? 'cup' : 'gh', `printf '%s\\n' "$@" >> '${spawnMarker}'`);
    const result = run(process.execPath, [CLI, 'edit', ref], { cwd: repo, env, input: '{}' });
    const body = parseJsonOutput(result);
    assert.equal(result.status, 1, `${provider}: ${result.stdout}`);
    assert.equal(body.error.code, 'INVALID_INPUT', provider);
    assert.match(body.error.message, new RegExp(`No editable ${provider} fields were supplied`), provider);
    assert.equal(existsSync(spawnMarker), false, `${provider} spawned its transport`);
  }
});

test('ClickUp status aliases match case-insensitively, workspace-scoped custom-ID URLs resolve, and Markdown prose strips delimiters', () => {
  assert.equal(resolveClickupStatusTarget({ inProgress: ['Doing', 'Working'], review: 'Peer Review' }, 'INPROGRESS'), 'Doing');
  assert.equal(resolveClickupStatusTarget({ review: 'Peer Review' }, 'Review'), 'Peer Review');
  assert.equal(resolveClickupStatusTarget({}, 'toString'), 'toString');

  assert.equal(clickupResolveRef('https://app.clickup.com/t/90123456/DEV-42'), 'DEV-42');
  assert.equal(clickupResolveRef('https://app.clickup.com/t/86abc1234'), '86abc1234');
  assert.throws(() => clickupResolveRef('https://app.clickup.com/t/90123456/-h'), (error) => error?.code === 'INVALID_REF');

  const id = '0123456789abcdef0123456789abcdef';
  const extracted = extractTaskIdCandidatesBatch([
    'See https://app.clickup.com/t/90123456/DEV-42 and ignore https://app.clickup.com/t/90123456/-h',
    `Tracked in (TODO.md#${id}) and \`docs/TODO.md#${id}\``,
  ]);
  assert.deepEqual(extracted.candidates[0].filter((c) => c.source === 'url').map((c) => c.id), ['DEV-42']);
  assert.deepEqual(
    extracted.candidates[1].filter((c) => c.provider === 'markdown').map((c) => c.id),
    [`TODO.md#${id}`, `docs/TODO.md#${id}`],
  );
});

test('Markdown adapter rejects dangling symlink ancestors and directories, allows ..-prefixed files, and preserves file mode', (t) => {
  const { repo, scratch, env } = fixture(t, 'markdown', { path: 'TODO.md' });

  // Dangling symlink ancestor must fail with INVALID_PATH.
  symlinkSync(join(scratch, 'missing-outside'), join(repo, 'escape-dir'));
  write(join(repo, '.dale.json'), JSON.stringify({ tracker: { provider: 'markdown', markdown: { path: 'escape-dir/TODO.md' } } }));
  const danglingRes = run(process.execPath, [CLI, 'list'], { cwd: repo, env });
  assert.equal(danglingRes.status, 1);
  assert.equal(parseJsonOutput(danglingRes).error.code, 'INVALID_PATH');

  // Existing directory configured as task file must fail with INVALID_PATH rather than EISDIR.
  mkdirSync(join(repo, 'tasks-dir'));
  write(join(repo, '.dale.json'), JSON.stringify({ tracker: { provider: 'markdown', markdown: { path: 'tasks-dir' } } }));
  const dirRes = run(process.execPath, [CLI, 'list'], { cwd: repo, env });
  assert.equal(dirRes.status, 1);
  assert.equal(parseJsonOutput(dirRes).error.code, 'INVALID_PATH');

  // Legitimate ..-prefixed filename inside repo must succeed.
  write(join(repo, '..todo.md'), '- [ ] Inside repo\n');
  write(join(repo, '.dale.json'), JSON.stringify({ tracker: { provider: 'markdown', markdown: { path: '..todo.md' } } }));
  const dotdotRes = run(process.execPath, [CLI, 'list'], { cwd: repo, env });
  assert.equal(dotdotRes.status, 0, dotdotRes.stdout);
  assert.equal(parseJsonOutput(dotdotRes).data.length, 1);

  // atomicReplace preserves mode on existing files even when group-writable (0o664) exceeds umask 0o022.
  const target = join(repo, 'mode-test.md');
  const initial = '- [ ] First\n';
  write(target, initial);
  chmodSync(target, 0o664);
  const hash = createHash('sha256').update(initial).digest('hex');
  atomicReplace(target, hash, '- [x] First\n');
  assert.equal(statSync(target).mode & 0o777, 0o664);

  // Newly created Markdown task files must still honor process umask (e.g., 0o077 -> 0o600).
  const created = join(repo, 'fresh-umask.md');
  const emptyHash = createHash('sha256').update('').digest('hex');
  const child = run(process.execPath, [
    '--input-type=module', '-e',
    `import { atomicReplace } from ${JSON.stringify(join(PROJECT_ROOT, 'scripts', 'task-store', 'markdown.mjs'))};
     process.umask(0o077);
     atomicReplace(${JSON.stringify(created)}, ${JSON.stringify(emptyHash)}, '- [ ] Private\\n');`,
  ], { cwd: repo, env });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(statSync(created).mode & 0o777, 0o600);
});
