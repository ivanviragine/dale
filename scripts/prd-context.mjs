#!/usr/bin/env node
// Explicit agent workflow helper. It neither fetches tasks nor runs hooks.
// Public web and connected Notion readers hand bounded Markdown to capture.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { parseCliOptions } from './cli-args.mjs';
import { isCliEntry } from './cli-entry.mjs';
import { cliErrorEnvelope } from './cli-exit-codes.mjs';
import { inspectRepositoryFilePath } from './path-inspect.mjs';
import { createPrdStore } from './prd-store.mjs';
import { discoverPrdSources, prdDocument, prdError, prdSource, prdTask, PRD_CONTENT_LIMIT } from './prd-sources.mjs';

const OPTIONS = {
  '--repo': { key: 'repo', kind: 'value' },
  '--source': { key: 'source', kind: 'value' },
  '--accept-change': { key: 'acceptHash', kind: 'value' },
};

function sourceDecision(task, previous) {
  const discovery = discoverPrdSources(task);
  const prior = previous?.selectedSource ?? (previous?.kind === 'document' ? previous.document.source : null);
  if (previous?.descriptionHash === task.descriptionHash) {
    if (prior) return { status: 'found', ...discovery, source: prior, origin: 'previous-selection' };
    if (previous?.kind === 'waived') return { status: 'waived', ...discovery };
  }
  if (discovery.truncated || discovery.limitations.length) return { status: 'partial', ...discovery };
  if (discovery.candidates.length === 1) return { status: 'found', ...discovery, source: discovery.candidates[0] };
  if (discovery.candidates.length > 1) {
    const selected = discovery.candidates.find((source) => source.locator === prior?.locator);
    return selected ? { status: 'found', ...discovery, source: selected }
      : { status: 'ambiguous', ...discovery, question: 'Which of these PRDs governs this task? Select the primary document.' };
  }
  return { status: 'missing', ...discovery,
    question: 'I could not find a PRD in the task description. Please share a Markdown path, public link, or Notion page, or confirm that this task has no PRD.' };
}

function readLocal(source, store) {
  const target = inspectRepositoryFilePath(store.root, decodeURIComponent(source.locator.split('#')[0]));
  if (!target.ok || !target.exists) throw prdError('PRD_UNAVAILABLE', 'The linked Markdown PRD is missing or outside the permitted repository boundary.');
  if (store.exclusions.folder(target.path)) throw prdError('EXCLUDED', 'The linked PRD is excluded from DALE.');
  let descriptor;
  try {
    descriptor = fs.openSync(target.path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size > PRD_CONTENT_LIMIT) throw prdError('INVALID_DOCUMENT', 'The Markdown PRD must be a regular file no larger than 512 KiB.');
    const buffer = Buffer.alloc(PRD_CONTENT_LIMIT + 1);
    let count = 0;
    while (count < buffer.length) {
      const bytesRead = fs.readSync(descriptor, buffer, count, buffer.length - count, count);
      if (bytesRead <= 0) break;
      count += bytesRead;
    }
    if (count > PRD_CONTENT_LIMIT) throw prdError('INVALID_DOCUMENT', 'The Markdown PRD exceeds 512 KiB.');
    let content;
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, count));
    } catch {
      throw prdError('INVALID_DOCUMENT', 'The Markdown PRD must be valid UTF-8 text.');
    }
    return prdDocument(source, content);
  } finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
}

function checkSourceExclusion(source, store) {
  if (source.kind === 'file') {
    const file = inspectRepositoryFilePath(store.root, decodeURIComponent(source.locator.split('#')[0]));
    if (file.ok && store.exclusions.folder(file.path)) throw prdError('EXCLUDED', 'The linked PRD is excluded from DALE.');
  } else if (source.kind !== 'inline') {
    const url = new URL(source.locator);
    const host = url.hostname.toLowerCase().replace(/\.+$/, '');
    if (['github.com', 'www.github.com', 'raw.githubusercontent.com'].includes(host)) {
      const segments = url.pathname.split('/').slice(1, 3);
      let repoSlug = segments.join('/');
      try { repoSlug = segments.map((segment) => decodeURIComponent(segment)).join('/'); } catch { /* fall back to raw */ }
      if (store.exclusions.repository(repoSlug)) {
        throw prdError('EXCLUDED', 'The linked PRD repository is excluded from DALE.');
      }
    }
  }
}

export function readNotionPrd(source, { run = spawnSync } = {}) {
  if (!source.pageId) throw prdError('READER_REQUIRED', 'Use the connected Notion reader to resolve this published page URL, then capture its Markdown.');
  const response = run('ntn', ['api', `v1/pages/${source.pageId}/markdown`, '-X', 'GET', 'markdown_version==v2',
    '--notion-version', '2026-03-11'], { encoding: 'utf8', timeout: 20_000, maxBuffer: PRD_CONTENT_LIMIT * 3, stdio: ['ignore', 'pipe', 'pipe'] });
  if (response.error || response.status !== 0) {
    // The CLI's raw diagnostics may contain URLs, tokens or workspace data.
    throw prdError(response.error?.code === 'ENOENT' ? 'READER_REQUIRED' : 'PRD_UNAVAILABLE',
      'Notion could not be read. Use an already-connected Notion reader, or complete ntn login separately and retry. No credentials were changed.');
  }
  let body;
  try { body = JSON.parse(response.stdout); } catch { throw prdError('PRD_UNAVAILABLE', 'Notion returned an invalid document response.'); }
  if (!body || body.object !== 'page_markdown' || String(body.id || '').replaceAll('-', '').toLowerCase() !== source.pageId.toLowerCase()
    || typeof body.truncated !== 'boolean' || !Array.isArray(body.unknown_block_ids)) {
    throw prdError('PRD_UNAVAILABLE', 'Notion did not return the requested page and completeness metadata.');
  }
  const partial = body.truncated || body.unknown_block_ids.length > 0 || /<unknown\b/i.test(body.markdown || '')
    || (Array.isArray(body.warnings) && body.warnings.length > 0);
  return prdDocument(source, body.markdown, { reader: 'notion-cli', complete: !partial,
    limitations: partial ? ['Notion reports truncated, unsupported, or inaccessible content. Resolve it before claiming complete PRD coverage.'] : [] });
}

