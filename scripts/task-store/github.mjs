import { withExclusions } from './common.mjs';
import { assigneeForCreate, configForProvider, isRecord, originRepository, requiredTitle, run, taskEnvelope, TaskStoreError } from './common.mjs';
import { githubRepositoryDeclared, validGithubRepository } from '../tracker-config.js';

export const capabilities = Object.freeze({
  read: true, list: true, create: true, edit: true, comments: true, links: true,
  parent: true, assignee: true, dueDate: false, estimate: false, priority: false,
  value: false, workflowStatus: false,
  createFields: Object.freeze(['title', 'description', 'project', 'assignee', 'labels', 'parent']),
  editFields: Object.freeze(['title', 'description']),
});

const FIELDS = 'number,title,body,state,assignees,labels,url,parent,updatedAt';

// The bound is this requested `gh issue list --limit` value (gh defaults to
// 30 without it), not a GitHub API ceiling. gh cannot report whether more
// matches exist beyond it, so a full page means "possibly more" and the list
// result must say so instead of truncating silently.
const LIST_LIMIT = 1000;

// Repository identity is case-insensitive on GitHub; keys are built with the
// owner/repo lowercased so activity events, standup grouping, and ledger
// matching (which all canonicalize lowercase) agree with the adapter's keys.
function splitKey(input, defaultRepo) {
  let value = String(input || '').replace(/^github:/i, '');
  const url = value.match(/github\.com\/([^#/\s]+\/[^#/\s]+)\/issues\/(\d+)/i);
  if (url) return { repo: url[1].toLowerCase(), number: url[2] };
  const full = value.match(/^([^#/\s]+\/[^#/\s]+)#(\d+)$/);
  if (full) return { repo: full[1].toLowerCase(), number: full[2] };
  value = value.replace(/^#/, '');
  if (/^\d+$/.test(value)) {
    if (defaultRepo) return { repo: defaultRepo, number: value };
    throw new TaskStoreError('PROJECT_REQUIRED', `GitHub issue ${input} requires a configured repository or GitHub origin`);
  }
  throw new TaskStoreError('INVALID_REF', `Invalid GitHub issue reference: ${input}`);
}

function normalize(issue, repo) {
  const validAssignees = Array.isArray(issue?.assignees)
    && issue.assignees.every((item) => isRecord(item) && typeof item.login === 'string');
  const validLabels = Array.isArray(issue?.labels)
    && issue.labels.every((item) => typeof item === 'string' || (isRecord(item) && typeof item.name === 'string'));
  if (!isRecord(issue) || !issue.number || typeof issue.title !== 'string' || typeof issue.state !== 'string'
    || !validAssignees || !validLabels) {
    throw new TaskStoreError('INVALID_SHAPE', 'gh returned an invalid issue');
  }
  const key = `${repo}#${issue.number}`;
  return taskEnvelope({
    provider: 'github', key, title: issue.title, description: issue.body || '',
    status: String(issue.state || '').toLowerCase(),
    state: String(issue.state || '').toLowerCase() === 'closed' ? 'done' : 'open',
    assignee: issue.assignees?.[0]?.login || null, dueDate: null, estimateMs: null,
    url: issue.url || `https://github.com/${repo}/issues/${issue.number}`,
    parentRef: issue.parent?.number ? { provider: 'github', key: `${repo}#${issue.parent.number}` } : null,
    labels: (issue.labels || []).map((label) => label?.name || label).filter(Boolean), capabilities,
    extra: { project: repo, updatedAt: issue.updatedAt || null },
  });
}

export function createAdapter({ root, config }) {
  const providerConfig = configForProvider(config, 'github');
  // The accepted config spellings live in tracker-config.js so doctor and
  // config-validation read exactly what this adapter reads.
  const configuredRepo = githubRepositoryDeclared(providerConfig) || originRepository(root);
  const defaultRepo = typeof configuredRepo === 'string' && configuredRepo
    ? configuredRepo.toLowerCase()
    : null;
  const parse = (input) => splitKey(input, defaultRepo);
  return withExclusions({
    provider: 'github', capabilities,
    resolve(input) { const ref = parse(input); return `${ref.repo}#${ref.number}`; },
    get(key) {
      const ref = parse(key);
      const issue = run('gh', ['issue', 'view', ref.number, '--repo', ref.repo, '--json', FIELDS], { cwd: root, validate: isRecord });
      return normalize(issue, ref.repo);
    },
    list() {
      if (!defaultRepo) throw new TaskStoreError('PROJECT_REQUIRED', 'GitHub listing requires tracker.github.repository or a GitHub origin');
      const issues = run('gh', ['issue', 'list', '--repo', defaultRepo, '--assignee', '@me', '--state', 'open', '--limit', String(LIST_LIMIT), '--json', FIELDS], {
        cwd: root, validate: Array.isArray,
      });
      return {
        tasks: issues.map((issue) => normalize(issue, defaultRepo)),
        truncated: issues.length >= LIST_LIMIT,
      };
    },
    comments(key) {
      const ref = parse(key);
      const issue = run('gh', ['issue', 'view', ref.number, '--repo', ref.repo, '--json', 'comments'], { cwd: root, validate: isRecord });
      if (!Array.isArray(issue.comments)
        || !issue.comments.every((comment) => isRecord(comment)
          && (comment.author == null || isRecord(comment.author)))) {
        throw new TaskStoreError('INVALID_SHAPE', 'gh returned invalid issue comments');
      }
      return issue.comments.map((comment) => ({
        id: String(comment.id || ''), author: comment.author?.login || '', body: comment.body || '', createdAt: comment.createdAt || null,
      }));
    },
    create(payload) {
      // Shape-checked HERE, where `--repo` is built from it: common.mjs has
      // already established that `project` is a non-empty single-line string,
      // but only this argv cares that it is an owner/repository name.
      if (payload.project !== undefined && !validGithubRepository(String(payload.project))) {
        throw new TaskStoreError('INVALID_INPUT', 'github create field project must be an owner/repository name', {
          provider: 'github', operation: 'create', field: 'project',
        });
      }
      // Lowercase alongside splitKey/defaultRepo: the same-repository parent
      // guard below compares this against splitKey's lowercased output, and a
      // mixed-case project naming the same repository must not false-fail it.
      const repo = payload.project ? String(payload.project).toLowerCase() : defaultRepo;
      if (!repo) throw new TaskStoreError('PROJECT_REQUIRED', 'GitHub creation requires a repository');
      const title = requiredTitle(payload.title, 'GitHub issue title');
      if (payload.labels !== undefined && !Array.isArray(payload.labels)) {
        throw new TaskStoreError('INVALID_INPUT', 'GitHub issue labels must be an array');
      }
      const args = ['issue', 'create', '--repo', repo, '--title', title];
      const requestedAssignee = assigneeForCreate(payload, '@me');
      if (requestedAssignee) args.push('--assignee', requestedAssignee);
      if (payload.description) args.push('--body-file', '-'); else args.push('--body', '');
      if (payload.parent) {
        const parent = splitKey(payload.parent, repo);
        if (parent.repo !== repo) throw new TaskStoreError('INVALID_INPUT', 'A GitHub parent issue must be in the target repository');
        args.push('--parent', String(parent.number));
      }
      for (const label of payload.labels || []) args.push('--label', String(label));
      const url = run('gh', args, { cwd: root, input: payload.description ? String(payload.description) : undefined });
      const ref = splitKey(url, repo);
      return this.get(`${ref.repo}#${ref.number}`);
    },
    edit(key, payload) {
      const ref = parse(key);
      const args = ['issue', 'edit', ref.number, '--repo', ref.repo];
      if (Object.hasOwn(payload, 'title')) args.push('--title', requiredTitle(payload.title, 'GitHub issue title'));
      let input;
      if (Object.hasOwn(payload, 'description')) {
        args.push('--body-file', '-');
        input = payload.description == null ? '' : String(payload.description);
      }
      // No positional-count assertion here (it was `args.length === 5`):
      // common.mjs already rejects an empty edit payload for every provider,
      // and that count silently stops meaning "nothing was added" the moment
      // the argv prefix changes.
      run('gh', args, { cwd: root, input });
      return this.get(key);
    },
    setStatus(key, requested) {
      const ref = parse(key);
      const normalized = String(requested).toLowerCase();
      if (['done', 'closed', 'complete', 'completed'].includes(normalized)) {
        run('gh', ['issue', 'close', ref.number, '--repo', ref.repo, '--reason', 'completed'], { cwd: root });
      } else if (['open', 'todo'].includes(normalized)) {
        run('gh', ['issue', 'reopen', ref.number, '--repo', ref.repo], { cwd: root });
      } else {
        throw new TaskStoreError('UNSUPPORTED_STATUS', 'GitHub Issues supports only open and done');
      }
      return this.get(key);
    },
    comment(key, payload) {
      const ref = parse(key);
      run('gh', ['issue', 'comment', ref.number, '--repo', ref.repo, '--body-file', '-'], { cwd: root, input: String(payload.body || '') });
      return { added: true };
    },
    link(key, payload) {
      const ref = parse(key);
      const other = parse(payload.other);
      const target = other.repo === ref.repo ? `#${other.number}` : `${other.repo}#${other.number}`;
      run('gh', ['issue', 'comment', ref.number, '--repo', ref.repo, '--body', `Related to ${target}`], { cwd: root });
      return { linked: true, kind: 'related' };
    },
  }, { root, config });
}
