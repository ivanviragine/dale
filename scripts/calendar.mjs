#!/usr/bin/env node

import { isCliEntry } from './cli-entry.mjs';
import { createInterface } from 'node:readline/promises';
import { loadCalendarPlanningConfig } from './calendar-config.mjs';
import {
  CALENDAR_PROFILE_RE,
  classifyGoogleAccessFailure,
  connectGoogleCalendar,
  disconnectGoogleCalendar,
  googleConnectionStatus,
  loadGoogleClientCredentials,
  resolveGoogleAccess,
} from './google-calendar-auth.mjs';
import { listGoogleCalendars, verifyGoogleCalendarModeAccess } from './google-calendar.mjs';

function usage() {
  return [
    'Usage:',
    '  calendar.mjs status [--profile NAME] [--verify] [--json]',
    '  calendar.mjs connect --credentials FILE [--profile NAME] [--availability-only]',
    '  calendar.mjs connect [--profile NAME] [--availability-only]  # guided setup',
    '  calendar.mjs calendars [--profile NAME] [--json]',
    '  calendar.mjs disconnect [--profile NAME]',
  ].join('\n');
}

export function parseArgs(argv) {
  const command = argv[0];
  if (!command || !['status', 'connect', 'calendars', 'disconnect'].includes(command)) {
    throw new Error('Expected status, connect, calendars, or disconnect');
  }
  const out = {
    command, profile: null, credentialsFile: null, mode: 'agenda', verify: false, json: false, help: false,
  };
  for (let index = 1; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '--verify') out.verify = true;
    else if (arg === '--availability-only') out.mode = 'availability';
    else if (arg === '--profile' || arg.startsWith('--profile=')) {
      const value = arg === '--profile' ? argv[++index] : arg.slice('--profile='.length);
      if (!CALENDAR_PROFILE_RE.test(value || '')) throw new Error('--profile must contain only letters, digits, underscores, or hyphens');
      out.profile = value;
    } else if (arg === '--credentials' || arg.startsWith('--credentials=')) {
      const value = arg === '--credentials' ? argv[++index] : arg.slice('--credentials='.length);
      if (!value) throw new Error('--credentials requires a file');
      out.credentialsFile = value;
    } else throw new Error(`Unknown option: ${arg}`);
  }
  if (command !== 'connect' && out.credentialsFile) throw new Error('--credentials is valid only with connect');
  if (command !== 'connect' && out.mode !== 'agenda') throw new Error('--availability-only is valid only with connect');
  if (command !== 'status' && out.verify) throw new Error('--verify is valid only with status');
  return out;
}

function renderConnectGuide() {
  return [
    'Google Calendar guided setup',
    '',
    '1. Create or select a Google Cloud project:',
    '   https://console.cloud.google.com/projectselector2/home/dashboard',
    '2. Enable the Google Calendar API:',
    '   https://console.cloud.google.com/apis/library/calendar-json.googleapis.com',
    '3. Configure the OAuth audience and create a Desktop app client:',
    '   https://console.cloud.google.com/auth/overview',
    '   https://console.cloud.google.com/auth/clients',
    '4. Download that client JSON, then paste its path below.',
    '',
    'For personal-account guidance, including Testing versus In production, see:',
    'https://github.com/ivanviragine/dale/blob/master/references/calendar.md',
  ].join('\n');
}

async function promptForInput(question) {
  const reader = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await reader.question(question);
  } finally {
    reader.close();
  }
}

async function collectGuidedCredentials({ prompt, validate, write }) {
  write(`${renderConnectGuide()}\n\n`);
  for (;;) {
    const answer = await prompt('Desktop client JSON path (press Enter to cancel): ');
    const credentialsFile = String(answer || '').trim();
    if (!credentialsFile) throw new Error('Google Calendar setup cancelled; no credentials file was provided');
    try {
      validate(credentialsFile);
      return credentialsFile;
    } catch (error) {
      write(`That file cannot be used: ${error.message}\nPlease try again.\n\n`);
    }
  }
}

// The classification now lives beside the access resolution it describes
// (google-calendar-auth.mjs), so the collector's limitation code and this
// command's verdict cannot disagree about what a failure means.
function verificationFailure(error) {
  return { ok: false, ...classifyGoogleAccessFailure(error) };
}

async function verifyCalendarConnection(profile, {
  resolveAccess = resolveGoogleAccess,
  listCalendars = listGoogleCalendars,
  verifyModeAccess = verifyGoogleCalendarModeAccess,
  calendarIdsForMode = () => ['primary'],
} = {}) {
  try {
    const access = await resolveAccess(profile);
    const calendars = await listCalendars(access.accessToken);
    await verifyModeAccess(access.accessToken, access.mode, { calendarIds: calendarIdsForMode(access.mode) });
    return {
      ok: true,
      mode: access.mode,
      source: access.source || 'connection',
      calendarCount: calendars.length,
    };
  } catch (error) {
    return verificationFailure(error);
  }
}

