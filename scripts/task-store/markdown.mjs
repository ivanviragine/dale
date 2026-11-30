import { withExclusions } from './common.mjs';
import { randomBytes, createHash } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import directoryLock from '../directory-lock.js';
import { configForProvider, taskEnvelope, TaskStoreError, unsupported } from './common.mjs';
import { markdownSectionName } from '../tracker-config.js';

const { withDirectoryLock } = directoryLock;

export const capabilities = Object.freeze({
  read: true, list: true, create: true, edit: true, comments: false, links: false,
  parent: false, assignee: false, dueDate: false, estimate: false, priority: false,
  value: false, workflowStatus: false,
  createFields: Object.freeze(['title', 'project', 'section']),
  editFields: Object.freeze(['title']),
});

const LIST_ITEM_RE = /^([ \t]*)([-+*]|\d{1,9}[.)])(?:([ \t]+)(.*)|)$/;
const HEADING_RE = /^(#{1,6})\s+.*$/;
const ID_RE = /\s*<!--\s*(?:dale|task-work-helper):id=([a-f0-9]{32})\s*-->\s*$/i;
const HTML_BLOCK_TAG_RE = /^<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|source|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[ \t\n/>]|$)/i;
const HTML_ATTRIBUTE_NAME = '[A-Za-z_:][A-Za-z0-9_.:-]*';
const HTML_ATTRIBUTE_VALUE = '(?:[^\\s"\'=<>`]+|\'[^\']*\'|"[^"]*")';
const COMPLETE_HTML_TAG_RE = new RegExp(
  `^(?:</[A-Za-z][A-Za-z0-9-]*[ \\t]*>|<[A-Za-z][A-Za-z0-9-]*(?:[ \\t]+${HTML_ATTRIBUTE_NAME}(?:[ \\t]*=[ \\t]*${HTML_ATTRIBUTE_VALUE})?)*[ \\t]*/?>)[ \\t]*$`,
);
const THEMATIC_BREAK_RE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|(?:-[ \t]*){3,})$/;
const LOCK_TIMEOUT_MS = 4_000;

function digest(content) { return createHash('sha256').update(content).digest('hex'); }

function advanceColumns(column, whitespace) {
  for (const char of whitespace) column += char === '\t' ? 4 - (column % 4) : 1;
  return column;
}

function leadingColumns(line) {
  return advanceColumns(0, line.match(/^[ \t]*/)[0]);
}

function stripIndent(line, columns) {
  let column = 0;
  let index = 0;
  while (column < columns && index < line.length) {
    const char = line[index];
    if (char !== ' ' && char !== '\t') return null;
    const next = advanceColumns(column, char);
    index += 1;
    if (next >= columns) return `${' '.repeat(next - columns)}${line.slice(index)}`;
    column = next;
  }
  return column >= columns ? line.slice(index) : null;
}

function blockLineFor(line, stack) {
  const indent = leadingColumns(line);
  for (let i = stack.length - 1; i >= 0; i--) {
    if (indent >= stack[i].contentIndent) {
      return { baseIndent: stack[i].contentIndent, line: stripIndent(line, stack[i].contentIndent) };
    }
  }
  return { baseIndent: 0, line };
}

function stackForContainer(stack, baseIndent) {
  if (baseIndent === 0) return [];
  const index = stack.findLastIndex((entry) => entry.contentIndent === baseIndent);
  return index === -1 ? [] : stack.slice(0, index + 1);
}

function listItemFor(line) {
  const match = line.match(LIST_ITEM_RE);
  if (!match) return null;
  const markerIndent = advanceColumns(0, match[1]);
  const markerEnd = markerIndent + match[2].length;
  const whitespace = match[3] ?? ' ';
  const rawContent = match[4] ?? '';
  const rawContentIndent = advanceColumns(markerEnd, whitespace);
  const rawPadding = rawContentIndent - markerEnd;
  const excessPadding = rawContent !== '' && rawPadding > 4 ? rawPadding - 1 : 0;
  const contentIndent = excessPadding > 0 ? markerEnd + 1 : rawContentIndent;
  const orderedStart = /^\d/.test(match[2]) ? Number.parseInt(match[2], 10) : null;
  return {
    markerIndent,
    contentIndent,
    padding: contentIndent - markerEnd,
    orderedStart,
    prefix: `${match[1]}${match[2]}${whitespace}`,
    content: `${' '.repeat(excessPadding)}${rawContent}`,
  };
}

