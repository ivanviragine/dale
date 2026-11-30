import { validCalendarDate } from './timezone.mjs';
import { parseCliOptions } from './cli-args.mjs';
import { EXIT_COMPLETE, EXIT_FAILURE, EXIT_PARTIAL } from './cli-exit-codes.mjs';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function parsePlanArgs(argv, {
  dateFlag,
  defaultDays,
  maxDays,
  // Explicit capability, not the old covert `maxDays !== defaultDays`
  // inference: a command that wants a --days range says so.
  supportsDays = false,
} = {}) {
  // The missing-value messages repeat the validation wording below on
  // purpose: the pre-parser loops reported a bare `--date` / `--days` with
  // the same format/range text, and both paths must keep reading
  // identically. Change them together.
  const { options } = parseCliOptions(argv, {
    [dateFlag]: { key: 'startDate', kind: 'value', missingMessage: `${dateFlag} must be YYYY-MM-DD` },
    '--json': { key: 'json' },
    '--help': { key: 'help' },
    '-h': { key: 'help' },
    ...(supportsDays ? { '--days': { key: 'days', kind: 'value', missingMessage: `--days must be an integer from 1 to ${maxDays}` } } : {}),
  });
  const out = { startDate: null, days: defaultDays, json: options.json === true, help: options.help === true };
  if (options.startDate !== undefined) {
    if (!DATE_RE.test(options.startDate || '') || !validCalendarDate(options.startDate)) {
      throw new Error(`${dateFlag} must be YYYY-MM-DD`);
    }
    out.startDate = options.startDate;
  }
  if (options.days !== undefined) {
    const days = Number(options.days);
    if (!Number.isInteger(days) || days < 1 || days > maxDays) {
      throw new Error(`--days must be an integer from 1 to ${maxDays}`);
    }
    out.days = days;
  }
  return out;
}

export async function runPlanCommand(argv, {
  collect,
  dateFlag,
  defaultDays,
  maxDays,
  supportsDays = false,
  title,
  usage,
  render,
} = {}) {
  let args;
  try {
    args = parsePlanArgs(argv, { dateFlag, defaultDays, maxDays, supportsDays });
  } catch (error) {
    return { stdout: '', stderr: `${title.toLowerCase().replace(' ', '-')}: ${error.message}\n${usage}\n`, exitCode: EXIT_FAILURE };
  }
  if (args.help) return { stdout: `${usage}\n`, stderr: '', exitCode: EXIT_COMPLETE };
  try {
    const document = await collect({ startDate: args.startDate, days: args.days });
    return {
      stdout: args.json ? `${JSON.stringify(document, null, 2)}\n` : render(document, { title }),
      stderr: '',
      exitCode: document.ok ? EXIT_COMPLETE : EXIT_PARTIAL,
    };
  } catch (error) {
    return { stdout: '', stderr: `${title.toLowerCase().replace(' ', '-')}: ${error.message}\n`, exitCode: EXIT_FAILURE };
  }
}
