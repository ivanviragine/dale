import { createExclusionSettings } from './ui-settings.mjs';
import { randomBytes } from 'node:crypto';

import { childCliTimeoutMs } from './child-cli.mjs';
import { GOOGLE_HTTP_TIMEOUT_MS } from './google-calendar-auth.mjs';
import { GOOGLE_MAX_PAGES } from './google-calendar.mjs';
import { UI_COLLECTOR_ALLOWLIST, TASK_QUERY_CONCURRENCY } from './ui-collectors.mjs';
import { PROVIDER_QUERY_CAP } from './ui-current-work.mjs';

export const SNAPSHOT_CAPACITY = 32;
export const SNAPSHOT_TTL_MS = 30 * 60_000;
export const COLLECTION_TIMEOUT_FLOOR_MS = 15 * 60_000;

const SNAPSHOT_ID_RE = /^[A-Za-z0-9_-]{22}\.[1-9]\d*$/;

export function defaultCollectionTimeoutMs(env = process.env) {
  const taskQueryBudget = Math.ceil(PROVIDER_QUERY_CAP / TASK_QUERY_CONCURRENCY) * childCliTimeoutMs(env);
  const calendarBudget = GOOGLE_HTTP_TIMEOUT_MS * ((2 * GOOGLE_MAX_PAGES) + 1);
  return Math.max(COLLECTION_TIMEOUT_FLOOR_MS, taskQueryBudget, calendarBudget);
}

function routeError(code, message) {
  return Object.assign(new Error(message), { code });
}

function snapshotFrom(url) {
  const snapshotId = url.searchParams.get('snapshot') || '';
  if (!SNAPSHOT_ID_RE.test(snapshotId)) {
    throw routeError('INVALID_SNAPSHOT', 'snapshot must be a server-issued snapshot ID');
  }
  return snapshotId;
}

function normalizePlans(value) {
  if (!Array.isArray(value)) throw routeError('INVALID_BODY', 'plans must be an array');
  if (value.length > 50) throw routeError('INVALID_BODY', 'plans accepts at most 50 entries');
  return value.map((plan, index) => {
    if (!plan || typeof plan !== 'object' || Array.isArray(plan) || typeof plan.text !== 'string') {
      throw routeError('INVALID_BODY', `plan ${index + 1} must contain text`);
    }
    return { text: plan.text, ...(plan.taskRef ? { taskRef: plan.taskRef } : {}) };
  });
}

function normalizeFormat(value) {
  const format = typeof value === 'string' ? value : 'slack';
  if (!['plain', 'markdown', 'slack', 'json'].includes(format)) {
    throw routeError('INVALID_BODY', 'format must be plain, markdown, slack, or json');
  }
  return format;
}

function selectWorkstreams(dashboard, value) {
  if (value === undefined) return dashboard;
  if (!Array.isArray(value) || value.length > 400 || value.some((id) => typeof id !== 'string' || !id || id.length > 200)) {
    throw routeError('INVALID_BODY', 'workstreamIds must contain at most 400 snapshot workstream IDs');
  }
  const ids = new Set(value);
  const known = new Set(Object.values(dashboard.groups).flatMap((group) => group.items.map((item) => item.id)));
  if (ids.size !== value.length || value.some((id) => !known.has(id))) {
    throw routeError('INVALID_BODY', 'workstreamIds must be unique IDs from this snapshot');
  }
  const groups = Object.fromEntries(Object.entries(dashboard.groups).map(([key, group]) => {
    const items = group.items.filter((item) => ids.has(item.id));
    return [key, { ...group, items, total: items.length, shown: items.length }];
  }));
  return { ...dashboard, groups, viewFiltered: true };
}

function validDashboard(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value)
    && value.scope === 'global-known-work';
}

