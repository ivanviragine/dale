import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

import { PROJECT_ROOT, tempDir, write } from './helpers.mjs';
import { buildCapacityDays, formatMinutes } from '../scripts/capacity-core.mjs';
import { zonedDateTimeToMs } from '../scripts/timezone.mjs';
import { loadCalendarPlanningConfig } from '../scripts/calendar-config.mjs';
import { collectCalendarContext, collectPlanningWeekContext, planningWeekBounds } from '../scripts/calendar-context.mjs';
import { parseArgs as parseCalendarArgs, runCalendar } from '../scripts/calendar.mjs';
import {
  connectGoogleCalendar,
  disconnectGoogleCalendar,
  googleFetchJson,
  googleConnectionStatus,
  inspectGoogleCalendarOAuth,
  loadGoogleClientCredentials,
  resolveGoogleAccess,
} from '../scripts/google-calendar-auth.mjs';
import { collectGoogleCalendar, verifyGoogleCalendarModeAccess } from '../scripts/google-calendar.mjs';
import { renderPlanningDocument } from '../scripts/planning-core.mjs';
import { buildTodayDocument, renderToday } from '../scripts/today-core.mjs';

function configured(overrides = {}) {
  return loadCalendarPlanningConfig({
    calendar: {
      enabled: true,
      provider: 'google',
      availabilityCalendars: ['primary'],
      agendaCalendars: ['primary'],
      agendaDetails: true,
      ...overrides.calendar,
    },
    planning: {
      timeZone: 'America/Sao_Paulo',
      workingHours: {
        monday: [['09:00', '18:00']],
        tuesday: [['09:00', '18:00']],
        wednesday: [['09:00', '18:00']],
        thursday: [['09:00', '18:00']],
        friday: [['09:00', '18:00']],
      },
      breaks: [{ name: 'Lunch', days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'], start: '12:00', end: '13:00' }],
      meetingBuffer: { beforeMinutes: 10, afterMinutes: 10 },
      minimumFocusMinutes: 60,
      planningReserveRatio: 0.2,
      ...overrides.planning,
    },
  });
}

function response(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, async json() { return data; } };
}

test('global planning configuration validates schedules, breaks, profiles, and safety bounds', () => {
  const config = configured();
  assert.equal(config.enabled, true);
  assert.equal(config.profile, 'default');
  assert.equal(config.planning.configured, true);
  assert.deepEqual(config.planning.workingHours.friday, [['09:00', '18:00']]);
  assert.equal(config.planning.breaks[0].name, 'Lunch');
  assert.deepEqual(config.limitations, []);

  const invalid = loadCalendarPlanningConfig({
    calendar: { enabled: true, profile: '../secret', availabilityCalendars: [] },
    planning: {
      timeZone: 'Mars/Olympus',
      workingHours: { monday: [['18:00', '09:00']] },
      minimumFocusMinutes: 1,
      planningReserveRatio: 1,
    },
  });
  assert.equal(invalid.profile, 'default');
  assert.equal(invalid.planning.configured, false);
  assert.ok(invalid.limitations.some((item) => item.code === 'INVALID_TIME_ZONE'));
  assert.ok(invalid.limitations.some((item) => item.code === 'WORKING_HOURS_UNCONFIGURED'));

  const malformedBuffer = configured({ planning: { meetingBuffer: 10 } });
  assert.deepEqual(malformedBuffer.planning.meetingBuffer, { beforeMinutes: 0, afterMinutes: 0 });
  assert.ok(malformedBuffer.limitations.some((item) => (
    item.code === 'INVALID_CONFIG' && item.message.includes('planning.meetingBuffer must be an object')
  )));

  const malformedPolicyFlags = configured({
    planning: {
      tentativeEventsBlockTime: 'false',
      allDayDefaultEventsBlockTime: 'true',
    },
  });
  assert.equal(malformedPolicyFlags.planning.tentativeEventsBlockTime, true);
  assert.equal(malformedPolicyFlags.planning.allDayDefaultEventsBlockTime, false);
  assert.ok(malformedPolicyFlags.limitations.some((item) => (
    item.code === 'INVALID_CONFIG' && item.message.includes('planning.tentativeEventsBlockTime must be a boolean')
  )));
  assert.ok(malformedPolicyFlags.limitations.some((item) => (
    item.code === 'INVALID_CONFIG' && item.message.includes('planning.allDayDefaultEventsBlockTime must be a boolean')
  )));

  const malformedAgendaDetails = configured({ calendar: { agendaDetails: 'false' } });
  assert.equal(malformedAgendaDetails.agendaDetails, false);
  assert.ok(malformedAgendaDetails.limitations.some((item) => (
    item.scope === 'calendar-config'
      && item.code === 'INVALID_CONFIG'
      && item.message.includes('calendar.agendaDetails must be a boolean; using false')
  )));

  const partiallyMalformedBreakDays = configured({
    planning: {
      breaks: [{ name: 'Lunch', days: ['monday', 'tusday', 2], start: '12:00', end: '13:00' }],
    },
  });
  assert.deepEqual(partiallyMalformedBreakDays.planning.breaks[0].days, ['monday']);
  assert.deepEqual(
    partiallyMalformedBreakDays.limitations
      .filter((item) => item.message.includes('must be a valid lowercase weekday name'))
      .map((item) => item.message),
    [
      'planning.breaks[0].days[1] must be a valid lowercase weekday name; that entry was ignored.',
      'planning.breaks[0].days[2] must be a valid lowercase weekday name; that entry was ignored.',
    ],
  );

  const unknownWorkingHoursDay = configured({
    planning: {
      workingHours: {
        monday: [['09:00', '18:00']],
        tusday: [['09:00', '18:00']],
        funday: [['09:00', '18:00']],
      },
    },
  });
  assert.equal(unknownWorkingHoursDay.planning.configured, true);
  assert.deepEqual(
    unknownWorkingHoursDay.limitations
      .filter((item) => item.message.includes('contains unknown weekday key'))
      .map((item) => item.message),
    [
      'planning.workingHours contains unknown weekday key "tusday"; that entry was ignored.',
      'planning.workingHours contains unknown weekday key "funday"; that entry was ignored.',
    ],
  );

  const malformedPlanningContainer = loadCalendarPlanningConfig({ planning: true });
  assert.ok(malformedPlanningContainer.limitations.some((item) => (
    item.scope === 'planning-config'
      && item.code === 'INVALID_CONFIG'
      && item.message === 'planning must be an object; using empty planning defaults.'
  )));
});

test('invalid calendar enabled values stay disabled and remain visible to planning', async () => {
  const config = configured({ calendar: { enabled: 'true' } });
  assert.equal(config.enabled, false);
  assert.ok(config.limitations.some((item) => (
    item.scope === 'calendar-config'
      && item.code === 'INVALID_CONFIG'
      && item.message.includes('calendar.enabled must be a boolean; using false')
  )));

  const document = await collectCalendarContext({
    startDate: '2026-08-14',
    config,
    collectGoogle: async () => assert.fail('invalid disabled configuration must not access Google Calendar'),
  });
  assert.equal(document.enabled, false);
  assert.equal(document.ok, false);
  assert.equal(document.partial, true);
  assert.ok(document.limitations.some((item) => item.message.includes('calendar.enabled must be a boolean')));
  assert.match(renderPlanningDocument(document), /Google Calendar planning is disabled[\s\S]*calendar\.enabled must be a boolean/);

  const malformedContainer = loadCalendarPlanningConfig({
    calendar: true,
    planning: { timeZone: 'America/Sao_Paulo', workingHours: { monday: [['09:00', '18:00']] } },
  });
  assert.equal(malformedContainer.enabled, false);
  assert.ok(malformedContainer.limitations.some((item) => (
    item.scope === 'calendar-config'
      && item.code === 'INVALID_CONFIG'
      && item.message === 'calendar must be an object; using disabled defaults.'
  )));
  const malformedDocument = await collectCalendarContext({
    startDate: '2026-08-14',
    config: malformedContainer,
    collectGoogle: async () => assert.fail('malformed disabled configuration must not access Google Calendar'),
  });
  assert.equal(malformedDocument.ok, false);
  assert.equal(malformedDocument.partial, true);
  assert.match(renderPlanningDocument(malformedDocument), /calendar must be an object; using disabled defaults/);
});

test('planning-week bounds use Monday-Sunday calendar arithmetic in the planning timezone', () => {
  const instant = Date.parse('2026-09-14T01:30:00Z');
  assert.deepEqual(planningWeekBounds(instant, 'America/Sao_Paulo'), {
    todayDate: '2026-09-13', startDate: '2026-09-07', days: 7,
  });
  assert.deepEqual(planningWeekBounds(instant, 'Asia/Tokyo'), {
    todayDate: '2026-09-14', startDate: '2026-09-14', days: 7,
  });
  assert.deepEqual(planningWeekBounds(Date.parse('2027-01-01T15:00:00Z'), 'UTC'), {
    todayDate: '2027-01-01', startDate: '2026-12-28', days: 7,
  });
  assert.equal(planningWeekBounds(Date.parse('2026-03-08T16:00:00Z'), 'America/New_York').startDate, '2026-03-02');
  assert.equal(planningWeekBounds(Date.parse('2026-11-01T17:00:00Z'), 'America/New_York').startDate, '2026-10-26');
});

test('the cockpit planning-week helper makes one exact seven-day provider request', async () => {
  const config = configured();
  const calls = [];
  const now = Date.parse('2026-09-13T15:00:00Z');
  const document = await collectPlanningWeekContext({
    now,
    config,
    collectGoogle: async (request) => {
      calls.push(request);
      return {
        ok: true, partial: false, capacityComplete: true, agendaComplete: true,
        mode: 'agenda', calendars: [], events: [], limitations: [],
      };
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].startDate, '2026-09-07');
  assert.equal(calls[0].days, 7);
  assert.equal(document.collectionMode, 'planning-week');
  assert.equal(document.todayDate, '2026-09-13');
  assert.equal(document.days.length, 7);
  assert.deepEqual([document.days[0].date, document.days.at(-1).date], ['2026-09-07', '2026-09-13']);
});

test('capacity subtracts meetings, recurring breaks, and buffers while measuring focus fragmentation', () => {
  const config = configured();
  const events = [{
    id: 'meeting-a', title: 'Daily', kind: 'meeting', busy: true,
    startMs: Date.parse('2026-08-14T13:00:00Z'), endMs: Date.parse('2026-08-14T14:00:00Z'),
  }, {
    id: 'meeting-b', title: 'Review', kind: 'meeting', busy: true,
    startMs: Date.parse('2026-08-14T18:00:00Z'), endMs: Date.parse('2026-08-14T18:30:00Z'),
  }];
  const [day] = buildCapacityDays({ startDate: '2026-08-14', days: 1, events, planning: config.planning });
  assert.equal(day.weekday, 'friday');
  assert.equal(day.capacity.workingMinutes, 540);
  assert.equal(day.capacity.meetingMinutes, 90);
  assert.equal(day.capacity.breakMinutes, 60);
  assert.equal(day.capacity.bufferMinutes, 40);
  assert.equal(day.capacity.freeMinutes, 350);
  assert.equal(day.capacity.focusMinutes, 250);
  assert.equal(day.capacity.planningMinutes, 200);
  assert.equal(day.capacity.longestFocusMinutes, 140);
  assert.equal(formatMinutes(day.capacity.planningMinutes), '3h 20m');
});

test('capacity days expose working and break intervals for the cockpit timeline', () => {
  const config = configured({
    planning: {
      workingHours: { friday: [['09:00', '12:00'], ['13:00', '17:00']] },
      breaks: [{ days: ['friday'], start: '10:30', end: '10:45' }],
      meetingBuffer: { beforeMinutes: 0, afterMinutes: 0 },
      minimumFocusMinutes: 30,
      planningReserveRatio: 0,
    },
  });
  const [day] = buildCapacityDays({ startDate: '2026-08-14', days: 1, events: [], planning: config.planning });
  assert.equal(day.capacity.workingIntervals.length, 2);
  assert.equal(day.capacity.breakIntervals.length, 1);
  assert.equal((day.capacity.breakIntervals[0].end - day.capacity.breakIntervals[0].start) / 60_000, 15);
  assert.equal(day.capacity.workingIntervals.reduce((sum, item) => sum + item.end - item.start, 0) / 60_000, day.capacity.workingMinutes);
});

test('zoned schedule conversion remains correct across DST boundaries', () => {
  assert.equal(new Date(zonedDateTimeToMs('2026-03-08', '02:00', 'America/New_York')).toISOString(), '2026-03-08T07:00:00.000Z');
  assert.equal(new Date(zonedDateTimeToMs('2026-03-08', '09:00', 'America/New_York')).toISOString(), '2026-03-08T13:00:00.000Z');
  assert.equal(new Date(zonedDateTimeToMs('2026-11-01', '09:00', 'America/New_York')).toISOString(), '2026-11-01T14:00:00.000Z');

  const gapConfig = configured({
    planning: {
      timeZone: 'America/New_York',
      workingHours: { sunday: [['02:00', '04:00']] },
      breaks: [],
      minimumFocusMinutes: 15,
      planningReserveRatio: 0,
    },
  });
  const [gapDay] = buildCapacityDays({ startDate: '2026-03-08', days: 1, events: [], planning: gapConfig.planning });
  assert.equal(gapDay.capacity.workingMinutes, 60);
  assert.equal(gapDay.capacity.freeMinutes, 60);
});

test('anonymous availability intervals receive conservative meeting buffers', () => {
  const config = configured({
    planning: {
      workingHours: { friday: [['09:00', '12:00']] },
      breaks: [],
      meetingBuffer: { beforeMinutes: 10, afterMinutes: 10 },
      minimumFocusMinutes: 15,
      planningReserveRatio: 0,
    },
  });
  const [day] = buildCapacityDays({
    startDate: '2026-08-14',
    days: 1,
    planning: config.planning,
    events: [{
      id: 'anonymous', kind: 'busy', source: 'freebusy', busy: true,
      startMs: Date.parse('2026-08-14T13:00:00Z'), endMs: Date.parse('2026-08-14T14:00:00Z'),
    }],
  });
  assert.equal(day.capacity.workingMinutes, 180);
  assert.equal(day.capacity.meetingMinutes, 0);
  assert.equal(day.capacity.busyMinutes, 60);
  assert.equal(day.capacity.bufferMinutes, 20);
  assert.equal(day.capacity.freeMinutes, 100);
});

test('agenda mode normalizes special events and applies response and all-day policies', async (t) => {
  const previousBase = process.env.DALE_GOOGLE_API_BASE;
  process.env.DALE_GOOGLE_API_BASE = 'http://127.0.0.1:43210/calendar/v3';
  t.after(() => {
    if (previousBase === undefined) delete process.env.DALE_GOOGLE_API_BASE;
    else process.env.DALE_GOOGLE_API_BASE = previousBase;
  });
  const calls = [];
  const fetchFn = async (url, options) => {
    calls.push({ url: String(url), options });
    if (String(url).includes('/users/me/calendarList')) {
      return response({ items: [{ id: 'me@example.com', summary: 'Work', primary: true, selected: true, accessRole: 'owner', timeZone: 'America/Sao_Paulo' }] });
    }
    if (String(url).includes('/calendars/primary/events')) {
      return response({ items: [{
        id: 'accepted', iCalUID: 'accepted@example', summary: 'Team\nmeeting', eventType: 'default', status: 'confirmed',
        start: { dateTime: '2026-08-14T10:00:00-03:00' }, end: { dateTime: '2026-08-14T11:00:00-03:00' },
        attendees: [{ self: true, responseStatus: 'accepted' }],
      }, {
        id: 'declined', summary: 'Declined', eventType: 'default', status: 'confirmed',
        start: { dateTime: '2026-08-14T11:00:00-03:00' }, end: { dateTime: '2026-08-14T12:00:00-03:00' },
        attendees: [{ self: true, responseStatus: 'declined' }],
      }, {
        id: 'focus', summary: 'Existing focus', eventType: 'focusTime', status: 'confirmed', transparency: 'opaque',
        start: { dateTime: '2026-08-14T13:00:00-03:00' }, end: { dateTime: '2026-08-14T14:00:00-03:00' },
      }, {
        id: 'zoned', summary: 'Pacific planning', eventType: 'default', status: 'confirmed',
        start: { dateTime: '2026-08-14T10:00:00', timeZone: 'America/Los_Angeles' },
        end: { dateTime: '2026-08-14T11:00:00', timeZone: 'America/Los_Angeles' },
      }, {
        id: 'location', summary: 'Office', eventType: 'workingLocation', status: 'confirmed', transparency: 'transparent',
        start: { date: '2026-08-14' }, end: { date: '2026-08-15' },
      }, {
        id: 'birthday', summary: 'Birthday', eventType: 'birthday', status: 'confirmed',
        start: { date: '2026-08-14' }, end: { date: '2026-08-15' },
      }] });
    }
    throw new Error(`unexpected URL: ${url}`);
  };
  const result = await collectGoogleCalendar({
    config: configured(), startDate: '2026-08-14', days: 1, fetchFn,
    resolveAccess: async () => ({ accessToken: 'secret-token', mode: 'agenda', scopes: [] }),
  });
  assert.equal(result.ok, true);
  assert.equal(result.events.length, 5);
  assert.equal(result.agendaComplete, true);
  assert.equal(result.events.find((event) => event.id === 'accepted').title, 'Team meeting');
  assert.equal(result.events.find((event) => event.id === 'accepted').busy, true);
  assert.equal(result.events.some((event) => event.id === 'declined'), false);
  assert.equal(result.events.find((event) => event.id === 'focus').kind, 'focus-time');
  assert.equal(result.events.find((event) => event.id === 'focus').busy, true);
  assert.equal(new Date(result.events.find((event) => event.id === 'zoned').startMs).toISOString(), '2026-08-14T17:00:00.000Z');
  assert.equal(new Date(result.events.find((event) => event.id === 'zoned').endMs).toISOString(), '2026-08-14T18:00:00.000Z');
  assert.equal(result.events.find((event) => event.id === 'location').busy, false);
  assert.equal(result.events.find((event) => event.id === 'birthday').busy, false);
  assert.ok(calls.every((call) => call.options.method === 'GET'));
  assert.ok(calls.every((call) => call.options.headers.authorization === 'Bearer secret-token'));
  const eventRequest = new URL(calls.find((call) => call.url.includes('/calendars/primary/events')).url);
  assert.equal(eventRequest.searchParams.get('timeMin'), '2026-08-14T02:50:00.000Z');
  assert.equal(eventRequest.searchParams.get('timeMax'), '2026-08-15T03:10:00.000Z');
});

test('agenda mode withholds capacity for malformed events but ignores intentional exclusions', async (t) => {
  const previousBase = process.env.DALE_GOOGLE_API_BASE;
  process.env.DALE_GOOGLE_API_BASE = 'http://127.0.0.1:43213/calendar/v3';
  t.after(() => {
    if (previousBase === undefined) delete process.env.DALE_GOOGLE_API_BASE;
    else process.env.DALE_GOOGLE_API_BASE = previousBase;
  });
  const result = await collectGoogleCalendar({
    config: configured(), startDate: '2026-08-14', days: 1,
    resolveAccess: async () => ({ accessToken: 'secret-token', mode: 'agenda', scopes: [] }),
    fetchFn: async (url) => {
      if (String(url).includes('/users/me/calendarList')) return response({ items: [] });
      if (String(url).includes('/calendars/primary/events')) {
        return response({ items: [{
          id: 'malformed', status: 'confirmed',
          start: { dateTime: 'not-a-date' }, end: { dateTime: '2026-08-14T11:00:00-03:00' },
        }, {
          id: 'cancelled', status: 'cancelled',
        }, {
          id: 'declined', status: 'confirmed', attendees: [{ self: true, responseStatus: 'declined' }],
        }] });
      }
      throw new Error(`unexpected URL: ${url}`);
    },
  });
  assert.deepEqual(result.events, []);
  assert.equal(result.ok, false);
  assert.equal(result.partial, true);
  assert.equal(result.capacityComplete, false);
  assert.equal(result.agendaComplete, false);
  assert.deepEqual(
    result.limitations.filter((item) => item.code === 'EVENT_DATA_PARTIAL'),
    [{
      scope: 'calendar:primary',
      code: 'EVENT_DATA_PARTIAL',
      message: '1 returned event could not be normalized and was ignored.',
    }],
  );
});

test('zero-duration events do not trigger EVENT_DATA_PARTIAL or withhold capacity', async (t) => {
  const previousBase = process.env.DALE_GOOGLE_API_BASE;
  process.env.DALE_GOOGLE_API_BASE = 'http://127.0.0.1:43214/calendar/v3';
  t.after(() => {
    if (previousBase === undefined) delete process.env.DALE_GOOGLE_API_BASE;
    else process.env.DALE_GOOGLE_API_BASE = previousBase;
  });
  const config = configured();
  const result = await collectGoogleCalendar({
    config, startDate: '2026-08-14', days: 1,
    resolveAccess: async () => ({ accessToken: 'secret-token', mode: 'agenda', scopes: [] }),
    fetchFn: async (url) => {
      if (String(url).includes('/users/me/calendarList')) return response({ items: [] });
      if (String(url).includes('/calendars/primary/events')) {
        return response({ items: [{
          id: 'milestone', status: 'confirmed', summary: 'Deploy freeze',
          start: { dateTime: '2026-08-14T10:00:00-03:00' },
          end: { dateTime: '2026-08-14T10:00:00-03:00' },
        }, {
          id: 'zero-all-day', status: 'confirmed', summary: 'Empty all-day',
          start: { date: '2026-08-14' },
          end: { date: '2026-08-14' },
        }] });
      }
      throw new Error(`unexpected URL: ${url}`);
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.partial, false);
  assert.equal(result.capacityComplete, true);
  assert.equal(result.agendaComplete, true);
  assert.deepEqual(result.limitations, []);
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].busy, false);

  const document = await collectCalendarContext({
    startDate: '2026-08-14', days: 1, now: Date.parse('2026-08-14T12:00:00Z'), config,
    collectGoogle: async () => result,
  });
  assert.equal(document.partial, false);
  assert.ok(document.days[0].capacity, 'capacity must remain available');
  assert.equal(document.days[0].capacity.busyMinutes, 0);
  assert.match(renderPlanningDocument(document), /- 10:00 Deploy freeze/);
});

test('availability-only mode returns anonymous busy intervals and an agenda limitation', async (t) => {
  const previousBase = process.env.DALE_GOOGLE_API_BASE;
  process.env.DALE_GOOGLE_API_BASE = 'http://127.0.0.1:43211/calendar/v3';
  t.after(() => {
    if (previousBase === undefined) delete process.env.DALE_GOOGLE_API_BASE;
    else process.env.DALE_GOOGLE_API_BASE = previousBase;
  });
  const fetchFn = async (url, options) => {
    if (String(url).includes('/users/me/calendarList')) return response({ items: [] });
    if (String(url).endsWith('/freeBusy')) {
      assert.equal(options.method, 'POST');
      const body = JSON.parse(options.body);
      assert.equal(body.items[0].id, 'primary');
      assert.equal(body.timeMin, '2026-08-14T02:50:00.000Z');
      assert.equal(body.timeMax, '2026-08-15T03:10:00.000Z');
      return response({ calendars: { primary: { busy: [{ start: '2026-08-14T13:00:00Z', end: '2026-08-14T14:00:00Z' }] } } });
    }
    throw new Error(`unexpected URL: ${url}`);
  };
  const result = await collectGoogleCalendar({
    config: configured(), startDate: '2026-08-14', days: 1, fetchFn,
    resolveAccess: async () => ({ accessToken: 'secret-token', mode: 'availability', scopes: [] }),
  });
  assert.equal(result.events.length, 1);
  assert.equal(result.agendaComplete, true);
  assert.equal(result.events[0].title, null);
  assert.equal(result.events[0].source, 'freebusy');
  assert.ok(result.limitations.some((item) => item.code === 'AGENDA_SCOPE_MISSING'));
  assert.ok(result.limitations.some((item) => item.code === 'AVAILABILITY_POLICY_UNSUPPORTED'));
  assert.equal(result.capacityComplete, false);
  assert.equal(result.partial, true);

  const supported = await collectGoogleCalendar({
    config: configured({
      calendar: { agendaDetails: false },
      planning: { allDayDefaultEventsBlockTime: true },
    }),
    startDate: '2026-08-14', days: 1, fetchFn,
    resolveAccess: async () => ({ accessToken: 'secret-token', mode: 'availability', scopes: [] }),
  });
  assert.equal(supported.capacityComplete, true);
  assert.equal(supported.limitations.some((item) => item.code === 'AVAILABILITY_POLICY_UNSUPPORTED'), false);
});

test('availability-only mode withholds capacity for missing or malformed calendar results', async (t) => {
  const previousBase = process.env.DALE_GOOGLE_API_BASE;
  process.env.DALE_GOOGLE_API_BASE = 'http://127.0.0.1:43212/calendar/v3';
  t.after(() => {
    if (previousBase === undefined) delete process.env.DALE_GOOGLE_API_BASE;
    else process.env.DALE_GOOGLE_API_BASE = previousBase;
  });
  const config = configured({
    calendar: { agendaDetails: false, availabilityCalendars: ['primary', 'team@example.com'] },
    planning: { allDayDefaultEventsBlockTime: true },
  });
  for (const calendars of [
    { primary: { busy: [] } },
    { primary: { busy: [] }, 'team@example.com': null },
  ]) {
    const result = await collectGoogleCalendar({
      config, startDate: '2026-08-14', days: 1,
      resolveAccess: async () => ({ accessToken: 'secret-token', mode: 'availability', scopes: [] }),
      fetchFn: async (url, options) => {
        if (String(url).includes('/users/me/calendarList')) return response({ items: [] });
        if (String(url).endsWith('/freeBusy')) {
          assert.deepEqual(JSON.parse(options.body).items.map((item) => item.id), ['primary', 'team@example.com']);
          return response({ calendars });
        }
        throw new Error(`unexpected URL: ${url}`);
      },
    });
    assert.equal(result.capacityComplete, false);
    assert.equal(result.agendaComplete, false);
    assert.ok(result.limitations.some((item) => item.code === 'FREE_BUSY_PARTIAL' && item.scope === 'calendar:team@example.com'));
  }
});

test('a Calendar access failure is classified once, so a timeout is not a reconnect prompt', async () => {
  const collectWith = (message) => collectGoogleCalendar({
    config: configured(),
    startDate: '2026-08-14',
    days: 1,
    fetchFn: async () => { throw new Error('unexpected fetch'); },
    resolveAccess: async () => { throw new Error(message); },
  });

  // A refresh that dies on the network is a transport failure. It used to
  // become AUTH_REQUIRED, telling the user to reconnect a healthy grant.
  for (const message of ['Google token refresh timed out', 'fetch failed', 'request failed']) {
    const result = await collectWith(message);
    assert.equal(result.ok, false);
    assert.equal(result.partial, true);
    assert.deepEqual(result.limitations.map((item) => item.code), ['TRANSPORT_ERROR'], message);
  }

  // Everything the shared classifier calls an authorization problem keeps
  // the collector's AUTH_REQUIRED code.
  for (const message of ['Google OAuth rejected the request: invalid_grant', 'not connected', 'insufficient scope', 'boom']) {
    const result = await collectWith(message);
    assert.deepEqual(result.limitations.map((item) => item.code), ['AUTH_REQUIRED'], message);
  }

  // One classification, shared with `calendar status --verify`.
  const { classifyGoogleAccessFailure } = await import('../scripts/google-calendar-auth.mjs');
  assert.equal(classifyGoogleAccessFailure(new Error('Google token refresh timed out')).code, 'TRANSPORT_ERROR');
  assert.equal(classifyGoogleAccessFailure(new Error('invalid_grant')).code, 'RECONNECT_REQUIRED');
  assert.equal(classifyGoogleAccessFailure(new Error('invalid_client')).code, 'INVALID_CLIENT');
  assert.equal(classifyGoogleAccessFailure(new Error('not connected')).code, 'NOT_CONNECTED');
  assert.equal(classifyGoogleAccessFailure(new Error('insufficient scope')).code, 'REAUTHORIZE_REQUIRED');
  assert.equal(classifyGoogleAccessFailure(new Error('boom')).code, 'CALENDAR_ACCESS_FAILED');
});

test('the Google request deadline remains armed while the response body is consumed', async () => {
  let signal;
  await assert.rejects(googleFetchJson('https://www.googleapis.com/calendar/v3/users/me/calendarList', {
    label: 'Google Calendar',
    timeoutMs: 10,
    fetchFn: async (_url, options) => {
      signal = options.signal;
      return {
        ok: true,
        status: 200,
        json: () => new Promise((resolve, reject) => {
          options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        }),
      };
    },
  }), /Google Calendar request timed out/);
  assert.equal(signal.aborted, true);
  const { classifyGoogleAccessFailure } = await import('../scripts/google-calendar-auth.mjs');
  assert.equal(classifyGoogleAccessFailure(new Error('Google Calendar request timed out')).code, 'TRANSPORT_ERROR');
});

test('Calendar mode verification probes the mode-specific read endpoint without retaining event data', async () => {
  const calls = [];
  await verifyGoogleCalendarModeAccess('secret-token', 'agenda', {
    calendarIds: ['primary', 'team@example.com'],
    now: Date.parse('2026-08-14T12:00:00Z'),
    fetchFn: async (url, options) => {
      calls.push({ url: new URL(url), options });
      return response({ items: [] });
    },
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((call) => call.url.pathname).sort(), [
    '/calendar/v3/calendars/primary/events',
    '/calendar/v3/calendars/team%40example.com/events',
  ]);
  assert.ok(calls.every((call) => call.url.searchParams.get('maxResults') === '1'));
  assert.ok(calls.every((call) => call.options.method === 'GET'));

  calls.length = 0;
  await verifyGoogleCalendarModeAccess('secret-token', 'availability', {
    calendarIds: ['primary', 'team@example.com'],
    now: Date.parse('2026-08-14T12:00:00Z'),
    fetchFn: async (url, options) => {
      calls.push({ url: new URL(url), options });
      return response({ calendars: { primary: { busy: [] }, 'team@example.com': { busy: [] } } });
    },
  });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url.pathname, /\/freeBusy$/);
  assert.equal(calls[0].options.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].options.body).items, [{ id: 'primary' }, { id: 'team@example.com' }]);

  await assert.rejects(verifyGoogleCalendarModeAccess('secret-token', 'availability', {
    fetchFn: async () => response({
      calendars: { primary: { busy: [], errors: [{ reason: 'forbidden' }] } },
    }),
  }), /FreeBusy probe was incomplete/);
});

