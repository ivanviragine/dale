// PRD discovery is pure: a task body can nominate a document, never a tool
// invocation. Retrieval and the agent's requirements judgment are separate.
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { tryCanonicalTaskRef } from './task-refs.js';

export const PRD_CONTENT_LIMIT = 512 * 1024;
export const PRD_DESCRIPTION_LIMIT = 128 * 1024;
export const PRD_SOURCE_LIMIT = 8;
const DOCUMENT_LABEL = /\b(?:prds?|product\s+requirements(?:\s+document)?|requirements\s+(?:doc(?:ument)?|specification)|product\s+spec|specification|design\s+doc(?:ument)?)\b/i;
const DOCUMENT_PATH = /(?:^|[/_.-])(?:prds?|specs?|requirements)(?:[/_.-]|$)/i;
export const prdHash = (value) => createHash('sha256').update(value).digest('hex');
export function prdError(code, message) { return Object.assign(new Error(message), { code }); }

export function prdTask(input) {
  const task = input?.task ?? (input?.ok === true ? input.data : input);
  const ref = tryCanonicalTaskRef(task?.ref);
  if (!ref || (ref.provider === 'github' && !ref.key.includes('/'))) {
    throw prdError('INVALID_TASK', 'Supply a fetched task with a canonical provider-qualified reference.');
  }
  const description = task.description ?? '';
  const title = task.title ?? '';
  if (typeof description !== 'string' || typeof title !== 'string'
    || Buffer.byteLength(description) > PRD_DESCRIPTION_LIMIT || title.length > 10_000) {
    throw prdError('INVALID_TASK', 'Task description or title exceeds the PRD discovery limit.');
  }
  return { ref, title, description, descriptionHash: prdHash(JSON.stringify([title, description])) };
}

export function prdSource(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048 || /[\x00-\x1f\x7f]/.test(value)) {
    throw prdError('INVALID_SOURCE', 'A PRD source must be a bounded Markdown path or HTTPS URL.');
  }
  const source = value.trim();
  if (source === 'task-description') return { kind: 'inline', locator: source };
  if (/^[a-z][a-z\d+.-]*:/i.test(source) || source.startsWith('//')) {
    let url;
    try { url = new URL(source); } catch { throw prdError('INVALID_SOURCE', 'Invalid PRD URL.'); }
    const host = url.hostname.toLowerCase();
    const normalizedHost = host.replace(/\.+$/, '');
    if (url.protocol !== 'https:' || url.username || url.password || url.port
      || !normalizedHost.includes('.') || normalizedHost === 'localhost'
      || isIP(normalizedHost.replace(/^\[|\]$/g, '')) || normalizedHost.endsWith('.localhost')
      || /\.(?:local|internal|lan|home|test|invalid)$/.test(normalizedHost)) {
      throw prdError('INVALID_SOURCE', 'PRD URLs must use public HTTPS hosts without embedded credentials or custom ports.');
    }
    const notion = normalizedHost === 'notion.so' || normalizedHost.endsWith('.notion.so')
      || normalizedHost === 'notion.site' || normalizedHost.endsWith('.notion.site');
    const id = notion ? url.pathname.match(/([a-f\d]{32}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})(?:\/)?$/i)?.[1] : null;
    return { kind: notion ? 'notion' : 'url', locator: url.href, ...(id ? { pageId: id.replaceAll('-', '') } : {}) };
  }
  const [encodedFile, ...fragment] = source.split('#');
  let file;
  try { file = decodeURIComponent(encodedFile); } catch { throw prdError('INVALID_SOURCE', 'Invalid Markdown path encoding.'); }
  if (/[\x00-\x1f\x7f]/.test(file)) throw prdError('INVALID_SOURCE', 'Invalid Markdown path.');
  if (path.isAbsolute(file) || file.includes('\\') || file.split('/').includes('..') || !/\.(?:md|mdown|markdown)$/i.test(file)) {
    throw prdError('INVALID_SOURCE', 'Local PRDs must be repository-relative Markdown files.');
  }
  // Keep encoded filename delimiters stable when a stored source is parsed again.
  const locator = path.posix.normalize(file).replace(/[%#]/g, encodeURIComponent);
  return { kind: 'file', locator: `${locator}${fragment.length ? `#${fragment.join('#')}` : ''}` };
}

function proseOnly(text) {
  let fence = null;
  return text.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
    (comment) => comment.replace(/[^\n]/g, ' ')).split(/\r?\n/).map((line) => {
    const marker = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
      return '';
    }
    return fence ? '' : line;
  }).join('\n');
}

