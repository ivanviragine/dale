#!/usr/bin/env node

import { isCliEntry } from './cli-entry.mjs';
import { parseCliOptions } from './cli-args.mjs';
import { startUiServer } from './ui-server.mjs';

function usage() {
  return 'Usage: ui.mjs [--port 0-65535] [--days 1-365] [--no-calendar]';
}

export function parseArgs(argv) {
  const { options } = parseCliOptions(argv, {
    '--port': { key: 'port', kind: 'value', missingMessage: '--port requires an integer from 0 to 65535' },
    '--days': { key: 'days', kind: 'value', missingMessage: '--days requires an integer from 1 to 365' },
    '--no-calendar': { key: 'noCalendar' },
    '--help': { key: 'help' },
    '-h': { key: 'help' },
  });
  const port = options.port === undefined ? 7373 : Number(options.port);
  const days = options.days === undefined ? 3 : Number(options.days);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error('--port must be an integer from 0 to 65535');
  if (!Number.isInteger(days) || days < 1 || days > 365) throw new Error('--days must be an integer from 1 to 365');
  return { port, days, noCalendar: options.noCalendar === true, help: options.help === true };
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try { options = parseArgs(argv); } catch (error) {
    process.stderr.write(`dale ui: ${error.message}\n${usage()}\n`);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  try {
    const instance = await startUiServer({ ...options, cwd: process.cwd() });
    process.stdout.write(`DALE cockpit: ${instance.url}\n`);
    process.stdout.write('Read-only local server. Press Ctrl+C to stop.\n');
    const stop = async () => {
      await instance.close();
      process.exitCode = 0;
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch (error) {
    const detail = error.code === 'EADDRINUSE'
      ? `port ${options.port} is already in use; pass --port 0 or choose another port`
      : error.message;
    process.stderr.write(`dale ui: ${detail}\n`);
    process.exitCode = 2;
  }
}

if (isCliEntry(import.meta.url)) await main();