test('connection refresh persists only to the isolated mode-0600 connection file', async (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const connectionFile = join(scratch, 'google-calendar.json');
  const previous = process.env.DALE_GOOGLE_CONNECTION;
  process.env.DALE_GOOGLE_CONNECTION = connectionFile;
  t.after(() => {
    if (previous === undefined) delete process.env.DALE_GOOGLE_CONNECTION;
    else process.env.DALE_GOOGLE_CONNECTION = previous;
  });
  write(connectionFile, `${JSON.stringify({
    schemaVersion: 1,
    provider: 'google',
    mode: 'agenda',
    clientId: 'client-id',
    clientSecret: 'client-secret',
    tokenUri: 'https://oauth2.googleapis.com/token',
    refreshToken: 'refresh-secret',
    accessToken: 'expired-secret',
    expiresAt: 1,
    scopes: ['scope-a'],
    connectedAt: '2026-08-14T00:00:00.000Z',
  })}\n`, 0o644);
  const access = await resolveGoogleAccess('default', {
    now: 100_000,
    fetchFn: async (url, options) => {
      assert.equal(String(url), 'https://oauth2.googleapis.com/token');
      assert.match(String(options.body), /refresh_token=refresh-secret/);
      return response({ access_token: 'fresh-secret', refresh_token: 'rotated-refresh-secret', expires_in: 3600 });
    },
  });
  assert.equal(access.accessToken, 'fresh-secret');
  assert.equal(statSync(connectionFile).mode & 0o777, 0o600);
  // The refresh token is the whole value of this file: a rotation that is
  // renamed into place without an fsync can survive a power loss as a
  // truncated file, silently forcing a reconnect. The write goes through the
  // shared durable atomic writer, so nothing is left behind either.
  assert.deepEqual(readdirSync(scratch), ['google-calendar.json'], 'no temp file survives the rotation');
  const stored = JSON.parse(readFileSync(connectionFile, 'utf8'));
  assert.equal(stored.accessToken, 'fresh-secret');
  assert.equal(stored.refreshToken, 'rotated-refresh-secret');
  const status = googleConnectionStatus('default');
  assert.equal(status.connected, true);
  assert.equal(JSON.stringify(status).includes('refresh-secret'), false);
  assert.equal(disconnectGoogleCalendar('default'), true);
  assert.equal(disconnectGoogleCalendar('default'), false);
});

