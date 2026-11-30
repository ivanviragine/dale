import { AGENDA_TITLE_MAX, agendaEventParts } from './planning-core.mjs';
import { isRecord } from './records.js';
import { blockedEvidence } from './task-blocked.mjs';
import { PROVIDERS, reportTaskRefIdentityKey, taskRefIdentityKey } from './task-refs.js';
import { compact as compactText, oneLine } from './text.mjs';
import { dateInTimeZone, validateTimeZone, validTimeZone } from './timezone.mjs';

// The report-bounding rule today-core and planning-core already follow,
// applied at this document's normalization points. Provider-controlled text
// (task, pull-request, calendar and review titles) reached every renderer at
// full length — task-store does not truncate titles — so a multi-KB title
// rendered verbatim into plain, markdown, Slack and JSON output alike.
const TITLE_MAX = 240;
const URL_MAX = 500;
const MESSAGE_MAX = 500;

function bounded(value, max = TITLE_MAX) {
  return compactText(value, max, { ellipsis: true });
}

const SECTION_IDS = Object.freeze(['yesterday', 'today', 'calendar', 'blockers', 'pullRequests', 'limitations']);
const OPTIONAL_SECTION_IDS = new Set(['calendar', 'blockers', 'pullRequests', 'limitations']);
const STANDUP_FORMATS = Object.freeze(['plain', 'markdown', 'slack', 'json']);
const DEFAULT_HEADINGS = Object.freeze({
  yesterday: 'Yesterday',
  today: 'Today',
  calendar: 'Calendar events',
  blockers: 'Blockers',
  pullRequests: 'Pull requests needing attention',
  limitations: 'Limitations',
});

const DEFAULT_TEMPLATE = Object.freeze({
  sectionOrder: SECTION_IDS,
  headings: DEFAULT_HEADINGS,
  optionalSections: Object.freeze({ calendar: true, blockers: true, pullRequests: true, limitations: true }),
});

function assertKnownKeys(value, allowed, label) {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length) throw new Error(`${label} contains an unknown key: ${unknown[0]}`);
}

export function validateStandupFormat(value, label = 'standup format') {
  if (!STANDUP_FORMATS.includes(value)) throw new Error(`Unsupported ${label}: ${value}`);
  return value;
}

// Templates are deliberately a closed data schema. There is no interpolation,
// expression language, callback, command, or content-dependent control flow.
export function normalizeTemplate(value = {}) {
  if (!isRecord(value)) throw new Error('standup.template must be an object');
  assertKnownKeys(value, ['sectionOrder', 'headings', 'optionalSections'], 'standup.template');

  let sectionOrder = [...SECTION_IDS];
  if (value.sectionOrder !== undefined) {
    const supplied = value.sectionOrder;
    const isPermutation = Array.isArray(supplied) && supplied.length === SECTION_IDS.length
      && supplied.every((item) => typeof item === 'string')
      && new Set(supplied).size === SECTION_IDS.length
      && SECTION_IDS.every((id) => supplied.includes(id));
    if (!isPermutation) {
      throw new Error(`standup.template.sectionOrder must contain each of: ${SECTION_IDS.join(', ')}`);
    }
    sectionOrder = [...supplied];
  }

  const headings = { ...DEFAULT_HEADINGS };
  if (value.headings !== undefined) {
    if (!isRecord(value.headings)) throw new Error('standup.template.headings must be an object');
    assertKnownKeys(value.headings, SECTION_IDS, 'standup.template.headings');
    for (const [id, heading] of Object.entries(value.headings)) {
      const normalizedHeading = typeof heading === 'string' ? oneLine(heading) : '';
      if (!normalizedHeading || normalizedHeading.length > 120 || /[\r\n]/.test(heading)) {
        throw new Error(`standup.template.headings.${id} must be a non-empty single line of at most 120 characters`);
      }
      headings[id] = normalizedHeading;
    }
  }

  const optionalSections = { ...DEFAULT_TEMPLATE.optionalSections };
  if (value.optionalSections !== undefined) {
    if (!isRecord(value.optionalSections)) throw new Error('standup.template.optionalSections must be an object');
    assertKnownKeys(value.optionalSections, [...OPTIONAL_SECTION_IDS], 'standup.template.optionalSections');
    for (const [id, visible] of Object.entries(value.optionalSections)) {
      if (typeof visible !== 'boolean') throw new Error(`standup.template.optionalSections.${id} must be boolean`);
      optionalSections[id] = visible;
    }
  }
  return { sectionOrder, headings, optionalSections };
}

