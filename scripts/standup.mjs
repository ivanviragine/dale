#!/usr/bin/env node
// Copy-ready standup command. Collection is read-only: local activity and git
// facts are combined with task-store reads, the existing bounded GitHub PR
// probe, and the viewer's paginated GitHub review contributions. Rendering is
// delegated to standup-core.mjs so every output format is produced from the
// same deterministic evidence document.

import { createExclusionFilter } from './exclusions.js';
import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isCliEntry } from './cli-entry.mjs';
import { parseCliOptions } from './cli-args.mjs';
import { loadProjectConfig } from './project-config.js';
import { isRecord } from './records.js';
import { PROVIDERS } from './task-refs.js';
import { readActivitySummary } from './activity-summary.mjs';
import { systemTimeZone, validateTimeZone } from './timezone.mjs';
import { loadCalendarPlanningConfig } from './calendar-config.mjs';
import { EXIT_FAILURE, EXIT_PARTIAL } from './cli-exit-codes.mjs';
import { collectCalendarContext } from './calendar-context.mjs';
import { collectGithubReviews } from './github-reviews.mjs';
import { buildStandupDocument, normalizePlans, renderStandup, validateStandupFormat } from './standup-core.mjs';
import { childCliTimeoutMs, childResultFromAsync, readCliReply } from './child-cli.mjs';
import { mapWithConcurrency, runBoundedSubprocess } from './exec-async.mjs';
import { timeoutMetadata } from './remote-timeout.mjs';
import { compact } from './text.mjs';
import { resolveWorkflowStatuses } from './clickup-status-aliases.mjs';

const WORK_CONTEXT = fileURLToPath(new URL('./work-context.mjs', import.meta.url));
const TASK_STORE = fileURLToPath(new URL('./task-store.mjs', import.meta.url));
const CHILD_TIMEOUT_MS = childCliTimeoutMs();

// Collection used to be one serial spawnSync per activity group — up to two
// children each, every one allowed its full child budget, with no overall
// bound. A hung `gh` across ten (repo, branch, task) groups blocked standup
// for minutes with nothing to show for it. work-status already solved this
// exact problem: a bounded pool plus a phase deadline plus an
// explicit-partial tail for whatever the deadline cut off.
//
// Three workers, matching work-status: enough to hide one slow child, few
// enough that provider CLIs are not burst-called.
export const COLLECTION_CONCURRENCY = 3;
// Two child generations. One is what a single legitimately-slow child may
// spend (a child that gets less than its own budget is a timeout it could
// never win — see child-cli.mjs); the second is what the rest of the groups
// get to finish in. Everything past it is reported, never silently dropped.
export const COLLECTION_BUDGET_MS = 2 * CHILD_TIMEOUT_MS;

function usage() {
  return 'Usage: standup.mjs [--format plain|markdown|slack|json] [--timezone IANA_ZONE] [--plans FILE|-] [--no-calendar] [--no-reviews]';
}

// The shared tokenizer, so a following option can no longer be swallowed as
// a value: `--format --no-reviews` used to set format to "--no-reviews" and
// then fail validation with a confusing message, contra the documented
// contract every other command follows.
function parseArgs(argv) {
  const { options } = parseCliOptions(argv, {
    '--format': { key: 'format', kind: 'value', missingMessage: 'Missing value for --format' },
    '--timezone': { key: 'timeZone', kind: 'value', missingMessage: 'Missing value for --timezone' },
    '--plans': { key: 'plansPath', kind: 'value', missingMessage: 'Missing value for --plans' },
    '--no-calendar': { key: 'noCalendar' },
    '--no-reviews': { key: 'noReviews' },
    '--help': { key: 'help' },
    '-h': { key: 'help' },
  });
  const out = {
    format: options.format ?? null,
    timeZone: options.timeZone ?? null,
    plansPath: options.plansPath ?? null,
    noCalendar: options.noCalendar === true,
    noReviews: options.noReviews === true,
    help: options.help === true,
  };
  if (out.format !== null) validateStandupFormat(out.format);
  if (out.timeZone !== null) out.timeZone = validateTimeZone(out.timeZone, 'reporting timezone');
  return out;
}