// A small balanced-destination scanner avoids truncating URLs at a valid
// parenthesis. It does not pretend to be a Markdown renderer.
function markdownLinks(line) {
  const links = [];
  const starts = /(!?)\[([^\]\n]+)\]\(/g;
  for (const match of line.matchAll(starts)) {
    let end = match.index + match[0].length;
    const start = end;
    let depth = 1;
    for (; end < line.length && end - start <= 2048; end++) {
      if (line[end] === '\\') { end++; continue; }
      if (line[end] === '(') depth++;
      if (line[end] === ')' && --depth === 0) break;
    }
    if (depth !== 0) continue;
    const raw = line.slice(start, end).trim();
    const closeAngle = raw.startsWith('<') ? raw.indexOf('>') : -1;
    const target = raw.startsWith('<')
      ? (closeAngle === -1 ? raw : raw.slice(1, closeAngle))
      : raw.replace(/\s+["'][^\n]*$/, '');
    links.push({ image: Boolean(match[1]), label: match[2], target, index: match.index, end: end + 1 });
  }
  return links;
}

function hasSubstantiveInlinePrd(text) {
  if (!/^\s{0,3}#{1,6}\s+(?:PRD\b|Product requirements\b)/im.test(text)) return false;
  let requirementLevel = null;
  const prose = [];
  for (const line of text.split('\n')) {
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.+)/);
    if (heading) {
      if (/^(?:Goals?|Requirements|Acceptance criteria|Non-goals)\b/i.test(heading[2])) requirementLevel = heading[1].length;
      else if (requirementLevel !== null && heading[1].length <= requirementLevel) requirementLevel = null;
      continue;
    }
    if (requirementLevel === null || /^\s{0,3}\[[^\]]+\]:/.test(line)) continue;
    let content = line;
    for (const link of markdownLinks(line).reverse()) content = content.slice(0, link.index) + content.slice(link.end);
    prose.push(content.replace(/<a\b[^>]*>[\s\S]*?<\/a\s*>/gi, '')
      .replace(/\[[^\]]*\](?:\[[^\]]*\])?|https:\/\/\S+|<[^>]*>/g, ''));
  }
  const requirements = prose.join('\n').trim();
  return requirements.length >= 60 && requirements.split(/\s+/).length >= 8;
}

