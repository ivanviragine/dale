import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { discoverPrdSources, prdDocument, prdHash, prdSource, prdTask, PRD_CONTENT_LIMIT } from '../scripts/prd-sources.mjs';
import { runPrdContext, readNotionPrd } from '../scripts/prd-context.mjs';
import { createPrdStore } from '../scripts/prd-store.mjs';
import { initRepo, tempDir, write, PROJECT_ROOT, mustRun } from './helpers.mjs';

const task = (description = '', key = 'acme/project#12') => ({ ref: { provider: 'github', key }, title: 'Deliver privacy controls', description });
const discover = (description) => discoverPrdSources(prdTask(task(description)));
function fixture(t) {
  const scratch = tempDir('dale-prd-');
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  return { scratch, repo: initRepo(scratch) };
}
function run(repo, command, value, ...options) { return runPrdContext([command, '--repo', repo, ...options], value); }

test('discovers linked, reference-style, bare, local and inline PRDs from fetched descriptions', () => {
  for (const description of [
    '[PRD](https://docs.example.com/product)',
    'PRD: https://docs.example.com/product',
    '## Product requirements\nhttps://docs.example.com/product',
    '[PRD][requirements]\n\n[requirements]: https://docs.example.com/product',
    '[PRD]\n\n[PRD]: https://docs.example.com/product',
    'PRD:\n\nhttps://docs.example.com/product',
    '<a href="https://docs.example.com/product">PRD</a>',
    'PRD (https://docs.example.com/product).',
  ]) assert.equal(discover(description).candidates[0].locator, 'https://docs.example.com/product');
  assert.equal(discover('[PRD](https://docs.example.com/product_(v2))').candidates[0].locator, 'https://docs.example.com/product_(v2)');
  assert.equal(discover('PRD: `docs/My Product.md`').candidates[0].locator, 'docs/My Product.md');
  assert.equal(discover('PRD: docs/spec.md#acceptance').candidates[0].locator, 'docs/spec.md#acceptance');
  assert.equal(discover('[Product requirements](<docs/My Product.md>)').candidates[0].locator, 'docs/My Product.md');
  assert.equal(discover('[PRD](docs/My%20Product.md)').candidates[0].locator, 'docs/My Product.md');
  assert.equal(discover('https://team.notion.site/Privacy-0123456789abcdef0123456789abcdef').candidates[0].kind, 'notion');
  const inline = '# PRD: Privacy\n\n## Goals\nLet developers inspect their activity and remove selected records safely.\n\n## Acceptance criteria\nConcurrent appends are preserved.';
  assert.equal(discover(inline).candidates[0].kind, 'inline');
});

test('does not mistake examples, unrelated links, or absent descriptions for a PRD', () => {
  for (const description of [
    '[Issue](https://github.com/acme/project/issues/12)',
    '```md\n[PRD](https://docs.example.com/product)\n```',
    '<!-- PRD: docs/secret.md -->',
    '![PRD](https://images.example.com/diagram.png)',
    '![PRD][image]\n\n[image]: https://images.example.com/diagram.png',
    '![Diagram][PRD]\n\n[PRD]: https://images.example.com/diagram.png',
    '![PRD]\n\n[PRD]: https://images.example.com/diagram.png',
    '<script>const url = "PRD: https://docs.example.com/product";</script>',
    'See docs/readme.md for setup.',
  ]) assert.deepEqual(discover(description).candidates, [], description);
  assert.deepEqual(discover('## PRD\nNo document exists yet.').candidates, []);
  assert.equal(discover('[PRD](https://docs.example.com/product) and [Chat](https://chat.example.com/room)').candidates.length, 1);
  assert.throws(() => prdTask({ ok: false, error: { message: 'offline' } }), { code: 'INVALID_TASK' });
  assert.throws(() => prdTask(task('', '#12')), { code: 'INVALID_TASK' });
  const mdTask = { ref: { provider: 'markdown', key: 'TODO.md#0123456789abcdef0123456789abcdef' }, title: 'Build [PRD](docs/prd.md)' };
  assert.equal(discoverPrdSources(prdTask(mdTask)).candidates[0].locator, 'docs/prd.md');
});

