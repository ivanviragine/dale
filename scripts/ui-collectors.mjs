import { fileURLToPath } from 'node:url';

import { childCliTimeoutMs, childResultFromAsync, readCliReply } from './child-cli.mjs';
import { collectPlanningWeekContext } from './calendar-context.mjs';
import { mapWithConcurrency, runBoundedSubprocess } from './exec-async.mjs';
import { loadTaskIdPatterns } from './task-ids.mjs';
import {
  buildGlobalDailyDocument, buildGlobalDashboard,
  mergeGlobalTasks, renderGlobalDaily,
} from './ui-dashboard.mjs';
import { canonicalPath, collectGlobalContext } from './ui-current-work.mjs';
import { collectIncomingReviews, collectPrDefaultBranches } from './ui-github.mjs';
import projectConfig from './project-config.js';
import { systemTimeZone, validTimeZone } from './timezone.mjs';
import {
  collectGithubDelivery, collectSharedActivityIndex, reportingWindow,
} from './work-status.mjs';

import { TASK_QUERY_RESULT_CAP } from './ui-task-query.mjs';

const TASK_QUERY = fileURLToPath(new URL('./ui-task-query.mjs', import.meta.url));
const { loadConfigLayers } = projectConfig;
export const TASK_QUERY_CONCURRENCY = 3;
export { TASK_QUERY_RESULT_CAP };

export function resolveGlobalReportingContext({ loadLayers = loadConfigLayers } = {}) {
  const fallback = systemTimeZone();
  const layers = loadLayers(null);
  if (layers.problems?.length) return {
    timeZone: fallback,
    limitation: {
      scope: 'configuration', code: 'REPORTING_TIMEZONE_UNREADABLE',
      message: `Machine-global configuration could not be read; the global cockpit uses the system timezone ${fallback}.`,
    },
  };
  const configured = layers.config?.standup?.timeZone;
  if (configured == null || configured === '') return { timeZone: fallback, limitation: null };
  if (validTimeZone(configured)) return { timeZone: configured.trim(), limitation: null };
  return {
    timeZone: fallback,
    limitation: {
      scope: 'configuration', code: 'INVALID_REPORTING_TIMEZONE',
      message: `Machine-global standup.timeZone is invalid; the global cockpit uses the system timezone ${fallback}.`,
    },
  };
}