export function normalizePlans(value) {
  const plans = Array.isArray(value) ? value : isRecord(value) && Array.isArray(value.plans) ? value.plans : null;
  if (!plans) throw new Error('Plans input must be an array or an object with a plans array');
  return plans.map((plan, index) => {
    if (!isRecord(plan)) throw new Error(`Plan ${index + 1} must be an object`);
    assertKnownKeys(plan, ['text', 'taskRef'], `Plan ${index + 1}`);
    if (typeof plan.text !== 'string' || !oneLine(plan.text)) throw new Error(`Plan ${index + 1} needs non-empty text`);
    let taskRef = null;
    if (plan.taskRef !== undefined && plan.taskRef !== null) {
      const normalizedKey = typeof plan.taskRef?.key === 'string' ? oneLine(plan.taskRef.key) : '';
      if (!isRecord(plan.taskRef)
        || !PROVIDERS.includes(plan.taskRef.provider)
        || !normalizedKey) {
        throw new Error(`Plan ${index + 1} has an invalid taskRef`);
      }
      taskRef = { provider: plan.taskRef.provider, key: normalizedKey };
    }
    return { text: plan.text, taskRef, source: 'explicit' };
  });
}

// Group by the shared report identity so casing differences between producers
// (for example a mixed-case configured repository vs lowercased activity
// events) cannot split one task, while relative Markdown refs retain their
// checkout scope. Display strings keep the original key; only the grouping
// key canonicalizes.
function refKey(ref, scope) {
  return reportTaskRefIdentityKey(ref, scope);
}

function refLabel(ref) {
  return ref ? bounded(`${ref.provider}:${ref.key}`) : null;
}

function displayRepo(path) {
  const normalized = String(path || '').replace(/[\\/]+$/, '');
  return bounded(normalized.split(/[\\/]/).at(-1) || normalized || 'unknown repository');
}

function compareText(a, b) {
  return String(a || '').localeCompare(String(b || ''), 'en');
}

function compareActivityContext(a, b) {
  return compareText(a.repository, b.repository) || compareText(a.branch, b.branch) || a.firstTs - b.firstTs;
}

// The shared rule (see task-blocked.mjs); the evidence value is a provider
// status or label, so it is bounded like every other rendered provider
// string here.
function taskBlockedEvidence(task, blockedAlias) {
  const evidence = blockedEvidence(task, blockedAlias);
  return evidence ? { type: evidence.type, value: bounded(evidence.value) } : null;
}

function providerLimitation(task) {
  if (!task?.ref || task.capabilities?.workflowStatus !== false) return null;
  if (task.ref.provider === 'markdown') {
    return 'Markdown tasks expose only open/done state; blocker reporting is limited to explicit evidence supplied elsewhere.';
  }
  if (task.ref.provider === 'github') {
    return 'GitHub Issues have no rich workflow status; blocker reporting is limited to exact blocker labels.';
  }
  return null;
}

function normalizedError(error) {
  if (!error) return null;
  return {
    code: bounded(error.code || 'UNKNOWN_ERROR'),
    message: bounded(error.message || 'Unknown error', MESSAGE_MAX),
    transport: error.transport ? bounded(error.transport) : null,
  };
}

function activityItem(group, date) {
  const contexts = group.contexts
    .filter((context) => context.date === date)
    .sort(compareActivityContext);
  if (!contexts.length) return null;
  return {
    kind: group.taskRef ? 'task' : 'untracked',
    source: 'observed',
    taskRef: group.taskRef,
    title: group.title,
    contexts,
  };
}

function isAgendaLimitation(scope, code) {
  if (scope === 'calendar-capacity') return false;
  if (scope === 'planning-config') return code === 'INVALID_TIME_ZONE';
  if (code === 'AVAILABILITY_POLICY_UNSUPPORTED' || code === 'CALENDAR_LIST_FAILED') return false;
  return true;
}