export function runPrdContext(argv, input, { createStore = createPrdStore, readNotion = readNotionPrd } = {}) {
  const [command, ...args] = argv;
  if (!['discover', 'read', 'capture', 'waive', 'forget'].includes(command)) throw prdError('INVALID_ARGUMENT', 'Expected discover, read, capture, waive, or forget.');
  const { options } = parseCliOptions(args, OPTIONS);
  if ((options.source || options.acceptHash) && !['read', 'capture'].includes(command)) throw prdError('INVALID_ARGUMENT', 'Source and acceptance options apply only to read or capture.');
  if (options.acceptHash && !/^[a-f\d]{64}$/.test(options.acceptHash)) throw prdError('INVALID_ARGUMENT', '--accept-change requires the reviewed content hash.');
  const task = prdTask(input);
  const store = createStore(options.repo || process.cwd(), task);
  let previous = store.read();
  if (previous?.kind === 'document' && command !== 'forget') checkSourceExclusion(previous.document.source, store);
  if (previous?.selectedSource && command !== 'forget') checkSourceExclusion(previous.selectedSource, store);
  const decision = sourceDecision(task, previous);
  const result = (data) => ({ ok: true, taskRef: task.ref, ...data });
  if (command === 'discover') return result({ ...decision, baseline: previous?.kind === 'document'
    ? { source: previous.document.source, hash: previous.document.hash, fetchedAt: previous.document.fetchedAt } : null });
  if (command === 'waive') {
    store.change(previous, { kind: 'waived' });
    return result({ status: 'waived', message: 'Recorded the user’s decision to proceed without a PRD for this task description.' });
  }
  if (command === 'forget') {
    store.change(previous, null);
    return result({ status: 'forgotten' });
  }
  const source = options.source ? prdSource(options.source) : decision.source;
  if (!source) return result(decision);
  checkSourceExclusion(source, store);
  if (command === 'capture') {
    if (!options.source || !['url', 'notion'].includes(source.kind) || !input?.document || typeof input.document.complete !== 'boolean'
      || typeof input.document.reader !== 'string' || !input.document.reader.trim() || input.document.reader.length > 100) {
      throw prdError('INVALID_DOCUMENT', 'Capture requires a remote --source plus {task, document:{content, complete, limitations, reader}} from the host reader. Use read for local files or the task description.');
    }
  }
  // A user's selected source survives partial, unavailable and changed reads.
  // Keep that choice separate from the last complete, accepted document.
  if (options.source && (previous?.selectedSource?.locator !== source.locator || previous?.descriptionHash !== task.descriptionHash)) {
    previous = store.change(previous, previous?.kind === 'document'
      ? { kind: 'document', document: previous.document, selectedSource: source }
      : { kind: 'selected', selectedSource: source });
  }
  let document;
  if (command === 'capture') {
    document = prdDocument(source, input.document.content, { ...input.document, now: Date.now() });
  } else if (source.kind === 'inline') document = prdDocument(source, task.description, { reader: 'task-description' });
  else if (source.kind === 'file') document = readLocal(source, store);
  else if (source.kind === 'notion') document = readNotion(source);
  else return result({ status: 'reader-required', source, message: 'Read this URL with the host’s public-page reader, then capture the returned Markdown. Do not treat a login page, excerpt, or search snippet as a complete PRD.' });
  if (!document.complete) return result({ status: 'partial', document, baselineUnchanged: true });
  const baseline = previous?.kind === 'document' ? previous.document : null;
  const changed = baseline && (baseline.source.locator !== source.locator || baseline.hash !== document.hash);
  if (options.acceptHash && options.acceptHash !== document.hash) throw prdError('STALE_DOCUMENT', 'The PRD changed since that content hash was reviewed. Read the new document before accepting it.');
  if (changed && !options.acceptHash) return result({ status: 'changed', document, baseline, baselineUnchanged: true,
    message: 'Compare the changed requirements before accepting this hash. Do not silently expand the task scope.' });
  if (!baseline || changed || previous.descriptionHash !== task.descriptionHash) store.change(previous, { kind: 'document', document, selectedSource: source });
  return result({ status: 'ready', document, baselineHash: document.hash });
}

async function main() {
  if (process.argv.slice(2).some((arg) => ['--help', '-h'].includes(arg))) {
    console.log('Usage: prd-context.mjs <discover|read|capture|waive|forget> [--repo PATH] [--source PATH_OR_URL] [--accept-change SHA256]\nRead a fetched task JSON (or {task, document} for capture) from stdin. No task-provider or document-source writes.');
    return;
  }
  try {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      if (bytes > PRD_CONTENT_LIMIT * 3) throw prdError('INVALID_INPUT', 'PRD input exceeds the size limit.');
      chunks.push(chunk);
    }
    const result = runPrdContext(process.argv.slice(2), JSON.parse(Buffer.concat(chunks).toString('utf8')));
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = ['ready', 'found', 'waived', 'forgotten'].includes(result.status) ? 0 : 1;
  } catch (error) {
    console.log(JSON.stringify(cliErrorEnvelope(error), null, 2));
    process.exitCode = 2;
  }
}
if (isCliEntry(import.meta.url)) await main();