function listPlacement(stack, item) {
  if (!item) return null;
  for (let i = stack.length - 1; i >= 0; i--) {
    if (item.markerIndent >= stack[i].contentIndent && item.markerIndent <= stack[i].contentIndent + 3) {
      return { parent: i };
    }
  }
  if (item.markerIndent <= 3) return { parent: -1 };
  return null;
}

function htmlBlockFor(line, allowTypeSeven = true) {
  const match = line.match(/^ {0,3}(.*)$/);
  if (!match) return null;
  const rest = match[1];
  if (rest.startsWith('<!--')) return { end: '-->' };
  if (rest.startsWith('<?')) return { end: '?>' };
  if (rest.startsWith('<![CDATA[')) return { end: ']]>' };
  if (/^<![A-Z]/.test(rest)) return { end: '>' };
  const raw = rest.match(/^<(script|pre|style|textarea)(?:[ \t>]|$)/i);
  if (raw) return { endRe: new RegExp(`</${raw[1]}[ \\t]*>`, 'i') };
  if (HTML_BLOCK_TAG_RE.test(rest) || (allowTypeSeven && COMPLETE_HTML_TAG_RE.test(rest))) {
    return { untilBlank: true };
  }
  return null;
}

function htmlBlockEnds(block, line) {
  if (block.untilBlank) return line.trim() === '';
  if (block.endRe) return block.endRe.test(line);
  return line.includes(block.end);
}

