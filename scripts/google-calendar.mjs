import { createHash } from 'node:crypto';
import { addCalendarDays, zonedDateTimeToMs } from './timezone.mjs';
import { isRecord } from './records.js';
import { classifyGoogleAccessFailure, googleErrorMessage, googleFetchJson, resolveGoogleAccess } from './google-calendar-auth.mjs';
import { compact } from './text.mjs';

const DEFAULT_API_BASE = 'https://www.googleapis.com/calendar/v3';
export const GOOGLE_MAX_PAGES = 20;

function apiBase() {
  const value = process.env.DALE_GOOGLE_API_BASE || DEFAULT_API_BASE;
  const parsed = new URL(value);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname))) {
    throw new Error('Google Calendar API base must use HTTPS');
  }
  return value.replace(/\/$/, '');
}

async function googleRequest(pathname, {
  accessToken,
  method = 'GET',
  query = null,
  body = null,
  fetchFn = globalThis.fetch,
} = {}) {
  const url = new URL(`${apiBase()}${pathname}`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) value.forEach((entry) => url.searchParams.append(key, String(entry)));
      else url.searchParams.set(key, String(value));
    }
  }
  const reply = await googleFetchJson(url, {
    fetchFn,
    label: 'Google Calendar',
    method,
    headers: {
      authorization: `Bearer ${accessToken}`,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!reply.ok) {
    const error = new Error(googleErrorMessage(reply.status, reply.body));
    // The shared access classifier uses HTTP status to distinguish provider
    // outages from an authorization failure when Google returns generic text.
    error.status = reply.status;
    throw error;
  }
  return reply.body;
}

export async function listGoogleCalendars(accessToken, { fetchFn = globalThis.fetch } = {}) {
  const entries = [];
  let pageToken = null;
  for (let page = 0; page < GOOGLE_MAX_PAGES; page++) {
    const response = await googleRequest('/users/me/calendarList', {
      accessToken, fetchFn, query: { maxResults: 250, pageToken },
    });
    if (!Array.isArray(response.items)) throw new Error('Google Calendar list returned an unexpected shape');
    for (const item of response.items) {
      if (!isRecord(item) || typeof item.id !== 'string') continue;
      entries.push({
        id: item.id,
        summary: compact(item.summaryOverride || item.summary || item.id, 200),
        primary: item.primary === true,
        selected: item.selected !== false,
        accessRole: compact(item.accessRole || '', 40) || null,
        timeZone: compact(item.timeZone || '', 100) || null,
      });
    }
    pageToken = typeof response.nextPageToken === 'string' ? response.nextPageToken : null;
    if (!pageToken) return entries;
  }
  throw new Error('Google Calendar list exceeded the pagination safety limit');
}

export async function verifyGoogleCalendarModeAccess(accessToken, mode, {
  fetchFn = globalThis.fetch,
  now = Date.now(),
  calendarIds = ['primary'],
} = {}) {
  const startMs = now;
  const endMs = startMs + 60_000;
  const requestedCalendarIds = [...new Set(
    Array.isArray(calendarIds) ? calendarIds.filter((calendarId) => typeof calendarId === 'string' && calendarId) : [],
  )];
  if (!requestedCalendarIds.length) requestedCalendarIds.push('primary');
  if (mode === 'availability') {
    const freeBusy = await queryFreeBusy(requestedCalendarIds, {
      accessToken, startMs, endMs, timeZone: 'UTC', fetchFn,
    });
    if (!freeBusy.complete) {
      const detail = freeBusy.limitations.map((item) => `${item.scope}: ${item.message}`).join('; ')
        || 'Calendar availability could not be read completely';
      throw new Error(`Google Calendar FreeBusy probe was incomplete: ${detail}`);
    }
    return;
  }
  if (mode !== 'agenda') throw new Error('Google Calendar connection has an unsupported mode; reconnect it');
  await Promise.all(requestedCalendarIds.map(async (calendarId) => {
    const response = await googleRequest(`/calendars/${encodeURIComponent(calendarId)}/events`, {
      accessToken,
      fetchFn,
      query: {
        timeMin: new Date(startMs).toISOString(),
        timeMax: new Date(endMs).toISOString(),
        singleEvents: true,
        orderBy: 'startTime',
        showDeleted: false,
        maxResults: 1,
        timeZone: 'UTC',
      },
    });
    if (!Array.isArray(response.items)) throw new Error('Google Calendar events returned an unexpected shape');
  }));
}

async function listEventsForCalendar(calendarId, { accessToken, startMs, endMs, timeZone, fetchFn }) {
  const items = [];
  let pageToken = null;
  for (let page = 0; page < GOOGLE_MAX_PAGES; page++) {
    const response = await googleRequest(`/calendars/${encodeURIComponent(calendarId)}/events`, {
      accessToken,
      fetchFn,
      query: {
        timeMin: new Date(startMs).toISOString(),
        timeMax: new Date(endMs).toISOString(),
        singleEvents: true,
        orderBy: 'startTime',
        showDeleted: false,
        maxResults: 2500,
        timeZone,
        pageToken,
      },
    });
    if (!Array.isArray(response.items)) throw new Error('Google Calendar events returned an unexpected shape');
    items.push(...response.items);
    pageToken = typeof response.nextPageToken === 'string' ? response.nextPageToken : null;
    if (!pageToken) return items;
  }
  throw new Error(`Calendar ${calendarId} exceeded the pagination safety limit`);
}

async function queryFreeBusy(calendarIds, { accessToken, startMs, endMs, timeZone, fetchFn }) {
  const response = await googleRequest('/freeBusy', {
    accessToken,
    fetchFn,
    method: 'POST',
    body: {
      timeMin: new Date(startMs).toISOString(),
      timeMax: new Date(endMs).toISOString(),
      timeZone,
      items: calendarIds.map((id) => ({ id })),
    },
  });
  if (!isRecord(response.calendars)) throw new Error('Google Calendar free/busy returned an unexpected shape');
  const intervals = [];
  const limitations = [];
  for (const calendarId of calendarIds) {
    const result = response.calendars[calendarId];
    const problems = [];
    if (!isRecord(result)) {
      problems.push('calendar result was missing or malformed');
    } else {
      if (result.errors !== undefined && !Array.isArray(result.errors)) problems.push('errors field was malformed');
      else if (result.errors?.length) {
        problems.push(...result.errors.map((error) => error?.reason || error?.domain || 'unknown error'));
      }
      if (!Array.isArray(result.busy)) problems.push('busy intervals were missing or malformed');
      else for (const [index, busy] of result.busy.entries()) {
        const startMs = Date.parse(busy?.start);
        const endMs = Date.parse(busy?.end);
        if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
          problems.push(`busy interval ${index} was malformed`);
          continue;
        }
        intervals.push({
          id: `freebusy-${createHash('sha256').update(`${calendarId}\n${busy.start}\n${busy.end}\n${index}`).digest('hex').slice(0, 24)}`,
          calendarId,
          calendarSummary: null,
          title: null,
          startMs,
          endMs,
          allDay: false,
          eventType: 'default',
          kind: 'busy',
          busy: true,
          transparency: 'opaque',
          responseStatus: null,
          source: 'freebusy',
        });
      }
    }
    if (problems.length) {
      limitations.push({
        scope: `calendar:${compact(calendarId, 200)}`,
        code: 'FREE_BUSY_PARTIAL',
        message: compact(problems.join(', '), 500),
      });
    }
  }
  return { events: intervals, limitations, complete: limitations.length === 0 };
}