test('Google OAuth inspection distinguishes local, grant, authorization, and transport states without mutating a connection', async (t) => {
  const scratch = tempDir('dale-google-oauth-inspection-');
  const home = join(scratch, 'home');
  const connectionFile = join(home, '.dale', 'google-calendar-work.json');
  const previousConnection = process.env.DALE_GOOGLE_CONNECTION;
  const previousStateDirectory = process.env.DALE_STATE_DIR;
  const previousToken = process.env.DALE_GOOGLE_ACCESS_TOKEN;
  delete process.env.DALE_GOOGLE_CONNECTION;
  delete process.env.DALE_STATE_DIR;
  delete process.env.DALE_GOOGLE_ACCESS_TOKEN;
  t.after(() => {
    rmSync(scratch, { recursive: true, force: true });
    if (previousConnection === undefined) delete process.env.DALE_GOOGLE_CONNECTION;
    else process.env.DALE_GOOGLE_CONNECTION = previousConnection;
    if (previousStateDirectory === undefined) delete process.env.DALE_STATE_DIR;
    else process.env.DALE_STATE_DIR = previousStateDirectory;
    if (previousToken === undefined) delete process.env.DALE_GOOGLE_ACCESS_TOKEN;
    else process.env.DALE_GOOGLE_ACCESS_TOKEN = previousToken;
  });

  const connection = {
    schemaVersion: 1,
    provider: 'google',
    mode: 'agenda',
    clientId: 'desktop-client',
    clientSecret: 'desktop-secret',
    tokenUri: 'https://oauth2.googleapis.com/token',
    refreshToken: 'refresh-secret',
    accessToken: 'current-access-token',
    expiresAt: Date.now() + 86_400_000,
    scopes: ['https://www.googleapis.com/auth/calendar.events.readonly'],
    connectedAt: '2026-08-14T00:00:00.000Z',
  };
  write(connectionFile, `${JSON.stringify(connection)}\n`, 0o644);
  const before = readFileSync(connectionFile, 'utf8');
  const beforeMode = statSync(connectionFile).mode & 0o777;

  const offline = await inspectGoogleCalendarOAuth('work', {
    userHome: home,
    offline: true,
    fetchFn: async () => assert.fail('offline inspection must not call Google'),
  });
  assert.equal(offline.state, 'UNVERIFIED');
  assert.equal(offline.profile, 'work');
  assert.equal(readFileSync(connectionFile, 'utf8'), before);
  assert.equal(statSync(connectionFile).mode & 0o777, beforeMode);

  let verification;
  const healthy = await inspectGoogleCalendarOAuth('work', {
    userHome: home,
    fetchFn: async (url, options) => {
      assert.equal(String(url), 'https://oauth2.googleapis.com/token');
      assert.match(String(options.body), /refresh_token=refresh-secret/);
      return response({ access_token: 'fresh-access-token', expires_in: 3600 });
    },
    verifyAccess: async (access) => { verification = access; },
  });
  assert.equal(healthy.state, 'HEALTHY');
  assert.equal(verification.accessToken, 'fresh-access-token');
  assert.equal(verification.mode, 'agenda');
  assert.equal(readFileSync(connectionFile, 'utf8'), before, 'online inspection must not replace refreshed credentials');
  assert.equal(statSync(connectionFile).mode & 0o777, beforeMode, 'online inspection must not chmod credentials');

  const rejectedClient = await inspectGoogleCalendarOAuth('work', {
    userHome: home,
    fetchFn: async () => response({ error: 'invalid_client', error_description: 'hostile remote text: refresh-secret' }, 401),
  });
  assert.equal(rejectedClient.state, 'INVALID_CLIENT');

  const revokedGrant = await inspectGoogleCalendarOAuth('work', {
    userHome: home,
    fetchFn: async () => response({ error: 'invalid_grant', error_description: 'hostile remote text: refresh-secret' }, 400),
  });
  assert.equal(revokedGrant.state, 'RECONNECT_REQUIRED');

  const insufficientAuthorization = await inspectGoogleCalendarOAuth('work', {
    userHome: home,
    fetchFn: async () => response({ access_token: 'fresh-access-token', expires_in: 3600 }),
    verifyAccess: async () => { throw new Error('Insufficient Permission'); },
  });
  assert.equal(insufficientAuthorization.state, 'REAUTHORIZE_REQUIRED');

  const transport = await inspectGoogleCalendarOAuth('work', {
    userHome: home,
    fetchFn: async () => { throw new Error('fetch failed: hostile remote text: refresh-secret'); },
  });
  assert.equal(transport.state, 'TRANSPORT_ERROR');

  for (const [status, message] of [[429, 'Quota exceeded'], [503, 'Service Unavailable']]) {
    const calendarUnavailableFetch = async (url) => (
      String(url) === 'https://oauth2.googleapis.com/token'
        ? response({ access_token: 'fresh-access-token', expires_in: 3600 })
        : response({ error: { message } }, status)
    );
    const calendarUnavailable = await inspectGoogleCalendarOAuth('work', {
      userHome: home,
      fetchFn: calendarUnavailableFetch,
      verifyAccess: ({ accessToken, mode }) => verifyGoogleCalendarModeAccess(accessToken, mode, {
        fetchFn: calendarUnavailableFetch,
      }),
    });
    assert.equal(calendarUnavailable.state, 'TRANSPORT_ERROR', `Calendar HTTP ${status}`);
  }

  for (const [label, fetchFn] of [
    ['a transient OAuth server error', async () => response({ error: 'server_error' }, 503)],
    ['a transient OAuth availability error', async () => response({ error: 'temporarily_unavailable' }, 400)],
    ['an OAuth rate limit', async () => response({}, 429)],
    ['a non-JSON provider error', async () => ({
      ok: false,
      status: 502,
      async json() { throw new SyntaxError('unexpected HTML response'); },
    })],
  ]) {
    const transient = await inspectGoogleCalendarOAuth('work', { userHome: home, fetchFn });
    assert.equal(transient.state, 'TRANSPORT_ERROR', label);
  }

  write(connectionFile, `${JSON.stringify({ ...connection, clientId: '   ' })}\n`, 0o644);
  const malformed = await inspectGoogleCalendarOAuth('work', { userHome: home, offline: true });
  assert.equal(malformed.state, 'INVALID_CONNECTION');
  const missing = await inspectGoogleCalendarOAuth('personal', { userHome: home, offline: true });
  assert.equal(missing.state, 'NOT_CONNECTED');

  const overrideFile = join(scratch, 'override-google-calendar.json');
  write(overrideFile, `${JSON.stringify(connection)}\n`, 0o644);
  process.env.DALE_GOOGLE_CONNECTION = overrideFile;
  const overriddenPath = await inspectGoogleCalendarOAuth('personal', { userHome: home, offline: true });
  assert.equal(overriddenPath.state, 'UNVERIFIED');
  assert.equal(overriddenPath.path, overrideFile);
  delete process.env.DALE_GOOGLE_CONNECTION;

  process.env.DALE_GOOGLE_ACCESS_TOKEN = 'environment-secret';
  const override = await inspectGoogleCalendarOAuth('work', {
    userHome: home,
    fetchFn: async () => assert.fail('environment override must not be probed as a persisted connection'),
  });
  assert.equal(override.state, 'ENVIRONMENT_OVERRIDE');
  for (const result of [offline, healthy, rejectedClient, revokedGrant, insufficientAuthorization, transport, malformed, overriddenPath, override]) {
    assert.equal(JSON.stringify(result).includes('refresh-secret'), false);
    assert.equal(JSON.stringify(result).includes('environment-secret'), false);
  }
});