export function discoverPrdSources(task) {
  const text = proseOnly(task.description || (task.ref.provider === 'markdown' ? task.title : ''));
  const candidates = new Map();
  const rejected = [];
  const definitions = new Map();
  for (const line of text.split('\n')) {
    const definition = line.match(/^\s{0,3}\[([^\]]+)\]:\s*(?:<([^>]+)>|(\S+))/);
    if (definition) definitions.set(definition[1].toLowerCase(), definition[2] || definition[3]);
  }
  const add = (target, line, label) => {
    try {
      const source = prdSource(target.replaceAll('&amp;', '&'));
      if (!candidates.has(source.locator)) candidates.set(source.locator, { ...source, line, label: label.slice(0, 200) });
    } catch (error) { rejected.push({ line, code: error.code, message: error.message }); }
  };
  let sectionLabel = '';
  let pendingLabel = '';
  for (const [index, line] of text.split('\n').entries()) {
    const heading = line.match(/^\s{0,3}#{1,6}\s+(.+)/);
    if (heading) sectionLabel = DOCUMENT_LABEL.test(heading[1]) ? heading[1] : '';
    const contextLabel = sectionLabel || pendingLabel;
    if (line.trim()) pendingLabel = DOCUMENT_LABEL.test(line) && /:\s*$/.test(line) && line.length < 100 ? line : '';
    if (/^\s{0,3}\[[^\]]+\]:/.test(line)) continue;
    const links = markdownLinks(line);
    let previousEnd = 0;
    for (const link of links) {
      if (!link.image && (DOCUMENT_LABEL.test(link.label) || DOCUMENT_PATH.test(link.target)
        || contextLabel || DOCUMENT_LABEL.test(line.slice(previousEnd, link.index)))) add(link.target, index + 1, link.label);
      previousEnd = link.end;
    }
    const referenceText = line.replace(/!\[[^\]\n]*\](?:\[[^\]\n]*\])?/g, (image) => ' '.repeat(image.length));
    for (const match of referenceText.matchAll(/\[([^\]\n]+)\]\[([^\]\n]*)\]/g)) {
      const target = definitions.get((match[2] || match[1]).toLowerCase());
      if (target && (DOCUMENT_LABEL.test(match[1]) || contextLabel)) add(target, index + 1, match[1]);
    }
    for (const match of referenceText.matchAll(/(?<!!)\[([^\]\n]+)\](?![\[(])/g)) {
      const target = definitions.get(match[1].toLowerCase());
      if (target && (DOCUMENT_LABEL.test(match[1]) || contextLabel)) add(target, index + 1, match[1]);
    }
    let cursor = 0;
    let remainder = '';
    for (const link of links) {
      remainder += line.slice(cursor, link.index) + ' '.repeat(link.end - link.index);
      cursor = link.end;
    }
    remainder += line.slice(cursor);
    remainder = remainder.replace(/!\[[^\]\n]*\](?:\[[^\]\n]*\])?/g, (image) => ' '.repeat(image.length));
    remainder = remainder.replace(/<a\b[^>]*\bhref\s*=\s*(["'])([^"']+)\1[^>]*>([\s\S]*?)<\/a\s*>/gi, (whole, quote, target, label) => {
      const textLabel = label.replace(/<[^>]*>/g, '');
      if (DOCUMENT_LABEL.test(textLabel) || contextLabel || DOCUMENT_PATH.test(target)) add(target, index + 1, textLabel);
      return ' '.repeat(whole.length);
    });
    const labeled = DOCUMENT_LABEL.test(remainder) || contextLabel;
    for (const match of remainder.matchAll(/https:\/\/[^\s<>"`]+/g)) {
      let target = match[0].replace(/[.,;]+$/, '');
      while (target.endsWith(')') && (target.match(/\)/g)?.length || 0) > (target.match(/\(/g)?.length || 0)) target = target.slice(0, -1);
      if (labeled || DOCUMENT_PATH.test(target) || /https:\/\/(?:[^/]+\.)?notion\.(?:so|site)\//i.test(target)) add(target, index + 1, contextLabel || 'Document URL');
    }
    if (labeled) {
      for (const match of remainder.matchAll(/`([^`\n]+\.(?:md|mdown|markdown)(?:#[^`\n]*)?)`|(?:^|[\s(])([\w./-]+\.(?:md|mdown|markdown)(?:#[\w-]+)?)(?=\s|$|[,.):;])/gi)) {
        add(match[1] || match[2], index + 1, contextLabel || 'PRD path');
      }
    }
  }
  // Keep substantive inline requirements even when they cite another spec.
  // A requirements heading containing only a link is not a second PRD.
  if (hasSubstantiveInlinePrd(text)) {
    add('task-description', 1, 'PRD in task description');
  }
  return { candidates: [...candidates.values()].slice(0, PRD_SOURCE_LIMIT), truncated: candidates.size > PRD_SOURCE_LIMIT,
    limitations: rejected.slice(0, PRD_SOURCE_LIMIT) };
}

export function prdDocument(source, content, { complete = true, limitations = [], reader = 'local', now = Date.now() } = {}) {
  if (typeof content !== 'string' || !content.trim() || Buffer.byteLength(content) > PRD_CONTENT_LIMIT || content.includes('\0')) {
    throw prdError('INVALID_DOCUMENT', 'PRD content must be nonempty UTF-8 text no larger than 512 KiB.');
  }
  if (typeof complete !== 'boolean' || !Array.isArray(limitations) || limitations.length > 32
    || limitations.some((item) => typeof item !== 'string' || item.length > 1000)) {
    throw prdError('INVALID_DOCUMENT', 'Document completeness and limitations must be explicit and bounded.');
  }
  const text = content.replace(/\r\n/g, '\n');
  const sections = [];
  for (const [index, line] of proseOnly(text).split('\n').entries()) {
    const heading = line.match(/^(#{1,6})\s+(.+)/);
    if (heading && sections.length < 200) sections.push({ title: heading[2].slice(0, 240), line: index + 1 });
  }
  return { source, content: text, hash: prdHash(text), complete: complete && limitations.length === 0,
    limitations, reader, fetchedAt: now, sections };
}
