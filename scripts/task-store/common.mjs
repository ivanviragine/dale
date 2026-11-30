import { workflowConfigProblems } from '../config-validation.js';
import { createExclusionPolicy } from '../exclusions.js';
import { spawnSync } from 'node:child_process';
import { text as readStreamText } from 'node:stream/consumers';
import { resolve } from 'node:path';
import { remoteTimeoutMs, subprocessTimedOut, transportErrorMetadata } from '../remote-timeout.mjs';
import projectConfig from '../project-config.js';
import { gitRepoRoot } from '../git-probe.js';
import { githubRepositoryFromOrigin } from '../github-origin.js';
import { isRecord } from '../records.js';
import { PROVIDERS } from '../task-refs.js';
import { parseCliOptions } from '../cli-args.mjs';

const { loadConfigLayers } = projectConfig;

// Re-exported for the adapters, which import their shared vocabulary from
// this module; both implementations live in the shared leaves.
export { PROVIDERS, isRecord };

export class TaskStoreError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'TaskStoreError';
    this.code = code;
    this.details = details;
  }
}

// Deliberately NOT named repoRoot: gitRepoRoot's documented contract is null
// when there is no worktree, and task-store's answer here is the opposite —
// the CLI must still load global configuration and serve `markdown`/`github`
// refs outside a repository. Two same-named helpers with opposite failure
// answers is exactly the confusion this rename removes; the fallback is now
// visible at the one place that wants it.
function configRoot(cwd = process.cwd()) {
  return gitRepoRoot(cwd) ?? resolve(cwd);
}

// One layered loader (project-config's), one strict boundary here. The hooks
// must never die on a hand-edited config, so the shared reader reports
// corruption instead of throwing; this CLI mutates real provider state and
// deliberately refuses to run against a config it could not read, so it turns
// that report into INVALID_CONFIG. Before, the two were separate loaders that
// also disagreed about resolving DALE_GLOBAL_CONFIG.
export function loadConfig(cwd = process.cwd()) {
  const layers = loadConfigLayers(configRoot(cwd));
  if (layers.problems.length > 0) {
    throw new TaskStoreError('INVALID_CONFIG', layers.problems[0], {
      path: layers.problems[0].includes(layers.globalPath) ? layers.globalPath : layers.projectPath,
    });
  }
  return {
    root: layers.root,
    globalPath: layers.globalPath,
    projectPath: layers.projectPath,
    config: layers.config,
  };
}