test('deduplicates sources and reports invalid, ambiguous and truncated discovery', (t) => {
  assert.equal(discover('[PRD](docs/prd.md)\nPRD: docs/prd.md').candidates.length, 1);
  assert.equal(discover('PRD: ../private.md').limitations[0].code, 'INVALID_SOURCE');
  const many = discover(Array.from({ length: 12 }, (_, i) => `[PRD](https://docs.example.com/${i})`).join('\n'));
  assert.equal(many.truncated, true);
  assert.equal(many.candidates.length, 8);
  const { repo } = fixture(t);
  assert.equal(run(repo, 'discover', task('[PRD](docs/a.md)\n[PRD](docs/b.md)')).status, 'ambiguous');
  assert.equal(run(repo, 'discover', task('PRD: ../private.md')).status, 'partial');
});

test('substantive inline requirements remain candidates alongside supporting documents', (t) => {
  const { repo } = fixture(t);
  const inline = '## PRD\n\n## Requirements\nValidate every access token before returning private activity and preserve concurrent writes when deleting records.';
  const description = `${inline}\nSee [API spec](https://example.com/api-spec) for background.`;
  const candidates = discover(description).candidates;
  assert.deepEqual(candidates.map((source) => source.kind).sort(), ['inline', 'url']);
  assert.equal(run(repo, 'discover', task(description)).status, 'ambiguous');
  assert.equal(run(repo, 'read', task(description), '--source', 'task-description').document.content, description);
  const linkOnly = '## PRD\n\n## Requirements\n[Product requirements](https://docs.example.com/a-long-product-requirements-document-containing-all-the-relevant-acceptance-criteria)';
  assert.deepEqual(discover(linkOnly).candidates.map((source) => source.kind), ['url']);
});

test('rejects credentialed, private, executable and escaping source locators', () => {
  for (const source of ['http://docs.example.com/a', 'https://secret:token@docs.example.com/a', 'https://127.0.0.1/a',
    'https://[::1]/a', 'https://host.local/a', 'https://localhost/a', 'https://localhost./a', 'https://evil.localhost./a',
    'https://host.local./a', 'https://api.internal./a', 'https://127.0.0.1./a', 'https://example.com:8443/a',
    'file:///etc/passwd', 'javascript:alert(1)', '//example.com/a', '../secrets.md', '%2e%2e/secrets.md', 'docs/a%00.md', '/tmp/spec.md', 'docs/../spec.md', 'C:\\secret.md']) {
    assert.throws(() => prdSource(source), { code: 'INVALID_SOURCE' }, source);
  }
  assert.equal(prdSource('https://notion.so./Privacy-0123456789abcdef0123456789abcdef').kind, 'notion');
  assert.equal(prdSource('https://team.notion.site./Privacy-0123456789abcdef0123456789abcdef').pageId, '0123456789abcdef0123456789abcdef');
});

test('discovers shortcut references under PRD headings, parenthesized bare paths, and flags unclosed angle destinations', () => {
  assert.equal(discover('## PRD\nSee [spec] for details.\n\n[spec]: https://docs.example.com/product').candidates[0]?.locator, 'https://docs.example.com/product');
  assert.equal(discover('PRD (docs/spec.md).').candidates[0]?.locator, 'docs/spec.md');
  assert.equal(discover('PRD: docs/spec.md; see details').candidates[0]?.locator, 'docs/spec.md');
  const unclosed = discover('[PRD](<https://docs.example.com/product)');
  assert.deepEqual(unclosed.candidates, []);
  assert.equal(unclosed.limitations[0]?.code, 'INVALID_SOURCE');
});

