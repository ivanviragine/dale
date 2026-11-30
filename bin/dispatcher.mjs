import { lstatSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PUBLIC_COMMANDS = Object.freeze({
  doctor: 'scripts/doctor.mjs',
  today: 'scripts/today.mjs',
  standup: 'scripts/standup.mjs',
  'day-plan': 'scripts/day-plan.mjs',
  'week-plan': 'scripts/week-plan.mjs',
  'work-status': 'scripts/work-status.mjs',
  calendar: 'scripts/calendar.mjs',
  activity: 'scripts/activity.mjs',
  ui: 'scripts/ui.mjs',
});

export const PUBLIC_COMMAND_NAMES = Object.freeze(Object.keys(PUBLIC_COMMANDS));

export function usage() {
  return [
    'Usage:',
    '  dale <command> [arguments...]',
    '  dale help [command]',
    '  dale --help',
    '  dale --version',
    '',
    'Commands:',
    ...PUBLIC_COMMAND_NAMES.map((command) => `  ${command}`),
    '',
    "Run 'dale help <command>' for command-specific usage.",
  ].join('\n');
}

function topLevelFailure(message, stderr) {
  stderr.write(`dale: ${message}\n\n${usage()}\n`);
  return { exitCode: 2, signal: null };
}

export function packageRoot(entryUrl = import.meta.url) {
  return dirname(dirname(fileURLToPath(entryUrl)));
}

export function resolveCommandTarget(command, {
  entryUrl = import.meta.url,
  registry = PUBLIC_COMMANDS,
  inspect = lstatSync,
} = {}) {
  const root = packageRoot(entryUrl);
  const registered = registry[command];
  if (typeof registered !== 'string' || registered.length === 0) {
    throw new Error(`command '${command}' has no registered script`);
  }
  const target = resolve(root, registered);
  const fromRoot = relative(root, target);
  if (fromRoot === '' || fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    throw new Error(`command '${command}' has an invalid registered script`);
  }
  let targetStat;
  try {
    targetStat = inspect(target);
  } catch {
    throw new Error(`registered script for '${command}' is missing`);
  }
  if (!targetStat.isFile() || targetStat.isSymbolicLink()) {
    throw new Error(`registered script for '${command}' is not a regular file`);
  }
  return target;
}

export function runChild(scriptPath, argv, {
  spawnChild = spawn,
  cwd = process.cwd(),
  env = process.env,
} = {}) {
  return new Promise((resolveResult, reject) => {
    const child = spawnChild(process.execPath, [scriptPath, ...argv], {
      cwd,
      env,
      shell: false,
      stdio: 'inherit',
    });
    child.once('error', reject);
    child.once('close', (exitCode, signal) => resolveResult({ exitCode, signal }));
  });
}

function packageVersion(entryUrl) {
  const packageFile = resolve(packageRoot(entryUrl), 'package.json');
  const parsed = JSON.parse(readFileSync(packageFile, 'utf8'));
  if (typeof parsed.version !== 'string' || parsed.version.length === 0) {
    throw new Error('package version is unavailable');
  }
  return parsed.version;
}

export async function dispatch(argv, {
  entryUrl = import.meta.url,
  registry = PUBLIC_COMMANDS,
  stdout = process.stdout,
  stderr = process.stderr,
  run = runChild,
} = {}) {
  if (argv.length === 0 || (argv.length === 1 && argv[0] === 'help')) {
    stdout.write(`${usage()}\n`);
    return { exitCode: 0, signal: null };
  }

  const [command, ...forwarded] = argv;
  if (command === '--help' || command === '-h') {
    if (forwarded.length > 0) return topLevelFailure(`${command} does not accept operands`, stderr);
    stdout.write(`${usage()}\n`);
    return { exitCode: 0, signal: null };
  }
  if (command === '--version' || command === '-V') {
    if (forwarded.length > 0) return topLevelFailure(`${command} does not accept operands`, stderr);
    try {
      stdout.write(`${packageVersion(entryUrl)}\n`);
      return { exitCode: 0, signal: null };
    } catch (error) {
      return topLevelFailure(error.message, stderr);
    }
  }

  let selected = command;
  let childArgv = forwarded;
  if (command === 'help') {
    if (forwarded.length !== 1) return topLevelFailure('help accepts at most one command', stderr);
    [selected] = forwarded;
    childArgv = ['--help'];
  }
  if (!Object.hasOwn(registry, selected)) return topLevelFailure(`unknown command '${selected}'`, stderr);

  let scriptPath;
  try {
    scriptPath = resolveCommandTarget(selected, { entryUrl, registry });
  } catch (error) {
    return topLevelFailure(error.message, stderr);
  }
  try {
    return await run(scriptPath, childArgv);
  } catch (error) {
    return topLevelFailure(`could not start '${selected}': ${error.message}`, stderr);
  }
}

export function mirrorChildSignal(signal) {
  try {
    process.kill(process.pid, signal);
  } catch (error) {
    process.stderr.write(`dale: could not mirror child signal ${signal}: ${error.message}\n`);
    process.exitCode = 1;
  }
}