function eventDateTimeMs(value, timeZone) {
  if (typeof value !== 'string') return NaN;
  if (/(?:[zZ]|[+-]\d{2}:\d{2})$/.test(value)) return Date.parse(value);
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/.exec(value);
  if (!match) return NaN;
  const seconds = Number(match[3] || 0);
  if (seconds > 59) return NaN;
  const milliseconds = Number(`${match[4] || ''}000`.slice(0, 3));
  return zonedDateTimeToMs(match[1], match[2], timeZone) + seconds * 1000 + milliseconds;
}

function eventTimes(raw, fallbackTimeZone) {
  const allDay = typeof raw?.start?.date === 'string'
    && typeof raw?.end?.date === 'string'
    && raw.start.dateTime === undefined
    && raw.end.dateTime === undefined;
  if (allDay) {
    const startDate = raw.start.date;
    const endDate = raw.end.date;
    // RFC 5545 / Google Calendar all-day dates are floating local dates; anchor
    // them to the planning timezone rather than an event's originating timeZone
    // so an all-day event cannot spill across midnight onto two planning days.
    return {
      startMs: zonedDateTimeToMs(startDate, '00:00', fallbackTimeZone),
      endMs: zonedDateTimeToMs(endDate, '00:00', fallbackTimeZone),
      allDay: true,
    };
  }
  const timed = typeof raw?.start?.dateTime === 'string'
    && typeof raw?.end?.dateTime === 'string'
    && raw.start.date === undefined
    && raw.end.date === undefined;
  if (!timed) return { startMs: NaN, endMs: NaN, allDay: false };
  const startTimeZone = raw?.start?.timeZone || fallbackTimeZone;
  const endTimeZone = raw?.end?.timeZone || raw?.start?.timeZone || fallbackTimeZone;
  const startMs = eventDateTimeMs(raw?.start?.dateTime, startTimeZone);
  const endMs = eventDateTimeMs(raw?.end?.dateTime, endTimeZone);
  return { startMs, endMs, allDay: false };
}

