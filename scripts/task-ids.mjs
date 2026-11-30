import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import projectConfig from './project-config.js';
import taskRefs from './task-refs.js';

const { loadConfigLayers } = projectConfig;
const { CLICKUP_SHORT_ID_WIDTH, CLICKUP_NATIVE_SHORT_ID_BODY } = taskRefs;
const BRANCH_TOKEN_BODY = Object.fromEntries(
  taskRefs.BRANCH_TOKEN_GRAMMAR.map(({ provider, recover }) => [provider, recover]),
);

const MAX_EXTRA_PATTERN_LENGTH = 200;
const MAX_EXTRA_PATTERN_INPUT = 8_192;
const MAX_EXTRA_PATTERN_COUNT = 10;
const EXTRA_PATTERN_TIMEOUT_MS = 250;
const REGEX_WORKER = fileURLToPath(new URL('./task-id-regex-worker.mjs', import.meta.url));

// ClickUp's default short ID: 6-9 alnum chars, must mix letters+digits.
const SHORT_ID_SOURCE = String.raw`\b(?=${CLICKUP_SHORT_ID_WIDTH}\b)${CLICKUP_NATIVE_SHORT_ID_BODY}\b`;
// The capture must start with an alphanumeric so extraction cannot mint a
// leading-dash candidate that the ClickUp adapter (resolveRef in
// task-store/clickup.mjs) would then reject as INVALID_REF — or, before that
// validation existed, hand to `cup` as an option.
const URL_ID_SOURCE = String.raw`https?:\/\/app\.clickup\.com\/t\/(?:[a-z0-9][a-z0-9_-]*\/)?([a-z0-9][a-z0-9_-]*)(?![a-z0-9_-]|\/[^/?#\s])`;
// Case-insensitive for branch names, which are commonly lowercased even when a
// workspace's real custom-ID prefix is uppercase; prose (PR titles and bodies)
// requires the uppercase prefix and skips STANDARD_ID_PREFIXES.
const PREFIX_ID_SOURCE = String.raw`\b([A-Z][A-Z0-9_]{1,9}-\d+)\b`;
// Standards and formats that look like `PREFIX-123` in prose but never name a task.
const STANDARD_ID_PREFIXES = new Set(['SHA', 'UTF', 'ISO', 'RFC', 'CVE', 'CWE', 'HTTP', 'TLS', 'SSL', 'MD', 'AES', 'RSA', 'IPV', 'X', 'ES', 'PEP']);
const GITHUB_URL_SOURCE = String.raw`https?:\/\/github\.com\/([a-z0-9_.-]+\/[a-z0-9_.-]+)\/issues\/(\d+)`;
const GITHUB_KEY_SOURCE = String.raw`\b([a-z0-9_.-]+\/[a-z0-9_.-]+)#(\d+)\b`;
// Branch-derived sources reuse task-refs.js's branch-token character
// classes, so the grammar has one home. The \b boundaries stay: this scans
// free text (PR titles, commit subjects), not a branch name, and the
// branch-segment boundary rule is deliberately a different, stricter thing.
const GITHUB_BRANCH_SOURCE = String.raw`\bgh-(${BRANCH_TOKEN_BODY.github})\b`;
const MARKDOWN_REF_SOURCE = String.raw`(?:markdown:)?([^\s#(\[\x60"'<][^\s#]*)#([a-f0-9]{32})`;
const MARKDOWN_MARKER_SOURCE = String.raw`(?:dale|task-work-helper):id=([a-f0-9]{32})`;
const MARKDOWN_BRANCH_SOURCE = String.raw`\btodo-(${BRANCH_TOKEN_BODY.markdown})\b`;