test('missing PRD asks once after an explicit no-PRD decision; changed task descriptions rediscover', (t) => {
  const { repo } = fixture(t);
  const value = task('Fix the timeout.');
  const missing = run(repo, 'discover', value);
  assert.equal(missing.status, 'missing');
  assert.match(missing.question, /Markdown path, public link, or Notion page/);
  assert.equal(fs.existsSync(path.join(repo, '.git/dale/prds')), false, 'discovery is read-only');
  assert.equal(run(repo, 'waive', value).status, 'waived');
  assert.equal(run(repo, 'discover', value).status, 'waived');
  assert.equal(run(repo, 'discover', task('New scope: PRD: docs/new.md')).status, 'found');
  assert.equal(run(repo, 'forget', value).status, 'forgotten');
  assert.equal(run(repo, 'discover', value).status, 'missing');
});

test('reads and versions local Markdown; a change keeps the old baseline until its exact hash is accepted', (t) => {
  const { repo } = fixture(t);
  const value = task('PRD: docs/privacy.md');
  write(path.join(repo, 'docs/privacy.md'), '# Privacy\r\n\r\n## Acceptance criteria\r\nKeep concurrent writes.\r\n');
  const first = run(repo, 'read', { ok: true, data: value });
  assert.equal(first.status, 'ready');
  assert.equal(first.document.sections[1].line, 3);
  const store = createPrdStore(repo, prdTask(value));
  assert.equal(fs.statSync(store.file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(store.file)).mode & 0o777, 0o700);
  write(path.join(repo, 'docs/privacy.md'), '# Privacy\n\n## Acceptance criteria\nExport before purging.\n');
  const changed = run(repo, 'read', value);
  assert.equal(changed.status, 'changed');
  assert.equal(changed.baseline.hash, first.document.hash);
  assert.equal(store.read().document.hash, first.document.hash);
  assert.throws(() => run(repo, 'read', value, '--accept-change', first.document.hash), { code: 'STALE_DOCUMENT' });
  assert.equal(run(repo, 'read', value, '--accept-change', changed.document.hash).status, 'ready');
  assert.equal(store.read().document.hash, changed.document.hash);
  assert.equal(run(repo, 'read', value).status, 'ready');
});

test('a user-supplied document and no-PRD override remain attached to the exact task description', (t) => {
  const { repo } = fixture(t);
  const value = task('[PRD](docs/old.md)');
  write(path.join(repo, 'docs/new.md'), '# Current PRD\nUse this source.');
  run(repo, 'read', value, '--source', 'docs/new.md');
  assert.equal(run(repo, 'discover', value).source.locator, 'docs/new.md');
  run(repo, 'waive', value);
  assert.equal(run(repo, 'discover', value).status, 'waived');
  assert.equal(run(repo, 'discover', task('[PRD](docs/changed.md)')).source.locator, 'docs/changed.md');
});

test('encoded filename delimiters survive discovery, reads and baseline reloads', (t) => {
  const { repo } = fixture(t);
  for (const [index, filename] of ['My Product.md', 'PRD#1.md', 'PRD%20name.md'].entries()) {
    const locator = `docs/${encodeURIComponent(filename)}`;
    const value = task(`[PRD](${locator})`, `acme/project#${index + 20}`);
    write(path.join(repo, 'docs', filename), `# PRD\nRequirements for ${filename}.`);
    const source = prdSource(locator);
    assert.deepEqual(prdSource(source.locator), source);
    const first = run(repo, 'read', value);
    assert.equal(first.status, 'ready');
    assert.equal(run(repo, 'read', value).document.hash, first.document.hash);
  }
});