export function run(command, args, { cwd = process.cwd(), input, validate } = {}) {
  const timeoutMs = remoteTimeoutMs();
  const result = spawnSync(command, args, {
    cwd,
    input,
    encoding: 'utf8',
    timeout: timeoutMs,
    killSignal: 'SIGTERM',
    maxBuffer: 25 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  // One envelope for timeouts and transport failures alike; the details bag
  // is what task-store.mjs spreads into its structured error output, so the
  // 1,000-character message bound applies here too (this copy used to be the
  // only unbounded one, and a provider CLI that dumps an HTML error page onto
  // stderr would put all of it in the envelope).
  if (result.error || result.status !== 0 || subprocessTimedOut(result)) {
    const { code, message, ...details } = transportErrorMetadata(result, command, timeoutMs, `${command} failed`);
    throw new TaskStoreError(code, message, details);
  }
  const stdout = String(result.stdout || '').trim();
  if (!validate) return stdout;
  let value;
  try {
    value = JSON.parse(stdout);
  } catch (error) {
    throw new TaskStoreError('INVALID_JSON', `${command} returned invalid JSON: ${error.message}`, { transport: command });
  }
  if (!validate(value)) {
    throw new TaskStoreError('INVALID_SHAPE', `${command} returned an unexpected JSON shape`, { transport: command });
  }
  return value;
}

export async function readStdinJson() {
  if (process.stdin.isTTY) {
    throw new TaskStoreError('INVALID_INPUT', 'This command requires a JSON object on stdin');
  }
  const text = await readStreamText(process.stdin);
  if (!text.trim()) return {};
  try {
    const value = JSON.parse(text);
    if (!isRecord(value)) throw new Error('payload must be an object');
    return value;
  } catch (error) {
    throw new TaskStoreError('INVALID_INPUT', `Invalid JSON payload: ${error.message}`);
  }
}

export function originRepository(root) {
  return githubRepositoryFromOrigin(root);
}

export function normalizeDate(value) {
  if (value === null || value === undefined || value === '') return null;
  // Task-envelope wire contract: a provider date with no time component stays
  // a calendar date. Consumers must not reinterpret it as a UTC midnight and
  // shift it while applying a reporting timezone.
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const numeric = Number(value);
  const date = Number.isFinite(numeric) ? new Date(numeric) : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function unsupported(provider, operation) {
  throw new TaskStoreError('UNSUPPORTED_CAPABILITY', `${provider} does not support ${operation}`, { provider, operation });
}

export function configForProvider(config, provider) {
  return isRecord(config.tracker?.[provider]) ? config.tracker[provider] : {};
}

export function assigneeForCreate(payload, fallback) {
  if (!Object.hasOwn(payload, 'assignee')) return fallback;
  if (payload.assignee === null) return null;
  if (typeof payload.assignee !== 'string' || !payload.assignee.trim() || payload.assignee.includes('\0')) {
    throw new TaskStoreError('INVALID_INPUT', 'Task assignee must be a non-empty string or null');
  }
  return payload.assignee.trim();
}

export function requiredTitle(value, label) {
  if (typeof value !== 'string') throw new TaskStoreError('INVALID_INPUT', `${label} must be a string`);
  const title = value.trim();
  if (!title || title.includes('\0')) throw new TaskStoreError('INVALID_INPUT', `${label} cannot be empty`);
  return title;
}

function invalidMutationField(provider, operation, field, expectation) {
  throw new TaskStoreError('INVALID_INPUT', `${provider} ${operation} field ${field} ${expectation}`, {
    provider, operation, field,
  });
}

function validateMutationField(payload, field, provider, operation) {
  const value = payload[field];
  if (field === 'title') {
    try {
      requiredTitle(value, `${provider} task title`);
    } catch (error) {
      throw new TaskStoreError('INVALID_INPUT', error.message, { provider, operation, field });
    }
    return;
  }
  if (field === 'description') {
    if (value !== null && (typeof value !== 'string' || value.includes('\0'))) {
      invalidMutationField(provider, operation, field, 'must be a string or null');
    }
    return;
  }
  if (field === 'assignee') {
    assigneeForCreate({ assignee: value }, null);
    return;
  }
  if (field === 'labels') {
    if (!Array.isArray(value) || !value.every((label) => (
      typeof label === 'string' && Boolean(label.trim()) && !label.includes('\0')
    ))) {
      invalidMutationField(provider, operation, field, 'must be an array of non-empty strings');
    }
    return;
  }
  if (field === 'dueDate') {
    const validNumber = typeof value === 'number' && Number.isFinite(value) && value >= 0;
    const validString = typeof value === 'string' && Boolean(value.trim()) && !value.includes('\0');
    if (value !== null && !validNumber && !validString) {
      invalidMutationField(provider, operation, field, 'must be a non-negative epoch, non-empty date string, or null');
    }
    return;
  }
  if (field === 'estimateMs') {
    // Whole positive minutes are the provider's resolution; null clears the estimate. Zero is
    // rejected because ClickUp reads `0` as "clear", not as a zero-minute estimate.
    if (value !== null && !(Number.isInteger(value) && value > 0 && value % 60_000 === 0 && value <= 1_000 * 60 * 60_000)) {
      invalidMutationField(provider, operation, field, 'must be a positive whole number of minutes in milliseconds (up to 1000 hours) or null');
    }
    return;
  }
  if (['project', 'parent', 'section'].includes(field)) {
    if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
      invalidMutationField(provider, operation, field, 'must be a non-empty string');
    }
    if (field === 'section' && /[\r\n]/.test(value)) {
      invalidMutationField(provider, operation, field, 'must be one line');
    }
    // The GitHub owner/repository SHAPE is checked in github.mjs, beside the
    // `--repo` argv it protects. A cross-provider validator branching on
    // `provider === 'github'` put that rule three files away from the only
    // code it guards.
  }
}

export function validateMutationPayload(payload, capabilities, operation, provider) {
  const capability = operation === 'create' ? 'createFields' : operation === 'edit' ? 'editFields' : null;
  const allowed = capability && Array.isArray(capabilities?.[capability]) ? capabilities[capability] : null;
  if (!allowed) {
    throw new TaskStoreError('UNSUPPORTED_CAPABILITY', `${provider} does not support ${operation}`, { provider, operation });
  }
  const unknown = Object.keys(payload).find((field) => !allowed.includes(field));
  if (unknown) {
    throw new TaskStoreError('INVALID_INPUT', `${provider} ${operation} does not accept field: ${unknown}`, {
      provider, operation, field: unknown,
    });
  }
  for (const field of Object.keys(payload)) validateMutationField(payload, field, provider, operation);
  if (operation === 'create' && !Object.hasOwn(payload, 'title')) {
    invalidMutationField(provider, operation, 'title', 'is required and must be a non-empty string');
  }
  if (operation === 'edit') {
    if (Object.keys(payload).length === 0) {
      throw new TaskStoreError('INVALID_INPUT', `No editable ${provider} fields were supplied`, { provider, operation });
    }
  }
  return payload;
}

export function validateCommentPayload(payload, provider) {
  const unknown = Object.keys(payload).find((field) => field !== 'body');
  if (unknown) {
    throw new TaskStoreError('INVALID_INPUT', `${provider} comment does not accept field: ${unknown}`, {
      provider, operation: 'comment', field: unknown,
    });
  }
  if (typeof payload.body !== 'string' || !payload.body.trim()) {
    throw new TaskStoreError('INVALID_INPUT', 'Comment body cannot be empty', { provider, operation: 'comment' });
  }
  return payload;
}

export function providerFromArgs(explicit, ref, config) {
  if (explicit) {
    if (!PROVIDERS.includes(explicit)) throw new TaskStoreError('UNKNOWN_PROVIDER', `Unknown provider: ${explicit}`);
    return explicit;
  }
  if (/^clickup:/i.test(ref || '') || /app\.clickup\.com\/t\//i.test(ref || '')) return 'clickup';
  if (/^github:/i.test(ref || '') || /github\.com\/[^/]+\/[^/]+\/issues\/\d+/i.test(ref || '')
    || /^[^#/\s]+\/[^#/\s]+#\d+$/.test(ref || '')) return 'github';
  if (/^markdown:/i.test(ref || '') || /#(?:[a-f0-9]{32}|line-\d+)$/i.test(ref || '')) return 'markdown';
  const configured = config.tracker?.provider;
  if (PROVIDERS.includes(configured)) return configured;
  throw new TaskStoreError('PROVIDER_REQUIRED', 'No task provider is configured; set tracker.provider or pass --provider');
}

export function taskEnvelope({ provider, key, title, description = '', status, state, assignee = null,
  dueDate = null, estimateMs = null, priority = null, value = null, url = null,
  parentRef = null, labels = [], capabilities, extra = {} }) {
  const numericEstimate = typeof estimateMs === 'number'
    ? estimateMs
    : typeof estimateMs === 'string' && estimateMs.trim() ? Number(estimateMs) : Number.NaN;
  // `dueDate` is either a strict YYYY-MM-DD provider calendar date, an ISO
  // instant, or null. That distinction is part of this public envelope.
  return {
    ref: { provider, key: String(key) },
    title: String(title || ''),
    description: String(description || ''),
    status: String(status || ''),
    state: state === 'done' ? 'done' : 'open',
    assignee: assignee || null,
    dueDate: dueDate || null,
    estimateMs: Number.isFinite(numericEstimate) ? numericEstimate : null,
    priority: typeof priority === 'string' && priority.trim() ? priority.trim() : null,
    value: typeof value === 'string' && value.trim() ? value.trim() : null,
    url: url || null,
    parentRef: parentRef || null,
    labels: Array.isArray(labels) ? labels.map(String) : [],
    capabilities,
    ...extra,
  };
}

export function parseCliArgs(argv) {
  try {
    const { options, positional } = parseCliOptions(argv, {
      '--provider': { key: 'provider', kind: 'value' },
    }, { allowPositionals: true });
    return { positional, flags: options };
  } catch (error) {
    // Keep the CLI's structured-error contract: a parse problem is invalid
    // input, never an internal failure.
    throw new TaskStoreError('INVALID_INPUT', error.message);
  }
}

// Shared read/write gate, also used by UI task queries that call adapters
// directly. Excluded lists/roots are successful empty collections; explicit
// reads and mutations refuse before the provider write.
export function withExclusions(adapter, { root, config }) {
  const problem = workflowConfigProblems(config).find((item) => item.path.startsWith('exclusions'));
  if (problem) throw new TaskStoreError('INVALID_CONFIG', problem.message);
  const policy = createExclusionPolicy(config, { root });
  if (!policy.active) return adapter;
  const identityPolicy = createExclusionPolicy({ ...config, exclusions: { ...config.exclusions, clickupLists: [] } }, { root });
  const excluded = () => { throw new TaskStoreError('EXCLUDED', 'This resource is excluded from DALE'); };
  const scopedOut = () => policy.record({ root });
  const visibleTask = (task) => task?.parentRef && policy.task(task.parentRef) ? { ...task, parentRef: null } : task;
  const refFor = (key) => ({ provider: adapter.provider, key: adapter.resolve(key) });
  for (const name of ['get', 'list', 'comments', 'create', 'adopt', 'edit', 'setStatus', 'comment', 'link']) {
    const original = adapter[name];
    if (typeof original !== 'function') continue;
    adapter[name] = function (...args) {
      if (scopedOut()) {
        if (name === 'list') return { tasks: [], doneTasks: [], truncated: false };
        excluded();
      }
      if (name === 'list') {
        if (adapter.provider === 'markdown' && policy.folder(resolve(root, config.tracker?.markdown?.path || 'TODO.md'))) return { tasks: [], truncated: false };
        const result = original.apply(adapter, args);
        return { ...result, tasks: result.tasks.filter((task) => !policy.task(task)).map(visibleTask),
          ...(result.doneTasks ? { doneTasks: result.doneTasks.filter((task) => !policy.task(task)).map(visibleTask) } : {}) };
      }
      if (adapter.provider === 'markdown' && name !== 'list') {
        const resolvedRef = name === 'create' ? null : adapter.resolve(args[0]);
        const requestedPath = name === 'create' ? args[0].project || config.tracker?.markdown?.path || 'TODO.md'
          : resolvedRef.slice(0, resolvedRef.lastIndexOf('#'));
        if (requestedPath && policy.folder(resolve(root, requestedPath))) excluded();
      }
      if (name === 'create') {
        const payload = args[0];
        const project = payload.project || (adapter.provider === 'clickup'
          ? config.tracker?.clickup?.listId || config.tracker?.clickup?.list
          : config.tracker?.github?.repository || config.tracker?.github?.repo);
        if (adapter.provider === 'github' && policy.repository(project)) excluded();
        if (payload.parent && adapter.provider === 'clickup' && (policy.hasClickupLists || config.exclusions?.clickupTasks?.length)) adapter.get(payload.parent);
      } else {
        if (identityPolicy.task(refFor(args[0]))) excluded();
        if (name !== 'get' && adapter.provider === 'clickup' && (policy.hasClickupLists || config.exclusions?.clickupTasks?.length)) adapter.get(args[0]);
        if (name === 'link') {
          if (identityPolicy.task(refFor(args[1].other))) excluded();
          if (adapter.provider === 'clickup' && (policy.hasClickupLists || config.exclusions?.clickupTasks?.length)) adapter.get(args[1].other);
        }
      }
      const result = original.apply(adapter, args);
      if (['get', 'create', 'edit', 'adopt', 'setStatus'].includes(name) && policy.task(result)) excluded();
      return ['get', 'create', 'edit', 'adopt', 'setStatus'].includes(name) ? visibleTask(result) : result;
    };
  }
  return adapter;
}
