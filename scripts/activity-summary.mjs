#!/usr/bin/env node
// Aggregates the global cross-repo, cross-tool activity ledger (written by
// hooks/track-edit.js from every tool that has hooks wired) into a clean
// per-(repo,branch,task) summary. Pure deterministic aggregation — no LLM call,
// no network call. This is what the "standup" skill command reads first,
// before doing anything smarter (git diff, task-store lookups) per discovered repo.
//
// Default window is calendar-based — "yesterday and today" in the effective
// reporting timezone — not a rolling 24h. Pass --since <hours> to override
// with the old rolling-window behavior. The timezone is explicit in the
// result so downstream standup renderers never need to guess which calendar
// produced a date bucket.

// activity-store.js is CommonJS — Node's ESM loader can import its named
// exports directly (no interop shim needed for a plain module.exports
// object). Shared here so UTC shard selection and parsing live in exactly one
// place for every activity consumer.
import { GLOBAL_ACTIVITY_DIR, readActivityEvents } from './activity-store.js';
import { readState } from '../hooks/state.js';
import activityEvents from './activity-events.js';
import { tryCanonicalTaskRef } from './task-refs.js';
import { isCliEntry } from './cli-entry.mjs';
import { parseCliOptions } from './cli-args.mjs';
import {
  addCalendarDays,
  dateInTimeZone,
  startOfZonedDate,
  systemTimeZone,
  validateTimeZone,
} from './timezone.mjs';

const { activityFilePath, collapseCrossCheckoutCommits } = activityEvents;

// The label every timezone this module validates is described by: it always
// comes from `--timezone` or `standup.timeZone`, never from a calendar event.
const REPORTING_TZ = 'reporting timezone';

export function parseArgs(argv) {
  const { options } = parseCliOptions(argv, {
    '--since': { key: 'sinceHours', kind: 'value', missingMessage: '--since must be a positive number of hours' },
    '--timezone': { key: 'timeZone', kind: 'value' },
  });
  const out = { sinceHours: null, timeZone: null }; // null since = calendar default
  if (options.sinceHours !== undefined) {
    const value = Number(options.sinceHours);
    if (!Number.isFinite(value) || value <= 0) throw new Error('--since must be a positive number of hours');
    out.sinceHours = value;
  }
  if (options.timeZone !== undefined) out.timeZone = validateTimeZone(options.timeZone, REPORTING_TZ);
  return out;
}

// Best-effort: the repo may have been moved or deleted since the activity
// was logged, or may never have run start-task/a progress check (no cached
// mapping yet).
function normalizeTaskRef(value) {
  return tryCanonicalTaskRef(value);
}

function resolveTaskRef(repo, branch) {
  if (!repo) return null;
  const { data: state } = readState(repo);
  return normalizeTaskRef((state.taskRefByBranch && branch && state.taskRefByBranch[branch]) || null);
}