function unsafePatternReason(pattern) {
  if (pattern.length > MAX_EXTRA_PATTERN_LENGTH) return `longer than ${MAX_EXTRA_PATTERN_LENGTH} characters`;
  if (/\\[1-9]/.test(pattern)) return 'contains a backreference';
  if (/\(\?(?!:)/.test(pattern)) return 'contains lookaround or an inline regular-expression mode';
  // Nested repetition is the classic catastrophic-backtracking shape:
  // `(a+)+`, `([a-z]*){2,}`, and variants. Alternation inside a repeated
  // group is similarly ambiguous (`(a|aa)+`), so reject it as well.
  if (/\([^()]*(?:[*+]|\{\d+(?:,\d*)?\})[^()]*\)\s*(?:[*+?]|\{)/.test(pattern)) return 'contains nested repetition';
  if (/\([^()]*\|[^()]*\)\s*(?:[*+?]|\{)/.test(pattern)) return 'repeats an alternation group';
  return null;
}

export function compileExtraTaskIdPatterns(patterns) {
  const compiled = [];
  const warnings = [];
  const supplied = Array.isArray(patterns) ? patterns : [];
  if (supplied.length > MAX_EXTRA_PATTERN_COUNT) {
    warnings.push(`Only the first ${MAX_EXTRA_PATTERN_COUNT} custom task-ID patterns are used.`);
  }
  for (const pattern of supplied.slice(0, MAX_EXTRA_PATTERN_COUNT)) {
    if (typeof pattern !== 'string') {
      warnings.push('Skipped non-string custom task-ID pattern.');
      continue;
    }
    const unsafe = unsafePatternReason(pattern);
    if (unsafe) {
      warnings.push(`Skipped unsafe custom task-ID pattern (${unsafe}): ${pattern}`);
      continue;
    }
    try {
      // Compile once for syntax validation, but never execute repository-owned
      // regex in this long-lived helper process. Runtime matching is isolated
      // in a time-bounded child below.
      new RegExp(pattern, 'gi');
      compiled.push({ source: pattern });
    } catch (error) {
      warnings.push(`Skipped invalid custom task-ID pattern (${error.message}): ${pattern}`);
    }
  }
  return { patterns: compiled, warnings };
}

// Through the shared layered loader, so `taskIdPatterns.extra` set in the
// MACHINE-WIDE config is honored. This used to read <root>/.dale.json
// directly, which made a global setting silently invisible to task-ID
// extraction while every other consumer of that same config layer honored it.
// Corruption is reported as a warning rather than swallowed: the loader never
// throws, and extraction has nowhere to fail to.
export function loadTaskIdPatterns(repoRoot) {
  const { config, problems } = loadConfigLayers(repoRoot);
  const compiled = compileExtraTaskIdPatterns(config.taskIdPatterns?.extra);
  return {
    patterns: compiled.patterns,
    warnings: [
      ...problems.map((problem) => `Could not read custom task-ID patterns: ${problem}`),
      ...compiled.warnings,
    ],
  };
}

function extractBuiltInCandidates(text, { freeText = false } = {}) {
  const input = String(text || '');
  const found = new Map(); // provider-aware candidate identity -> {id, source}
  const add = (id, source, provider = 'clickup') => {
    if (!id) return;
    // Markdown keys embed a repository-relative path and are byte-exact;
    // ClickUp and GitHub candidate spellings are case-insensitive.
    const key = `${provider}:${provider === 'markdown' ? id : id.toLowerCase()}`;
    if (!found.has(key)) found.set(key, { id, source, provider });
  };

  for (const match of input.matchAll(new RegExp(GITHUB_URL_SOURCE, 'gi'))) add(`${match[1]}#${match[2]}`, 'github-url', 'github');
  for (const match of input.matchAll(new RegExp(GITHUB_KEY_SOURCE, 'gi'))) add(`${match[1]}#${match[2]}`, 'github-key', 'github');
  for (const match of input.matchAll(new RegExp(GITHUB_BRANCH_SOURCE, 'gi'))) add(`#${match[1]}`, 'github-branch', 'github');
  for (const match of input.matchAll(new RegExp(MARKDOWN_REF_SOURCE, 'gi'))) add(`${match[1]}#${match[2]}`, 'markdown-ref', 'markdown');
  for (const match of input.matchAll(new RegExp(MARKDOWN_MARKER_SOURCE, 'gi'))) add(`TODO.md#${match[1]}`, 'markdown-marker', 'markdown');
  for (const match of input.matchAll(new RegExp(MARKDOWN_BRANCH_SOURCE, 'gi'))) add(match[1], 'markdown-branch', 'markdown');

  // Mask explicit GitHub/Markdown references before applying ClickUp's broad
  // short/custom-ID heuristics. Otherwise `gh-123` is also a valid-looking
  // ClickUp custom ID, and mixed-alphanumeric repository names inside a
  // GitHub URL can become spurious ClickUp candidates.
  const clickupInput = input
    .replace(new RegExp(GITHUB_URL_SOURCE, 'gi'), ' ')
    .replace(new RegExp(GITHUB_KEY_SOURCE, 'gi'), ' ')
    .replace(new RegExp(GITHUB_BRANCH_SOURCE, 'gi'), ' ')
    .replace(new RegExp(MARKDOWN_REF_SOURCE, 'gi'), ' ')
    .replace(new RegExp(MARKDOWN_MARKER_SOURCE, 'gi'), ' ')
    .replace(new RegExp(MARKDOWN_BRANCH_SOURCE, 'gi'), ' ');
  for (const match of clickupInput.matchAll(new RegExp(URL_ID_SOURCE, 'gi'))) add(match[1], 'url');
  // Prose (PR titles and bodies) keeps ClickUp's uppercase custom-ID prefix, so words such as
  // `faq-0` or `scanner-0` are not read as task IDs; lowercased branch names stay case-insensitive.
  for (const match of clickupInput.matchAll(new RegExp(PREFIX_ID_SOURCE, freeText ? 'g' : 'gi'))) {
    if (freeText && STANDARD_ID_PREFIXES.has(match[1].split('-')[0])) continue;
    add(match[1], 'prefix');
  }
  for (const match of clickupInput.matchAll(new RegExp(SHORT_ID_SOURCE, 'gi'))) add(match[0], 'short-id');

  return { found, add };
}

// `freeText` marks prose inputs: `true` for all, or one boolean per input.
export function extractTaskIdCandidatesBatch(texts, extraPatterns = [], { freeText = false } = {}) {
  const inputs = (Array.isArray(texts) ? texts : [texts]).map((text) => String(text || ''));
  const states = inputs.map((input, index) => extractBuiltInCandidates(input, {
    freeText: Array.isArray(freeText) ? freeText[index] === true : freeText === true,
  }));
  const warnings = [];

  // Static screening catches common bad shapes, but JavaScript regex safety
  // cannot be proven by a small heuristic. Execute each repository-controlled
  // pattern in a disposable process with a hard timeout. A pattern that evades
  // the screen can consume at most this child's budget, never wedge the helper.
  const boundedInputs = inputs.map((input) => input.slice(0, MAX_EXTRA_PATTERN_INPUT));
  for (const item of extraPatterns) {
    const source = typeof item === 'string' ? item : item?.source;
    if (!source) continue;
    const child = spawnSync(process.execPath, [REGEX_WORKER], {
      input: JSON.stringify({ source, texts: boundedInputs }),
      encoding: 'utf8',
      timeout: EXTRA_PATTERN_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (child.error || child.status !== 0) {
      const timedOut = child.error?.code === 'ETIMEDOUT' || child.signal === 'SIGTERM';
      warnings.push(`Skipped custom task-ID pattern (${timedOut ? `exceeded ${EXTRA_PATTERN_TIMEOUT_MS}ms` : 'isolated matcher failed'}): ${source}`);
      continue;
    }
    try {
      const matchesByText = JSON.parse(child.stdout);
      if (!Array.isArray(matchesByText) || matchesByText.length !== states.length) throw new Error('unexpected matcher result');
      for (let i = 0; i < matchesByText.length; i++) {
        if (!Array.isArray(matchesByText[i])) continue;
        for (const id of matchesByText[i]) states[i].add(id, 'extra-pattern');
      }
    } catch {
      warnings.push(`Skipped custom task-ID pattern (invalid isolated matcher output): ${source}`);
    }
  }

  return { candidates: states.map(({ found }) => [...found.values()]), warnings };
}