test('OAuth client input accepts only installed desktop credentials at Google endpoints', (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const good = join(scratch, 'good.json');
  const web = join(scratch, 'web.json');
  const malicious = join(scratch, 'malicious.json');
  write(good, JSON.stringify({ installed: { client_id: 'desktop-id', client_secret: 'secret', auth_uri: 'https://accounts.google.com/o/oauth2/v2/auth', token_uri: 'https://oauth2.googleapis.com/token' } }));
  write(web, JSON.stringify({ web: { client_id: 'web-id' } }));
  write(malicious, JSON.stringify({ installed: { client_id: 'desktop-id', token_uri: 'https://example.test/steal' } }));
  assert.equal(loadGoogleClientCredentials(good).clientId, 'desktop-id');
  assert.throws(() => loadGoogleClientCredentials(web), /Desktop app client JSON/);
  assert.throws(() => loadGoogleClientCredentials(malicious), /oauth2\.googleapis\.com/);
});

test('desktop OAuth connect validates state, uses PKCE, and stores only read scopes', async (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const connectionFile = join(scratch, 'google-calendar.json');
  const credentialsFile = join(scratch, 'client.json');
  write(credentialsFile, JSON.stringify({ installed: {
    client_id: 'desktop-id',
    client_secret: 'desktop-secret',
    auth_uri: 'https://accounts.google.com/o/oauth2/v2/auth',
    token_uri: 'https://oauth2.googleapis.com/token',
  } }));
  const previous = process.env.DALE_GOOGLE_CONNECTION;
  process.env.DALE_GOOGLE_CONNECTION = connectionFile;
  t.after(() => {
    if (previous === undefined) delete process.env.DALE_GOOGLE_CONNECTION;
    else process.env.DALE_GOOGLE_CONNECTION = previous;
  });
  let tokenRequest;
  const status = await connectGoogleCalendar({
    credentialsFile,
    mode: 'agenda',
    timeoutMs: 5_000,
    onAuthorizationUrl(value) {
      const authorization = new URL(value);
      assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
      assert.equal(authorization.searchParams.get('access_type'), 'offline');
      assert.doesNotMatch(authorization.searchParams.get('scope'), /calendar\.events(?:\s|$)/);
    },
    authorizationCodeProvider: async ({ authorizationUrl, state, redirectUri }) => {
      const authorization = new URL(authorizationUrl);
      assert.equal(authorization.searchParams.get('state'), state);
      assert.equal(authorization.searchParams.get('redirect_uri'), redirectUri);
      return 'authorization-code';
    },
    fetchFn: async (url, options) => {
      tokenRequest = { url: String(url), body: String(options.body) };
      return response({ access_token: 'access-secret', refresh_token: 'refresh-secret', expires_in: 3600 });
    },
  });
  assert.equal(status.connected, true);
  assert.equal(status.mode, 'agenda');
  assert.equal(tokenRequest.url, 'https://oauth2.googleapis.com/token');
  assert.match(tokenRequest.body, /code_verifier=/);
  assert.equal(statSync(connectionFile).mode & 0o777, 0o600);
  const stored = JSON.parse(readFileSync(connectionFile, 'utf8'));
  assert.ok(stored.scopes.every((scope) => scope.endsWith('.readonly')));
});