test('standard Markdown extensions are discovered and read in linked, bare and quoted paths', (t) => {
  const { repo } = fixture(t);
  for (const [index, extension] of ['md', 'markdown', 'mdown', 'MARKDOWN'].entries()) {
    const locator = `docs/requirements.${extension}`;
    write(path.join(repo, locator), '# PRD\nRequirements.');
    for (const description of [`[PRD](${locator})`, `PRD: ${locator}`, `PRD: \`${locator}\``]) {
      const discovery = discover(description);
      assert.equal(discovery.candidates[0]?.locator, locator, description);
      assert.deepEqual(discovery.limitations, []);
      assert.equal(run(repo, 'read', task(description, `acme/project#${index + 30}`)).status, 'ready');
    }
  }
  assert.throws(() => prdSource('docs/requirements.mdarkdown'), { code: 'INVALID_SOURCE' });
});

test('remote capture preserves provenance and partial readers cannot replace a complete baseline', (t) => {
  const { repo } = fixture(t);
  const value = task('PRD: https://docs.example.com/privacy');
  assert.equal(run(repo, 'read', value).status, 'reader-required');
  const input = { task: value, document: { content: '# Privacy\nRequirements from the public reader.', reader: 'host-web', complete: true, limitations: [] } };
  assert.equal(run(repo, 'capture', input, '--source', 'https://docs.example.com/privacy').status, 'ready');
  const store = createPrdStore(repo, prdTask(value));
  const baseline = store.read();
  input.document = { ...input.document, content: '# Preview only', complete: false, limitations: ['Page was truncated.'] };
  const partial = run(repo, 'capture', input, '--source', 'https://docs.example.com/privacy');
  assert.equal(partial.status, 'partial');
  assert.deepEqual(store.read(), baseline);
  assert.throws(() => run(repo, 'capture', input, '--source', 'docs/privacy.md'), { code: 'INVALID_DOCUMENT' });
});

test('explicit source selections survive partial and unavailable reads without replacing the accepted baseline', (t) => {
  const { repo } = fixture(t);
  const value = task('PRD: docs/original.md');
  write(path.join(repo, 'docs/original.md'), '# Original\nAccepted requirements.');
  const first = run(repo, 'read', value);
  const source = 'https://docs.example.com/selected';
  const input = { task: value, document: { content: '# Selected\nPreview only.', reader: 'host-web', complete: false, limitations: ['Truncated.'] } };
  assert.equal(run(repo, 'capture', input, '--source', source).status, 'partial');
  const store = createPrdStore(repo, prdTask(value));
  assert.equal(store.read().document.hash, first.document.hash);
  assert.equal(run(repo, 'discover', value).source.locator, source);
  assert.equal(run(repo, 'read', value).status, 'reader-required');
  input.document = { ...input.document, content: '# Selected\nComplete new requirements.', complete: true, limitations: [] };
  const changed = run(repo, 'capture', input, '--source', source);
  assert.equal(changed.status, 'changed');
  assert.equal(store.read().document.hash, first.document.hash);
  assert.equal(run(repo, 'discover', value).source.locator, source);
  assert.equal(run(repo, 'capture', input, '--source', source, '--accept-change', changed.document.hash).status, 'ready');
  assert.equal(store.read().document.source.locator, source);
  assert.throws(() => run(repo, 'read', value, '--source', 'docs/unavailable.md'), { code: 'PRD_UNAVAILABLE' });
  assert.equal(run(repo, 'discover', value).source.locator, 'docs/unavailable.md');
  assert.throws(() => run(repo, 'read', value), { code: 'PRD_UNAVAILABLE' });
  assert.equal(store.read().document.source.locator, source);
  const unbaselined = task('New task without a PRD.', 'acme/project#99');
  run(repo, 'capture', { ...input, task: unbaselined, document: { ...input.document, complete: false } }, '--source', source);
  assert.equal(run(repo, 'discover', unbaselined).source.locator, source);
  assert.equal(run(repo, 'discover', unbaselined).baseline, null);
  assert.equal(run(repo, 'read', unbaselined).status, 'reader-required');
});