function renderStatus(status, configured, verification = null) {
  const lines = ['Google Calendar connection'];
  lines.push(`- Profile: ${status.profile}`);
  lines.push(`- Connected: ${status.connected ? 'yes' : 'no'}`);
  lines.push(`- Calendar enabled in global config: ${configured.enabled ? 'yes' : 'no'}`);
  if (status.connected) {
    lines.push(`- Mode: ${status.mode}`);
    lines.push(`- Connected at: ${status.connectedAt || 'unknown'}`);
    lines.push(`- Credential file: ${status.path}`);
  }
  if (status.error) {
    const label = verification?.ok && verification.source === 'environment'
      ? 'Local connection warning (ignored while environment token is set)'
      : 'Error';
    lines.push(`- ${label}: ${status.error}`);
  }
  if (verification) {
    if (verification.ok) {
      const source = verification.source === 'environment' ? 'environment token' : 'local connection';
      lines.push(`- Verification: passed (${source}; ${verification.mode || 'unknown'} mode; ${verification.calendarCount} calendar${verification.calendarCount === 1 ? '' : 's'} accessible)`);
    } else {
      lines.push(`- Verification: failed [${verification.code}] — ${verification.message}`);
      lines.push(`- Next step: ${verification.repair}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function renderCalendars(calendars) {
  const lines = ['Google calendars'];
  if (!calendars.length) lines.push('- None available.');
  for (const calendar of calendars) {
    const flags = [calendar.primary ? 'primary' : null, calendar.selected ? 'selected' : null, calendar.accessRole]
      .filter(Boolean).join(', ');
    lines.push(`- ${calendar.summary} — ${calendar.id}${flags ? ` (${flags})` : ''}`);
  }
  return `${lines.join('\n')}\n`;
}

// Exported for tests only: the injected dependencies are how connect/status/verify
// are exercised without a Google OAuth transport.
export async function runCalendar(argv, dependencies = {}) {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    return { stdout: `${usage()}\n`, stderr: '', exitCode: 0 };
  }
  let args;
  try { args = parseArgs(argv); } catch (error) {
    return { stdout: '', stderr: `calendar: ${error.message}\n${usage()}\n`, exitCode: 1 };
  }
  if (args.help) return { stdout: `${usage()}\n`, stderr: '', exitCode: 0 };
  const configured = (dependencies.loadConfig || loadCalendarPlanningConfig)();
  const profile = args.profile || configured.profile;
  try {
    if (args.command === 'status') {
      const status = (dependencies.status || googleConnectionStatus)(profile);
      let verification = null;
      if (args.verify) {
        verification = await verifyCalendarConnection(profile, {
          resolveAccess: dependencies.resolveAccess || resolveGoogleAccess,
          listCalendars: dependencies.listCalendars || listGoogleCalendars,
          verifyModeAccess: dependencies.verifyModeAccess || verifyGoogleCalendarModeAccess,
          calendarIdsForMode(mode) {
            if (mode === 'availability') return configured.availabilityCalendars;
            return [...new Set([...configured.availabilityCalendars, ...configured.agendaCalendars])];
          },
        });
      }
      return {
        stdout: args.json
          ? `${JSON.stringify({ ...status, configured: configured.enabled, ...(verification ? { verification } : {}) }, null, 2)}\n`
          : renderStatus(status, configured, verification),
        stderr: '',
        exitCode: (status.error && !(verification?.ok && verification.source === 'environment'))
          || (verification && !verification.ok) ? 1 : 0,
      };
    }
    if (args.command === 'connect') {
      const connect = dependencies.connect || connectGoogleCalendar;
      const credentialsFile = args.credentialsFile || await (() => {
        if (!dependencies.promptCredentials && !process.stdin.isTTY) {
          throw new Error('connect requires --credentials FILE when stdin is not an interactive terminal');
        }
        return collectGuidedCredentials({
          prompt: dependencies.promptCredentials || promptForInput,
          validate: dependencies.validateCredentials || loadGoogleClientCredentials,
          write: dependencies.writeGuidance || ((message) => process.stderr.write(message)),
        });
      })();
      const status = await connect({
        credentialsFile,
        profile,
        mode: args.mode,
        onAuthorizationUrl(url) {
          (dependencies.onAuthorizationUrl || ((value) => process.stderr.write(`Open this URL in your browser:\n${value}\n`)))(url);
        },
      });
      return { stdout: `Connected Google Calendar profile ${profile} in ${status.mode} mode.\n`, stderr: '', exitCode: 0 };
    }
    if (args.command === 'calendars') {
      const access = await (dependencies.resolveAccess || resolveGoogleAccess)(profile);
      const calendars = await (dependencies.listCalendars || listGoogleCalendars)(access.accessToken);
      return { stdout: args.json ? `${JSON.stringify(calendars, null, 2)}\n` : renderCalendars(calendars), stderr: '', exitCode: 0 };
    }
    const removed = (dependencies.disconnect || disconnectGoogleCalendar)(profile);
    return { stdout: removed ? `Disconnected Google Calendar profile ${profile} locally.\n` : `Google Calendar profile ${profile} was not connected.\n`, stderr: '', exitCode: 0 };
  } catch (error) {
    return { stdout: '', stderr: `calendar: ${error.message}\n`, exitCode: 1 };
  }
}

export async function main(argv = process.argv.slice(2)) {
  const result = await runCalendar(argv);
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  if (result.exitCode) process.exitCode = result.exitCode;
}

if (isCliEntry(import.meta.url)) await main();