export function createUiRoutes({
  cwd,
  days = 3,
  noCalendar = false,
  collectors = UI_COLLECTOR_ALLOWLIST,
  collectionTimeoutMs = defaultCollectionTimeoutMs(),
  snapshotCapacity = SNAPSHOT_CAPACITY,
  snapshotTtlMs = SNAPSHOT_TTL_MS,
  now = Date.now,
  settings = createExclusionSettings(),
} = {}) {
  if (!Number.isFinite(collectionTimeoutMs) || collectionTimeoutMs <= 0) throw new Error('collectionTimeoutMs must be positive');
  if (!Number.isInteger(snapshotCapacity) || snapshotCapacity < 1) throw new Error('snapshotCapacity must be a positive integer');
  if (!Number.isFinite(snapshotTtlMs) || snapshotTtlMs <= 0) throw new Error('snapshotTtlMs must be positive');

  const serverNonce = randomBytes(16).toString('base64url');
  const snapshots = new Map();
  const dailyInFlight = new Map();
  let collectionSequence = 0;
  let activeCollection = null;
  let settingsEpoch = 0;

  const coalesceDaily = (key, collect) => {
    if (dailyInFlight.has(key)) return dailyInFlight.get(key);
    const promise = Promise.resolve().then(collect).finally(() => dailyInFlight.delete(key));
    dailyInFlight.set(key, promise);
    return promise;
  };

  const expireSnapshots = () => {
    const timestamp = now();
    for (const [snapshotId, entry] of snapshots) {
      if (entry.collectedAt + snapshotTtlMs <= timestamp) snapshots.delete(snapshotId);
    }
  };

  const resolveSnapshot = (snapshotId) => {
    expireSnapshots();
    const entry = snapshots.get(snapshotId);
    if (!entry) {
      throw routeError('SNAPSHOT_EXPIRED', 'This cockpit snapshot is unavailable. Refresh the cockpit and try again.');
    }
    return entry.dashboard;
  };

  const retainSnapshot = ({ rawDashboard, generation, startedAt }) => {
    if (!validDashboard(rawDashboard)) {
      throw routeError('INVALID_DASHBOARD_SHAPE', 'Dashboard collector returned an invalid global dashboard');
    }
    const collectedAt = now();
    const snapshotId = `${serverNonce}.${generation}`;
    const dashboard = Object.freeze({
      ...rawDashboard,
      snapshotId,
      expiresAt: collectedAt + snapshotTtlMs,
    });
    snapshots.set(snapshotId, Object.freeze({ dashboard, startedAt, collectedAt }));
    expireSnapshots();
    while (snapshots.size > snapshotCapacity) {
      // Evict by oldest collection start/generation first so a slow earlier
      // refresh finishing late never evicts a newer force=1 snapshot.
      const oldest = [...snapshots.entries()].filter(([id]) => id !== snapshotId).sort((left, right) => (
        left[1].startedAt - right[1].startedAt
        || left[1].dashboard.generation - right[1].dashboard.generation
        || left[1].collectedAt - right[1].collectedAt
      ))[0];
      if (!oldest) break;
      snapshots.delete(oldest[0]);
    }
    return dashboard;
  };

  const startCollection = () => {
    const epoch = settingsEpoch;
    const generation = ++collectionSequence;
    const startedAt = now();
    const ticket = Symbol(`collection:${generation}`);
    let timedOut = false;
    let timer = null;
    let settleRequest;
    let rejectRequest;
    const request = new Promise((resolve, reject) => {
      settleRequest = resolve;
      rejectRequest = reject;
    });
    const rawWork = Promise.resolve().then(() => collectors.dashboard({
      cwd, days, noCalendar, generation,
    }));

    // Install both branches immediately so synchronous throws and a late
    // rejection after the request timeout are always observed.
    rawWork.then((rawDashboard) => {
      if (timedOut) return;
      try {
        if (epoch !== settingsEpoch) throw routeError('CONFIG_CHANGED', 'Exclusions changed. Refresh the cockpit.');
        settleRequest(retainSnapshot({ rawDashboard, generation, startedAt }));
      } catch (error) {
        rejectRequest(error);
      }
    }, (error) => {
      if (!timedOut) rejectRequest(epoch === settingsEpoch ? error : routeError('CONFIG_CHANGED', 'Exclusions changed. Refresh the cockpit.'));
    });

    const slot = { ticket, promise: null };
    timer = setTimeout(() => {
      timedOut = true;
      if (activeCollection?.ticket === ticket) activeCollection = null;
      rejectRequest(routeError('COLLECTION_TIMEOUT', `Dashboard collection exceeded its ${collectionTimeoutMs}ms ceiling`));
    }, collectionTimeoutMs);
    timer.unref?.();

    slot.promise = request.finally(() => {
      if (timer) clearTimeout(timer);
      if (activeCollection?.ticket === ticket) activeCollection = null;
    });
    activeCollection = slot;
    return slot.promise;
  };

  const routes = new Map([
    ['GET /api/settings/exclusions', async () => settings.read()],
    ['POST /api/settings/exclusions', async ({ body }) => {
      const result = await settings.save(body);
      settingsEpoch++;
      snapshots.clear();
      dailyInFlight.clear();
      activeCollection = null;
      return result;
    }],
    ['GET /api/dashboard', async ({ url }) => {
      const force = url.searchParams.get('force') === '1';
      if (!force && activeCollection) return activeCollection.promise;
      return startCollection();
    }],
    ['POST /api/standup/render', async ({ url, body }) => {
      // Preserve body-validation precedence over snapshot lookup.
      const format = normalizeFormat(body?.format);
      const plans = normalizePlans(body?.plans || []);
      const snapshotId = snapshotFrom(url);
      const dashboard = selectWorkstreams(resolveSnapshot(snapshotId), body?.workstreamIds);
      const epoch = settingsEpoch;
      try {
        const result = await coalesceDaily(`standup:${snapshotId}:${format}:${JSON.stringify(plans)}:${JSON.stringify(body?.workstreamIds ?? null)}`, () => collectors.standupRender({
          cwd, format, plans, noCalendar, generation: dashboard.generation, dashboard,
        }));
        if (epoch !== settingsEpoch) throw routeError('CONFIG_CHANGED', 'Exclusions changed. Refresh the cockpit before preparing daily.');
        return result;
      } catch (error) {
        if (epoch !== settingsEpoch) throw routeError('CONFIG_CHANGED', 'Exclusions changed. Refresh the cockpit before preparing daily.');
        throw error;
      }
    }],
  ]);

  return {
    has(method, pathname) { return routes.has(`${method} ${pathname}`); },
    async dispatch({ method, url, body = null }) {
      const route = routes.get(`${method} ${url.pathname}`);
      if (!route) return null;
      return route({ url, body });
    },
    paths: Object.freeze([...new Set([...routes.keys()].map((key) => key.split(' ')[1]))]),
    methods(pathname) { return [...routes.keys()].filter((key) => key.endsWith(` ${pathname}`)).map((key) => key.split(' ')[0]).join(', '); },
  };
}