test('Notion reader uses a fixed GET, validates page identity, and surfaces partial content without leaking errors', () => {
  const source = prdSource('https://www.notion.so/Privacy-0123456789abcdef0123456789abcdef');
  const body = { object: 'page_markdown', id: '01234567-89ab-cdef-0123-456789abcdef', markdown: '# Privacy', truncated: false, unknown_block_ids: [] };
  const reader = (value) => readNotionPrd(source, { run(command, args, options) {
    assert.equal(command, 'ntn');
    assert.deepEqual(args, ['api', `v1/pages/${source.pageId}/markdown`, '-X', 'GET', 'markdown_version==v2', '--notion-version', '2026-03-11']);
    assert.equal(options.stdio[0], 'ignore');
    assert.equal(options.timeout, 20_000);
    return { status: 0, stdout: JSON.stringify(value) };
  } });
  assert.equal(reader(body).complete, true);
  assert.equal(reader({ ...body, truncated: true }).complete, false);
  assert.equal(reader({ ...body, markdown: '<unknown url="private" />' }).complete, false);
  assert.throws(() => reader({ ...body, id: 'wrong-page' }), { code: 'PRD_UNAVAILABLE' });
  assert.throws(() => reader(null), { code: 'PRD_UNAVAILABLE' });
  assert.throws(() => readNotionPrd(source, { run: () => ({ status: 1, stderr: 'secret-token' }) }), (error) => !error.message.includes('secret-token'));
});

test('unavailable, excluded, oversized and symlinked files cannot become a PRD baseline', (t) => {
  const { repo, scratch } = fixture(t);
  const value = task('PRD: docs/privacy.md');
  assert.throws(() => run(repo, 'read', value), { code: 'PRD_UNAVAILABLE' });
  write(path.join(scratch, 'outside.md'), '# Private');
  fs.mkdirSync(path.join(repo, 'docs'));
  fs.symlinkSync(path.join(scratch, 'outside.md'), path.join(repo, 'docs/privacy.md'));
  assert.throws(() => run(repo, 'read', value), { code: 'PRD_UNAVAILABLE' });
  fs.unlinkSync(path.join(repo, 'docs/privacy.md'));
  write(path.join(repo, 'docs/privacy.md'), 'x'.repeat(PRD_CONTENT_LIMIT + 1));
  assert.throws(() => run(repo, 'read', value), { code: 'INVALID_DOCUMENT' });
  write(path.join(repo, 'docs/privacy.md'), '# Privacy');
  write(path.join(repo, '.dale.json'), JSON.stringify({ exclusions: { localFolders: ['./docs'] } }));
  assert.throws(() => run(repo, 'read', value), { code: 'EXCLUDED' });
});

test('store refuses stale writes, corruption and symbolic links without overwriting them', (t) => {
  const { repo, scratch } = fixture(t);
  const value = prdTask(task());
  const store = createPrdStore(repo, value);
  const initial = store.read();
  store.change(initial, { kind: 'waived' });
  assert.throws(() => store.change(initial, { kind: 'waived' }), { code: 'STALE_WRITE' });
  fs.writeFileSync(store.file, '{bad-json');
  assert.throws(() => store.read(), { code: 'INVALID_STORE' });
  assert.equal(fs.readFileSync(store.file, 'utf8'), '{bad-json');
  fs.unlinkSync(store.file);
  write(path.join(scratch, 'sentinel'), 'unchanged');
  fs.symlinkSync(path.join(scratch, 'sentinel'), store.file);
  assert.throws(() => store.read(), { code: 'INVALID_STORE' });
  assert.equal(fs.readFileSync(path.join(scratch, 'sentinel'), 'utf8'), 'unchanged');
});

