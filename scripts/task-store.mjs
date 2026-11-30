#!/usr/bin/env node

import { createAdapter as clickupAdapter } from './task-store/clickup.mjs';
import { createAdapter as githubAdapter } from './task-store/github.mjs';
import { createAdapter as markdownAdapter } from './task-store/markdown.mjs';
import { isAuthRejectionText, isNetworkFailureText } from './provider-auth.mjs';
import {
  loadConfig, parseCliArgs, providerFromArgs, readStdinJson, TaskStoreError,
  validateCommentPayload, validateMutationPayload,
} from './task-store/common.mjs';

const factories = { clickup: clickupAdapter, github: githubAdapter, markdown: markdownAdapter };

function output(value, extra = {}) {
  process.stdout.write(`${JSON.stringify({ ok: true, data: value, ...extra }, null, 2)}\n`);
}

// A bare `fetch failed` from `cup` is not misleading, but it is not actionable
// either, and it is what an agent relays to the user (#89). Classify at the CLI
// boundary only: transportErrorMetadata's return shape is asserted with
// deepEqual in module-contracts and embedded verbatim by five collectors, so
// the hint is added around it, never inside it.
const NETWORK_REPAIR = 'The provider CLI could not reach its service. Enable network access for the sandbox, or run provider operations outside it, then retry. The request never reached the service, so the stored credential was never checked.';

// Auth markers are tested before network markers here for the same reason the
// classifier pins that order: excusing a real credential rejection as "the
// network is down" hides a fix only the user can make.
function networkRepair(code, message) {
  if (code !== 'TRANSPORT_ERROR' || isAuthRejectionText(message)) return {};
  return isNetworkFailureText(message) ? { repair: NETWORK_REPAIR } : {};
}

function fail(error, provider, command) {
  const known = error instanceof TaskStoreError;
  const code = known ? error.code : 'INTERNAL_ERROR';
  const message = error?.message || String(error);
  process.stdout.write(`${JSON.stringify({
    ok: false,
    error: {
      code,
      message,
      provider: provider || error?.details?.provider || null,
      command: command || null,
      ...(known ? error.details : {}),
      ...(networkRepair(code, message)),
    },
  }, null, 2)}\n`);
  process.exitCode = 1;
}

function requireArg(values, index, label) {
  if (values[index]) return values[index];
  throw new TaskStoreError('INVALID_INPUT', `Missing ${label}`);
}

async function main() {
  const { positional, flags } = parseCliArgs(process.argv.slice(2));
  command = positional.shift();
  const refHint = positional[0] || '';
  const loaded = loadConfig(process.cwd());
  selectedProvider = providerFromArgs(flags.provider, refHint, loaded.config);
  const adapter = factories[selectedProvider](loaded);

  switch (command) {
    case 'capabilities': output({ provider: selectedProvider, ...adapter.capabilities }); break;
    // #82 item 8: there is deliberately no `resolve` command. It had zero
    // consumers and answered a different question per provider — Markdown
    // returned `path#id` without checking the file, ClickUp returned the key
    // it would hand `cup`, neither being the canonical identity that
    // task-refs.js mints for state, the ledger, and branch tokens. Callers
    // that need the provider's canonical key get it from `get`'s `ref`; the
    // adapters keep their own `resolve` for building their transport argv.
    case 'get': output(adapter.get(requireArg(positional, 0, 'task reference'))); break;
    case 'list': {
      // `data` stays the plain task array; `truncated: true` is the explicit
      // incompleteness marker when a provider's own result bound was reached
      // (same convention as work-status's saturated GitHub searches). The
      // contract is "known truncated": false means no truncation was
      // DETECTED, not a completeness promise — a provider whose transport
      // hides its bound (cup) can never detect one.
      const listed = adapter.list();
      output(listed.tasks, { truncated: listed.truncated === true });
      break;
    }
    case 'comments': output(adapter.comments(requireArg(positional, 0, 'task reference'))); break;
    case 'create': output(adapter.create(validateMutationPayload(
      await readStdinJson(), adapter.capabilities, 'create', selectedProvider,
    ))); break;
    case 'adopt':
      if (typeof adapter.adopt !== 'function') throw new TaskStoreError('UNSUPPORTED_CAPABILITY', `${selectedProvider} does not support adopt`);
      output(adapter.adopt(requireArg(positional, 0, 'task reference')));
      break;
    case 'edit': output(adapter.edit(
      requireArg(positional, 0, 'task reference'),
      validateMutationPayload(await readStdinJson(), adapter.capabilities, 'edit', selectedProvider),
    )); break;
    case 'set-status': output(adapter.setStatus(requireArg(positional, 0, 'task reference'), requireArg(positional, 1, 'status'))); break;
    case 'comment': {
      const ref = requireArg(positional, 0, 'task reference');
      const payload = await readStdinJson();
      output(adapter.comment(
        ref,
        adapter.capabilities.comments ? validateCommentPayload(payload, selectedProvider) : payload,
      ));
      break;
    }
    case 'link': output(adapter.link(
      requireArg(positional, 0, 'task reference'),
      { other: requireArg(positional, 1, 'related task reference') },
    )); break;
    default: throw new TaskStoreError('INVALID_INPUT', 'Usage: task-store.mjs <capabilities|get|list|comments|create|adopt|edit|set-status|comment|link> [ref] [status] [--provider name]');
  }
}

let command = null;
let selectedProvider = null;
try {
  // The catch-path fallback must never present an option token as the
  // command in the structured error envelope.
  const first = process.argv[2] || null;
  command = first && !first.startsWith('-') ? first : null;
  await main();
} catch (error) {
  fail(error, selectedProvider, command);
}
