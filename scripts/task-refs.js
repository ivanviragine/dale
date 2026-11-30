'use strict';

// The single home for task-reference identity: canonicalization and the
// matching rules built on it. CommonJS on purpose (like activity-events.js
// and porcelain.js) so the fail-silent hooks can require it and the ESM CLIs
// can import it.
//
// Canonical form per provider:
//   clickup  — key lowercased (ClickUp IDs are case-insensitive)
//   github   — 'owner/repo#N' with owner/repo lowercased, or shorthand '#N'
//   markdown — key preserved byte-exact (it embeds a repo-relative path)
//
// The GitHub shorthand-vs-qualified acceptance rules are deliberately NOT one
// function: taskRefsMatch is the asymmetric ledger-lookup rule (a qualified
// lookup never accepts a shorthand logged ref; a shorthand lookup is
// intentionally broad), while workflow-suggestions' refMatches is the
// symmetric event-filter rule with an entity-repository fallback. Both build
// on githubTaskParts here so a format change lands in one place.

// The supported task providers, in one place. Every report, config
// validator, and adapter registry that enumerates providers reads this: the
// literal used to be re-declared in nine modules, so adding a provider meant
// finding all nine and a miss silently dropped that provider's refs from one
// report with no error anywhere.
const PROVIDERS = ['clickup', 'github', 'markdown'];
const MAX_TASK_REF_KEY_LENGTH = 500;
const CLICKUP_SHORT_ID_WIDTH = String.raw`[a-z0-9]{6,9}`;
const CLICKUP_NATIVE_SHORT_ID_BODY = String.raw`(?=[a-z0-9]*[0-9])(?=[a-z0-9]*[a-z])${CLICKUP_SHORT_ID_WIDTH}`;
const CLICKUP_NATIVE_SHORT_ID_RE = new RegExp(`^${CLICKUP_NATIVE_SHORT_ID_BODY}$`);