function normalizeCalendar(calendar, expectedDate, fallbackTimeZone, limitations) {
  if (!isRecord(calendar) || calendar.enabled !== true) return null;
  let agendaLimitations = 0;
  for (const item of Array.isArray(calendar.limitations) ? calendar.limitations : []) {
    if (!isRecord(item)) continue;
    const normalized = {
      scope: bounded(item.scope) || 'calendar',
      code: bounded(item.code) || 'PARTIAL_RESULT',
      message: bounded(item.message, MESSAGE_MAX) || 'Calendar evidence is incomplete.',
    };
    if (!isAgendaLimitation(normalized.scope, normalized.code)) continue;
    agendaLimitations++;
    limitations.set(`calendar:${normalized.scope}:${normalized.code}:${normalized.message}`, normalized);
  }

  const timeZone = oneLine(calendar.timeZone) || fallbackTimeZone;
  const timeZoneValid = validTimeZone(timeZone);
  if (!timeZoneValid) {
    limitations.set('calendar:invalid-timezone', {
      scope: 'calendar', code: 'INVALID_TIME_ZONE',
      message: 'Calendar returned an invalid timezone; event times are unavailable.',
    });
  }
  const day = Array.isArray(calendar.days)
    ? calendar.days.find((entry) => isRecord(entry) && entry.date === expectedDate)
    : null;
  const rawAgenda = Array.isArray(day?.agenda) ? day.agenda : [];
  let invalidEvents = 0;
  const items = timeZoneValid ? rawAgenda.flatMap((event) => {
    const startMs = Number(event?.startMs);
    const endMs = Number(event?.endMs);
    if (!isRecord(event) || !Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
      invalidEvents++;
      return [];
    }
    return [{
      // planning-core's bound, applied at normalization so the JSON format
      // carries the same bounded title the text formats render.
      title: compactText(event.title, AGENDA_TITLE_MAX) || 'Busy',
      startMs,
      endMs,
      allDay: event.allDay === true,
      kind: bounded(event.kind) || 'meeting',
      responseStatus: bounded(event.responseStatus) || null,
    }];
  }).sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs || compareText(a.title, b.title)) : [];
  if (invalidEvents > 0) {
    limitations.set('calendar:invalid-events', {
      scope: 'calendar', code: 'EVENT_DATA_PARTIAL',
      message: `${invalidEvents} Calendar event${invalidEvents === 1 ? '' : 's'} had an invalid shape and ${invalidEvents === 1 ? 'was' : 'were'} ignored.`,
    });
  }
  return {
    enabled: true,
    date: expectedDate,
    timeZone: timeZoneValid ? timeZone : fallbackTimeZone,
    mode: ['agenda', 'availability'].includes(calendar.mode) ? calendar.mode : null,
    complete: calendar.agendaComplete === true && Boolean(day) && timeZoneValid && invalidEvents === 0,
    partial: agendaLimitations > 0 || invalidEvents > 0 || !timeZoneValid,
    items,
  };
}