function eventKind(raw) {
  if (raw.eventType === 'focusTime') return 'focus-time';
  if (raw.eventType === 'outOfOffice') return 'out-of-office';
  if (raw.eventType === 'workingLocation') return 'working-location';
  if (raw.eventType === 'birthday') return 'birthday';
  return 'meeting';
}

function selfResponse(raw) {
  const self = Array.isArray(raw.attendees) ? raw.attendees.find((attendee) => attendee?.self === true) : null;
  return typeof self?.responseStatus === 'string' ? self.responseStatus : null;
}

function blocksTime({ raw, kind, allDay, responseStatus, planning }) {
  if (raw.status === 'cancelled' || raw.transparency === 'transparent' || responseStatus === 'declined') return false;
  if (responseStatus === 'tentative' && !planning.tentativeEventsBlockTime) return false;
  if (kind === 'working-location' || kind === 'birthday') return false;
  if (allDay && kind === 'meeting' && !planning.allDayDefaultEventsBlockTime) return false;
  return true;
}

function normalizeEvent(raw, { calendarId, calendarSummary, timeZone, planning, includeTitle, capacityCalendar }) {
  if (!isRecord(raw)) return { event: null, error: 'returned event was not an object' };
  const responseStatus = selfResponse(raw);
  if (raw.status === 'cancelled' || responseStatus === 'declined') return { event: null, error: null };
  let times;
  try {
    times = eventTimes(raw, timeZone);
  } catch {
    return { event: null, error: 'returned event had invalid start or end data' };
  }
  if (!Number.isFinite(times.startMs) || !Number.isFinite(times.endMs) || times.endMs < times.startMs) {
    return { event: null, error: 'returned event had missing, unsupported, or non-increasing start/end data' };
  }
  // Google Calendar validly returns zero-duration milestones/reminders (start === end)
  // and 0-day all-day entries without DTEND. They occupy no time and must not
  // poison capacity with EVENT_DATA_PARTIAL: drop 0-day all-day placeholders
  // cleanly and keep timed point-in-time events as non-blocking agenda entries.
  const zeroDuration = times.endMs === times.startMs;
  if (zeroDuration && times.allDay) return { event: null, error: null };
  const kind = eventKind(raw);
  const busy = !zeroDuration && capacityCalendar && blocksTime({ raw, kind, allDay: times.allDay, responseStatus, planning });
  return {
    event: {
      id: typeof raw.id === 'string' ? raw.id : null,
      iCalUID: typeof raw.iCalUID === 'string' ? raw.iCalUID : null,
      calendarId,
      calendarSummary,
      title: includeTitle ? (compact(raw.summary || (kind === 'out-of-office' ? 'Out of office' : 'Busy'), 300) || 'Busy') : null,
      startMs: times.startMs,
      endMs: times.endMs,
      allDay: times.allDay,
      eventType: typeof raw.eventType === 'string' ? raw.eventType : 'default',
      kind,
      busy,
      transparency: raw.transparency === 'transparent' ? 'transparent' : 'opaque',
      responseStatus,
      source: 'events',
    },
    error: null,
  };
}