export async function runJsonScript(script, args, cwd, timeoutMs = CHILD_TIMEOUT_MS) {
  const result = await runBoundedSubprocess(process.execPath, [script, ...args], { cwd, timeoutMs });
  // The async runner aborts rather than raising ETIMEDOUT, so the shared
  // timed-out predicate cannot recognize it from the error alone (it would
  // read as a generic ABORT_ERR transport failure). Budget-elapsed is
  // decided here from the runner's own flag, exactly as work-status does —
  // a caller has to be able to tell "the budget ran out" from "the tool
  // refused".
  if (result.timedOut) {
    return { ok: false, data: null, error: timeoutMetadata(basename(script), timeoutMs, result) };
  }
  const reply = readCliReply(childResultFromAsync(result), basename(script), timeoutMs);
  // This caller keeps the child's whole document as `data`: work-context
  // prints a context document and task-store prints an {ok,data} envelope,
  // and the two callers below unwrap them differently.
  return { ok: reply.ok, data: reply.envelope, ...(reply.error ? { error: reply.error } : {}) };
}

function validTaskRef(value) {
  return isRecord(value)
    && PROVIDERS.includes(value.provider)
    && typeof value.key === 'string' && value.key.length > 0;
}

async function contextFor(activity, timeoutMs) {
  const args = activity.branch ? ['--branch', activity.branch] : [];
  const result = await runJsonScript(WORK_CONTEXT, args, activity.repo, timeoutMs);
  // work-context reports its failures through the shared {ok:false,error}
  // envelope, which readCliReply already surfaced as result.error; anything
  // that is not a context document is an unexpected shape.
  if (!result.ok || !isRecord(result.data)) {
    return { ok: false, data: isRecord(result.data) ? result.data : null, error: result.error || {
      code: 'INVALID_CONTEXT', message: 'Repository context returned an unexpected shape', transport: 'work-context',
    } };
  }
  return result;
}

async function taskFor(ref, cwd, timeoutMs) {
  const result = await runJsonScript(TASK_STORE, ['get', ref.key, '--provider', ref.provider], cwd, timeoutMs);
  if (!result.ok) return result;
  if (result.data?.ok !== true || !isRecord(result.data.data) || !validTaskRef(result.data.data.ref)) {
    return {
      ok: false,
      error: { code: 'INVALID_SHAPE', message: 'task-store returned an unexpected task shape', transport: 'task-store' },
    };
  }
  return { ok: true, data: result.data.data };
}

function taskCandidate(activity, context) {
  if (validTaskRef(activity.resolvedTaskRef)) return { ref: activity.resolvedTaskRef, source: 'cache' };
  if (validTaskRef(context.data?.state?.resolvedTaskRef)) return { ref: context.data.state.resolvedTaskRef, source: 'cache' };
  const candidates = Array.isArray(context.data?.taskRefCandidates)
    ? context.data.taskRefCandidates.filter(validTaskRef)
    : [];
  return candidates.length === 1 ? { ref: candidates[0], source: 'candidate' } : { ref: null, source: null };
}

// What is left of the phase budget, or null once it is spent. A child gets
// its own full budget while the phase can still afford one, and the
// remainder otherwise — never more than the phase has left.
function remainingBudget(deadline) {
  const remaining = deadline - Date.now();
  return remaining > 0 ? Math.min(CHILD_TIMEOUT_MS, remaining) : null;
}