test('desktop OAuth closes its loopback server when authorization URL handling fails', async (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const credentialsFile = join(scratch, 'client.json');
  write(credentialsFile, JSON.stringify({ installed: {
    client_id: 'desktop-id',
    client_secret: 'desktop-secret',
    auth_uri: 'https://accounts.google.com/o/oauth2/v2/auth',
    token_uri: 'https://oauth2.googleapis.com/token',
  } }));
  let callbackPort;
  await assert.rejects(connectGoogleCalendar({
    credentialsFile,
    onAuthorizationUrl(value) {
      const redirectUri = new URL(value).searchParams.get('redirect_uri');
      callbackPort = Number(new URL(redirectUri).port);
      throw new Error('could not open browser');
    },
  }), /could not open browser/);
  assert.ok(Number.isInteger(callbackPort) && callbackPort > 0);
  const probe = createServer();
  t.after(() => new Promise((resolve) => probe.close(resolve)));
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(callbackPort, '127.0.0.1', resolve);
  });
});

test('calendar context and renderers preserve partial Calendar evidence without provider writes', async () => {
  const config = configured();
  const document = await collectCalendarContext({
    startDate: '2026-08-14', days: 1, now: Date.parse('2026-08-14T12:00:00Z'), config,
    collectGoogle: async () => ({
      ok: true, partial: false, capacityComplete: true, agendaComplete: true, mode: 'agenda', calendars: [], limitations: [],
      events: [{
        id: 'meeting', title: 'Planning', kind: 'meeting', busy: true, allDay: false,
        startMs: Date.parse('2026-08-14T13:00:00Z'), endMs: Date.parse('2026-08-14T14:00:00Z'),
      }, {
        id: 'overnight', title: 'Overnight', kind: 'meeting', busy: false, allDay: false,
        startMs: Date.parse('2026-08-15T02:00:00Z'), endMs: Date.parse('2026-08-15T05:00:00Z'),
      }],
    }),
  });
  assert.equal(document.ok, true);
  assert.equal(document.agendaComplete, true);
  assert.equal(document.days[0].agenda[0].title, 'Planning');
  assert.equal(document.days[0].capacity.meetingMinutes, 60);
  const rendered = renderPlanningDocument(document);
  assert.match(rendered, /10:00–11:00 Planning/);
  assert.match(rendered, /2026-08-14 23:00–2026-08-15 02:00 Overnight/);
  assert.match(rendered, /calendar busy 1h/);
  assert.doesNotMatch(rendered, /create|insert|update|delete/i);

  const status = {
    ok: true,
    transports: { taskStore: { ok: true }, github: { ok: true } },
    sinceDays: 1,
    sinceDate: '2026-08-14',
    throughDate: '2026-08-14',
    tasks: [], prs: [], localWork: [], taskIdPatternWarnings: [],
  };
  const today = renderToday(buildTodayDocument(status, { planning: document }));
  assert.match(today, /Today — work cockpit \(2026-08-14 America\/Sao_Paulo\)/);
  assert.match(today, /Agenda[\s\S]*Planning[\s\S]*Capacity/);
});