export function parseMarkdown(content, file = 'TODO.md') {
  const newline = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.split(/\r?\n/);
  let fence = null;
  let htmlBlock = null;
  let indentedCode = null;
  let listStack = [];
  let paragraph = null;
  const headings = [];
  const tasks = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const blank = line.trim() === '';
    if (blank) paragraph = null;
    if (indentedCode != null) {
      if (blank || leadingColumns(line) >= indentedCode) continue;
      indentedCode = null;
    }
    if (fence) {
      const contained = stripIndent(line, fence.baseIndent);
      if (!blank && contained == null) {
        fence = null;
      } else {
        const closing = (contained ?? '').match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
        if (closing && closing[1][0] === fence.marker && closing[1].length >= fence.length) fence = null;
        continue;
      }
    }
    if (htmlBlock) {
      const contained = stripIndent(line, htmlBlock.baseIndent);
      if (!blank && contained == null) {
        htmlBlock = null;
      } else {
        if (htmlBlockEnds(htmlBlock, contained ?? '')) htmlBlock = null;
        continue;
      }
    }

    const existingBlockLine = blockLineFor(line, listStack);
    if (THEMATIC_BREAK_RE.test(existingBlockLine.line)) {
      listStack = stackForContainer(listStack, existingBlockLine.baseIndent);
      paragraph = null;
      continue;
    }

    const item = listItemFor(line);
    const candidatePlacement = listPlacement(listStack, item);
    const candidateContainerIndent = candidatePlacement?.parent === -1
      ? 0
      : listStack[candidatePlacement?.parent]?.contentIndent;
    const blockedParagraphInterruption = paragraph && (
      item?.content.trim() === ''
      || (candidateContainerIndent === paragraph.containerIndent
        && item?.orderedStart != null
        && item.orderedStart !== 1)
    );
    const placement = blockedParagraphInterruption ? null : candidatePlacement;
    const placedStack = placement
      ? (placement.parent === -1
          ? [item]
          : [...listStack.slice(0, placement.parent + 1), item])
      : listStack;
    const codeIndent = listStack.length > 0 ? listStack.at(-1).contentIndent + 4 : 4;
    if (!blank && leadingColumns(line) >= codeIndent && !placement) {
      indentedCode = codeIndent;
      continue;
    }

    const blockLine = placement && item.padding <= 4
      ? { baseIndent: item.contentIndent, line: item.content }
      : blockLineFor(line, listStack);
    const opening = blockLine.line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (opening && !(opening[1][0] === '`' && opening[2].includes('`'))) {
      fence = { marker: opening[1][0], length: opening[1].length, baseIndent: blockLine.baseIndent };
      listStack = stackForContainer(placedStack, blockLine.baseIndent);
      paragraph = null;
      continue;
    }
    const htmlOpening = htmlBlockFor(blockLine.line, !paragraph);
    if (htmlOpening) {
      if (!htmlBlockEnds(htmlOpening, blockLine.line)) {
        htmlBlock = { ...htmlOpening, baseIndent: blockLine.baseIndent };
      }
      listStack = stackForContainer(placedStack, blockLine.baseIndent);
      paragraph = null;
      continue;
    }
    const heading = blockLine.line.match(HEADING_RE);
    if (heading) {
      if (blockLine.baseIndent === 0) headings.push({ line: i + 1, level: heading[1].length });
      listStack = stackForContainer(placedStack, blockLine.baseIndent);
      paragraph = null;
      continue;
    }

    if (placement) {
      listStack = placedStack;
      paragraph = item.content.trim() === '' ? null : { containerIndent: item.contentIndent };
      const task = item.padding <= 4 ? item.content.match(/^\[([ xX])\][ \t]+(.*)$/) : null;
      if (task) {
        const idMatch = task[2].match(ID_RE);
        const title = idMatch ? task[2].slice(0, idMatch.index).trimEnd() : task[2].trimEnd();
        tasks.push({
          id: idMatch?.[1]?.toLowerCase() || null,
          stable: !!idMatch,
          title,
          completed: task[1].toLowerCase() === 'x',
          line: i + 1,
          prefix: item.prefix,
          file,
        });
      }
    } else if (!blank) {
      const indent = leadingColumns(line);
      while (listStack.length > 0 && indent < listStack.at(-1).contentIndent) listStack.pop();
      if (!paragraph) {
        const container = listStack.findLast((entry) => indent >= entry.contentIndent);
        paragraph = { containerIndent: container?.contentIndent ?? 0 };
      }
    }
  }
  return { tasks, headings, newline, lines };
}

function parseKey(input, defaultPath) {
  let value = String(input || '').replace(/^markdown:/i, '');
  const index = value.lastIndexOf('#');
  if (index !== -1) return { path: value.slice(0, index) || defaultPath, id: value.slice(index + 1) };
  return { path: defaultPath, id: value };
}

function normalizedTask(task, root, absolutePath) {
  const path = relative(root, absolutePath) || basename(absolutePath);
  const key = `${path}#${task.id || `line-${task.line}`}`;
  return taskEnvelope({
    provider: 'markdown', key, title: task.title, status: task.completed ? 'done' : 'open',
    state: task.completed ? 'done' : 'open', capabilities,
    extra: { project: path, stable: task.stable, line: task.line },
  });
}

function resolveTaskPath(root, configuredPath) {
  const absolutePath = resolve(root, configuredPath);
  const rel = relative(root, absolutePath);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || resolve(root, rel) !== absolutePath) {
    throw new TaskStoreError('INVALID_PATH', 'Markdown task files must be inside the repository', { path: configuredPath });
  }
  assertTaskFileIsNotSymlink(absolutePath, configuredPath);
  const realRoot = realpathSync(root);
  let existing = absolutePath;
  while (true) {
    try {
      lstatSync(existing);
      break;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      const parent = dirname(existing);
      if (parent === existing) break;
      existing = parent;
    }
  }
  let realExisting;
  try {
    realExisting = realpathSync(existing);
  } catch {
    throw new TaskStoreError('INVALID_PATH', 'Markdown task files cannot escape through a symbolic link', { path: configuredPath });
  }
  if (realExisting !== realRoot && !realExisting.startsWith(`${realRoot}${sep}`)) {
    throw new TaskStoreError('INVALID_PATH', 'Markdown task files cannot escape through a symbolic link', { path: configuredPath });
  }
  return absolutePath;
}