test('exclusions apply to captured GitHub PRDs and existing baselines; forgetting remains possible', (t) => {
  const { repo } = fixture(t);
  const value = task('Read the shared requirements.');
  const input = { task: value, document: { content: '# PRD\nPrivate content', complete: true, limitations: [], reader: 'host-web' } };
  const source = 'https://github.com/acme/private/blob/master/prd.md';
  run(repo, 'capture', input, '--source', source);
  write(path.join(repo, '.dale.json'), JSON.stringify({ exclusions: { githubRepositories: ['acme/private'] } }));
  assert.throws(() => run(repo, 'discover', value), { code: 'EXCLUDED' });
  assert.throws(() => run(repo, 'capture', input, '--source', source), { code: 'EXCLUDED' });
  assert.equal(run(repo, 'forget', value).status, 'forgotten');
  for (const variant of [
    'https://github.com./acme/private/blob/master/prd.md',
    'https://www.github.com/acme/private/blob/master/prd.md',
    'https://github.com/acme/%70rivate/blob/master/prd.md',
  ]) {
    assert.throws(() => run(repo, 'capture', input, '--source', variant), { code: 'EXCLUDED' }, variant);
  }
  write(path.join(repo, '.dale.json'), JSON.stringify({ enabled: false }));
  assert.throws(() => run(repo, 'discover', value), { code: 'EXCLUDED' });
  assert.throws(() => createPrdStore(repo, prdTask(value)), { code: 'EXCLUDED' });
});

test('a malformed or future baseline is not silently replaced and UTF-8 is validated', (t) => {
  const { repo } = fixture(t);
  const value = task('PRD: docs/spec.md');
  write(path.join(repo, 'docs/spec.md'), Buffer.from([0xc3, 0x28]));
  assert.throws(() => run(repo, 'read', value), { code: 'INVALID_DOCUMENT' });
  write(path.join(repo, 'docs/spec.md'), '# PRD\nValid requirements.');
  run(repo, 'read', value);
  const store = createPrdStore(repo, prdTask(value));
  let record = JSON.parse(fs.readFileSync(store.file));
  record.document.content = 'tampered';
  fs.writeFileSync(store.file, JSON.stringify(record));
  assert.throws(() => run(repo, 'read', value), { code: 'INVALID_STORE' });
  record.schemaVersion = 99;
  fs.writeFileSync(store.file, JSON.stringify(record));
  assert.throws(() => run(repo, 'waive', value), { code: 'INVALID_STORE' });
  assert.equal(JSON.parse(fs.readFileSync(store.file)).schemaVersion, 99);
});

test('task baselines are isolated across tasks and linked worktrees', (t) => {
  const { repo, scratch } = fixture(t);
  const second = path.join(scratch, 'worktree');
  mustRun('git', ['worktree', 'add', '-b', 'other-work', second], { cwd: repo });
  const value = task('Fix this');
  run(repo, 'waive', value);
  assert.equal(run(second, 'discover', value).status, 'missing');
  assert.equal(run(repo, 'discover', task('Fix this', 'acme/project#13')).status, 'missing');
});

test('document hashes and line references are stable and full CLI JSON/exit semantics work', (t) => {
  const { repo, scratch } = fixture(t);
  const document = prdDocument(prdSource('docs/prd.md'), '<!-- two\nlines -->\n# PRD\n');
  assert.equal(document.sections[0].line, 3);
  assert.equal(document.hash, prdHash(document.content));
  const invoke = (args, input) => spawnSync(process.execPath, [path.join(PROJECT_ROOT, 'scripts/prd-context.mjs'), ...args], {
    cwd: repo, input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, DALE_GLOBAL_CONFIG: path.join(scratch, 'global.json') },
  });
  let response = invoke(['discover'], { ok: true, data: task() });
  assert.equal(response.status, 1);
  assert.equal(JSON.parse(response.stdout).status, 'missing');
  response = invoke(['waive'], task());
  assert.equal(response.status, 0);
  response = invoke(['read', '--accept-change', 'bad-hash'], task());
  assert.equal(response.status, 2);
  assert.equal(JSON.parse(response.stdout).ok, false);
  response = invoke(['--help'], null);
  assert.equal(response.status, 0);
  assert.match(response.stdout, /Usage:/);
});