// The activity itself is local evidence that was already read; only the
// context and task lookups needed the budget or could fail. Report the group
// with its activity intact and say explicitly why its remote evidence is
// missing, rather than dropping the group or presenting it as complete.
function unreadRecord(activity, error) {
  return {
    repo: activity.repo,
    branch: activity.branch,
    activityByDate: activity.activityByDate,
    taskRef: null,
    task: null,
    blockedAlias: null,
    taskTransport: null,
    contextOk: false,
    contextError: error,
    prHint: null,
    prHintError: null,
  };
}

function budgetExhaustedRecord(activity, budgetMs) {
  return unreadRecord(activity, {
    code: 'COLLECTION_BUDGET_EXHAUSTED',
    transport: 'work-context',
    message: `Standup collection exceeded its ${budgetMs}ms budget before reading this repository`,
  });
}

export async function collectRecords(summary, {
  budgetMs = COLLECTION_BUDGET_MS,
  concurrency = COLLECTION_CONCURRENCY,
  readContext = contextFor,
  readTask = taskFor,
} = {}) {
  const deadline = Date.now() + budgetMs;
  // The cache holds the in-flight PROMISE, not its result: with workers
  // running concurrently, caching only settled results would let two groups
  // sharing a task both miss and fetch it twice.
  const taskCache = new Map();
  const options = { budgetMs, deadline, readContext, readTask, taskCache };
  // One group's failure is that group's evidence problem. Serial collection
  // let it end the whole command; with a pool it would also abandon the
  // sibling children still in flight. Contain it per group — the same rule
  // work-status's verification pool follows — so the group keeps its local
  // activity and the failure stays visible as a limitation that makes the
  // report partial.
  return mapWithConcurrency(summary.repos, concurrency, (activity) => collectRecord(activity, options)
    .catch((error) => unreadRecord(activity, {
      code: 'COLLECTION_FAILED',
      transport: 'work-context',
      message: compact(error?.message || error || 'Repository collection failed'),
    }))).then((records) => {
      const exclusions = createExclusionFilter();
      return records.filter((record) => record.contextError?.code !== 'EXCLUDED'
        && record.taskTransport?.error?.code !== 'EXCLUDED' && !exclusions.record(record));
    });
}

async function collectRecord(activity, { budgetMs, deadline, readContext, readTask, taskCache }) {
  const contextBudget = remainingBudget(deadline);
  if (contextBudget === null) return budgetExhaustedRecord(activity, budgetMs);
  const context = await readContext(activity, contextBudget);
  const candidate = taskCandidate(activity, context);
  let ref = candidate.ref;
  let task = null;
  let taskTransport = null;
  if (ref) {
    const cacheKey = JSON.stringify([activity.repo, ref.provider, ref.key]);
    const taskBudget = remainingBudget(deadline);
    if (!taskCache.has(cacheKey)) {
      taskCache.set(cacheKey, taskBudget === null
        ? Promise.resolve({
          ok: false,
          error: {
            code: 'COLLECTION_BUDGET_EXHAUSTED',
            transport: 'task-store',
            message: `Standup collection exceeded its ${budgetMs}ms budget before reading this task`,
          },
        })
        : readTask(ref, activity.repo, taskBudget));
    }
    const fetched = await taskCache.get(cacheKey);
    taskTransport = fetched.ok
      ? { ok: true, taskRef: fetched.data.ref }
      : { ok: false, taskRef: candidate.ref, error: fetched.error };
    if (fetched.ok) {
      task = fetched.data;
      ref = task.ref;
    } else if (candidate.source === 'candidate') {
      // A branch-shaped candidate is only a hint. Do not attribute work to a
      // task that the configured provider could not validate.
      ref = null;
    }
  }

  const config = loadProjectConfig(activity.repo);
  return {
    repo: activity.repo,
    branch: activity.branch,
    activityByDate: activity.activityByDate,
    taskRef: ref,
    task,
    blockedAlias: resolveWorkflowStatuses(config.tracker?.clickup?.statusAliases, { defaults: false }).blocked || null,
    taskTransport,
    contextOk: context.ok,
    contextError: context.ok ? null : context.error,
    prHint: context.data?.prHint || null,
    prHintError: context.data?.prHintError || null,
  };
}