function assertTaskFileIsNotSymlink(path, displayPath = path) {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) {
      throw new TaskStoreError('INVALID_PATH', 'Markdown task files cannot be symbolic links', { path: displayPath });
    }
    if (!stat.isFile()) {
      throw new TaskStoreError('INVALID_PATH', 'Markdown task files must be regular files', { path: displayPath });
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

function taskTitle(value) {
  const title = String(value ?? '').trim();
  if (!title) throw new TaskStoreError('INVALID_INPUT', 'Markdown task titles cannot be empty');
  if (/[\r\n]/.test(title) || /<!--\s*(?:dale|task-work-helper):id=/i.test(title)) {
    throw new TaskStoreError('INVALID_INPUT', 'Markdown task titles must be one line and cannot contain a stable-ID marker');
  }
  return title;
}

function assertUniqueIds(document) {
  const ids = new Set();
  for (const task of document.parsed.tasks) {
    if (task.id && ids.has(task.id)) throw new TaskStoreError('DUPLICATE_ID', `Duplicate Markdown task id: ${task.id}`);
    if (task.id) ids.add(task.id);
  }
}

function readDocument(root, configuredPath) {
  const absolutePath = resolveTaskPath(root, configuredPath);
  const content = existsSync(absolutePath) ? readFileSync(absolutePath, 'utf8') : '';
  const document = { absolutePath, content, parsed: parseMarkdown(content, configuredPath), hash: digest(content) };
  assertUniqueIds(document);
  return document;
}

function locate(document, id) {
  const wanted = String(id || '').toLowerCase();
  const byId = document.parsed.tasks.filter((task) => task.id === wanted);
  if (byId.length > 1) throw new TaskStoreError('DUPLICATE_ID', `Duplicate Markdown task id: ${id}`);
  if (byId.length === 1) return byId[0];
  const lineMatch = wanted.match(/^line-(\d+)$/);
  if (lineMatch) return document.parsed.tasks.find((task) => task.line === Number(lineMatch[1])) || null;
  return null;
}

// Exported for tests only outside this module: the lock-timeout and stale-write
// contracts are asserted directly, including from a second process.
export function withTaskFileLock(path, fn, timeoutMs = LOCK_TIMEOUT_MS) {
  const lockPath = `${path}.dale.lock`;
  const result = withDirectoryLock(lockPath, fn, { timeoutMs });
  if (!result.acquired) throw new TaskStoreError('LOCK_TIMEOUT', `Timed out waiting to update ${path}`);
  return result.value;
}

// Exported for tests only outside this module (see withTaskFileLock above).
export function atomicReplace(path, originalHash, content) {
  mkdirSync(dirname(path), { recursive: true });
  return withTaskFileLock(path, () => {
    assertTaskFileIsNotSymlink(path);
    const current = existsSync(path) ? readFileSync(path, 'utf8') : '';
    if (digest(current) !== originalHash) throw new TaskStoreError('STALE_WRITE', `${path} changed while the task update was being prepared`);
    const existingMode = existsSync(path) ? statSync(path).mode & 0o777 : null;
    const mode = existingMode ?? 0o644;
    const temp = `${path}.dale.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
    const fd = openSync(temp, 'wx', mode);
    let writeError = null;
    try {
      writeFileSync(fd, content, 'utf8');
      fsyncSync(fd);
    } catch (error) {
      writeError = error;
    } finally {
      closeSync(fd);
    }
    if (writeError) {
      try { unlinkSync(temp); } catch { /* best effort */ }
      throw writeError;
    }
    try {
      // openSync's mode argument is masked by the process umask; chmod only when
      // preserving an existing file's mode so newly created files honor umask.
      if (existingMode !== null) chmodSync(temp, existingMode);
      // Catch an editor or non-adapter writer that changed the file while the
      // replacement bytes were being flushed. The adjacent lock serializes all
      // dale writers; this second check narrows the external-writer
      // race to the final rename itself.
      assertTaskFileIsNotSymlink(path);
      const beforeRename = existsSync(path) ? readFileSync(path, 'utf8') : '';
      if (digest(beforeRename) !== originalHash) {
        throw new TaskStoreError('STALE_WRITE', `${path} changed while the task update was being prepared`);
      }
      renameSync(temp, path);
    } catch (error) {
      try { unlinkSync(temp); } catch { /* best effort */ }
      throw error;
    }
  });
}

function replaceTaskLine(document, task, { title = task.title, completed = task.completed, adopt = false }) {
  const id = task.id || (adopt ? randomBytes(16).toString('hex') : null);
  if (!id) throw new TaskStoreError('UNSTABLE_TASK', 'This checkbox needs an approved adopt write before it can be changed');
  const marker = `<!-- dale:id=${id} -->`;
  document.parsed.lines[task.line - 1] = `${task.prefix}[${completed ? 'x' : ' '}] ${title} ${marker}`;
  return { id, content: document.parsed.lines.join(document.parsed.newline) };
}

function appendBlock(lines, block) {
  const insertion = lines.at(-1) === '' ? lines.length - 1 : lines.length;
  const separator = insertion > 0 && lines[insertion - 1] !== '' ? [''] : [];
  lines.splice(insertion, 0, ...separator, ...block);
}

export function createAdapter({ root, config }) {
  const providerConfig = configForProvider(config, 'markdown');
  const defaultPath = providerConfig.path || 'TODO.md';
  const readFor = (input = '') => {
    const ref = parseKey(input, defaultPath);
    return { ref, document: readDocument(root, ref.path) };
  };
  return withExclusions({
    provider: 'markdown', capabilities,
    resolve(input) { const ref = parseKey(input, defaultPath); return `${ref.path}#${ref.id}`; },
    get(key) {
      const { ref, document } = readFor(key);
      const task = locate(document, ref.id);
      if (!task) throw new TaskStoreError('NOT_FOUND', `Markdown task not found: ${key}`);
      return normalizedTask(task, root, document.absolutePath);
    },
    list() {
      const document = readDocument(root, defaultPath);
      // The whole file is parsed, so a markdown listing is never truncated.
      return {
        tasks: document.parsed.tasks
          .filter((task) => !task.completed)
          .map((task) => normalizedTask(task, root, document.absolutePath)),
        truncated: false,
      };
    },
    comments() { return unsupported('markdown', 'comments'); },
    create(payload) {
      const requestedPath = payload.project || defaultPath;
      const document = readDocument(root, requestedPath);
      const id = randomBytes(16).toString('hex');
      const taskLine = `- [ ] ${taskTitle(payload.title)} <!-- dale:id=${id} -->`;
      const requestedSection = payload.section ?? providerConfig.section;
      if (requestedSection != null && /[\r\n]/.test(String(requestedSection))) {
        throw new TaskStoreError('INVALID_INPUT', 'Markdown section names must be one line');
      }
      // Trimmed exactly once, here, with the shared normalizer doctor and
      // config-validation already used. Matching and appending the RAW value
      // meant a leading-space section (" Next") validated, reported "section
      // Next exists" PASS, and then appended a SECOND `##  Next` heading
      // below the real one — the heading regex tolerates trailing
      // whitespace and not leading.
      const heading = markdownSectionName(requestedSection);
      let lines = document.parsed.lines;
      if (document.content === '') {
        lines = heading ? [`# TODO`, '', `## ${heading}`, '', taskLine, ''] : ['# TODO', '', taskLine, ''];
      } else if (heading) {
        const headingRe = new RegExp(`^(#{1,6})\\s+${String(heading).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i');
        const sectionHeading = document.parsed.headings.find(({ line }) => headingRe.test(lines[line - 1]));
        const start = sectionHeading ? sectionHeading.line - 1 : -1;
        if (start === -1) {
          appendBlock(lines, [`## ${heading}`, '', taskLine]);
        } else {
          const level = sectionHeading.level;
          const boundary = document.parsed.headings.find(({ line, level: candidateLevel }) => (
            line > sectionHeading.line && candidateLevel <= level
          ));
          let end = boundary ? boundary.line - 1 : lines.length;
          const nextHeading = Boolean(boundary);
          if (end === lines.length && lines.at(-1) === '') end--;
          let insertion = end;
          while (insertion > start + 1 && lines[insertion - 1] === '') insertion--;
          const hasContent = insertion > start + 1;
          if (hasContent) {
            // Keep the task with existing section content and preserve (or add)
            // one visual separator before the next peer/parent heading.
            lines.splice(insertion, 0, taskLine, ...(nextHeading && insertion === end ? [''] : []));
          } else if (nextHeading) {
            // An empty section's existing blank line belongs before the first
            // task; add a separate blank after it before the next heading.
            lines.splice(end, 0, ...(end === start + 1 ? [''] : []), taskLine, '');
          } else {
            // At EOF, insert before the final-newline sentinel while retaining
            // conventional heading spacing for an otherwise empty section.
            lines.splice(end, 0, ...(end === start + 1 ? [''] : []), taskLine);
          }
        }
      } else {
        appendBlock(lines, [taskLine]);
      }
      const updatedContent = lines.join(document.parsed.newline);
      const plannedDocument = { parsed: parseMarkdown(updatedContent, requestedPath) };
      assertUniqueIds(plannedDocument);
      if (!locate(plannedDocument, id)) {
        throw new TaskStoreError('INVALID_UPDATE', 'Refusing to write a Markdown task that the parser cannot read back');
      }
      atomicReplace(document.absolutePath, document.hash, updatedContent);
      return this.get(`${requestedPath}#${id}`);
    },
    adopt(key) {
      const { ref, document } = readFor(key);
      const task = locate(document, ref.id);
      if (!task) throw new TaskStoreError('NOT_FOUND', `Markdown task not found: ${key}`);
      if (task.stable) return normalizedTask(task, root, document.absolutePath);
      const updated = replaceTaskLine(document, task, { adopt: true });
      atomicReplace(document.absolutePath, document.hash, updated.content);
      return this.get(`${ref.path}#${updated.id}`);
    },
    edit(key, payload) {
      const { ref, document } = readFor(key);
      const task = locate(document, ref.id);
      if (!task) throw new TaskStoreError('NOT_FOUND', `Markdown task not found: ${key}`);
      const updated = replaceTaskLine(document, task, { title: Object.hasOwn(payload, 'title') ? taskTitle(payload.title) : task.title });
      atomicReplace(document.absolutePath, document.hash, updated.content);
      return this.get(`${ref.path}#${updated.id}`);
    },
    setStatus(key, requested) {
      const normalized = String(requested).toLowerCase();
      if (!['open', 'todo', 'done', 'closed', 'complete', 'completed'].includes(normalized)) {
        throw new TaskStoreError('UNSUPPORTED_STATUS', 'Markdown tasks support only open and done');
      }
      const { ref, document } = readFor(key);
      const task = locate(document, ref.id);
      if (!task) throw new TaskStoreError('NOT_FOUND', `Markdown task not found: ${key}`);
      const completed = ['done', 'closed', 'complete', 'completed'].includes(normalized);
      const updated = replaceTaskLine(document, task, { completed });
      atomicReplace(document.absolutePath, document.hash, updated.content);
      return this.get(`${ref.path}#${updated.id}`);
    },
    comment() { return unsupported('markdown', 'comments'); },
    link() { return unsupported('markdown', 'links'); },
  }, { root, config });
}
