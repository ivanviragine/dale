// One tokenizer for user-typed CLI options. Every command accepts both
// `--flag value` and `--flag=value`, unknown options stay hard errors (the
// B-94 strictness heritage), and each command declares a schema instead of
// hand-rolling an argv loop — while keeping its own validation and error
// wording, which is why this parses but does not type-check values.
//
// Schema: { '--task': { key: 'task', kind: 'value' }, '--json': { key: 'json' } }
//   kind 'value'  — requires a value; `missingMessage` overrides the error.
//   kind 'flag'   — boolean presence flag (the default); rejects =value.
// Options:
//   allowPositionals — collect non-option arguments instead of rejecting them.
//   unknownMessage   — per-command wording for unrecognized arguments.
// Semantics shared by every command on this parser:
//   - A repeated option is last-wins, matching the pre-existing CLIs.
//   - A space-form value may not start with '--' (that reads as a missing
//     value); a value that genuinely starts with '--' is only expressible
//     as --flag=--value. There is no '--' end-of-options separator.

export function parseCliOptions(argv, schema, {
  allowPositionals = false,
  unknownMessage = (argument) => `Unknown option: ${argument}`,
} = {}) {
  const options = {};
  const positional = [];
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (!argument.startsWith('-')) {
      if (allowPositionals) {
        positional.push(argument);
        continue;
      }
      throw new Error(unknownMessage(argument));
    }
    const eq = argument.startsWith('--') ? argument.indexOf('=') : -1;
    const flag = eq === -1 ? argument : argument.slice(0, eq);
    const entry = schema[flag];
    if (!entry) throw new Error(unknownMessage(argument));
    if (entry.kind !== 'value' && entry.kind !== 'flag' && entry.kind !== undefined) {
      // A schema typo must fail loudly, not degrade into a boolean flag
      // with baffling downstream errors.
      throw new Error(`Invalid option schema for ${flag}: unknown kind ${JSON.stringify(entry.kind)}`);
    }
    if (entry.kind !== 'value') {
      if (eq !== -1) throw new Error(`${flag} does not take a value`);
      options[entry.key] = true;
      continue;
    }
    const raw = eq === -1 ? argv[index + 1] : argument.slice(eq + 1);
    if (eq === -1) {
      // Space form: a missing value or a following option is "no value".
      if (!raw || raw.startsWith('--')) throw new Error(entry.missingMessage || `${flag} requires a value`);
      index++;
    } else if (raw === '') {
      throw new Error(entry.missingMessage || `${flag} requires a value`);
    }
    options[entry.key] = raw;
  }
  return { options, positional };
}