export async function collectConfiguredTaskQuery(query, {
  cwd,
  sinceTimestamp,
  throughExclusiveTimestamp,
  activity,
} = {}) {
  const timeoutMs = childCliTimeoutMs();
  const root = query.executionRoot || cwd;
  const result = await runBoundedSubprocess(process.execPath, [TASK_QUERY], {
    cwd: root,
    timeoutMs,
    input: JSON.stringify({ provider: query.provider, root, config: query.config }),
  });
  const reply = readCliReply(childResultFromAsync(result), 'ui-task-query', timeoutMs);
  if (!reply.ok) return {
    id: query.id, provider: query.provider, provenance: query.provenance,
    roots: query.roots ? [...new Set(query.roots)] : [],
    statusAliases: query.statusAliases || {},
    statusAliasesByRoot: query.statusAliasesByRoot || {},
    statusAliasesByRepoName: query.statusAliasesByRepoName || {},
    globalStatusAliases: query.globalStatusAliases || {},
    ok: false, partial: true, tasks: [], doneTasks: [], truncated: false, error: reply.error,
  };
  if (reply.envelope?.ok !== true || !Array.isArray(reply.envelope.data)) return {
    id: query.id, provider: query.provider, provenance: query.provenance,
    roots: query.roots ? [...new Set(query.roots)] : [],
    statusAliases: query.statusAliases || {},
    statusAliasesByRoot: query.statusAliasesByRoot || {},
    statusAliasesByRepoName: query.statusAliasesByRepoName || {},
    globalStatusAliases: query.globalStatusAliases || {},
    ok: false, partial: true, tasks: [], doneTasks: [], truncated: false,
    error: { code: 'INVALID_SHAPE', message: 'Configured task query returned an unexpected list shape' },
  };
  const isActive = (timestamp) => timestamp >= sinceTimestamp && timestamp < throughExclusiveTimestamp;
  const doneCount = Array.isArray(reply.envelope.doneTasks) ? reply.envelope.doneTasks.length : 0;
  const resultBoundReached = reply.envelope.data.length > TASK_QUERY_RESULT_CAP
    || doneCount > TASK_QUERY_RESULT_CAP;
  const tasks = reply.envelope.data.slice(0, TASK_QUERY_RESULT_CAP).map((task) => ({
    ...task,
    localPaths: activity.forTask(task.ref)
      .filter((location) => query.provider !== 'markdown'
        || canonicalPath(location.worktree || location.repo) === query.identity?.root)
      .map((location) => ({ ...location, active: isActive(location.ts) })),
  }));
  const doneTasks = Array.isArray(reply.envelope.doneTasks)
    ? reply.envelope.doneTasks.slice(0, TASK_QUERY_RESULT_CAP)
    : [];
  return {
    id: query.id,
    provider: query.provider,
    provenance: [...new Set(query.provenance)],
    roots: query.roots ? [...new Set(query.roots)] : [],
    statusAliases: query.statusAliases || {},
    statusAliasesByRoot: query.statusAliasesByRoot || {},
    statusAliasesByRepoName: query.statusAliasesByRepoName || {},
    globalStatusAliases: query.globalStatusAliases || {},
    ok: true,
    partial: reply.envelope.truncated === true || resultBoundReached,
    tasks,
    doneTasks,
    truncated: reply.envelope.truncated === true || resultBoundReached,
  };
}