const GITHUB_REVIEW_STATES = new Set(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED']);

function normalizeGithubReviews(value, limitations) {
  if (!isRecord(value) || value.enabled !== true) {
    return { enabled: false, ok: true, partial: false, viewer: null, items: [] };
  }
  let limitationCount = 0;
  for (const item of Array.isArray(value.limitations) ? value.limitations : []) {
    if (!isRecord(item)) continue;
    const normalized = {
      scope: bounded(item.scope) || 'github-reviews',
      code: bounded(item.code) || 'PARTIAL_RESULT',
      message: bounded(item.message, MESSAGE_MAX) || 'GitHub review evidence is incomplete.',
    };
    limitations.set(`github-reviews:${normalized.scope}:${normalized.code}:${normalized.message}`, normalized);
    limitationCount++;
  }

  const byId = new Map();
  let invalidCount = 0;
  for (const review of Array.isArray(value.reviews) ? value.reviews : []) {
    if (!isRecord(review)) {
      invalidCount++;
      continue;
    }
    const id = oneLine(review.id);
    const occurredAtMs = review.occurredAtMs;
    const repository = bounded(review.repository).toLowerCase();
    const number = review.number;
    const title = bounded(review.title);
    const url = bounded(review.url, URL_MAX);
    const state = oneLine(review.state).toUpperCase();
    if (!id || !Number.isFinite(occurredAtMs) || !repository || !/^[^#/\s]+\/[^#/\s]+$/.test(repository)
      || !Number.isInteger(number) || number < 1 || !title || !url || !GITHUB_REVIEW_STATES.has(state)) {
      invalidCount++;
      continue;
    }
    if (!byId.has(id)) byId.set(id, { id, occurredAtMs, repository, number, title, url, state });
  }
  if (invalidCount > 0) {
    limitations.set('github-reviews:invalid-items', {
      scope: 'github-reviews', code: 'INVALID_REVIEW_DATA',
      message: `${invalidCount} GitHub review${invalidCount === 1 ? '' : 's'} had an invalid shape and ${invalidCount === 1 ? 'was' : 'were'} ignored.`,
    });
    limitationCount++;
  }
  if (value.ok !== true && limitationCount === 0) {
    limitations.set('github-reviews:incomplete', {
      scope: 'github-reviews', code: 'PARTIAL_RESULT', message: 'GitHub review evidence is incomplete.',
    });
    limitationCount++;
  }
  return {
    enabled: true,
    ok: value.ok === true && value.partial !== true && limitationCount === 0,
    partial: value.partial === true || value.ok !== true || limitationCount > 0,
    viewer: bounded(value.viewer) || null,
    items: [...byId.values()].sort((a, b) => (
      a.occurredAtMs - b.occurredAtMs
        || compareText(a.repository, b.repository)
        || a.number - b.number
        || compareText(a.id, b.id)
    )),
  };
}

function githubReviewItemsForDate(reviews, date, timeZone) {
  const groups = new Map();
  for (const review of reviews) {
    if (dateInTimeZone(review.occurredAtMs, timeZone) !== date) continue;
    const key = JSON.stringify([review.repository, review.number]);
    if (!groups.has(key)) {
      groups.set(key, {
        kind: 'review', source: 'github', repository: review.repository, number: review.number,
        title: review.title, url: review.url, reviewCount: 0, states: [],
        firstTs: review.occurredAtMs, lastTs: review.occurredAtMs,
      });
    }
    const group = groups.get(key);
    group.reviewCount++;
    if (!group.states.includes(review.state)) group.states.push(review.state);
    group.title = review.title;
    group.url = review.url;
    group.firstTs = Math.min(group.firstTs, review.occurredAtMs);
    group.lastTs = Math.max(group.lastTs, review.occurredAtMs);
  }
  return [...groups.values()].sort((a, b) => (
    compareText(a.repository, b.repository) || a.number - b.number || a.firstTs - b.firstTs
  ));
}

export function buildStandupDocument({
  summary, records, plans = [], template = {}, calendar = null, githubReviews = null,
}) {
  const normalizedTemplate = normalizeTemplate(template);
  if (!isRecord(summary) || typeof summary.today !== 'string' || typeof summary.yesterday !== 'string') {
    throw new Error('Standup summary is missing calendar metadata');
  }
  // Fail crisply at the boundary: date bucketing below needs a real zone,
  // and an invalid one would otherwise surface as an incidental throw deep
  // inside review grouping or calendar rendering.
  validateTimeZone(summary.reportingTimeZone, 'standup reporting timezone');
  if (!Array.isArray(records)) throw new Error('Standup records must be an array');

  const taskGroups = new Map();
  const untrackedGroups = new Map();
  const taskFacts = new Map();
  const taskFactKeysByRef = new Map();
  const blockers = new Map();
  const pullRequests = new Map();
  const limitations = new Map();
  const contextTransports = [];
  const taskTransports = [];
  const calendarEvidence = normalizeCalendar(calendar, summary.today, summary.reportingTimeZone, limitations);
  const githubReviewEvidence = normalizeGithubReviews(githubReviews, limitations);

  for (const record of records) {
    const taskRef = record.taskRef || null;
    // Records carry the checkout root that resolved their task ref. The
    // shared report identity scopes only Markdown; other providers remain
    // global across worktrees.
    const taskKey = refKey(taskRef, record.repo);
    const groupKey = taskKey || JSON.stringify([record.repo, record.branch ?? null]);
    const target = taskKey ? taskGroups : untrackedGroups;
    if (!target.has(groupKey)) {
      const fetchedTitle = taskRef ? bounded(record.task?.title) : '';
      target.set(groupKey, {
        taskRef,
        title: taskRef ? fetchedTitle || refLabel(taskRef) : null,
        // Comparing against refLabel would never match once a canonical
        // group merges casing variants of the same ref — track the
        // placeholder state explicitly instead of inferring it from text.
        titleIsPlaceholder: taskRef ? !fetchedTitle : false,
        contexts: [],
      });
    }
    const group = target.get(groupKey);
    if (record.task?.title && group.titleIsPlaceholder) {
      group.title = bounded(record.task.title);
      group.titleIsPlaceholder = false;
    }
    for (const activity of record.activityByDate || []) {
      group.contexts.push({
        date: activity.date,
        repoPath: record.repo,
        repository: displayRepo(record.repo),
        branch: bounded(record.branch || '(detached)'),
        fileCount: activity.fileCount,
        eventCount: activity.eventCount ?? activity.fileCount,
        eventKinds: [...(activity.eventKinds || [])].map((kind) => bounded(kind)).sort(compareText),
        tools: [...(activity.tools || [])].map((tool) => bounded(tool)).sort(compareText),
        firstTs: activity.firstTs,
        lastTs: activity.lastTs,
      });
    }

    if (taskKey && record.task) {
      taskFacts.set(taskKey, record.task);
      const unscopedRefKey = taskRefIdentityKey(taskRef);
      if (!taskFactKeysByRef.has(unscopedRefKey)) taskFactKeysByRef.set(unscopedRefKey, new Set());
      taskFactKeysByRef.get(unscopedRefKey).add(taskKey);
      const evidence = taskBlockedEvidence(record.task, record.blockedAlias);
      if (evidence && !blockers.has(taskKey)) {
        blockers.set(taskKey, { taskRef, title: bounded(record.task.title) || refLabel(taskRef), evidence });
      }
      const limitation = providerLimitation(record.task);
      if (limitation) limitations.set(`provider:${record.task.ref.provider}`, {
        scope: record.task.ref.provider,
        code: 'PROVIDER_LIMITATION',
        message: limitation,
      });
    }

    if (record.prHint && ['OPEN', 'open'].includes(record.prHint.state)
      && ['failing', 'pending'].includes(record.prHint.ciStatus)
      && Number.isInteger(record.prHint.number) && record.prHint.number >= 1) {
      const key = record.prHint.url || `${record.repo}#${record.prHint.number}`;
      pullRequests.set(key, {
        number: record.prHint.number,
        title: bounded(record.prHint.title),
        url: bounded(record.prHint.url, URL_MAX),
        ciStatus: bounded(record.prHint.ciStatus),
        isDraft: Boolean(record.prHint.isDraft),
        repository: displayRepo(record.repo),
        taskRef,
      });
    }

    const contextTransport = {
      repo: record.repo,
      branch: record.branch ?? null,
      ok: record.contextOk !== false,
      error: normalizedError(record.contextError),
    };
    contextTransports.push(contextTransport);
    if (!contextTransport.ok) {
      limitations.set(`context:${record.repo}:${record.branch}`, {
        scope: `${displayRepo(record.repo)} / ${bounded(record.branch || '(detached)')}`,
        code: contextTransport.error?.code || 'CONTEXT_ERROR',
        message: contextTransport.error?.message || 'Repository context was unavailable.',
      });
    }
    if (record.prHintError) {
      const error = normalizedError(record.prHintError);
      limitations.set(`pr:${record.repo}:${record.branch}`, {
        scope: `${displayRepo(record.repo)} / ${bounded(record.branch || '(detached)')}`,
        code: error.code,
        message: bounded(`Pull request evidence is partial: ${error.message}`, MESSAGE_MAX),
      });
    }
    if (record.taskTransport) {
      const attemptedTaskRef = record.taskTransport.taskRef || taskRef;
      const transport = {
        repo: record.repo,
        branch: record.branch ?? null,
        taskRef: attemptedTaskRef,
        ok: record.taskTransport.ok !== false,
        error: normalizedError(record.taskTransport.error),
      };
      taskTransports.push(transport);
      if (!transport.ok) {
        const attemptedKey = attemptedTaskRef ? refKey(attemptedTaskRef, record.repo) : null;
        limitations.set(`task:${attemptedKey ?? 'none'}:${record.repo}:${record.branch ?? ''}`, {
          scope: attemptedTaskRef
            ? `${displayRepo(record.repo)} / ${bounded(record.branch || '(detached)')} / ${refLabel(attemptedTaskRef)}`
            : `${displayRepo(record.repo)} / ${bounded(record.branch || '(detached)')}`,
          code: transport.error?.code || 'TASK_READ_ERROR',
          message: bounded(`Task evidence is partial: ${transport.error?.message || 'task lookup failed'}`, MESSAGE_MAX),
        });
      }
    }
  }

  const groups = [...taskGroups.values()].sort((a, b) => (
    compareText(a.title, b.title) || compareText(refLabel(a.taskRef), refLabel(b.taskRef))
  ));
  // Live activity summaries only produce records with at least one date
  // bucket, but this exported builder also accepts integration-provided
  // records. Keep empty groups out of activity sorting while retaining their
  // transport and limitation evidence collected above.
  const untracked = [...untrackedGroups.values()]
    .filter((group) => group.contexts.length > 0)
    .sort((a, b) => compareActivityContext(a.contexts[0], b.contexts[0]));
  const forDate = (date) => [...groups, ...untracked].map((group) => activityItem(group, date)).filter(Boolean);

  const yesterdayReviews = githubReviewItemsForDate(
    githubReviewEvidence.items, summary.yesterday, summary.reportingTimeZone,
  );
  const todayReviews = githubReviewItemsForDate(
    githubReviewEvidence.items, summary.today, summary.reportingTimeZone,
  );
  const yesterdayItems = [...forDate(summary.yesterday), ...yesterdayReviews];
  const todayObserved = [...forDate(summary.today), ...todayReviews];
  const todayPlans = normalizePlans(plans).map((plan) => {
    const directFactKey = plan.taskRef ? refKey(plan.taskRef) : null;
    const factKeys = plan.taskRef ? taskFactKeysByRef.get(taskRefIdentityKey(plan.taskRef)) : null;
    // Plans have no checkout field. A global provider can use its direct
    // identity; a Markdown plan is enriched only if exactly one report scope
    // supplied facts for the relative reference.
    const task = directFactKey
      ? taskFacts.get(directFactKey)
      : factKeys?.size === 1 ? taskFacts.get([...factKeys][0]) : null;
    return {
      kind: plan.taskRef ? 'task' : 'untracked',
      source: 'explicit',
      taskRef: plan.taskRef,
      title: task ? bounded(task.title) : plan.taskRef ? refLabel(plan.taskRef) : null,
      text: bounded(plan.text, MESSAGE_MAX),
    };
  });

  const blockerItems = [...blockers.values()].sort((a, b) => compareText(a.title, b.title));
  const prItems = [...pullRequests.values()].sort((a, b) => compareText(a.repository, b.repository) || a.number - b.number);
  const limitationItems = [...limitations.values()].sort((a, b) => compareText(a.scope, b.scope) || compareText(a.code, b.code));

  const rawSections = {
    yesterday: { id: 'yesterday', heading: normalizedTemplate.headings.yesterday, date: summary.yesterday, items: yesterdayItems },
    today: { id: 'today', heading: normalizedTemplate.headings.today, date: summary.today, items: [...todayObserved, ...todayPlans] },
    calendar: {
      id: 'calendar', heading: normalizedTemplate.headings.calendar,
      date: summary.today, timeZone: calendarEvidence?.timeZone || summary.reportingTimeZone,
      mode: calendarEvidence?.mode || null, complete: calendarEvidence?.complete === true,
      items: calendarEvidence?.items || [],
    },
    blockers: { id: 'blockers', heading: normalizedTemplate.headings.blockers, items: blockerItems },
    pullRequests: { id: 'pullRequests', heading: normalizedTemplate.headings.pullRequests, items: prItems },
    limitations: { id: 'limitations', heading: normalizedTemplate.headings.limitations, items: limitationItems },
  };
  const sections = normalizedTemplate.sectionOrder
    .filter((id) => id === 'calendar'
      ? normalizedTemplate.optionalSections.calendar && calendarEvidence?.enabled === true
      : !OPTIONAL_SECTION_IDS.has(id)
        || (normalizedTemplate.optionalSections[id] && rawSections[id].items.length > 0))
    .map((id) => rawSections[id]);

  const partial = contextTransports.some((item) => !item.ok)
    || taskTransports.some((item) => !item.ok)
    || records.some((item) => Boolean(item.prHintError))
    || githubReviewEvidence.partial === true
    || calendarEvidence?.partial === true
    || (calendarEvidence?.enabled === true && calendarEvidence.complete !== true);
  return {
    schemaVersion: 1,
    date: summary.today,
    reportingTimeZone: summary.reportingTimeZone,
    window: {
      mode: summary.windowMode,
      yesterday: summary.yesterday,
      today: summary.today,
      startOfYesterday: summary.startOfYesterday,
      startOfToday: summary.startOfToday,
    },
    partial,
    sections,
    transports: {
      activity: { ok: true, activityDirectory: summary.activityDirectory },
      contexts: contextTransports,
      tasks: taskTransports,
      githubReviews: {
        enabled: githubReviewEvidence.enabled,
        ok: githubReviewEvidence.ok,
        partial: githubReviewEvidence.partial,
        viewer: githubReviewEvidence.viewer,
      },
      calendar: calendarEvidence ? {
        enabled: true,
        ok: calendarEvidence.complete,
        partial: calendarEvidence.partial || !calendarEvidence.complete,
        mode: calendarEvidence.mode,
        timeZone: calendarEvidence.timeZone,
      } : { enabled: false, ok: true, partial: false, mode: null, timeZone: null },
    },
  };
}

function markdown(value) {
  return oneLine(value).replace(/([\\`*_[\]{}()#+\-.!|>~])/g, '\\$1');
}

// Slack decodes only &, < and > entities. Its other mrkdwn delimiters have no
// reliable escape character, so use visually equivalent full-width glyphs for
// untrusted text to prevent titles/headings from opening markup or mentions.
function slack(value) {
  return oneLine(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\*/g, '＊').replace(/_/g, '＿').replace(/~/g, '～').replace(/`/g, '｀');
}

function plain(value) {
  return oneLine(value);
}

function taskDisplay(item, escape) {
  const reference = refLabel(item.taskRef);
  const title = oneLine(item.title);
  if (!title || title === reference) return escape(reference);
  return `${escape(title)} (${escape(reference)})`;
}

function activityLines(section, escape, bullet = '-') {
  if (!section.items.length) {
    const message = section.id === 'today'
      ? 'No observed activity or explicit plans.'
      : 'No observed activity.';
    return [`${bullet} ${message}`];
  }
  const lines = [];
  for (const item of section.items) {
    if (item.kind === 'review') {
      const stateLabels = item.states.map((state) => ({
        APPROVED: 'approved',
        CHANGES_REQUESTED: 'changes requested',
        COMMENTED: 'commented',
        DISMISSED: 'dismissed',
      })[state] || 'reviewed');
      const detail = item.reviewCount === 1
        ? stateLabels[0]
        : `${item.reviewCount} reviews (${stateLabels.join(', ')})`;
      lines.push(`${bullet} [reviewed] ${escape(item.repository)} #${item.number}: ${escape(item.title)} — ${escape(detail)}${item.url ? ` — ${escape(item.url)}` : ''}`);
      continue;
    }
    if (item.source === 'explicit') {
      const task = item.taskRef ? ` — ${taskDisplay(item, escape)}` : '';
      lines.push(`${bullet} [planned, explicitly supplied] ${escape(item.text)}${task}`);
      continue;
    }
    const label = item.taskRef
      ? taskDisplay(item, escape)
      : 'Untracked work';
    lines.push(`${bullet} [observed] ${label}`);
    for (const context of item.contexts) {
      const onlyFileEdits = context.eventKinds.length === 0 || context.eventKinds.every((kind) => kind === 'file-edit');
      const activity = onlyFileEdits
        ? `${context.fileCount} ${context.fileCount === 1 ? 'file' : 'files'}`
        : context.fileCount === 0
          ? `${context.eventCount} ${context.eventCount === 1 ? 'event' : 'events'} (${context.eventKinds.map(escape).join(', ')})`
          : `${context.fileCount} ${context.fileCount === 1 ? 'file' : 'files'}; ${context.eventCount} events (${context.eventKinds.map(escape).join(', ')})`;
      lines.push(`  ${bullet} ${escape(context.repository)} / ${escape(context.branch)} — ${activity}`);
    }
  }
  return lines;
}

function calendarLines(section, escape, bullet = '-') {
  const lines = [];
  if (!section.complete) lines.push(`${bullet} Calendar evidence is incomplete.`);
  if (!section.items.length) {
    if (section.complete) lines.push(`${bullet} No scheduled events.`);
    return lines;
  }
  for (const item of section.items) {
    // The shared agenda rule (planning-core); only the escaping and the
    // template's bullet are this renderer's own.
    const { time, title, kind, tentative } = agendaEventParts(item, section.timeZone);
    lines.push(`${bullet} ${escape(time)} ${escape(title)}${kind ? ` — ${escape(kind)}` : ''}${tentative ? ' — tentative' : ''}`);
  }
  return lines;
}

function sectionLines(section, escape, bullet = '-') {
  if (['yesterday', 'today'].includes(section.id)) return activityLines(section, escape, bullet);
  if (section.id === 'calendar') return calendarLines(section, escape, bullet);
  if (section.id === 'blockers') return section.items.map((item) => (
    `${bullet} ${taskDisplay(item, escape)} — ${escape(item.evidence.type)}: ${escape(item.evidence.value)}`
  ));
  if (section.id === 'pullRequests') return section.items.map((item) => {
    const task = item.taskRef ? ` — ${escape(refLabel(item.taskRef))}` : '';
    return `${bullet} ${escape(item.repository)} #${escape(String(item.number))}: ${escape(item.title)} — ${escape(item.ciStatus)} checks${task}${item.url ? ` — ${escape(item.url)}` : ''}`;
  });
  return section.items.map((item) => `${bullet} ${escape(item.scope)} [${escape(item.code)}] — ${escape(item.message)}`);
}

function sectionHeading(document, section, escape, zoneEscape = escape) {
  const zone = section.id === 'calendar' && section.timeZone !== document.reportingTimeZone
    ? ` (${zoneEscape(section.timeZone)})`
    : '';
  return `${escape(section.heading)}${zone}`;
}

function renderPlain(document) {
  const lines = [`Standup — ${plain(document.date)} (${plain(document.reportingTimeZone)})`];
  for (const section of document.sections) {
    lines.push('', sectionHeading(document, section, plain), ...sectionLines(section, plain));
  }
  return `${lines.join('\n')}\n`;
}

function renderMarkdown(document) {
  const lines = [`# Standup — ${markdown(document.date)} (${markdown(document.reportingTimeZone)})`];
  for (const section of document.sections) {
    lines.push('', `## ${sectionHeading(document, section, markdown)}`, ...sectionLines(section, markdown));
  }
  return `${lines.join('\n')}\n`;
}

function renderSlack(document) {
  // Date and timezone are validated system metadata, not untrusted content;
  // keep the canonical IANA identifier byte-for-byte in copy-ready output.
  const lines = [`Standup — ${plain(document.date)} (${plain(document.reportingTimeZone)})`];
  for (const section of document.sections) {
    lines.push('', sectionHeading(document, section, slack, plain), ...sectionLines(section, slack, '•'));
  }
  return `${lines.join('\n')}\n`;
}

export function renderStandup(document, format) {
  validateStandupFormat(format);
  if (format === 'json') return `${JSON.stringify(document, null, 2)}\n`;
  if (format === 'plain') return renderPlain(document);
  if (format === 'markdown') return renderMarkdown(document);
  if (format === 'slack') return renderSlack(document);
  throw new Error(`Unsupported standup format: ${format}`);
}