test('incomplete availability evidence withholds capacity instead of claiming an empty calendar', async () => {
  const document = await collectCalendarContext({
    startDate: '2026-08-14', days: 1, config: configured(),
    collectGoogle: async () => ({
      ok: false,
      partial: true,
      capacityComplete: false,
      agendaComplete: false,
      mode: 'agenda',
      calendars: [],
      events: [],
      limitations: [{ scope: 'google-calendar', code: 'AUTH_REQUIRED', message: 'grant revoked' }],
    }),
  });
  assert.equal(document.partial, true);
  assert.equal(document.days[0].capacity, null);
  assert.ok(document.limitations.some((item) => item.code === 'CAPACITY_UNAVAILABLE'));
  assert.match(renderPlanningDocument(document), /Capacity: unavailable because availability evidence is incomplete/);
});

test('calendar CLI keeps connect, listing, status, and disconnect operations explicit', async () => {
  assert.deepEqual(parseCalendarArgs(['connect', '--credentials', '/tmp/client.json', '--availability-only']), {
    command: 'connect', profile: null, credentialsFile: '/tmp/client.json', mode: 'availability', verify: false, json: false, help: false,
  });
  assert.deepEqual(parseCalendarArgs(['connect']), {
    command: 'connect', profile: null, credentialsFile: null, mode: 'agenda', verify: false, json: false, help: false,
  });
  assert.throws(() => parseCalendarArgs(['connect', '--verify']), /valid only with status/);
  const config = configured();
  const status = await runCalendar(['status', '--json'], {
    loadConfig: () => config,
    status: () => ({ connected: true, profile: 'default', mode: 'agenda', path: '/safe/connection.json' }),
  });
  assert.equal(status.exitCode, 0);
  assert.equal(JSON.parse(status.stdout).configured, true);
  const disconnected = await runCalendar(['disconnect'], {
    loadConfig: () => config,
    disconnect: () => true,
  });
  assert.match(disconnected.stdout, /Disconnected/);
});

