import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createExclusionSettings } from '../scripts/ui-settings.mjs';
import { createUiHandler } from '../scripts/ui-server.mjs';
import { tempDir, write } from './helpers.mjs';

const rules = (overrides = {}) => ({ clickupTasks: [], clickupLists: [], githubRepositories: [], localFolders: [], ...overrides });
function fixture(t) {
  const root = tempDir('dale-ui-settings-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'global', 'config.json');
  return { root, file, settings: createExclusionSettings({ configPath: file }) };
}
function request(path, { token = 'a'.repeat(64), method = 'GET', body, origin, type = 'application/json' } = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  req.url = path;
  req.method = method;
  req.headers = { host: '127.0.0.1:7373', ...(token ? { 'x-dale-token': token } : {}), ...(origin ? { origin } : {}), ...(body !== undefined ? { 'content-type': type } : {}) };
  return req;
}
const parse = (reply) => JSON.parse(reply.body);
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

test('settings reads are private and read-only; saving preserves other config keys and file mode', (t) => {
  const { file, settings } = fixture(t);
  const initial = settings.read();
  assert.deepEqual(initial.exclusions, rules());
  assert.equal(initial.scope, 'global');
  assert.match(initial.revision, /^[a-f0-9]{64}$/);
  assert.equal(existsSync(file), false);
  const config = { tracker: { provider: 'clickup' }, custom: { secret: 'not-for-the-browser' }, enabled: true };
  write(file, JSON.stringify(config), 0o640);
  const loaded = settings.read();
  assert.equal(JSON.stringify(loaded).includes('not-for-the-browser'), false);
  const result = settings.save({ revision: loaded.revision, exclusions: rules({ githubRepositories: [' acme/private ', 'acme/private'], localFolders: ['~/archive'] }) });
  assert.equal(result.changed, true);
  assert.notEqual(result.revision, loaded.revision);
  assert.deepEqual(result.exclusions.githubRepositories, ['acme/private']);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { ...config, exclusions: result.exclusions });
  assert.equal(statSync(file).mode & 0o777, 0o640);
  const bytes = readFileSync(file, 'utf8');
  assert.equal(settings.save({ revision: result.revision, exclusions: result.exclusions }).changed, false);
  assert.equal(readFileSync(file, 'utf8'), bytes);
});

test('first settings save creates only the configured global file with private permissions', (t) => {
  const { file, settings } = fixture(t);
  const result = settings.save({ revision: settings.read().revision, exclusions: rules({ clickupTasks: ['TEAM-42'] }) });
  assert.equal(result.changed, true);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { exclusions: rules({ clickupTasks: ['TEAM-42'] }) });
});

test('stale settings refuse to overwrite external config or mode changes', (t) => {
  const { file, settings } = fixture(t);
  write(file, JSON.stringify({ enabled: true }));
  const loaded = settings.read();
  write(file, JSON.stringify({ enabled: false, custom: 'keep' }));
  const bytes = readFileSync(file, 'utf8');
  assert.throws(() => settings.save({ revision: loaded.revision, exclusions: rules({ clickupLists: ['42'] }) }), { code: 'CONFIG_CHANGED', status: 409 });
  assert.equal(readFileSync(file, 'utf8'), bytes);
  const fresh = settings.read();
  chmodSync(file, 0o640);
  assert.throws(() => settings.save({ revision: fresh.revision, exclusions: rules({ localFolders: ['/private'] }) }), { code: 'CONFIG_CHANGED' });
});

test('settings refuse corrupt files, symlinks, and retargeted ancestors without exposing their contents', (t) => {
  const { root, file, settings } = fixture(t);
  const secret = 'do-not-echo-this';
  write(file, secret);
  assert.throws(() => settings.read(), (error) => error.code === 'INVALID_CONFIG' && !error.message.includes(secret));
  write(file, '[]');
  assert.throws(() => settings.read(), { code: 'INVALID_CONFIG' });
  const other = join(root, 'other.json');
  write(other, '{}');
  rmSync(file);
  symlinkSync(other, file);
  assert.throws(() => settings.read(), { code: 'INVALID_CONFIG' });
  assert.equal(readFileSync(other, 'utf8'), '{}');
  const targetA = join(root, 'target-a');
  const targetB = join(root, 'target-b');
  mkdirSync(targetA); mkdirSync(targetB);
  const alias = join(root, 'alias');
  symlinkSync(targetA, alias);
  const redirected = createExclusionSettings({ configPath: join(alias, 'config.json') });
  const snapshot = redirected.read();
  rmSync(alias); symlinkSync(targetB, alias);
  assert.throws(() => redirected.save({ revision: snapshot.revision, exclusions: rules({ clickupTasks: ['42'] }) }), { code: 'CONFIG_CHANGED' });
  assert.equal(existsSync(join(targetA, 'config.json')), false);
  assert.equal(existsSync(join(targetB, 'config.json')), false);
});