export async function collectGlobalDashboard({
  cwd = process.cwd(),
  days = 3,
  noCalendar = false,
  generation = 1,
  now = new Date(),
  context = null,
  collectTaskQuery = collectConfiguredTaskQuery,
  collectDelivery = collectGithubDelivery,
  collectReviews = collectIncomingReviews,
  collectDefaultBranches = collectPrDefaultBranches,
  collectCalendar = collectPlanningWeekContext,
  reportingContext = null,
} = {}) {
  const instant = now instanceof Date ? now : new Date(now);
  const reporting = reportingContext || resolveGlobalReportingContext();
  const window = reportingWindow({ days, now: instant, timeZone: reporting.timeZone });
  const globalContext = context || collectGlobalContext({
    now: instant.getTime(), generation, reportingSinceTimestamp: window.sinceTimestamp,
  });
  const localEvidence = {
    ...globalContext.evidence,
    limitations: [
      ...(globalContext.evidence.limitations || []),
      ...(reporting.limitation ? [reporting.limitation] : []),
    ],
    partial: globalContext.evidence.partial === true || Boolean(reporting.limitation),
    locations: (globalContext.evidence.locations || []).map((location) => ({
      ...location,
      active: (location.evidence || []).some((evidence) => evidence.source === 'activity'
        && evidence.ts >= window.sinceTimestamp && evidence.ts < window.throughExclusiveTimestamp),
    })),
  };
  const activity = collectSharedActivityIndex(window.sinceTimestamp, window.throughExclusiveTimestamp, {
    events: globalContext.activityEvents,
    checkoutEvidence: globalContext.evidence.locations,
    inspectMissing: false,
  });
  const taskCollectionsPromise = mapWithConcurrency(globalContext.taskQueries, TASK_QUERY_CONCURRENCY, (query) => collectTaskQuery(query, {
    cwd, sinceTimestamp: window.sinceTimestamp, throughExclusiveTimestamp: window.throughExclusiveTimestamp, activity,
  }).catch((error) => ({
    id: query.id, provider: query.provider, provenance: query.provenance,
    roots: query.roots ? [...new Set(query.roots)] : [],
    statusAliases: query.statusAliases || {},
    statusAliasesByRoot: query.statusAliasesByRoot || {},
    statusAliasesByRepoName: query.statusAliasesByRepoName || {},
    globalStatusAliases: query.globalStatusAliases || {},
    ok: false, partial: true, tasks: [], doneTasks: [], truncated: false,
    error: { code: 'COLLECTION_FAILED', message: String(error?.message || error).slice(0, 1_000) },
  })));
  const incomingPromise = collectReviews({ cwd }).catch((error) => ({
    ok: false, partial: true, reviews: [],
    limitations: [{ scope: 'github-reviews', code: 'COLLECTION_FAILED', message: String(error?.message || error).slice(0, 1_000) }],
  }));
  const calendarPromise = noCalendar ? Promise.resolve(null) : collectCalendar({ now: instant.getTime() }).catch((error) => ({
    enabled: true, partial: true, collectionMode: 'planning-week', todayDate: null, days: [], limitations: [{ scope: 'calendar', code: 'COLLECTION_FAILED', message: String(error?.message || error).slice(0, 1_000) }],
  }));
  const patternEvidence = (globalContext.taskPatternRoots || [null]).map((root) => loadTaskIdPatterns(root));
  const distinctPatterns = [...new Map(patternEvidence.flatMap((item) => item.patterns)
    .map((pattern) => [pattern.source, pattern])).values()];
  const taskIdPatternEvidence = {
    patterns: distinctPatterns.slice(0, 10),
    warnings: [
      ...new Set(patternEvidence.flatMap((item) => item.warnings)),
      ...(distinctPatterns.length > 10 ? [`Only the first 10 distinct custom task-ID patterns across known configurations are used; ${distinctPatterns.length - 10} were omitted by the global bound.`] : []),
    ],
  };
  const tasksPromise = taskCollectionsPromise.then(mergeGlobalTasks);
  // collectGithubDelivery begins its transport before awaiting the task
  // promise; task refs are needed only for the later verified linkage phase.
  const deliveryPromise = collectDelivery({
    cwd, window, tasks: tasksPromise, localEvidence: activity, allOpenPrs: true, includeRecentMerged: true, now: instant,
    taskIdPatternRoot: null, taskIdPatternEvidence, scopeMarkdownLocations: true,
  }).catch((error) => ({
    ok: false, partial: true, prs: [], truncated: false,
    transport: { ok: false, error: { code: 'COLLECTION_FAILED', message: String(error?.message || error).slice(0, 1_000) } },
  }));
  const [taskCollections, tasks, incoming, capacity, delivery] = await Promise.all([
    taskCollectionsPromise, tasksPromise, incomingPromise, calendarPromise, deliveryPromise,
  ]);
  const checkoutLinkage = await collectDefaultBranches({
    prs: [...(delivery.prs || []), ...(incoming.reviews || [])], locations: localEvidence.locations, cwd,
  }).catch(() => ({
    defaultBranches: {},
    limitations: [{ scope: 'github-checkout-linkage', code: 'DEFAULT_BRANCH_UNAVAILABLE',
      message: 'Repository default branches could not be verified; branch-only PR/checkout links remain separate.' }],
  }));
  return buildGlobalDashboard({
    generation,
    generatedAt: localEvidence.generatedAt,
    throughDate: window.throughDate,
    reportingTimeZone: window.reportingTimeZone,
    localEvidence,
    tasks,
    taskCollections,
    delivery,
    incoming,
    checkoutLinkage,
    capacity,
  });
}

export async function collectStandupRender({ dashboard, format = 'slack', plans = [] }) {
  const document = buildGlobalDailyDocument({ dashboard, plans });
  return { schemaVersion: 3, document, format, rendered: renderGlobalDaily(document, format) };
}

export const UI_COLLECTOR_ALLOWLIST = Object.freeze({
  dashboard: collectGlobalDashboard,
  standupRender: collectStandupRender,
});