test('calendar CLI guided connect validates a Desktop client JSON path before OAuth', async () => {
  const messages = [];
  const answers = ['/missing/client.json', '/safe/client.json'];
  const config = configured();
  let connectedCredentials = null;
  const result = await runCalendar(['connect'], {
    loadConfig: () => config,
    promptCredentials: async () => answers.shift(),
    validateCredentials(file) {
      if (file === '/missing/client.json') throw new Error('Could not read Google OAuth client credentials: file not found');
      assert.equal(file, '/safe/client.json');
    },
    writeGuidance(message) { messages.push(message); },
    connect: async ({ credentialsFile, profile, mode }) => {
      connectedCredentials = credentialsFile;
      assert.equal(profile, 'default');
      assert.equal(mode, 'agenda');
      return { mode: 'agenda' };
    },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(connectedCredentials, '/safe/client.json');
  assert.match(messages.join(''), /Google Calendar guided setup/);
  assert.match(messages.join(''), /calendar-json\.googleapis\.com/);
  assert.match(messages.join(''), /That file cannot be used/);
});

test('calendar status verification reports usable, disconnected, revoked, and environment-token connections without exposing tokens', async (t) => {
  const config = configured();
  const configuredCalendarIds = configured({
    calendar: {
      availabilityCalendars: ['primary', 'availability@example.com'],
      agendaCalendars: ['primary', 'agenda@example.com'],
    },
  });
  const verified = await runCalendar(['status', '--verify', '--json'], {
    loadConfig: () => configuredCalendarIds,
    status: () => ({ connected: true, profile: 'default', mode: 'agenda', path: '/safe/connection.json' }),
    resolveAccess: async () => ({ accessToken: 'secret-token', mode: 'agenda' }),
    listCalendars: async (accessToken) => {
      assert.equal(accessToken, 'secret-token');
      return [{ id: 'primary' }, { id: 'work' }];
    },
    verifyModeAccess: async (accessToken, mode, { calendarIds }) => {
      assert.equal(accessToken, 'secret-token');
      assert.equal(mode, 'agenda');
      assert.deepEqual(calendarIds, ['primary', 'availability@example.com', 'agenda@example.com']);
    },
  });
  assert.equal(verified.exitCode, 0);
  assert.deepEqual(JSON.parse(verified.stdout).verification, { ok: true, mode: 'agenda', source: 'connection', calendarCount: 2 });
  assert.doesNotMatch(verified.stdout, /secret-token/);

  const revoked = await runCalendar(['status', '--verify'], {
    loadConfig: () => config,
    status: () => ({ connected: true, profile: 'default', mode: 'agenda', path: '/safe/connection.json' }),
    resolveAccess: async () => { throw new Error('Google OAuth rejected the request: invalid_grant'); },
  });
  assert.equal(revoked.exitCode, 1);
  assert.match(revoked.stdout, /RECONNECT_REQUIRED/);
  assert.match(revoked.stdout, /npm run calendar -- connect again/);

  const invalidClient = await runCalendar(['status', '--verify'], {
    loadConfig: () => config,
    status: () => ({ connected: true, profile: 'default', mode: 'agenda', path: '/safe/connection.json' }),
    resolveAccess: async () => { throw new Error('Google OAuth rejected the request: invalid_client'); },
  });
  assert.equal(invalidClient.exitCode, 1);
  assert.match(invalidClient.stdout, /INVALID_CLIENT/);
  assert.match(invalidClient.stdout, /Desktop OAuth client/);

  const invalidLocal = await runCalendar(['status', '--verify'], {
    loadConfig: () => config,
    status: () => ({ connected: false, profile: 'default', path: '/safe/connection.json', error: 'Google Calendar connection is invalid' }),
    resolveAccess: async () => { throw new Error('Google Calendar connection is invalid: it must contain a non-empty refreshToken'); },
  });
  assert.equal(invalidLocal.exitCode, 1);
  assert.match(invalidLocal.stdout, /INVALID_CONNECTION/);

  const disconnected = await runCalendar(['status', '--verify'], {
    loadConfig: () => config,
    status: () => ({ connected: false, profile: 'default', path: '/safe/connection.json' }),
  });
  assert.equal(disconnected.exitCode, 1);
  assert.match(disconnected.stdout, /NOT_CONNECTED/);

  const previousToken = process.env.DALE_GOOGLE_ACCESS_TOKEN;
  process.env.DALE_GOOGLE_ACCESS_TOKEN = 'environment-secret';
  t.after(() => {
    if (previousToken === undefined) delete process.env.DALE_GOOGLE_ACCESS_TOKEN;
    else process.env.DALE_GOOGLE_ACCESS_TOKEN = previousToken;
  });
  const environment = await runCalendar(['status', '--verify'], {
    loadConfig: () => config,
    status: () => ({ connected: false, profile: 'default', path: '/safe/connection.json' }),
    listCalendars: async (accessToken) => {
      assert.equal(accessToken, 'environment-secret');
      return [{ id: 'primary' }];
    },
    verifyModeAccess: async (accessToken, mode) => {
      assert.equal(accessToken, 'environment-secret');
      assert.equal(mode, 'agenda');
    },
  });
  assert.equal(environment.exitCode, 0);
  assert.match(environment.stdout, /Verification: passed \(environment token; agenda mode; 1 calendar accessible\)/);
  assert.doesNotMatch(environment.stdout, /environment-secret/);

  const staleConnectionDirectory = tempDir();
  const staleConnectionFile = join(staleConnectionDirectory, 'google-calendar.json');
  const previousConnection = process.env.DALE_GOOGLE_CONNECTION;
  write(staleConnectionFile, '{invalid JSON\n');
  process.env.DALE_GOOGLE_CONNECTION = staleConnectionFile;
  t.after(() => {
    rmSync(staleConnectionDirectory, { recursive: true, force: true });
    if (previousConnection === undefined) delete process.env.DALE_GOOGLE_CONNECTION;
    else process.env.DALE_GOOGLE_CONNECTION = previousConnection;
  });
  const environmentWithStaleLocalFile = await runCalendar(['status', '--verify'], {
    loadConfig: () => config,
    listCalendars: async () => [{ id: 'primary' }],
    verifyModeAccess: async () => {},
  });
  assert.equal(environmentWithStaleLocalFile.exitCode, 0);
  assert.match(environmentWithStaleLocalFile.stdout, /Local connection warning \(ignored while environment token is set\)/);

  const staleActiveConnection = await runCalendar(['status', '--verify'], {
    loadConfig: () => config,
    status: () => ({ connected: false, error: 'Google Calendar connection file has an invalid shape', profile: 'default', path: '/safe/connection.json' }),
    resolveAccess: async () => ({ accessToken: 'connection-secret', mode: 'agenda', source: 'connection' }),
    listCalendars: async () => [{ id: 'primary' }],
    verifyModeAccess: async () => {},
  });
  assert.equal(staleActiveConnection.exitCode, 1);

  const missingModeScope = await runCalendar(['status', '--verify'], {
    loadConfig: () => config,
    status: () => ({ connected: true, profile: 'default', mode: 'agenda', path: '/safe/connection.json' }),
    resolveAccess: async () => ({ accessToken: 'secret-token', mode: 'agenda', source: 'connection' }),
    listCalendars: async () => [{ id: 'primary' }],
    verifyModeAccess: async () => { throw new Error('Insufficient Permission'); },
  });
  assert.equal(missingModeScope.exitCode, 1);
  assert.match(missingModeScope.stdout, /REAUTHORIZE_REQUIRED/);
});

test('Calendar runtime has no event mutation endpoint or write scope', () => {
  const source = readFileSync(join(PROJECT_ROOT, 'scripts', 'google-calendar.mjs'), 'utf8');
  const auth = readFileSync(join(PROJECT_ROOT, 'scripts', 'google-calendar-auth.mjs'), 'utf8');
  assert.doesNotMatch(source, /events\.(?:insert|update|patch|delete)/i);
  assert.doesNotMatch(source, /method:\s*['"](?:PUT|PATCH|DELETE)['"]/);
  assert.doesNotMatch(auth, /auth\/calendar\.events(?:['"\s,]|$)/);
  assert.doesNotMatch(auth, /auth\/calendar(?:['"\s,]|$)/);
});

test('spring-forward DST gaps resolve monotonically to the exact transition instant', () => {
  // America/New_York springs forward 2026-03-08 02:00 EST -> 03:00 EDT (07:00Z).
  const ny0200 = zonedDateTimeToMs('2026-03-08', '02:00', 'America/New_York');
  const ny0245 = zonedDateTimeToMs('2026-03-08', '02:45', 'America/New_York');
  const ny0300 = zonedDateTimeToMs('2026-03-08', '03:00', 'America/New_York');
  assert.equal(ny0200, Date.parse('2026-03-08T07:00:00.000Z'));
  assert.equal(ny0245, Date.parse('2026-03-08T07:00:00.000Z'));
  assert.equal(ny0300, Date.parse('2026-03-08T07:00:00.000Z'));
  assert.ok(ny0245 <= ny0300, 'times inside a DST gap must never resolve later than the post-gap hour');

  // Africa/Cairo springs forward 2026-04-24 00:00 EET -> 01:00 EEST (22:00Z prev day).
  const cairo0045 = zonedDateTimeToMs('2026-04-24', '00:45', 'Africa/Cairo');
  const cairo0100 = zonedDateTimeToMs('2026-04-24', '01:00', 'Africa/Cairo');
  assert.equal(cairo0045, cairo0100);

  // A working window starting inside the gap and ending shortly after must survive.
  const days = buildCapacityDays({
    startDate: '2026-03-08',
    days: 1,
    events: [],
    planning: {
      configured: true,
      timeZone: 'America/New_York',
      workingHours: { sunday: [['02:30', '03:30']] },
      breaks: [],
      meetingBuffer: { beforeMinutes: 0, afterMinutes: 0 },
      minimumFocusMinutes: 15,
      planningReserveRatio: 0,
    },
  });
  assert.equal(days[0].capacity.workingMinutes, 30);
});

test('desktop OAuth callback server validates CSRF state before error, rejects non-GET, and closes keep-alive sockets', async (t) => {
  const scratch = tempDir();
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const credentialsFile = join(scratch, 'client.json');
  write(credentialsFile, JSON.stringify({ installed: {
    client_id: 'desktop-id',
    client_secret: 'desktop-secret',
    auth_uri: 'https://accounts.google.com/o/oauth2/v2/auth',
    token_uri: 'https://oauth2.googleapis.com/token',
  } }));
  await assert.rejects(connectGoogleCalendar({
    credentialsFile,
    timeoutMs: 5_000,
    onAuthorizationUrl(value) {
      const redirectUri = new URL(value).searchParams.get('redirect_uri');
      // Send a HEAD request first (must be 405 without aborting), then a forged
      // GET with wrong state and hostile ANSI error text (must fail on state
      // without echoing attacker error text).
      fetch(redirectUri, { method: 'HEAD' }).then(async (headRes) => {
        assert.equal(headRes.status, 405);
        await fetch(`${redirectUri}?state=wrong&error=${encodeURIComponent('\x1b[31mforged-error')}`);
      }).catch(() => {});
    },
  }), (error) => {
    assert.match(error.message, /state was invalid/i);
    assert.doesNotMatch(error.message, /forged-error|\x1b/);
    return true;
  });
});

test('capacity excludes all-day events from meeting buffers and avoids IEEE-754 planningMinutes undercount', () => {
  const day1Start = zonedDateTimeToMs('2026-08-20', '00:00', 'UTC');
  const day2Start = zonedDateTimeToMs('2026-08-21', '00:00', 'UTC');
  const days = buildCapacityDays({
    startDate: '2026-08-20',
    days: 2,
    events: [{
      id: 'all-day-block',
      title: 'Offsite',
      startMs: day1Start,
      endMs: day2Start,
      allDay: true,
      kind: 'meeting',
      busy: true,
    }],
    planning: {
      configured: true,
      timeZone: 'UTC',
      workingHours: {
        thursday: [['09:00', '10:30']],
        friday: [['00:00', '01:30']],
      },
      breaks: [],
      meetingBuffer: { beforeMinutes: 30, afterMinutes: 30 },
      minimumFocusMinutes: 30,
      planningReserveRatio: 0.3,
    },
  });
  // Day 1 is blocked by the all-day event; Day 2 starts at 00:00 and must NOT lose 30m to an after-buffer.
  assert.equal(days[0].capacity.focusMinutes, 0);
  assert.equal(days[1].capacity.bufferMinutes, 0);
  assert.equal(days[1].capacity.focusMinutes, 90);
  // 90 * (1 - 0.3) = 62.99999999999999 in IEEE-754; must yield 63, not 62.
  assert.equal(days[1].capacity.planningMinutes, 63);

  // 60 * (1 - 0.8) = 11.999999999999998 in IEEE-754; must yield 12, not 11.
  const reserve80 = buildCapacityDays({
    startDate: '2026-08-21',
    days: 1,
    events: [],
    planning: {
      configured: true,
      timeZone: 'UTC',
      workingHours: { friday: [['09:00', '10:00']] },
      breaks: [],
      meetingBuffer: { beforeMinutes: 0, afterMinutes: 0 },
      minimumFocusMinutes: 30,
      planningReserveRatio: 0.8,
    },
  });
  assert.equal(reserve80[0].capacity.planningMinutes, 12);
});

test('all-day Google Calendar events anchor to the planning timezone regardless of event start.timeZone', async () => {
  const config = configured({ planning: { timeZone: 'America/New_York' } });
  const result = await collectGoogleCalendar({
    config,
    startDate: '2026-08-20',
    days: 1,
    resolveAccess: async () => ({ accessToken: 'tok', mode: 'agenda' }),
    fetchFn: async (url) => {
      const target = String(url);
      if (target.includes('/users/me/calendarList')) {
        return response({ items: [{ id: 'primary', summary: 'Primary', primary: true }] });
      }
      return response({
        items: [{
          id: 'holiday-1',
          summary: 'Company Holiday',
          status: 'confirmed',
          start: { date: '2026-08-20', timeZone: 'Asia/Tokyo' },
          end: { date: '2026-08-21', timeZone: 'Asia/Tokyo' },
        }],
      });
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].allDay, true);
  assert.equal(result.events[0].startMs, zonedDateTimeToMs('2026-08-20', '00:00', 'America/New_York'));
  assert.equal(result.events[0].endMs, zonedDateTimeToMs('2026-08-21', '00:00', 'America/New_York'));
});