test('settings accept only bounded exclusion rules and reject arbitrary write targets', (t) => {
  const { file, settings } = fixture(t);
  const revision = settings.read().revision;
  for (const body of [
    { revision, exclusions: rules(), path: '/arbitrary.json' },
    { revision, exclusions: rules(), enabled: false },
    { revision, exclusions: { ...rules(), unknown: [] } },
    { revision, exclusions: rules({ githubRepositories: ['not-a-repository'] }) },
    { revision, exclusions: rules({ clickupTasks: [42] }) },
    { revision, exclusions: rules({ localFolders: ['\0'] }) },
    { revision, exclusions: rules({ clickupLists: Array(201).fill('42') }) },
    { revision, exclusions: rules({ localFolders: ['x'.repeat(4097)] }) },
    { exclusions: rules() },
  ]) assert.throws(() => settings.save(body), { code: 'INVALID_SETTINGS' });
  assert.equal(existsSync(file), false);
});

test('settings endpoints enforce authentication, origin, method, content type, and error status', async (t) => {
  const f = fixture(t);
  const handler = createUiHandler({ token: 'a'.repeat(64), portRef: { current: 7373 }, settings: f.settings });
  assert.equal((await handler(request('/api/settings/exclusions', { token: null }))).status, 401);
  assert.equal((await handler(request('/api/settings/exclusions', { method: 'POST', origin: 'https://foreign.test', body: {} }))).status, 403);
  const method = await handler(request('/api/settings/exclusions', { method: 'DELETE' }));
  assert.equal(method.status, 405);
  assert.equal(method.headers.Allow, 'GET, POST');
  assert.equal((await handler(request('/api/settings/exclusions', { method: 'POST', type: 'text/plain', body: {} }))).status, 415);
  assert.equal((await handler(request('/api/settings/exclusions', { method: 'POST', body: {} }))).status, 400);
  const current = parse(await handler(request('/api/settings/exclusions'))).data;
  const saved = await handler(request('/api/settings/exclusions', { method: 'POST', body: { revision: current.revision, exclusions: rules({ clickupTasks: ['42'] }) } }));
  assert.equal(saved.status, 200);
  const conflict = await handler(request('/api/settings/exclusions', { method: 'POST', body: { revision: current.revision, exclusions: rules() } }));
  assert.equal(conflict.status, 409);
  assert.equal(parse(conflict).error.code, 'CONFIG_CHANGED');
});

test('saving exclusions invalidates retained, collecting, and rendering snapshots', async (t) => {
  const f = fixture(t);
  const collection = deferred();
  const daily = deferred();
  let dashboardCalls = 0;
  const dashboard = (generation) => ({ scope: 'global-known-work', generation, generatedAt: '2026-10-24T12:00:00Z' });
  const handler = createUiHandler({ token: 'a'.repeat(64), portRef: { current: 7373 }, settings: f.settings, collectors: {
    dashboard: ({ generation }) => ++dashboardCalls === 2 ? collection.promise.then(() => dashboard(generation)) : dashboard(generation),
    standupRender: () => daily.promise,
  } });
  const first = parse(await handler(request('/api/dashboard'))).data;
  const inFlightCollection = handler(request('/api/dashboard'));
  const inFlightDaily = handler(request(`/api/standup/render?snapshot=${first.snapshotId}`, { method: 'POST', body: {} }));
  await Promise.resolve(); await Promise.resolve();
  const current = f.settings.read();
  const saved = await handler(request('/api/settings/exclusions', { method: 'POST', body: { revision: current.revision, exclusions: rules({ githubRepositories: ['acme/private'] }) } }));
  assert.equal(saved.status, 200);
  const expired = await handler(request(`/api/standup/render?snapshot=${first.snapshotId}`, { method: 'POST', body: {} }));
  assert.equal(expired.status, 409);
  assert.equal(parse(expired).error.code, 'SNAPSHOT_EXPIRED');
  collection.resolve(); daily.resolve({ rendered: 'old excluded data' });
  assert.equal(parse(await inFlightCollection).error.code, 'CONFIG_CHANGED');
  assert.equal(parse(await inFlightDaily).error.code, 'CONFIG_CHANGED');
  const fresh = parse(await handler(request('/api/dashboard'))).data;
  assert.equal(fresh.generation, 3);
  assert.notEqual(fresh.snapshotId, first.snapshotId);
});


test('failures from invalidated requests cannot expose old excluded evidence', async (t) => {
  const f = fixture(t);
  const collection = deferred();
  const daily = deferred();
  let calls = 0;
  const handler = createUiHandler({ token: 'a'.repeat(64), portRef: { current: 7373 }, settings: f.settings, collectors: {
    dashboard: ({ generation }) => ++calls === 1 ? { scope: 'global-known-work', generation } : collection.promise,
    standupRender: () => daily.promise,
  } });
  const first = parse(await handler(request('/api/dashboard'))).data;
  const pendingCollection = handler(request('/api/dashboard'));
  const pendingDaily = handler(request(`/api/standup/render?snapshot=${first.snapshotId}`, { method: 'POST', body: {} }));
  await Promise.resolve(); await Promise.resolve();
  const current = f.settings.read();
  await handler(request('/api/settings/exclusions', { method: 'POST', body: { revision: current.revision, exclusions: rules({ githubRepositories: ['acme/private'] }) } }));
  collection.reject(new Error('old excluded repository acme/private'));
  daily.reject(new Error('old excluded task details'));
  for (const response of await Promise.all([pendingCollection, pendingDaily])) {
    assert.equal(response.status, 409);
    assert.equal(parse(response).error.code, 'CONFIG_CHANGED');
    assert.equal(response.body.includes('old excluded'), false);
  }
});