// Exported for tests only outside this module: aggregation is pinned against
// hand-built event lists, with no shard reading in the way.
export function summarizeActivity(all, {
  sinceHours = null,
  timeZone = systemTimeZone(),
  now = Date.now(),
} = {}) {
  const window = activitySummaryWindow({ sinceHours, timeZone, now });
  const {
    reportingTimeZone, today, yesterday, startOfToday, startOfYesterday, sinceTs, beforeTs,
  } = window;
  // One commit sha is one activity fact. A commit hook-recorded in a linked
  // worktree and later swept by `activity sync` in the primary checkout is
  // two ledger rows under two checkout paths (commit identity includes the
  // path, by design); collapsing here is what keeps standup from reporting
  // the same commit as work in two repositories.
  const windowed = collapseCrossCheckoutCommits(
    all.filter((e) => e.ts >= sinceTs && e.ts < beforeTs && (sinceHours != null
      || [yesterday, today].includes(dateInTimeZone(e.ts, reportingTimeZone)))),
  );

  const branchTaskRefs = new Map();
  const taskRefForEvent = (event) => {
    const explicit = normalizeTaskRef(event.taskRef);
    if (explicit) return explicit;
    const branchKey = JSON.stringify([event.repo, event.branch ?? null]);
    if (!branchTaskRefs.has(branchKey)) {
      branchTaskRefs.set(branchKey, resolveTaskRef(event.repo, event.branch));
    }
    return branchTaskRefs.get(branchKey);
  };

  const groups = new Map();
  for (const e of windowed) {
    const taskRef = taskRefForEvent(e);
    const key = JSON.stringify([e.repo, e.branch ?? null, taskRef?.provider || null, taskRef?.key || null]);
    if (!groups.has(key)) {
      groups.set(key, {
        repo: e.repo, branch: e.branch ?? null,
        taskRef,
        files: new Set(), tools: new Set(), kinds: new Set(), eventCount: 0,
        firstTs: e.ts, lastTs: e.ts,
        activityByDate: new Map(),
      });
    }
    const g = groups.get(key);
    const file = activityFilePath(e);
    if (file) g.files.add(file);
    g.tools.add(e.tool || 'unknown');
    g.kinds.add(e.kind || 'file-edit');
    g.eventCount++;
    g.firstTs = Math.min(g.firstTs, e.ts);
    g.lastTs = Math.max(g.lastTs, e.ts);
    const date = dateInTimeZone(e.ts, reportingTimeZone);
    if (!g.activityByDate.has(date)) {
      g.activityByDate.set(date, {
        files: new Set(), tools: new Set(), kinds: new Set(), eventCount: 0, firstTs: e.ts, lastTs: e.ts,
      });
    }
    const daily = g.activityByDate.get(date);
    if (file) daily.files.add(file);
    daily.tools.add(e.tool || 'unknown');
    daily.kinds.add(e.kind || 'file-edit');
    daily.eventCount++;
    daily.firstTs = Math.min(daily.firstTs, e.ts);
    daily.lastTs = Math.max(daily.lastTs, e.ts);
  }

  const repos = [...groups.values()]
    .map((g) => {
      // Calendar mode gets human buckets; a rolling hour window can span any
      // number of dates, so it must not relabel all older activity as
      // "yesterday". Consumers use activityByDate for its exact breakdown.
      const dates = new Set(g.activityByDate.keys());
      const touchedToday = dates.has(today);
      const touchedYesterday = dates.has(yesterday);
      const dayBucket = sinceHours != null
        ? 'rolling-window'
        : touchedToday && touchedYesterday ? 'yesterday+today' : touchedToday ? 'today' : 'yesterday';
      return {
        repo: g.repo,
        branch: g.branch,
        resolvedTaskRef: g.taskRef,
        fileCount: g.files.size,
        eventCount: g.eventCount,
        eventKinds: [...g.kinds].sort(),
        tools: [...g.tools],
        firstTs: g.firstTs,
        lastTs: g.lastTs,
        dayBucket,
        activityByDate: [...g.activityByDate.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([date, daily]) => ({
            date,
            fileCount: daily.files.size,
            eventCount: daily.eventCount,
            eventKinds: [...daily.kinds].sort(),
            tools: [...daily.tools],
            firstTs: daily.firstTs,
            lastTs: daily.lastTs,
          })),
      };
    })
    .sort((a, b) => b.lastTs - a.lastTs);

  return {
    windowMode: sinceHours != null ? 'hours' : 'calendar',
    sinceHours,
    reportingTimeZone,
    today,
    yesterday,
    startOfToday,
    startOfYesterday,
    // The window's exclusive end, so consumers stop recomputing it. standup
    // rebuilt `startOfZonedDate(addCalendarDays(today, 1), tz)` twice to
    // bound its GitHub review query — two more places for the window
    // arithmetic to drift from the summary it is supposed to describe.
    beforeTs,
    activityDirectory: GLOBAL_ACTIVITY_DIR,
    repos,
  };
}

// Exported for tests only outside this module: the calendar-bucket boundaries are
// asserted directly against DST-sensitive zones.
export function activitySummaryWindow({
  sinceHours = null,
  timeZone = systemTimeZone(),
  now = Date.now(),
} = {}) {
  const reportingTimeZone = validateTimeZone(timeZone, REPORTING_TZ);
  const today = dateInTimeZone(now, reportingTimeZone);
  const yesterday = addCalendarDays(today, -1);
  const tomorrow = addCalendarDays(today, 1);
  const startOfToday = startOfZonedDate(today, reportingTimeZone);
  const startOfYesterday = startOfZonedDate(yesterday, reportingTimeZone);
  return {
    reportingTimeZone,
    today,
    yesterday,
    startOfToday,
    startOfYesterday,
    sinceTs: sinceHours != null ? now - sinceHours * 60 * 60 * 1000 : startOfYesterday,
    beforeTs: sinceHours != null ? now + 1 : startOfZonedDate(tomorrow, reportingTimeZone),
  };
}

export function readActivitySummary({
  sinceHours = null,
  timeZone = systemTimeZone(),
  now = Date.now(),
} = {}) {
  const window = activitySummaryWindow({ sinceHours, timeZone, now });
  const entries = readActivityEvents({ sinceTs: window.sinceTs, beforeTs: window.beforeTs });
  return summarizeActivity(entries, { sinceHours, timeZone, now });
}

function main() {
  try {
    const { sinceHours, timeZone } = parseArgs(process.argv.slice(2));
    const result = readActivitySummary({ sinceHours, timeZone: timeZone || systemTimeZone() });
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(`activity-summary: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

if (isCliEntry(import.meta.url)) main();