function dedupeEvents(events) {
  const byKey = new Map();
  for (const event of events) {
    const identity = event.iCalUID || `${event.calendarId}:${event.id || ''}`;
    const key = `${identity}\n${event.startMs}\n${event.endMs}`;
    const previous = byKey.get(key);
    if (!previous) {
      byKey.set(key, { ...event, calendarIds: [event.calendarId] });
      continue;
    }
    previous.busy ||= event.busy;
    if (!previous.title && event.title) previous.title = event.title;
    if (!previous.calendarIds.includes(event.calendarId)) previous.calendarIds.push(event.calendarId);
  }
  return [...byKey.values()].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs || String(a.title || '').localeCompare(String(b.title || '')));
}

function limitation(scope, code, error) {
  return { scope, code, message: compact(error?.message || error || 'unknown error', 500) };
}

export async function collectGoogleCalendar({
  config,
  startDate,
  days,
  fetchFn = globalThis.fetch,
  resolveAccess = resolveGoogleAccess,
} = {}) {
  const timeZone = config.planning.timeZone;
  const startMs = zonedDateTimeToMs(startDate, '00:00', timeZone);
  const endMs = zonedDateTimeToMs(addCalendarDays(startDate, days), '00:00', timeZone);
  const collectionStartMs = startMs - config.planning.meetingBuffer.afterMinutes * 60_000;
  const collectionEndMs = endMs + config.planning.meetingBuffer.beforeMinutes * 60_000;
  const limitations = [];
  let access;
  try {
    access = await resolveAccess(config.profile, { fetchFn });
  } catch (error) {
    // A refresh that died on the network is a transport failure, not a
    // revoked grant: telling the user to reconnect a healthy connection
    // sends them to fix the wrong thing. The shared classifier decides.
    const classified = classifyGoogleAccessFailure(error);
    const code = classified.code === 'TRANSPORT_ERROR' ? 'TRANSPORT_ERROR' : 'AUTH_REQUIRED';
    return {
      ok: false, partial: true, capacityComplete: false, agendaComplete: false,
      mode: null, calendars: [], events: [], limitations: [limitation('google-calendar', code, error)],
    };
  }

  let calendars = [];
  try {
    calendars = await listGoogleCalendars(access.accessToken, { fetchFn });
  } catch (error) {
    limitations.push(limitation('google-calendar', 'CALENDAR_LIST_FAILED', error));
  }
  const primary = calendars.find((entry) => entry.primary);
  const metadata = new Map(calendars.map((entry) => [entry.id, entry]));
  if (primary) metadata.set('primary', primary);
  const configuredCalendarIds = new Set([...config.availabilityCalendars, ...config.agendaCalendars]);
  const contextCalendars = calendars.filter((entry) => (
    configuredCalendarIds.has(entry.id) || (entry.primary && configuredCalendarIds.has('primary'))
  ));

  if (access.mode === 'availability') {
    let freeBusy;
    try {
      freeBusy = await queryFreeBusy(config.availabilityCalendars, {
        accessToken: access.accessToken, startMs: collectionStartMs, endMs: collectionEndMs, timeZone, fetchFn,
      });
    } catch (error) {
      return {
        ok: false, partial: true, capacityComplete: false, agendaComplete: false,
        mode: 'availability', calendars: contextCalendars, events: [],
        limitations: [...limitations, limitation('google-calendar', 'FREE_BUSY_FAILED', error)],
      };
    }
    limitations.push(...freeBusy.limitations);
    const unsupportedPolicies = [];
    if (!config.planning.tentativeEventsBlockTime) unsupportedPolicies.push('tentative events configured as non-blocking');
    if (!config.planning.allDayDefaultEventsBlockTime) unsupportedPolicies.push('ordinary all-day events configured as non-blocking');
    if (unsupportedPolicies.length) {
      limitations.push({
        scope: 'google-calendar', code: 'AVAILABILITY_POLICY_UNSUPPORTED',
        message: `Availability-only data cannot distinguish ${unsupportedPolicies.join(' or ')}; capacity was withheld. Use agenda mode or configure those event types as blocking.`,
      });
    }
    if (config.agendaDetails && access.mode === 'availability') {
      limitations.push({
        scope: 'google-calendar', code: 'AGENDA_SCOPE_MISSING',
        message: 'This connection exposes availability only; reconnect in agenda mode to show meeting details.',
      });
    }
    return {
      ok: limitations.length === 0,
      partial: limitations.length > 0,
      capacityComplete: freeBusy.complete && unsupportedPolicies.length === 0,
      agendaComplete: freeBusy.complete,
      mode: 'availability',
      calendars: contextCalendars,
      events: freeBusy.events,
      limitations,
    };
  }

  const requested = [...new Set([...config.availabilityCalendars, ...config.agendaCalendars])];
  const capacitySet = new Set(config.availabilityCalendars);
  const agendaSet = new Set(config.agendaCalendars);
  const results = await Promise.all(requested.map(async (calendarId) => {
    try {
      const rawEvents = await listEventsForCalendar(calendarId, {
        accessToken: access.accessToken, startMs: collectionStartMs, endMs: collectionEndMs, timeZone, fetchFn,
      });
      const calendar = metadata.get(calendarId);
      const normalized = rawEvents.map((raw) => normalizeEvent(raw, {
        calendarId,
        calendarSummary: calendar?.summary || null,
        timeZone,
        planning: config.planning,
        includeTitle: config.agendaDetails && agendaSet.has(calendarId),
        capacityCalendar: capacitySet.has(calendarId),
      }));
      return {
        calendarId,
        events: normalized.flatMap((item) => (item.event ? [item.event] : [])),
        normalizationErrors: normalized.filter((item) => item.error).length,
      };
    } catch (error) {
      return { calendarId, error };
    }
  }));
  const events = [];
  for (const result of results) {
    if (result.error) limitations.push(limitation(`calendar:${result.calendarId}`, 'EVENT_LIST_FAILED', result.error));
    else {
      events.push(...result.events);
      if (result.normalizationErrors > 0) {
        limitations.push({
          scope: `calendar:${compact(result.calendarId, 200)}`,
          code: 'EVENT_DATA_PARTIAL',
          message: `${result.normalizationErrors} returned event${result.normalizationErrors === 1 ? '' : 's'} could not be normalized and ${result.normalizationErrors === 1 ? 'was' : 'were'} ignored.`,
        });
      }
    }
  }
  return {
    ok: results.some((result) => !result.error) && limitations.length === 0,
    partial: limitations.length > 0,
    capacityComplete: config.availabilityCalendars.every((calendarId) => (
      results.some((result) => result.calendarId === calendarId && !result.error && result.normalizationErrors === 0)
    )),
    agendaComplete: requested.every((calendarId) => (
      results.some((result) => result.calendarId === calendarId && !result.error && result.normalizationErrors === 0)
    )),
    mode: 'agenda',
    calendars: contextCalendars,
    events: dedupeEvents(events),
    limitations,
  };
}