// Null-tolerant canonicalization: malformed or unsupported input returns
// null. This is the right contract for hook discovery paths, which must
// tolerate whatever an old or hand-edited state file contains.
function tryCanonicalTaskRef(taskRef) {
  if (!taskRef || typeof taskRef !== 'object' || Array.isArray(taskRef)) return null;
  const provider = String(taskRef.provider || '').toLowerCase();
  const key = typeof taskRef.key === 'string' ? taskRef.key.trim() : '';
  // Same bounds the strict activity-event schema enforces: a key this long
  // or containing NUL is state corruption, not a task identity — tolerating
  // it here would let the tolerant path accept what the strict path rejects.
  if (!key || key.length > MAX_TASK_REF_KEY_LENGTH || key.includes('\0') || !PROVIDERS.includes(provider)) return null;
  if (provider === 'github') {
    const full = key.match(/^([^#/\s]+\/[^#/\s]+)#(\d+)$/);
    if (full) return { provider, key: `${full[1].toLowerCase()}#${full[2]}` };
    const short = key.match(/^#?(\d+)$/);
    return short ? { provider, key: `#${short[1]}` } : null;
  }
  return { provider, key: provider === 'clickup' ? key.toLowerCase() : key };
}

// Strict variant for validation boundaries that must reject rather than
// tolerate. Schema-specific error types stay at the caller (see
// activity-events.js), which layers its own field checks before delegating.
function canonicalTaskRef(taskRef) {
  const canonical = tryCanonicalTaskRef(taskRef);
  if (!canonical) throw new Error('Task reference must name a supported provider and a valid key');
  return canonical;
}

// THE grouping identity for reports. Every surface that answers "are these
// two refs the same task?" while keeping display strings intact reads this:
// today, standup, and work-status each hand-rolled it, and two of the three
// lowercased the whole key. That silently broke markdown, whose keys embed a
// repo-relative path and are byte-exact by contract — `Docs/TODO.md#abcd1234`
// and `docs/todo.md#abcd1234` collapsed into one group and the second task's
// title, status, due date, and labels were dropped with no limitation.
//
// A ref that does not canonicalize still gets an identity (its raw
// provider/key pair) rather than null, so an unrecognized ref groups with
// itself instead of merging into every other unrecognized one.
function taskRefIdentityKey(taskRef) {
  if (!taskRef || typeof taskRef !== 'object' || Array.isArray(taskRef)) return null;
  const canonical = tryCanonicalTaskRef(taskRef);
  return JSON.stringify(canonical
    ? [canonical.provider, canonical.key]
    : [taskRef.provider ?? null, taskRef.key ?? null]);
}

// Report readers sometimes combine records from several checkout roots. A
// Markdown reference is relative to the checkout that supplied it, whereas
// GitHub and ClickUp references are provider-global. Keep that projection at
// the read boundary: persisted refs retain their provider-canonical form.
//
// Markdown scopes deliberately stay byte-exact, just like Markdown keys. A
// missing scope returns null rather than the canonical identity so callers
// fail closed instead of treating a relative ref as globally qualified.
function reportTaskRefIdentityKey(taskRef, scope) {
  const canonical = tryCanonicalTaskRef(taskRef);
  if (canonical?.provider !== 'markdown') return taskRefIdentityKey(taskRef);
  if (typeof scope !== 'string' || !scope) return null;
  return JSON.stringify([canonical.provider, scope, canonical.key]);
}

function githubTaskParts(taskRef) {
  const normalized = tryCanonicalTaskRef(taskRef);
  if (!normalized || normalized.provider !== 'github') return null;
  const full = normalized.key.match(/^([^#]+)#(\d+)$/);
  if (full) return { repository: full[1], number: full[2] };
  const short = normalized.key.match(/^#(\d+)$/);
  return short ? { repository: null, number: short[1] } : null;
}

// GitHub closing-issue nodes are task identities, so their one parsing rule
// lives beside canonicalization rather than in either remote-data consumer.
// Both work-status and activity reconcile must accept and reject the same
// GraphQL shape before treating the relationship as verified.
function githubIssueTaskRef(issue) {
  const number = Number(issue?.number);
  const owner = issue?.repository?.owner?.login;
  const repository = issue?.repository?.name;
  if (!Number.isInteger(number) || number < 1
    || typeof owner !== 'string' || !owner
    || typeof repository !== 'string' || !repository) return null;
  return tryCanonicalTaskRef({ provider: 'github', key: `${owner}/${repository}#${number}` });
}

function taskRefsMatch(left, right) {
  const a = tryCanonicalTaskRef(left);
  const b = tryCanonicalTaskRef(right);
  if (!a || !b || a.provider !== b.provider) return false;
  if (a.provider !== 'github') return a.key === b.key;
  const ap = githubTaskParts(a);
  const bp = githubTaskParts(b);
  if (!ap || !bp || ap.number !== bp.number) return false;
  // A fully qualified lookup must never accept a shorthand logged ref: that
  // would collapse owner/repo#42 back to a globally ambiguous issue number.
  // A shorthand lookup is intentionally broad because the caller supplied no
  // repository identity with which to narrow it.
  return bp.repository ? ap.repository === bp.repository : true;
}

// THE Conservative branch-token contract, in one place. It used to live in
// four modules with three different ClickUp character classes, and it is the
// one duplicate set whose drift was visible to users: check-progress's branch
// -> task recovery and the activity ledger's branch index disagreed about
// which branches carry a task, and a grammar fix had to land four times.
//
// Minting, indexing, and literal matching intentionally accept every
// canonical ClickUp key. Stateless recovery is deliberately narrower: a
// branch's human `-slug` is indistinguishable from dashes in an opaque
// ClickUp key, so recovery only claims unambiguous keys. DALE-created
// branches retain the authoritative taskRefByBranch mapping; a cache-less
// external branch relies on this conservative recovery.
//
// Two character classes per provider, because the two readers are asking
// genuinely different questions about the same `<type>/<token>-<slug>`
// convention:
//
//   `recover` — "what task does this branch name state?" A ClickUp key's own
//   dashes are indistinguishable from the slug separator, so this class is
//   bounded to the two shapes a ClickUp ID actually takes (the same two
//   task-ids.mjs extracts from free text: a mixed-letter-and-digit 6-9
//   character short ID, or a
//   PREFIX-123 custom ID). A broad class here would recover
//   `abc123-some-slug` as the key.
//
//   `index` — "which lookup tokens could this branch answer to?" A broad,
//   bounded class, because a caller looking up a minted token supplies the
//   key and needs the branch to be findable even when the key is an opaque
//   provider string that `recover` cannot delimit.
//
// github and markdown token bodies are self-delimiting, so both questions
// have the same answer there.
const BRANCH_TOKEN_GRAMMAR = Object.freeze([
  Object.freeze({
    provider: 'clickup',
    prefix: 'cu',
    recover: String.raw`[a-z][a-z0-9_]{1,9}-\d+|(?=${CLICKUP_SHORT_ID_WIDTH}(?=$|[/-]))${CLICKUP_NATIVE_SHORT_ID_BODY}`,
    index: String.raw`[a-z0-9][a-z0-9_-]{0,${MAX_TASK_REF_KEY_LENGTH - 1}}`,
    boundary: String.raw`[/-]`,
  }),
  Object.freeze({
    provider: 'github', prefix: 'gh', recover: String.raw`\d{1,18}`, index: String.raw`\d{1,18}`,
    boundary: String.raw`[^a-z0-9]`,
  }),
  Object.freeze({
    provider: 'markdown', prefix: 'todo', recover: String.raw`[a-f0-9]{8,32}`, index: String.raw`[a-f0-9]{8,32}`,
    boundary: String.raw`[^a-z0-9]`,
  }),
]);

// A custom ID whose prefix is itself a native short ID overlaps the branch
// convention: `cu-abc123-42` could name custom task `abc123-42`, or short
// task `abc123` with the numeric slug `42`. Cache-less recovery cannot know
// which was intended, so it must defer to taskRefByBranch rather than choose
// the longer spelling.
function isClickUpNativeShortId(key) {
  return CLICKUP_NATIVE_SHORT_ID_RE.test(key);
}

// ClickUp needs a narrow outer boundary so an underscore remains part of its
// opaque key, whereas GitHub and Markdown bodies are self-delimiting and can
// use any non-alphanumeric branch separator. The lookahead form lets a branch
// naming two tasks yield a token for each rather than greedily consuming the
// second one as part of the first slug.
function branchTokenScanner(kind) {
  return new RegExp(`(?=${
    BRANCH_TOKEN_GRAMMAR.map(({ prefix, boundary, ...bodies }) => `(?:^|${boundary})(${prefix}-(?:${bodies[kind]}))(?=$|${boundary})`).join('|')
  })`, 'g');
}

function branchTokenFromScannerMatch(match) {
  return match.slice(1).find((token) => token !== undefined) ?? null;
}

// The token -> ref direction under the Conservative branch-token contract's
// `recover` classes. Deliberately NOT the inverse of branchTokenForTaskRef:
// minting from a ref DALE already knows is not the same question as
// recognizing a token in a branch nobody annotated, and only the second one
// has to stay conservative.
function taskRefFromBranchToken(token) {
  const text = String(token || '').toLowerCase();
  for (const { provider, prefix, recover } of BRANCH_TOKEN_GRAMMAR) {
    const match = text.match(new RegExp(`^${prefix}-(?:${recover})$`));
    if (!match) continue;
    const key = text.slice(prefix.length + 1);
    const customId = provider === 'clickup' && key.match(/^([a-z][a-z0-9_]{1,9})-\d+$/);
    if (customId && isClickUpNativeShortId(customId[1])) return null;
    return tryCanonicalTaskRef({ provider, key: provider === 'github' ? `#${key}` : key });
  }
  return null;
}

// Every task a branch name states under the Conservative branch-token
// contract, in source order. This is the cache-less recovery path for
// externally created branches: intentionally cheap to parse, because a Stop
// hook cannot make network calls to check.
function branchTaskRefs(branch) {
  const text = String(branch || '').toLowerCase();
  const found = [];
  for (const match of text.matchAll(branchTokenScanner('recover'))) {
    const token = branchTokenFromScannerMatch(match);
    const taskRef = taskRefFromBranchToken(token);
    if (taskRef) found.push({ token, taskRef, index: match.index });
  }
  return found;
}

// Every lookup token a branch could answer to, for the ledger's branch index.
// The prefix expansion is what makes an opaque ClickUp key findable: a branch
// spelling out `cu-dev-1-slug` has to be found by a lookup for `cu-dev-1`,
// and nothing in the branch name says where the key stops. This is broader
// than cache-less recovery by the Conservative branch-token contract.
function branchTokenCandidates(branch) {
  const text = String(branch || '').toLowerCase();
  const tokens = new Set();
  for (const match of text.matchAll(branchTokenScanner('index'))) {
    const token = branchTokenFromScannerMatch(match);
    if (!token) continue;
    tokens.add(token);
    if (!token.startsWith('cu-')) continue;
    for (let index = token.indexOf('-', 3); index !== -1; index = token.indexOf('-', index + 1)) {
      tokens.add(token.slice(0, index));
    }
  }
  return tokens;
}

// The provider-prefixed branch token this ref would produce under the
// Conservative branch-token contract's <type>/<id>-<slug> convention (see
// start-task). Canonicalize the input first: state-cached refs can carry raw
// user input ('GitHub', '42'), and deriving from the canonical form ('#42')
// yields the token the branch convention actually embeds instead of silently
// producing none.
function branchTokenForTaskRef(taskRef) {
  const canonical = tryCanonicalTaskRef(taskRef);
  if (!canonical) return null;
  if (canonical.provider === 'clickup') return `cu-${canonical.key}`;
  if (canonical.provider === 'github') {
    const match = canonical.key.match(/#(\d+)$/);
    return match ? `gh-${match[1]}` : null;
  }
  const match = canonical.key.match(/(?:#|^)([a-f0-9]{8,32})$/i);
  return match ? `todo-${match[1]}` : null;
}

// Boundary-aware, not a bare substring match: a plain .includes() would
// false-match a token that appears as a fragment inside a longer alnum run in
// an unrelated branch name. Reuse the token provider's branch-boundary rule.
function boundedBranchTokenRegex(token) {
  const escaped = String(token).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const grammar = BRANCH_TOKEN_GRAMMAR.find(({ prefix }) => String(token).toLowerCase().startsWith(`${prefix}-`));
  const boundary = grammar?.boundary ?? String.raw`[^a-z0-9]`;
  return new RegExp(`(^|${boundary})${escaped}(${boundary}|$)`, 'i');
}

// Provider-prefixed tokens are the only branch form that links work to a
// task; the pre-v0.3 bare-ClickUp-ID fallback is gone with the rest of the
// historical persisted formats.
function branchMatchesTaskRef(branch, taskRef) {
  const token = branchTokenForTaskRef(taskRef);
  if (!token || typeof branch !== 'string') return false;
  return boundedBranchTokenRegex(token).test(branch);
}

module.exports = {
  PROVIDERS,
  MAX_TASK_REF_KEY_LENGTH,
  CLICKUP_SHORT_ID_WIDTH,
  CLICKUP_NATIVE_SHORT_ID_BODY,
  BRANCH_TOKEN_GRAMMAR,
  canonicalTaskRef,
  tryCanonicalTaskRef,
  taskRefIdentityKey,
  reportTaskRefIdentityKey,
  githubTaskParts,
  githubIssueTaskRef,
  taskRefsMatch,
  branchTaskRefs,
  branchTokenCandidates,
  taskRefFromBranchToken,
  branchTokenForTaskRef,
  boundedBranchTokenRegex,
  branchMatchesTaskRef,
};