function readPlans(path) {
  if (!path) return [];
  const source = path === '-' ? '<stdin>' : resolve(process.cwd(), path);
  if (path === '-' && process.stdin.isTTY) {
    throw new Error('--plans - requires piped JSON input; pass a file path when running interactively');
  }
  let text;
  try { text = readFileSync(path === '-' ? 0 : source, 'utf8'); } catch (error) {
    throw new Error(`Could not read plans from ${source}: ${error.message}`);
  }
  let value;
  try { value = JSON.parse(text); } catch (error) {
    throw new Error(`Could not parse plans from ${source}: ${error.message}`);
  }
  return value;
}

async function collectStandupCalendar({ startDate, noCalendar }) {
  if (noCalendar) return null;
  const config = loadCalendarPlanningConfig();
  if (!config.enabled) return null;
  try {
    return await collectCalendarContext({ startDate, days: 1, config });
  } catch (error) {
    return {
      schemaVersion: 1,
      enabled: true,
      ok: false,
      partial: true,
      agendaComplete: false,
      startDate,
      timeZone: config.planning.timeZone,
      mode: null,
      days: [],
      limitations: [{
        scope: 'google-calendar', code: 'COLLECTOR_FAILED',
        message: compact(error?.message || error || 'Calendar collection failed'),
      }],
    };
  }
}

// The review window is the activity summary's own window — read from it
// rather than recomputed here, so the two can never describe different days.
function collectStandupGithubReviews(summary, noReviews) {
  const window = { startMs: summary.startOfYesterday, beforeMs: summary.beforeTs };
  if (noReviews) {
    return {
      schemaVersion: 1, enabled: false, ok: true, partial: false, viewer: null,
      ...window,
      totalCount: 0, reviews: [], limitations: [],
    };
  }
  return collectGithubReviews(window);
}

export async function collectStandupDocument({
  cwd = process.cwd(),
  timeZone = null,
  plans = [],
  noCalendar = false,
  noReviews = false,
} = {}) {
  const config = loadProjectConfig(cwd);
  const standupConfig = isRecord(config.standup) ? config.standup : {};
  const reportingTimeZone = validateTimeZone(timeZone || standupConfig.timeZone || systemTimeZone(), 'reporting timezone');
  normalizePlans(plans);
  const summary = readActivitySummary({ timeZone: reportingTimeZone });
  const records = await collectRecords(summary);
  const githubReviews = collectStandupGithubReviews(summary, noReviews);
  const calendar = await collectStandupCalendar({ startDate: summary.today, noCalendar });
  return buildStandupDocument({
    summary,
    records,
    plans,
    template: standupConfig.template || {},
    calendar,
    githubReviews,
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  const config = loadProjectConfig(process.cwd());
  const standupConfig = isRecord(config.standup) ? config.standup : {};
  const format = args.format ?? standupConfig.format ?? 'plain';
  validateStandupFormat(format, 'configured standup format');
  const timeZone = validateTimeZone(args.timeZone || standupConfig.timeZone || systemTimeZone(), 'reporting timezone');
  // Validate all caller-controlled plan input before local or remote
  // collection, which can otherwise consume the full transport budget.
  const plans = readPlans(args.plansPath);
  normalizePlans(plans);
  const document = await collectStandupDocument({
    timeZone,
    plans,
    noCalendar: args.noCalendar,
    noReviews: args.noReviews,
  });
  process.stdout.write(renderStandup(document, format));
  if (document.partial) process.exitCode = EXIT_PARTIAL;
}

// Guarded like every sibling CLI (today, work-status, activity-summary):
// importing this module must not run the command, so the collection budget
// above can be exercised directly.
if (isCliEntry(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`standup: ${error.message}\n${usage()}\n`);
    process.exitCode = EXIT_FAILURE;
  }
}
