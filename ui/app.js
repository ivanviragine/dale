(() => {
  'use strict';

  const COLLECTION_PROGRESS_DELAY_MS = 10_000;
  const DISPLAY_LIMIT = 24;
  // Work in progress splits by whose move it is, from the server's state codes; unknown codes are Active.
  const PROGRESS_SUBGROUPS = [
    { id: 'needs-you', label: 'Needs you', codes: ['review-requested', 'changes-requested', 'ci-failed', 'merge-conflict', 'ready-to-merge'] },
    { id: 'waiting', label: 'Waiting on others', codes: ['waiting-review', 'blocked'] },
    { id: 'active', label: 'Active', codes: [] },
  ];

  // Server precedence can label a card by its task (blocked, in review) even when its pull request
  // waits on the user, so open PR facts that need the user's action decide first.
  function prNeedsYou(pr) {
    if (pr?.state !== 'open') return false;
    const authored = (pr.relationships || []).includes('authored');
    return pr.reviewRequestedFromViewer === true
      || pr.reviewDecision === 'CHANGES_REQUESTED'
      || ['failing', 'failed'].includes(pr.ci?.status)
      || (authored && (pr.mergeStateStatus === 'DIRTY' || pr.mergeable === 'CONFLICTING'))
      || (authored && !pr.isDraft && pr.reviewDecision === 'APPROVED' && pr.mergeable === 'MERGEABLE'
        && pr.ci?.status === 'passing' && ['CLEAN', 'HAS_HOOKS'].includes(pr.mergeStateStatus));
  }

  function progressSubgroup(item) {
    if ((item.detail?.pullRequests || []).some(prNeedsYou)) return PROGRESS_SUBGROUPS[0];
    return PROGRESS_SUBGROUPS.find((subgroup) => subgroup.codes.includes(item.state?.code)) || PROGRESS_SUBGROUPS.at(-1);
  }

  function subgroupHeading(subgroup, shown, total) {
    const count = shown < total ? `${shown} of ${total}` : String(total);
    const heading = node('h3', `subgroup-heading subgroup-${subgroup.id}`, `${subgroup.label} · ${count}`);
    heading.setAttribute('aria-label', `${subgroup.label}, ${count} card${total === 1 ? '' : 's'}`);
    heading.setAttribute('tabindex', '-1');
    return heading;
  }
  // Mirrors the server's STALE_OVERDUE_DAYS for disclosure copy; the server decides `item.stale`.
  const STALE_OVERDUE_DAYS = 30;
  const LAYOUT_STORAGE_KEY = 'dale-ui-layout';
  const FILTER_STORAGE_KEY = 'dale-ui-filters';
  const EXCLUSION_FIELDS = [
    { key: 'clickupTasks', id: 'clickup-tasks', label: 'ClickUp tasks', all: 'All tasks', hint: 'Task IDs, custom IDs, or task URLs', example: '86abc1234\nTEAM-123' },
    { key: 'clickupLists', id: 'clickup-lists', label: 'ClickUp lists', all: 'All lists', hint: 'List IDs (not display names)', example: '901234567890' },
    { key: 'githubRepositories', id: 'github-repositories', label: 'GitHub repositories', all: 'All repositories', hint: 'Full owner/repository names', example: 'owner/private-repository' },
    { key: 'localFolders', id: 'local-folders', label: 'Local folders', all: 'All folders', hint: 'Folder paths, including descendants', example: '~/personal\n/absolute/path/to/archive' },
  ];
  const WORK_GROUPS = [
    { name: 'due', key: 'due', emptyTitle: 'Nothing is due', emptyDetail: 'Open work due today or overdue will appear here using the reporting timezone.' },
    { name: 'progress', key: 'inProgress', emptyTitle: 'Nothing is proven active', emptyDetail: 'Workflow, local activity, open delivery, incoming reviews, and parked handoffs can prove work is in progress.' },
    { name: 'next', key: 'next', emptyTitle: 'No open work is waiting next', emptyDetail: 'Remaining open provider work appears here as availability, not an explicit plan.' },
    { name: 'unassigned', key: 'unassigned', emptyTitle: 'No unassigned local changes', emptyDetail: 'Verified dirty checkouts without task relationships appear here.' },
  ];
  const SECTIONS = {
    due: 'Work due', progress: 'Work in progress', next: 'Work next',
    unassigned: 'Unassigned work', week: 'Week calendar', today: 'Today calendar',
  };
  const byId = (id) => document.getElementById(id);
  const state = {
    token: null,
    requestSequence: 0,
    dashboard: null,
    snapshotId: null,
    expiresAt: null,
    hasRendered: false,
    loading: false,
    lastLoadFailed: false,
    lastFocused: null,
    drawerKind: null,
    dailyUi: null,
    toastTimer: null,
    collectionProgress: { requestSequence: null, timer: null },
    layout: { collapsed: new Set(), compact: false },
    filters: { query: '', repos: new Set(), facets: {} },
    settingsUi: null,
    settingsSaving: false,
    settingsSaveSequence: 0,
    repoChips: new Map(),
    showAll: new Set(),
    showMoreButtons: new Map(),
    firstRevealed: new Map(),
    staleOpen: false,
    fatal: false,
    view: 'work',
    calendarDay: null,
    staleToggle: null,
  };

  function node(tag, className = '', text = null) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== null) element.textContent = String(text);
    return element;
  }

  function append(parent, ...children) {
    for (const child of children) if (child) parent.appendChild(child);
    return parent;
  }

  function clear(element) { while (element.firstChild) element.removeChild(element.firstChild); }

  function bootstrapToken() {
    const token = window.location.hash.slice(1);
    if (token && /^[a-f0-9]{64}$/i.test(token)) {
      let stored = false;
      try { window.sessionStorage.setItem('dale-ui-token', token); stored = true; } catch { /* The initial URL remains usable. */ }
      if (stored) history.replaceState(null, '', `${location.pathname}${location.search}`);
      return token;
    }
    try {
      const stored = window.sessionStorage.getItem('dale-ui-token');
      return /^[a-f0-9]{64}$/i.test(stored || '') ? stored : null;
    } catch { return null; }
  }

  async function api(path, options = {}) {
    const response = await fetch(path, {
      ...options,
      headers: { 'X-Dale-Token': state.token, ...(options.body ? { 'Content-Type': 'application/json' } : {}) },
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || payload?.ok !== true) {
      const error = new Error(payload?.error?.message || `Request failed (${response.status})`);
      error.code = payload?.error?.code || 'REQUEST_FAILED';
      error.status = response.status;
      throw error;
    }
    return payload.data;
  }

  function safeUrl(value) {
    try {
      const url = new URL(value);
      return ['http:', 'https:'].includes(url.protocol) ? url.href : null;
    } catch { return null; }
  }

  function relativeTime(value) {
    const timestamp = typeof value === 'number' ? value : Date.parse(value || '');
    if (!Number.isFinite(timestamp) || timestamp <= 0) return 'Recency unavailable';
    const seconds = Math.round((Date.now() - timestamp) / 1_000);
    if (Math.abs(seconds) < 45) return 'Just now';
    const minutes = Math.round(seconds / 60);
    if (Math.abs(minutes) < 60) return `${Math.abs(minutes)}m ${minutes >= 0 ? 'ago' : 'from now'}`;
    const hours = Math.round(minutes / 60);
    if (Math.abs(hours) < 48) return `${Math.abs(hours)}h ${hours >= 0 ? 'ago' : 'from now'}`;
    const days = Math.round(hours / 24);
    return `${Math.abs(days)}d ${days >= 0 ? 'ago' : 'from now'}`;
  }

  function taskLabel(ref) {
    if (!ref) return 'Untracked';
    return `${String(ref.provider || 'task').toUpperCase()} ${ref.key}`;
  }

  function changesLabel(changes) {
    if (!changes) return 'Working tree details unavailable';
    if (!changes.dirty) return 'Working tree clean';
    return `${changes.files ?? (changes.staged || 0) + (changes.unstaged || 0) + (changes.untracked || 0)} changed file${changes.files === 1 ? '' : 's'}`;
  }

  function showToast(message) {
    const toast = byId('toast');
    toast.textContent = message;
    toast.hidden = false;
    window.clearTimeout(state.toastTimer);
    state.toastTimer = window.setTimeout(() => { toast.hidden = true; }, 2_200);
  }

  async function copyText(value) {
    try {
      await navigator.clipboard.writeText(value);
      showToast('Copied. DALE will not execute it.');
    } catch { showToast('Copy failed. Select the text in details instead.'); }
  }

  function copyButton(value, label = 'Copy request', className = 'copy-button') {
    const button = node('button', className, label);
    button.type = 'button';
    button.addEventListener('click', () => copyText(value));
    return button;
  }

  function externalLink(label, value, className = 'card-action') {
    const url = safeUrl(value);
    if (!url) return null;
    const anchor = node('a', className, label);
    anchor.href = url;
    anchor.target = '_blank';
    anchor.rel = 'noreferrer';
    return anchor;
  }

  function actionControl(action) {
    if (!action) return null;
    if (action.kind === 'open') return externalLink(action.label, action.url);
    if (action.kind === 'copy' && typeof action.value === 'string') return copyButton(action.value, action.label, 'card-action');
    return null;
  }

  function emptyState(title, detail, unavailable = false) {
    const box = node('div', `empty-state${unavailable ? ' unavailable-state' : ''}`);
    append(box, node('strong', '', title), node('p', '', detail));
    return box;
  }

  function detailList(items) {
    const list = node('ul', 'detail-list');
    for (const item of items) list.appendChild(node('li', '', item));
    return list;
  }

  function section(title, items = []) {
    const container = node('section', 'drawer-section');
    container.appendChild(node('h3', '', title));
    if (items.length) container.appendChild(detailList(items));
    else container.appendChild(node('p', '', 'No evidence in this category.'));
    return container;
  }

  function openDrawer(title, eyebrow, content, trigger, kind = 'detail') {
    clearDrawerError();
    state.lastFocused = trigger || document.activeElement;
    state.drawerKind = kind;
    if (kind !== 'daily') state.dailyUi = null;
    if (kind !== 'settings') state.settingsUi = null;
    byId('drawer-title').textContent = title;
    byId('drawer-eyebrow').textContent = eyebrow;
    clear(byId('drawer-content'));
    byId('drawer-content').appendChild(content);
    byId('drawer-backdrop').hidden = false;
    byId('drawer').hidden = false;
    document.body.style.overflow = 'hidden';
    byId('drawer-close').focus();
  }

  function closeDrawer() {
    if (byId('drawer').hidden) return;
    clearDrawerError();
    byId('drawer-backdrop').hidden = true;
    byId('drawer').hidden = true;
    document.body.style.overflow = '';
    state.drawerKind = null;
    state.dailyUi = null;
    state.settingsUi = null;
    if (state.lastFocused?.focus) state.lastFocused.focus();
  }

  function badge(text, tone = 'neutral') {
    return node('span', `badge badge-${tone}`, text);
  }

  function facts(pairs) {
    const list = node('dl', 'fact-list');
    for (const [label, value] of pairs) {
      if (value === null || value === undefined || value === '') continue;
      const row = node('div', 'fact');
      append(row, node('dt', '', label), typeof value === 'object' ? append(node('dd'), value) : node('dd', '', value));
      list.appendChild(row);
    }
    return list;
  }

  function detailBlock(title, children, className = '') {
    const block = node('article', `detail-block${className ? ` ${className}` : ''}`);
    const head = node('h4', 'detail-block-head');
    append(head, ...(Array.isArray(title) ? title : [title]));
    block.appendChild(head);
    for (const child of children) if (child) block.appendChild(child);
    return block;
  }

  function linkOrText(label, url, className = 'detail-link') {
    return externalLink(label, url, className) || node('strong', 'detail-title', label);
  }

  function formatDate(value) {
    if (typeof value !== 'string' || !value) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
    const time = Date.parse(value);
    if (!Number.isFinite(time)) return null;
    try {
      return new Intl.DateTimeFormat('en-CA', { timeZone: state.dashboard?.reportingTimeZone || undefined, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(time));
    } catch { return value.slice(0, 10); }
  }

  function taskBlock(task) {
    const heading = [linkOrText(task.title || taskLabel(task.ref), task.url), task.title ? node('span', 'detail-key', taskLabel(task.ref)) : null];
    const status = node('span', 'badge-row');
    append(status,
      badge(task.state === 'done' ? 'Done' : 'Open', task.state === 'done' ? 'green' : 'blue'),
      ...(task.statuses?.length ? task.statuses : [task.status]).filter(Boolean).map((value) => badge(value)));
    return detailBlock(heading, [facts([
      ['Status', status],
      ['Due', formatDate(task.dueDate)],
      ['Priority', task.capabilities?.priority !== false && task.priority && task.priority !== 'none' ? task.priority : null],
      ['Assignee', task.assignee],
      ['Estimate', Number.isFinite(task.estimateMs) && task.estimateMs > 0 ? minutes(Math.ceil(task.estimateMs / 60_000)) : null],
    ])], 'task-block');
  }

  const REVIEW_DECISIONS = {
    APPROVED: ['Approved', 'green'], CHANGES_REQUESTED: ['Changes requested', 'coral'], REVIEW_REQUIRED: ['Review required', 'amber'],
  };

  function ciBadge(ci) {
    if (!ci?.status) return badge('CI unavailable');
    if (ci.status === 'none') return badge('No CI checks');
    const counts = Number.isInteger(ci.total) && ci.total > 0
      ? ` · ${ci.passing ?? 0}/${ci.total} passing${ci.failing ? ` · ${ci.failing} failing` : ''}${ci.pending ? ` · ${ci.pending} pending` : ''}`
      : '';
    const tone = ['failing', 'failed'].includes(ci.status) ? 'coral' : ci.status === 'passing' ? 'green' : 'amber';
    return badge(`CI ${ci.status}${counts}`, tone);
  }

  function pullRequestBlock(pr) {
    const heading = [linkOrText(`${pr.repository}#${pr.number}`, pr.url), node('span', 'detail-subtitle', pr.title || '')];
    const status = node('span', 'badge-row');
    const stateLabel = pr.isDraft ? 'Draft' : pr.state ? pr.state[0].toUpperCase() + pr.state.slice(1).toLowerCase() : 'State unavailable';
    const [reviewLabel, reviewTone] = REVIEW_DECISIONS[pr.reviewDecision] || [pr.reviewDecision ? pr.reviewDecision.toLowerCase().replace(/_/g, ' ') : 'No review decision', 'neutral'];
    append(status,
      badge(stateLabel, pr.isDraft ? 'neutral' : pr.state === 'open' ? 'blue' : pr.state === 'merged' ? 'green' : 'neutral'),
      badge(reviewLabel, reviewTone),
      ciBadge(pr.ci),
      pr.reviewRequestedFromViewer ? badge('Review requested from you', 'coral') : null);
    return detailBlock(heading, [facts([
      ['Status', status],
      ['Merge', [pr.mergeable, pr.mergeStateStatus].filter(Boolean).map((value) => value.toLowerCase().replace(/_/g, ' ')).join(' · ') || null],
      ['Relationship', (pr.relationships || []).join(', ') || null],
      ['Updated', pr.updatedAt ? relativeTime(pr.updatedAt) : null],
    ])], 'pr-block');
  }

  // Matches the server's merged-evidence slice in mergeLocalEvidence.
  const EVIDENCE_BOUND = 200;

  function evidenceSummary(evidence = []) {
    if (!evidence.length) return null;
    const tools = [...new Set(evidence.map((entry) => entry.tool).filter(Boolean))];
    const sessions = new Set(evidence.map((entry) => entry.sessionId).filter(Boolean)).size;
    const count = evidence.length >= EVIDENCE_BOUND ? `${EVIDENCE_BOUND}+ events` : `${evidence.length} event${evidence.length === 1 ? '' : 's'}`;
    return `${count}${tools.length ? ` · ${tools.join(', ')}` : ''}${sessions ? ` · ${sessions} session${sessions === 1 ? '' : 's'}` : ''}`;
  }

  function localBlock(location) {
    const checkout = location.checkout || location.git || null;
    const branch = location.branch || checkout?.checkedOutBranch || null;
    const mismatch = checkout?.ok && location.branch && checkout.checkedOutBranch !== location.branch
      ? `Now on ${checkout.checkedOutBranch || 'a detached HEAD'}; the recorded branch is not checked out.` : null;
    const path = location.worktree || location.repo || '';
    const heading = [node('strong', 'detail-title', branch || 'No recorded branch'), node('span', 'detail-subtitle', location.repositoryName || path.split('/').filter(Boolean).at(-1) || 'Local work')];
    const changes = checkout?.changes;
    const pathRow = node('span', 'path-row');
    append(pathRow, node('code', '', path), path ? copyButton(path, 'Copy path', 'inline-copy') : null);
    const commit = checkout?.latestCommit;
    const children = [facts([
      ['Path', path ? pathRow : null],
      ['Checkout', checkout?.ok ? [checkout.checkoutKind === 'linked-worktree' ? 'Linked worktree' : 'Primary checkout', checkout.detachedHead ? 'detached HEAD' : null].filter(Boolean).join(' · ') : checkout?.error?.message || null],
      ['Branch', mismatch],
      ['Changes', changes ? (changes.dirty ? `${changes.files} changed · ${changes.staged || 0} staged · ${changes.unstaged || 0} unstaged · ${changes.untracked || 0} untracked` : 'Working tree clean') : null],
      ['Last commit', commit ? `${String(commit.sha || '').slice(0, 8)} ${commit.subject || ''}${commit.committedAt ? ` · ${relativeTime(commit.committedAt)}` : ''}` : null],
      ['Last activity', location.latestAt ? relativeTime(location.latestAt) : null],
      ['Evidence', evidenceSummary(location.evidence)],
    ])];
    if (location.handoff) {
      const parked = node('div', 'parked-note');
      append(parked, node('strong', '', 'Parked next step'), node('p', '', location.handoff.nextStep || 'No next step recorded'));
      children.push(parked);
    }
    return detailBlock(heading, children, 'local-block');
  }

  function workstreamDetails(item, trigger) {
    const content = node('div', 'workstream-detail');
    const summary = item.summary || {};
    const overview = node('section', 'drawer-section');
    const badges = node('div', 'badge-row');
    append(badges,
      badge(item.state.label, item.state.tone || 'neutral'),
      badge(item.repository),
      summary.dueDate ? badge(`Due ${summary.dueDate}`, item.state.code === 'overdue' ? 'coral' : item.state.code === 'due-today' ? 'amber' : 'neutral') : null,
      summary.priority ? badge(`Priority ${summary.priority}`) : null,
      summary.dirtyFileCount > 0 ? badge(`${summary.dirtyFileCount} changed file${summary.dirtyFileCount === 1 ? '' : 's'}`, 'amber') : null);
    const recency = relativeTime(item.recency);
    append(overview, badges, node('p', 'detail-recency', recency === 'Recency unavailable' ? 'No evidence timestamp' : `Last evidence ${recency.toLowerCase()}`));
    // Only the card's primary action here; each task and pull request links from its own block heading.
    const actions = node('div', 'drawer-actions');
    if (item.action?.kind === 'copy') actions.appendChild(copyButton(item.action.value, item.action.label));
    if (item.action?.kind === 'open') append(actions, externalLink(item.action.label, item.action.url, 'copy-button'));
    if (actions.firstChild) overview.appendChild(actions);
    content.appendChild(overview);

    const group = (title, items, render, total = items?.length) => {
      if (!items?.length) return;
      const container = node('section', 'drawer-section');
      container.appendChild(node('h3', '', `${title} · ${total > items.length ? `${items.length} of ${total}` : items.length}`));
      for (const entry of items) container.appendChild(render(entry));
      content.appendChild(container);
    };
    group('Tasks', item.detail.tasks, taskBlock, item.detail.taskRefs?.length);
    group('Pull requests', item.detail.pullRequests, pullRequestBlock);
    group('Local checkouts', item.detail.local, localBlock);
    if (item.detail.capacity) content.appendChild(section('Capacity', [item.detail.capacity.label]));
    if (item.detail.bounded) content.appendChild(section('Bounded evidence', ['Each list shows at most 20 entries; the card summary and group placement use the complete workstream.']));

    const why = node('details', 'drawer-disclosure');
    append(why, node('summary', '', 'Why these are grouped'), detailList([
      `Linked through: ${(item.detail.linkage || []).join(', ') || 'none'}`,
      `Sources: ${(item.detail.sources || []).join(', ') || 'unavailable'}`,
    ]));
    content.appendChild(why);
    if (state.dashboard?.limitations?.length) {
      const limits = node('details', 'drawer-disclosure');
      append(limits, node('summary', '', `Source limitations · ${state.dashboard.limitations.length}`), detailList(state.dashboard.limitations.map((limitation) => limitation.message)));
      content.appendChild(limits);
    }
    openDrawer(item.title, item.state.label, content, trigger);
  }

  function workCard(item, titleTag = 'h3') {
    const card = node('article', `work-card tone-${item.state.tone || 'neutral'}`);
    card.dataset.workstreamId = item.id;
    const main = node('div');
    append(main,
      node('p', 'card-state', item.state.label),
      node(titleTag, 'card-title', item.title),
    );
    const meta = node('p', 'card-meta');
    append(meta,
      node('span', 'repository', item.repository),
      node('span', 'separator'),
      node('span', '', relativeTime(item.recency)),
    );
    const summary = item.summary || {};
    for (const label of [
      summary.dueDate && `Due ${summary.dueDate}`,
      summary.providerStatuses?.length && summary.providerStatuses.join(', '),
      summary.deliveryState?.label,
      summary.priority && `Priority ${summary.priority}`,
      summary.dirtyFileCount > 0 && `${summary.dirtyFileCount} changed file${summary.dirtyFileCount === 1 ? '' : 's'}`,
      summary.branches?.length && summary.branches.join(', '),
    ].filter(Boolean)) {
      // Compact density hides these; repository and recency stay visible.
      append(meta, node('span', 'separator meta-extra'), node('span', 'meta-extra', label));
    }
    main.appendChild(meta);
    const controls = node('div', 'card-controls');
    const action = actionControl(item.action);
    if (action) controls.appendChild(action);
    const details = node('button', 'detail-button', '›');
    details.type = 'button';
    details.setAttribute('aria-label', `Inspect evidence for ${item.title}`);
    details.addEventListener('click', () => workstreamDetails(item, details));
    controls.appendChild(details);
    append(card, main, controls);
    // The whole card opens the deep dive for pointer users; the labelled details button stays the
    // keyboard and assistive-technology control, so the card itself is not a nested interactive role.
    card.classList.add('is-clickable');
    card.addEventListener('click', (event) => {
      if (event.target?.closest?.('a, button')) return;
      if (String(window.getSelection?.() || '')) return;
      workstreamDetails(item, details);
    });
    return card;
  }

  function readStorage(storageName, key) {
    try { return JSON.parse(window[storageName].getItem(key) || 'null'); } catch { return null; }
  }

  function writeStorage(storageName, key, value) {
    try { window[storageName].setItem(key, JSON.stringify(value)); } catch { /* Preferences stay in memory for this page. */ }
  }

  function loadPreferences() {
    const layout = readStorage('localStorage', LAYOUT_STORAGE_KEY);
    if (Array.isArray(layout?.collapsed)) state.layout.collapsed = new Set(layout.collapsed.filter((name) => name in SECTIONS));
    state.layout.compact = layout?.compact === true;
    const filters = readStorage('sessionStorage', FILTER_STORAGE_KEY);
    if (typeof filters?.query === 'string') state.filters.query = filters.query.slice(0, 200);
    if (Array.isArray(filters?.repos)) state.filters.repos = new Set(filters.repos.filter((key) => typeof key === 'string' && key));
    for (const { key, id } of EXCLUSION_FIELDS) {
      const value = filters?.facets?.[key];
      if (typeof value === 'string' && value.length <= 8192) state.filters.facets[key] = value;
      byId(`filter-${id}`).value = state.filters.facets[key] || '';
    }
    byId('filter-search').value = state.filters.query;
  }

  function saveLayout() {
    writeStorage('localStorage', LAYOUT_STORAGE_KEY, { collapsed: [...state.layout.collapsed], compact: state.layout.compact });
  }

  function saveFilters() {
    const facets = Object.fromEntries(Object.entries(state.filters.facets).filter(([, value]) => value));
    writeStorage('sessionStorage', FILTER_STORAGE_KEY, { query: state.filters.query, repos: [...state.filters.repos], ...(Object.keys(facets).length ? { facets } : {}) });
  }

  function applyLayout() {
    for (const [name, title] of Object.entries(SECTIONS)) {
      const collapsed = state.layout.collapsed.has(name);
      byId(`${name}-list`).hidden = collapsed;
      const region = byId(`${name}-region`);
      if (collapsed) region.classList.add('is-collapsed');
      else region.classList.remove('is-collapsed');
      const button = byId(`${name}-collapse`);
      button.setAttribute('aria-expanded', String(!collapsed));
      button.setAttribute('aria-label', `${collapsed ? 'Expand' : 'Collapse'} ${title}`);
    }
    if (state.layout.compact) byId('dashboard').classList.add('is-compact');
    else byId('dashboard').classList.remove('is-compact');
    byId('density-toggle').setAttribute('aria-pressed', String(state.layout.compact));
  }

  // The server decides each card's chip key from where its label came from; snapshots without one
  // fall back to the bare last path segment.
  function repoKey(item) {
    if (typeof item.repositorySource?.key === 'string' && item.repositorySource.key) return item.repositorySource.key;
    return String(item.repository || '').trim().split('/').filter(Boolean).at(-1)?.toLowerCase() || '';
  }

  function searchText(item) {
    return [
      item.title,
      item.repository,
      item.state?.label,
      ...(item.summary?.branches || []),
      ...(item.summary?.providerStatuses || []),
      ...(item.detail?.tasks || []).flatMap((task) => [task.ref?.key, taskLabel(task.ref), task.title]),
      ...(item.detail?.pullRequests || []).map((pr) => `${pr.repository}#${pr.number} ${pr.title || ''}`),
      ...(item.detail?.local || []).map((location) => location.branch),
    ].filter((value) => typeof value === 'string').join('\n').toLowerCase();
  }

  function filterValues(item, key) {
    if (Array.isArray(item.filters?.[key])) return item.filters[key];
    // Older snapshots can still be inspected with the evidence they expose.
    let values = [];
    if (key === 'clickupTasks') values = (item.detail?.tasks || []).filter((task) => task.ref?.provider === 'clickup').map((task) => task.ref.key.toLowerCase());
    if (key === 'clickupLists') values = (item.detail?.tasks || []).filter((task) => task.ref?.provider === 'clickup').map((task) => task.project).filter(Boolean);
    if (key === 'githubRepositories') values = (item.detail?.pullRequests || []).map((pr) => pr.repository.toLowerCase());
    if (key === 'localFolders') values = (item.detail?.local || []).map((location) => location.worktree || location.repo).filter(Boolean);
    return values.map((value) => ({ value, label: value }));
  }

  function selectedExclusions() {
    const values = {};
    if (!state.dashboard) return values;
    const items = WORK_GROUPS.flatMap(({ key }) => state.dashboard.groups[key].items);
    for (const { key } of EXCLUSION_FIELDS) {
      const selected = state.filters.facets[key];
      const entry = items.flatMap((item) => filterValues(item, key)).find((candidate) => candidate.value === selected);
      if (entry && entry.exclusionValue !== null) values[key] = entry.exclusionValue || entry.value;
    }
    return values;
  }

  function renderFacetFilters(dashboard) {
    for (const { key, id, all } of EXCLUSION_FIELDS) {
      const select = byId(`filter-${id}`);
      const options = new Map();
      for (const group of WORK_GROUPS) for (const item of dashboard.groups[group.key].items) {
        for (const entry of filterValues(item, key)) if (!options.has(entry.value)) options.set(entry.value, entry.label);
      }
      const selected = state.filters.facets[key] || '';
      if (selected && !options.has(selected)) options.set(selected, `${selected} (not in this snapshot)`);
      clear(select);
      const any = node('option', '', all);
      any.value = '';
      select.appendChild(any);
      for (const [value, label] of [...options].sort((a, b) => a[1].localeCompare(b[1]))) {
        const option = node('option', '', label);
        option.value = value;
        select.appendChild(option);
      }
      select.value = selected;
    }
  }

  function filtersActive() {
    return Boolean(state.filters.query.trim() || state.filters.repos.size || Object.values(state.filters.facets).some(Boolean));
  }

  function dailyScopeKey() {
    return JSON.stringify({ query: state.filters.query, repos: [...state.filters.repos].sort(), facets: state.filters.facets });
  }

  function dailyScopeNote() {
    return filtersActive()
      ? 'Active filters apply to this daily: matching Due, In progress, and Unassigned work from the loaded snapshot. Explicit plans are included as entered.'
      : 'This daily includes Due, In progress, and Unassigned across the loaded snapshot. Explicit plans are included as entered.';
  }

  function matchesFilters(item) {
    if (state.filters.repos.size && !state.filters.repos.has(repoKey(item))) return false;
    for (const { key } of EXCLUSION_FIELDS) {
      const selected = state.filters.facets[key];
      if (selected && !filterValues(item, key).some((entry) => entry.value === selected)) return false;
    }
    const terms = state.filters.query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return true;
    const text = searchText(item);
    return terms.every((term) => text.includes(term));
  }

  function renderStale(container, stale) {
    const open = state.staleOpen;
    const toggle = node('button', 'stale-toggle', `${open ? 'Hide' : 'Show'} ${stale.length} stale overdue (over ${STALE_OVERDUE_DAYS} days)`);
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', String(open));
    toggle.setAttribute('aria-controls', 'due-stale-list');
    toggle.addEventListener('click', () => {
      state.staleOpen = !state.staleOpen;
      applyFilters();
      state.staleToggle?.focus();
    });
    state.staleToggle = toggle;
    const list = node('div', 'stale-list');
    list.id = 'due-stale-list';
    list.hidden = !open;
    // Cards are built only while open; every filter keystroke re-renders the section.
    if (open) for (const item of stale) list.appendChild(workCard(item));
    append(container, toggle, list);
  }

  function renderGroup(name, group, dashboard, { emptyTitle, emptyDetail } = {}) {
    const container = byId(`${name}-list`);
    const count = byId(`${name}-count`);
    clear(container);
    // A filter re-render during an in-flight refresh must not mark the lists settled.
    container.setAttribute('aria-busy', String(state.loading));
    const filtering = filtersActive();
    const items = filtering ? group.items.filter(matchesFilters) : group.items;
    count.textContent = filtering && group.total ? `${items.length}/${group.total}` : group.total;
    const stale = name === 'due' ? items.filter((item) => item.stale === true) : [];
    let current = stale.length ? items.filter((item) => !stale.includes(item)) : items;
    // Work in progress renders by sub-group; server order is kept inside each.
    const buckets = name === 'progress'
      ? PROGRESS_SUBGROUPS.map((subgroup) => ({ subgroup, items: current.filter((item) => progressSubgroup(item) === subgroup) }))
      : null;
    if (buckets) current = buckets.flatMap((bucket) => bucket.items);
    const showAll = state.showAll.has(name);
    const displayed = showAll ? current : current.slice(0, DISPLAY_LIMIT);
    state.showMoreButtons.delete(name);
    state.firstRevealed.delete(name);
    if (!group.items.length) container.appendChild(emptyState(emptyTitle, emptyDetail));
    else if (!items.length) container.appendChild(emptyState('No matching work', `${group.items.length} loaded card${group.items.length === 1 ? ' is' : 's are'} hidden by the active filters.`));
    else if (!current.length) container.appendChild(emptyState(
      filtering ? 'No current due work matches' : 'Nothing recently due',
      `${filtering ? 'Every matching due item' : 'Every loaded due item'} is stale: overdue by more than ${STALE_OVERDUE_DAYS} days with no recent activity. They are grouped below.`,
    ));
    else displayed.forEach((item, index) => {
      let heading = null;
      if (buckets && (index === 0 || progressSubgroup(displayed[index - 1]) !== progressSubgroup(item))) {
        const bucket = buckets.find((candidate) => candidate.subgroup === progressSubgroup(item));
        heading = subgroupHeading(bucket.subgroup, bucket.items.filter((candidate) => displayed.includes(candidate)).length, bucket.items.length);
        container.appendChild(heading);
      }
      // Cards under a sub-group heading sit one level below it.
      const card = workCard(item, buckets ? 'h4' : 'h3');
      // Expanding lands on the new sub-group's heading when the first revealed card starts one.
      if (index === DISPLAY_LIMIT) state.firstRevealed.set(name, heading || card.querySelectorAll('a, button')[0]);
      container.appendChild(card);
    });
    // A sub-group pushed entirely past the display limit still announces itself and its size.
    if (buckets) {
      for (const bucket of buckets) {
        if (bucket.items.length && !bucket.items.some((candidate) => displayed.includes(candidate))) {
          container.appendChild(subgroupHeading(bucket.subgroup, 0, bucket.items.length));
        }
      }
    }
    if (current.length > DISPLAY_LIMIT) {
      const extra = current.length - DISPLAY_LIMIT;
      const toggle = node('button', 'show-more-button', showAll ? 'Show fewer' : `Show ${extra} more`);
      toggle.type = 'button';
      toggle.setAttribute('aria-expanded', String(showAll));
      toggle.setAttribute('aria-controls', `${name}-list`);
      toggle.setAttribute('aria-label', showAll ? `Show the first ${DISPLAY_LIMIT} in ${SECTIONS[name]}` : `Show ${extra} more in ${SECTIONS[name]}`);
      toggle.addEventListener('click', () => {
        const expanding = !state.showAll.has(name);
        if (expanding) state.showAll.add(name);
        else state.showAll.delete(name);
        applyFilters();
        // Expanding moves focus to the first revealed card; collapsing keeps it on the toggle.
        (expanding ? state.firstRevealed.get(name) : state.showMoreButtons.get(name))?.focus();
      });
      state.showMoreButtons.set(name, toggle);
      container.appendChild(toggle);
    }
    if (stale.length) renderStale(container, stale);
    if (items.length && items.length < group.items.length) container.appendChild(node('p', 'group-bound', `${group.items.length - items.length} hidden by filters.`));
    if (group.total > group.shown) container.appendChild(node('p', 'group-bound', `${group.shown} loaded of ${group.total}.${filtering ? ' Filters only search the loaded cards.' : ''} Open completeness for scope details.`));
    if (dashboard.partial) container.appendChild(node('p', 'group-bound', 'Source coverage is partial; completeness keeps the provenance visible.'));
    return { loaded: group.items.length, visible: items.length };
  }

  function renderWorkGroups(dashboard) {
    let loaded = 0;
    let visible = 0;
    for (const { name, key, emptyTitle, emptyDetail } of WORK_GROUPS) {
      const result = renderGroup(name, dashboard.groups[key], dashboard, { emptyTitle, emptyDetail });
      loaded += result.loaded;
      visible += result.visible;
    }
    const filtering = filtersActive();
    byId('filter-summary').textContent = filtering ? `${visible} of ${loaded} loaded card${loaded === 1 ? '' : 's'} match.` : '';
    byId('filter-clear').hidden = !filtering;
  }

  function updateRepoChips() {
    for (const [key, chip] of state.repoChips) chip.setAttribute('aria-pressed', String(state.filters.repos.has(key)));
  }

  function renderRepoFilters(dashboard) {
    const repos = new Map();
    for (const { key } of WORK_GROUPS) {
      for (const item of dashboard.groups[key].items) {
        const id = repoKey(item);
        if (!id) continue;
        const entry = repos.get(id) || { label: item.repository, owners: new Map(), count: 0 };
        // GitHub identity is case-insensitive; keep the provider's display casing when one card has it.
        const owner = item.repository.toLowerCase();
        const qualified = item.repositorySource ? item.repositorySource.kind === 'github' : item.repository.includes('/');
        if (qualified && (!entry.owners.has(owner) || entry.owners.get(owner) === owner)) entry.owners.set(owner, item.repository);
        entry.count += 1;
        repos.set(id, entry);
      }
    }
    // Keep stale selections visible so a filter carried across refreshes can still be cleared.
    for (const id of state.filters.repos) if (!repos.has(id)) repos.set(id, { label: id.replace(/^(list|project|provider):/, ''), owners: new Map(), count: 0 });
    // One qualified name labels the chip; several owners sharing a name fall back to the bare name.
    for (const [id, entry] of repos) {
      entry.owners = [...entry.owners.values()].sort();
      if (entry.owners.length === 1) entry.label = entry.owners[0];
      else if (entry.owners.length > 1) entry.label = id;
    }
    const container = byId('repo-filters');
    moveFocusBeforeRemoval(container, byId('filter-search'));
    clear(container);
    state.repoChips = new Map();
    const entries = [...repos.entries()].sort(([, a], [, b]) => b.count - a.count || a.label.localeCompare(b.label));
    for (const [id, entry] of entries) {
      const chip = node('button', 'repo-chip');
      chip.type = 'button';
      chip.dataset.repoKey = id;
      append(chip, node('span', '', entry.label), node('span', 'chip-count', entry.count));
      const owners = entry.owners.length > 1 ? ` (${entry.owners.join(', ')})` : '';
      chip.setAttribute('aria-label', `${entry.label}${owners}, ${entry.count} card${entry.count === 1 ? '' : 's'}`);
      if (owners) chip.title = entry.owners.join(', ');
      chip.addEventListener('click', () => {
        if (state.filters.repos.has(id)) state.filters.repos.delete(id);
        else state.filters.repos.add(id);
        saveFilters();
        applyFilters();
        if (entry.count === 0 && state.dashboard) renderRepoFilters(state.dashboard);
      });
      state.repoChips.set(id, chip);
      container.appendChild(chip);
    }
    container.hidden = entries.length === 0;
    updateRepoChips();
  }

  function applyFilters() {
    if (state.dailyUi && state.dailyUi.scopeKey !== dailyScopeKey()) resetDailyResult('Filters changed. Build again to use the current filters.');
    updateRepoChips();
    if (state.dashboard) renderWorkGroups(state.dashboard);
    else byId('filter-clear').hidden = !filtersActive();
  }

  function clearFilters() {
    state.filters = { query: '', repos: new Set(), facets: {} };
    byId('filter-search').value = '';
    saveFilters();
    if (state.dashboard) { renderRepoFilters(state.dashboard); renderFacetFilters(state.dashboard); }
    applyFilters();
    byId('filter-search').focus();
  }

  function minutes(value) {
    if (!Number.isFinite(value) || value <= 0) return '0m';
    const total = Math.round(value);
    if (total <= 0) return '0m';
    const hours = Math.floor(total / 60);
    const remainder = total % 60;
    return `${hours ? `${hours}h` : ''}${hours && remainder ? ' ' : ''}${remainder ? `${remainder}m` : ''}`;
  }

  function renderWeek(calendar) {
    const panel = calendar.week;
    const container = byId('week-list');
    clear(container);
    container.setAttribute('aria-busy', String(state.loading));
    byId('week-count').textContent = panel.rows.length;
    container.appendChild(node('p', `calendar-status status-${panel.status}`, panel.message));
    if (!panel.rows.length) {
      container.appendChild(emptyState('Week calendar unavailable', panel.message, panel.status === 'unavailable'));
      return;
    }
    for (const row of panel.rows) {
      const item = node('article', `week-row${row.isToday ? ' is-today' : ''}`);
      const date = node('div', 'week-date', `${row.weekday} · ${row.date}`);
      if (row.isToday) date.appendChild(node('span', 'today-marker', 'Today'));
      append(item,
        date,
        node('div', 'week-events', `${row.eventCount} event${row.eventCount === 1 ? '' : 's'}`),
        node('div', 'week-capacity', row.capacityStatus === 'available'
          ? `${minutes(row.focusMinutes)} focus · ${minutes(row.planningMinutes)} plannable`
          : row.capacityStatus === 'unconfigured' ? 'Working hours not configured' : 'Capacity unavailable'),
      );
      container.appendChild(item);
    }
  }

  function renderToday(calendar) {
    const panel = calendar.today;
    const container = byId('today-list');
    clear(container);
    container.setAttribute('aria-busy', String(state.loading));
    byId('today-count').textContent = panel.eventCount;
    container.appendChild(node('p', `calendar-status status-${panel.status}`, panel.message));
    append(container, todayStrip(panel, calendar.timeZone));
    if (panel.status === 'unavailable' && !panel.agenda.items.length) {
      container.appendChild(emptyState('Today calendar unavailable', panel.message, true));
    } else if (!panel.agenda.items.length) {
      container.appendChild(emptyState('No scheduled events today', 'Capacity remains visible when working hours and availability are configured.'));
    } else {
      for (const event of panel.agenda.items) {
        const item = node('article', 'agenda-item');
        append(item,
          node('p', 'agenda-time', event.time),
          node('p', 'agenda-title', event.title),
          node('p', 'agenda-labels', [event.allDay && 'all day', event.kind, event.tentative && 'tentative', event.busy === false && 'free'].filter(Boolean).join(' · ')),
        );
        container.appendChild(item);
      }
    }
    if (panel.agenda.total > panel.agenda.shown) container.appendChild(node('p', 'group-bound', `${panel.agenda.shown} shown of ${panel.agenda.total} agenda items.`));
    const totals = panel.capacity.totals;
    container.appendChild(node('p', 'capacity-summary', totals
      ? `${minutes(totals.focusMinutes)} focus · ${minutes(totals.planningMinutes)} plannable · longest block ${minutes(totals.longestFocusMinutes)}`
      : panel.capacity.status === 'unconfigured' ? 'Working hours are not configured.' : 'Capacity is unavailable.'));
  }

  // ----- Calendar timeline --------------------------------------------------------------------
  // The drawn grid is decorative (aria-hidden); every surface that shows one also renders its events
  // and focus blocks as text, which is what assistive technology (and the phone layout) uses.

  function localClock(ms, timeZone) {
    try {
      const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
        timeZone: timeZone || undefined, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      }).formatToParts(new Date(ms)).map((part) => [part.type, part.value]));
      return { minutes: Number(parts.hour) * 60 + Number(parts.minute), label: `${parts.hour}:${parts.minute}` };
    } catch { return null; }
  }

  function clockRange(item, timeZone) {
    const from = localClock(item.startMs, timeZone);
    const to = localClock(item.endMs, timeZone);
    return from && to ? `${from.label}–${to.label}` : '';
  }

  // Timed events clipped to the planning day, so an overnight or multi-day event cannot stretch the grid.
  function timedEvents(events, timeline) {
    const dayStart = Number.isFinite(timeline?.dayStartMs) ? timeline.dayStartMs : -Infinity;
    const dayEnd = Number.isFinite(timeline?.dayEndMs) ? timeline.dayEndMs : Infinity;
    return events
      .filter((event) => !event.allDay && Number.isFinite(event.startMs) && Number.isFinite(event.endMs) && event.endMs > event.startMs)
      .map((event) => ({ ...event, startMs: Math.max(event.startMs, dayStart), endMs: Math.min(event.endMs, dayEnd) }))
      .filter((event) => event.endMs > event.startMs);
  }

  function timelineWindow(timeline, events, timeZone) {
    // A busy span covering the whole planning day (an all-day out-of-office, 23 or 25 hours on DST
    // days) would stretch a working-hours grid to midnight, so it sizes the grid only when nothing
    // else does; then the fully blocked day still draws its shading.
    const coversDay = (item) => Number.isFinite(timeline?.dayStartMs) && Number.isFinite(timeline?.dayEndMs)
      && item.startMs <= timeline.dayStartMs && item.endMs >= timeline.dayEndMs;
    const busy = timeline?.busyIntervals || [];
    let spans = [...(timeline?.workingIntervals || []), ...busy.filter((item) => !coversDay(item)), ...events.filter((item) => !coversDay(item))];
    if (!spans.length) spans = [...busy, ...events];
    if (!spans.length) return null;
    let start = Math.min(...spans.map((item) => item.startMs));
    let end = Math.max(...spans.map((item) => item.endMs));
    const startClock = localClock(start, timeZone);
    const endClock = localClock(end, timeZone);
    if (startClock) start -= (startClock.minutes % 60) * 60_000 + (start % 60_000);
    if (endClock && endClock.minutes % 60) end += (60 - (endClock.minutes % 60)) * 60_000 - (end % 60_000);
    if (Number.isFinite(timeline?.dayStartMs)) start = Math.max(start, timeline.dayStartMs);
    if (Number.isFinite(timeline?.dayEndMs)) end = Math.min(end, timeline.dayEndMs);
    return end > start ? { start, end } : null;
  }

  // Overlapping events share their cluster's width side by side.
  function layoutEvents(events) {
    const sorted = [...events].sort((a, b) => a.startMs - b.startMs || b.endMs - a.endMs);
    const placed = [];
    let cluster = [];
    let clusterEnd = -Infinity;
    const flush = () => {
      const columns = Math.max(1, ...cluster.map((entry) => entry.column + 1));
      for (const entry of cluster) placed.push({ ...entry, columns });
      cluster = [];
    };
    for (const event of sorted) {
      if (event.startMs >= clusterEnd && cluster.length) flush();
      const ends = [];
      for (const entry of cluster) ends[entry.column] = Math.max(ends[entry.column] ?? -Infinity, entry.event.endMs);
      let column = ends.findIndex((end) => end <= event.startMs);
      if (column < 0) column = ends.length;
      cluster.push({ event, column });
      clusterEnd = Math.max(clusterEnd, event.endMs);
    }
    if (cluster.length) flush();
    return placed;
  }

  // A block for [from, to) clamped to the window; spans outside the window draw nothing.
  function timelineBlock(className, from, to, window, label = '') {
    const top = Math.max(from, window.start);
    const bottom = Math.min(to, window.end);
    if (!(bottom > top)) return null;
    const block = node('div', className, label);
    block.style.top = `${((top - window.start) / (window.end - window.start)) * 100}%`;
    block.style.height = `${((bottom - top) / (window.end - window.start)) * 100}%`;
    return block;
  }

  function timelineLine(className, at, window, label = '') {
    if (at < window.start || at > window.end) return null;
    const line = node('div', className, label);
    line.style.top = `${((at - window.start) / (window.end - window.start)) * 100}%`;
    return line;
  }

  function renderTimeline(timeline, events, { timeZone, showNow = false, compact = false } = {}) {
    const timed = timedEvents(events, timeline);
    const window = timelineWindow(timeline, timed, timeZone);
    if (!window) return null;
    const grid = node('div', `day-timeline${compact ? ' is-compact' : ''}`);
    grid.setAttribute('aria-hidden', 'true');
    const everyOtherHour = compact && window.end - window.start > 3 * 3_600_000;
    for (let hour = window.start; hour < window.end; hour += 3_600_000) {
      const clock = localClock(hour, timeZone);
      if (everyOtherHour && clock && Math.floor(clock.minutes / 60) % 2) continue;
      append(grid, timelineLine('timeline-hour', hour, window, clock ? clock.label : ''));
    }
    // Background bands and events sit in a track inset past the hour labels, so percentages are exact.
    const track = node('div', 'timeline-track');
    for (const item of timeline?.workingIntervals || []) append(track, timelineBlock('timeline-working', item.startMs, item.endMs, window));
    for (const item of timeline?.breakIntervals || []) append(track, timelineBlock('timeline-break', item.startMs, item.endMs, window));
    // Busy time shades the grid, so an all-day out-of-office reads as blocked where no event is drawn.
    for (const item of timeline?.busyIntervals || []) append(track, timelineBlock('timeline-busy', item.startMs, item.endMs, window));
    for (const item of timeline?.focusIntervals || []) {
      append(track, timelineBlock('timeline-focus', item.startMs, item.endMs, window, `Focus ${minutes((item.endMs - item.startMs) / 60_000)}`));
    }
    for (const { event, column, columns } of layoutEvents(timed)) {
      const block = timelineBlock(`timeline-event${event.tentative ? ' is-tentative' : ''}${event.busy === false ? ' is-free' : ''}`,
        event.startMs, event.endMs, window, compact ? '' : `${event.time} ${event.title}`);
      if (!block) continue;
      block.style.left = `${(column / columns) * 100}%`;
      block.style.width = `calc(${100 / columns}% - 4px)`;
      track.appendChild(block);
    }
    grid.appendChild(track);
    if (showNow) append(grid, timelineLine('timeline-now', Date.now(), window));
    return grid;
  }

  // Mirrors the server's TIMELINE_INTERVAL_LIMIT: a focus list this long may be truncated.
  const FOCUS_DISPLAY_BOUND = 24;

  function focusLeftText(timeline) {
    const bounded = (timeline?.focusIntervals || []).length >= FOCUS_DISPLAY_BOUND;
    return `${bounded ? 'at least ' : ''}${minutes(remainingFocusMinutes(timeline))} focus left`;
  }

  function remainingFocusMinutes(timeline, now = Date.now()) {
    return (timeline?.focusIntervals || [])
      .reduce((sum, item) => sum + Math.floor(Math.max(0, item.endMs - Math.max(item.startMs, now)) / 60_000), 0);
  }

  // The same rule as the server's next-meeting context: a timed meeting (free or busy) not yet started.
  function nextMeeting(items, now = Date.now()) {
    return items.filter((item) => !item.allDay && item.kind === 'meeting' && Number.isFinite(item.startMs) && item.startMs > now)
      .sort((a, b) => a.startMs - b.startMs)[0] || null;
  }

  function focusBlocksText(timeline, timeZone) {
    return (timeline?.focusIntervals || [])
      .map((item) => `${clockRange(item, timeZone)} (${minutes((item.endMs - item.startMs) / 60_000)})`)
      .join(', ');
  }

  const FIT_GROUP_LABELS = { due: 'Due', inProgress: 'In progress', next: 'Next' };
  // Mirrors the server's FIT_TASKS_PER_BLOCK display cap.
  const FIT_TASKS_PER_BLOCK = 3;

  // Cards come from the snapshot being rendered, which is assigned to state.dashboard only after it
  // renders successfully.
  function findWorkstream(id) {
    const dashboard = state.rendering || state.dashboard;
    return Object.values(dashboard?.groups || {}).flatMap((group) => group.items).find((candidate) => candidate.id === id) || null;
  }

  function openWorkstream(id, trigger) {
    const item = findWorkstream(id);
    if (item) workstreamDetails(item, trigger);
  }

  // Fit is matched here, against the live clock: blocks shrink after the snapshot was generated, so a
  // task listed under a block always still fits what is left of it.
  function liveFitBlocks(fit, now = Date.now()) {
    return (fit?.blocks || [])
      .map((block) => ({ ...block, fromMs: Math.max(block.startMs, now), minutes: Math.floor((block.endMs - Math.max(block.startMs, now)) / 60_000) }))
      .filter((block) => block.minutes > 0);
  }

  function blockFits(fit, block) {
    return (fit?.candidates || []).filter((task) => task.estimateMinutes <= block.minutes);
  }

  function taskCount(count) {
    return `${count} task${count === 1 ? '' : 's'}`;
  }

  function fitSummary(fit, timeZone) {
    if (fit?.status !== 'available') return null;
    const blocks = liveFitBlocks(fit);
    if (!blocks.length) return 'No focus blocks left today';
    const largest = blocks.reduce((best, block) => (block.minutes > best.minutes ? block : best));
    const start = localClock(largest.fromMs, timeZone);
    // A task that fits any block fits the largest one.
    return [`Largest block left: ${minutes(largest.minutes)}${start ? ` at ${start.label}` : ''}`,
      // Only the first FIT_CANDIDATE_LIMIT estimated tasks are sent, so a capped list is a lower bound.
      `${fit.candidatesTotal > (fit.candidates || []).length ? 'at least ' : ''}${taskCount(blockFits(fit, largest).length)} fit`,
      fit.unsized.total ? `${fit.unsized.total} unsized` : null].filter(Boolean).join(' · ');
  }

  function fitPanel(fit, timeZone) {
    if (fit?.status !== 'available') return null;
    const panel = node('section', 'fit-panel');
    const heading = node('h4', 'fit-title', 'What fits today\'s focus blocks');
    heading.id = 'fit-title';
    panel.setAttribute('aria-labelledby', 'fit-title');
    panel.appendChild(heading);
    const blocks = liveFitBlocks(fit);
    if (!blocks.length) panel.appendChild(node('p', 'fit-note', 'No focus blocks are left today.'));
    for (const block of blocks) {
      const row = node('div', 'fit-block');
      row.appendChild(node('p', 'fit-block-time', `${clockRange({ startMs: block.fromMs, endMs: block.endMs }, timeZone)} · ${minutes(block.minutes)}`));
      const fits = blockFits(fit, block);
      // Candidates past the cap could still fit when the smallest of them is short enough.
      const omittedMayFit = Number.isFinite(fit.omittedMinEstimateMinutes) && fit.omittedMinEstimateMinutes <= block.minutes;
      if (!fits.length) row.appendChild(node('p', 'fit-note', omittedMayFit
        ? `None of the first ${fit.candidates.length} estimated tasks fits this block; others not loaded may.`
        : 'No estimated task fits this block.'));
      else {
        const list = node('ul', 'fit-tasks');
        for (const task of fits.slice(0, FIT_TASKS_PER_BLOCK)) {
          const entry = node('li');
          // Fit counts cards beyond the 100-card response bound; those have no card here to open.
          let title;
          if (findWorkstream(task.workstreamId)) {
            title = node('button', 'fit-task', task.title);
            title.type = 'button';
            title.dataset.focusKey = `fit:${block.endMs}:${task.ref.provider}:${task.ref.key}`;
            title.setAttribute('aria-label', `Open the card for ${task.title}`);
            title.addEventListener('click', () => openWorkstream(task.workstreamId, title));
          } else title = node('span', 'fit-task-text', `${task.title} (card not loaded)`);
          append(entry, title, node('span', 'fit-meta', `${minutes(task.estimateMinutes)} est · ${FIT_GROUP_LABELS[task.group] || task.group}`));
          list.appendChild(entry);
        }
        row.appendChild(list);
        const more = fits.length - FIT_TASKS_PER_BLOCK;
        if (more > 0 || omittedMayFit) {
          row.appendChild(node('p', 'fit-note', more > 0
            ? `${omittedMayFit ? 'At least ' : ''}${more} more fit this block.`
            : 'More tasks not loaded may fit this block.'));
        }
      }
      panel.appendChild(row);
    }
    if (blocks.length) {
      const largest = Math.max(...blocks.map((block) => block.minutes));
      const sent = (fit.candidates || []).filter((task) => task.estimateMinutes > largest).length;
      // Past the cap, omitted candidates can only add to this count, and certainly do when even the
      // smallest of them exceeds the largest block.
      const capped = fit.candidatesTotal > (fit.candidates || []).length;
      const allOmittedTooLarge = capped && Number.isFinite(fit.omittedMinEstimateMinutes) && fit.omittedMinEstimateMinutes > largest;
      const tooLarge = sent + (allOmittedTooLarge ? fit.candidatesTotal - fit.candidates.length : 0);
      if (tooLarge) {
        panel.appendChild(node('p', 'fit-note', `${capped && !allOmittedTooLarge ? 'At least ' : ''}${taskCount(tooLarge)} with estimates ${tooLarge === 1 ? 'is' : 'are'} larger than any block left today.`));
      }
    }
    if (fit.candidatesTotal > (fit.candidates || []).length) panel.appendChild(node('p', 'fit-note', `Only the first ${fit.candidates.length} of ${fit.candidatesTotal} estimated tasks are considered.`));
    if (fit.unsized.total) {
      const unsized = node('div', 'fit-unsized');
      const names = fit.unsized.items.slice(0, 3).map((task) => task.title).join(', ');
      const copy = fit.estimateRequest ? copyButton(fit.estimateRequest, 'Copy estimate request', 'copy-button') : null;
      if (copy) copy.dataset.focusKey = 'fit-copy';
      append(unsized,
        node('p', '', `${taskCount(fit.unsized.total)} ${fit.unsized.total === 1 ? 'has' : 'have'} no estimate, so ${fit.unsized.total === 1 ? 'it cannot' : 'they cannot'} be matched to a block${names ? `: ${names}${fit.unsized.total > 3 ? ', …' : ''}` : ''}.`),
        copy);
      panel.appendChild(unsized);
    }
    if (fit.unsupported) panel.appendChild(node('p', 'fit-note', `${taskCount(fit.unsupported)} ${fit.unsupported === 1 ? 'comes' : 'come'} from a provider without estimates.`));
    return panel;
  }

  function todayStrip(panel, timeZone) {
    const timeline = renderTimeline(panel.timeline, panel.agenda.items, { timeZone, showNow: true, compact: true });
    if (!timeline) return null;
    const strip = node('div', 'today-strip');
    const next = nextMeeting(panel.agenda.items);
    const configured = panel.capacity?.status === 'available';
    const parts = [
      next ? `Next: ${next.title} ${next.startMs - Date.now() < 60_000 ? 'starting now' : `in ${minutes((next.startMs - Date.now()) / 60_000)}`}`
        : panel.agenda.total > panel.agenda.shown ? 'More events than shown' : 'No more meetings today',
      configured ? focusLeftText(panel.timeline)
        : panel.capacity?.status === 'unconfigured' ? 'Working hours not configured' : 'Capacity unavailable',
    ];
    append(strip, timeline, node('p', 'today-strip-summary', parts.join(' · ')));
    const blocks = configured ? focusBlocksText(panel.timeline, timeZone) : '';
    if (blocks) strip.appendChild(node('p', 'today-strip-focus', `Focus blocks: ${blocks}`));
    const fit = fitSummary(panel.fit, timeZone);
    if (fit) strip.appendChild(node('p', 'today-strip-fit', fit));
    return strip;
  }

  function agendaList(items, label, { timeline = null, timeZone = null } = {}) {
    const list = node('ol', 'day-agenda');
    list.setAttribute('aria-label', label);
    const entries = [
      ...items.map((event) => ({ at: event.allDay ? -Infinity : event.startMs ?? -Infinity, event })),
      ...(timeline?.focusIntervals || []).map((focus) => ({ at: focus.startMs, focus })),
    ].sort((a, b) => a.at - b.at);
    for (const { event, focus } of entries) {
      if (focus) {
        const item = node('li', 'day-agenda-item day-agenda-focus');
        append(item, node('span', 'agenda-time', clockRange(focus, timeZone)), node('span', 'agenda-title', `Focus block · ${minutes((focus.endMs - focus.startMs) / 60_000)}`));
        list.appendChild(item);
        continue;
      }
      const item = node('li', `day-agenda-item${event.tentative ? ' is-tentative' : ''}`);
      append(item,
        node('span', 'agenda-time', event.time),
        node('span', 'agenda-title', event.title),
        node('span', 'agenda-labels', [event.allDay && 'all day', event.kind, event.tentative && 'tentative', event.busy === false && 'free'].filter(Boolean).join(' · ')));
      list.appendChild(item);
    }
    return list;
  }

  function selectedCalendarDay(calendar) {
    const rows = calendar.week.rows;
    const row = rows.find((candidate) => candidate.date === state.calendarDay) || rows.find((candidate) => candidate.isToday) || rows[0] || null;
    if (!row) return null;
    const today = row.isToday && calendar.today;
    return {
      row,
      items: today ? calendar.today.agenda.items : row.agenda.items,
      total: today ? calendar.today.agenda.total : row.agenda.total,
      shown: today ? calendar.today.agenda.shown : row.agenda.shown,
      timeline: today ? calendar.today.timeline : row.timeline,
    };
  }

  // Minutes-of-day segments for one week bar, clipped to that day.
  function daySegments(intervals, timeline, timeZone) {
    const dayStart = Number.isFinite(timeline?.dayStartMs) ? timeline.dayStartMs : -Infinity;
    const dayEnd = Number.isFinite(timeline?.dayEndMs) ? timeline.dayEndMs : Infinity;
    return (intervals || []).map((item) => {
      const from = Math.max(item.startMs, dayStart);
      const to = Math.min(item.endMs, dayEnd);
      if (!(to > from)) return null;
      const start = localClock(from, timeZone);
      const end = localClock(to, timeZone);
      if (!start || !end) return null;
      // Only an interval clipped at the day's end runs to midnight. When the wall-clock span is shorter
      // than the real one, the interval crossed a fall-back fold (01:30 EDT -> 01:15 or 01:45 EST), so
      // the bar keeps its real duration; across a spring-forward gap the wall-clock end is the honest one.
      const elapsed = (to - from) / 60_000;
      const wall = end.minutes - start.minutes;
      const endMinutes = to >= dayEnd ? 1440 : wall < elapsed ? start.minutes + elapsed : end.minutes;
      return { start: start.minutes, end: Math.min(1440, endMinutes) };
    }).filter(Boolean);
  }

  function renderWeekGrid(calendar, selectedDate) {
    const week = byId('calendar-week-grid');
    const refocus = week.contains?.(document.activeElement) ? document.activeElement.dataset?.date : null;
    clear(week);
    const bars = calendar.week.rows.map((row) => ({
      row,
      working: daySegments(row.timeline.workingIntervals, row.timeline, calendar.timeZone),
      focus: daySegments(row.timeline.focusIntervals, row.timeline, calendar.timeZone),
      busy: daySegments(row.timeline.busyIntervals, row.timeline, calendar.timeZone),
    }));
    // One shared scale for the whole week, so a meeting has the same height on every day.
    const all = bars.flatMap((bar) => [...bar.working, ...bar.focus, ...bar.busy.filter((item) => item.end - item.start < 1440)]);
    const scale = all.length
      ? { start: Math.floor(Math.min(...all.map((item) => item.start)) / 60) * 60, end: Math.ceil(Math.max(...all.map((item) => item.end)) / 60) * 60 }
      : { start: 8 * 60, end: 18 * 60 };
    for (const { row, working, focus, busy } of bars) {
      const button = node('button', `week-day${row.isToday ? ' is-today' : ''}`);
      button.type = 'button';
      button.dataset.date = row.date;
      if (row.date === selectedDate) button.setAttribute('aria-current', 'true');
      const bar = node('span', 'week-day-bar');
      bar.setAttribute('aria-hidden', 'true');
      for (const [className, segments] of [['week-day-working', working], ['week-day-focus', focus], ['week-day-busy', busy]]) {
        for (const item of segments) append(bar, timelineBlock(className, item.start, item.end, scale));
      }
      const configured = row.capacityStatus === 'available';
      append(button,
        node('span', 'week-day-name', `${row.weekday.slice(0, 3)} ${row.date.slice(5)}${row.isToday ? ' · today' : ''}`),
        bar,
        node('span', 'week-day-meta', `${row.eventCount} event${row.eventCount === 1 ? '' : 's'}${configured && Number.isFinite(row.focusMinutes) ? ` · ${minutes(row.focusMinutes)} focus` : ''}`));
      button.addEventListener('click', () => {
        state.calendarDay = row.date;
        renderCalendarView(calendar, { focusDate: row.date });
      });
      week.appendChild(button);
    }
    return refocus;
  }

  function renderCalendarView(calendar, { focusDate = null } = {}) {
    const day = byId('calendar-day');
    // Re-renders (day clicks, refreshes, the minute tick) keep focus on the same fit control.
    const focusKey = day.contains?.(document.activeElement) ? document.activeElement.dataset?.focusKey : null;
    byId('calendar-view-note').textContent = calendar.week.message || '';
    const selected = selectedCalendarDay(calendar);
    const refocus = renderWeekGrid(calendar, selected?.row.date || null);
    // Keep keyboard focus on the chosen day across clicks and refresh re-renders.
    const target = focusDate || refocus;
    if (target) for (const candidate of byId('calendar-week-grid').querySelectorAll('button')) if (candidate.dataset.date === target) candidate.focus();
    clear(day);
    day.setAttribute('aria-busy', String(state.loading));
    if (!selected) {
      day.appendChild(emptyState('Calendar unavailable', calendar.week.message || 'No planning-week days were collected.', true));
      return;
    }
    const { row, items, total, shown, timeline } = selected;
    const heading = node('h3', 'calendar-day-title', `${row.weekday[0].toUpperCase()}${row.weekday.slice(1)} · ${row.date}${row.isToday ? ' · today' : ''}`);
    heading.id = 'calendar-day-title';
    day.appendChild(heading);
    const configured = row.capacityStatus === 'available';
    const facts = [`${total} event${total === 1 ? '' : 's'}`];
    if (configured) {
      facts.push(`${minutes(Number.isFinite(row.focusMinutes) ? row.focusMinutes : 0)} focus`);
      if (row.isToday) facts.push(focusLeftText(timeline));
    } else facts.push(row.capacityStatus === 'unconfigured' ? 'working hours not configured' : 'capacity unavailable');
    day.appendChild(node('p', 'calendar-day-facts', facts.join(' · ')));
    const allDay = items.filter((item) => item.allDay);
    if (allDay.length) {
      const strip = node('div', 'all-day-strip');
      const same = (a, b) => String(a).toLowerCase().replace(/[^a-z]/g, '') === String(b).toLowerCase().replace(/[^a-z]/g, '');
      for (const item of allDay) {
        const kind = item.kind && item.kind !== 'all-day' && !same(item.kind, item.title) ? ` · ${item.kind}` : '';
        strip.appendChild(badge(`${item.title}${kind}${item.busy === false ? ' · free' : ' · blocks the day'}`, item.busy === false ? 'neutral' : 'amber'));
      }
      day.appendChild(strip);
    }
    const layout = node('div', 'calendar-day-layout');
    const grid = renderTimeline(timeline, items, { timeZone: calendar.timeZone, showNow: row.isToday });
    const hasText = items.length || timeline.focusIntervals?.length;
    append(layout,
      grid || emptyState('Nothing timed on this day', configured ? 'No working hours or timed events fall on this day.' : 'Configure working hours to see focus blocks on the timeline.'),
      hasText ? agendaList(items, `Agenda for ${row.date}`, { timeline, timeZone: calendar.timeZone }) : emptyState('No events', 'Nothing is scheduled on this day.'));
    day.appendChild(layout);
    if (row.isToday) append(day, fitPanel(calendar.today.fit, calendar.timeZone));
    if (focusKey) {
      const visit = (element) => (element.dataset?.focusKey === focusKey ? element : (element.children ? [...element.children].map(visit).find(Boolean) : null));
      visit(day)?.focus();
    }
    if (total > shown) day.appendChild(node('p', 'group-bound', `${shown} shown of ${total} events.`));
    if (timeline.bounded) day.appendChild(node('p', 'group-bound', 'Some intervals on this day exceed the display bound.'));
  }

  function applyView() {
    const calendar = state.view === 'calendar';
    byId('main').classList[calendar ? 'add' : 'remove']('is-calendar-view');
    // After a fatal startup there is no snapshot to show, so the switch cannot reveal an empty view.
    byId('calendar-view').hidden = !calendar || state.fatal;
    for (const [id, active] of [['view-work', !calendar], ['view-calendar', calendar]]) {
      if (active) byId(id).setAttribute('aria-current', 'page');
      else byId(id).removeAttribute?.('aria-current');
    }
  }

  function setView(view) {
    state.view = view === 'calendar' ? 'calendar' : 'work';
    try {
      const params = new URLSearchParams(window.location.search);
      if (state.view === 'calendar') params.set('view', 'calendar'); else params.delete('view');
      const search = params.toString();
      history.replaceState(null, '', `${location.pathname}${search ? `?${search}` : ''}`);
    } catch { /* The view still switches for this page. */ }
    applyView();
  }

  function completenessDrawer(trigger) {
    if (!hasValidDashboard()) return;
    const content = node('div');
    const summary = node('section', 'drawer-section');
    append(summary, node('h3', '', 'Bounded global scope'), node('p', '', 'DALE uses recent machine activity, parked handoffs, configured task sources, and account-wide GitHub evidence. It never crawls the filesystem.'));
    content.appendChild(summary);
    const sources = node('section', 'drawer-section');
    sources.appendChild(node('h3', '', 'Sources'));
    for (const source of state.dashboard.completeness) {
      const row = node('div', `source-row ${source.status}`);
      const copy = node('div');
      append(copy, node('strong', '', `${source.source} · ${source.status}`), node('small', '', source.message));
      append(row, node('i'), copy);
      sources.appendChild(row);
    }
    content.appendChild(sources);
    content.appendChild(section('Limitations', state.dashboard.limitations.map((limitation) => limitation.message)));
    openDrawer('Source completeness', state.dashboard.partial ? 'Partial evidence' : 'Complete evidence', content, trigger);
  }

  function renderDashboard(dashboard) {
    state.rendering = dashboard;
    byId('workspace-summary').textContent = `${dashboard.counts.workstreams} workstream${dashboard.counts.workstreams === 1 ? '' : 's'} across ${dashboard.counts.repositories} known repositor${dashboard.counts.repositories === 1 ? 'y' : 'ies'} · generation ${dashboard.generation}`;
    const status = dashboard.completeness.some((item) => item.status === 'unavailable')
      ? dashboard.counts.workstreams ? 'partial' : 'unavailable'
      : dashboard.partial ? 'partial' : 'complete';
    const statusButton = byId('completeness-button');
    statusButton.className = `status-button status-${status}`;
    byId('completeness-label').textContent = status[0].toUpperCase() + status.slice(1);
    renderRepoFilters(dashboard);
    renderFacetFilters(dashboard);
    renderWorkGroups(dashboard);
    renderWeek(dashboard.calendar);
    renderToday(dashboard.calendar);
    renderCalendarView(dashboard.calendar);
  }

  function discardDashboardAfterSettings() {
    if (state.drawerKind !== 'settings') {
      const open = !byId('drawer').hidden;
      if (open) closeDrawer();
      clear(byId('drawer-content'));
      state.lastFocused = null;
      if (open) byId('workspace-title').focus();
    }
    state.filters = { query: '', repos: new Set(), facets: {} };
    byId('filter-search').value = '';
    byId('filter-summary').textContent = '';
    byId('filter-clear').hidden = true;
    state.repoChips.clear();
    saveFilters();
    ++state.requestSequence;
    clearCollectionProgress();
    state.dashboard = null;
    state.snapshotId = null;
    state.expiresAt = null;
    state.hasRendered = false;
    state.lastLoadFailed = false;
    resetInitialLoading();
    for (const id of ['repo-filters', 'calendar-week-grid', 'calendar-day']) clear(byId(id));
    for (const { id } of EXCLUSION_FIELDS) { clear(byId(`filter-${id}`)); byId(`filter-${id}`).value = ''; }
    updateDependentControls();
  }

  async function settingsDrawer(trigger) {
    if (state.settingsSaving || !state.token) return;
    const content = node('div');
    const status = node('p', 'settings-status', 'Loading exclusion settings…');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    content.appendChild(status);
    openDrawer('Settings', 'Exclusions across DALE', content, trigger, 'settings');
    const ui = { content, status, draftSequence: 0 };
    state.settingsUi = ui;
    const current = () => state.settingsUi === ui && state.drawerKind === 'settings';
    try {
      const settings = await api('/api/settings/exclusions');
      if (!current()) return;
      ui.revision = settings.revision;
      status.textContent = '';
      append(content,
        node('p', 'settings-intro', 'Saved exclusions apply across DALE: tasks, tracking, reports, and this cockpit. Enter one item per line; remove a line to include it again.'),
        node('p', 'settings-note', 'Repository configuration can add exclusions. Relative folders start beside this configuration file; ~ uses your home directory.'),
        node('p', 'settings-path', settings.path));
      const editors = {};
      for (const field of EXCLUSION_FIELDS) {
        const row = node('div', 'form-row exclusion-field');
        const label = node('label', '', field.label);
        label.htmlFor = `settings-${field.id}`;
        const editor = node('textarea');
        editor.id = label.htmlFor;
        editor.rows = 3;
        editor.maxLength = 60_000;
        editor.spellcheck = false;
        editor.placeholder = field.example;
        editor.value = (settings.exclusions[field.key] || []).join('\n');
        editor.addEventListener('input', () => {
          ui.draftSequence++;
          status.textContent = 'Unsaved changes. Choose Save exclusions to apply them.';
        });
        const nameOnlyList = field.key === 'clickupLists' && state.filters.facets.clickupLists
          && !selectedExclusions().clickupLists;
        const hint = node('p', 'settings-hint', nameOnlyList ? 'The selected list filter has a name only. Enter its ClickUp list ID to exclude it.' : field.hint);
        hint.id = `${editor.id}-hint`;
        editor.setAttribute('aria-describedby', hint.id);
        editors[field.key] = editor;
        append(row, label, editor, hint);
        content.appendChild(row);
      }
      const actions = node('div', 'drawer-actions settings-actions');
      const add = node('button', 'copy-button', 'Add selected filters');
      add.type = 'button';
      add.dataset.testid = 'settings-add-filters';
      add.disabled = !Object.keys(selectedExclusions()).length;
      add.title = 'Add filters with known IDs or paths to the draft. Name-only list filters need a list ID.';
      add.addEventListener('click', () => {
        ui.draftSequence++;
        const selected = selectedExclusions();
        for (const { key } of EXCLUSION_FIELDS) {
          const value = selected[key];
          if (value) editors[key].value = [...new Set([...editors[key].value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean), value])].join('\n');
        }
        status.textContent = 'Selected filters added. Review the rules, then save to apply them across DALE.';
      });
      const save = node('button', 'primary-button', 'Save exclusions');
      save.type = 'button';
      save.dataset.testid = 'settings-save';
      save.addEventListener('click', async () => {
        if (state.settingsSaving) return;
        const exclusions = Object.fromEntries(EXCLUSION_FIELDS.map(({ key }) => [key, editors[key].value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)]));
        const draftSequence = ui.draftSequence;
        const saveSequence = ++state.settingsSaveSequence;
        const restoreFocus = document.activeElement === save;
        const finishSave = () => {
          if (saveSequence !== state.settingsSaveSequence) return;
          state.settingsSaving = false;
          byId('settings-button').disabled = false;
          save.disabled = false;
          save.textContent = 'Save exclusions';
          if (current() && restoreFocus && (!document.activeElement || document.activeElement === document.body)) save.focus();
          add.disabled = !Object.keys(selectedExclusions()).length;
          Object.values(editors).forEach((editor) => { editor.disabled = false; });
        };
        state.settingsSaving = true;
        save.textContent = 'Saving…';
        byId('settings-button').disabled = true;
        save.disabled = true;
        add.disabled = true;
        Object.values(editors).forEach((editor) => { editor.disabled = true; });
        status.textContent = 'Saving exclusions…';
        let saved = false;
        try {
          const result = await api('/api/settings/exclusions', { method: 'POST', body: JSON.stringify({ revision: ui.revision, exclusions }) });
          saved = true;
          ui.revision = result.revision;
          for (const { key } of EXCLUSION_FIELDS) editors[key].value = result.exclusions[key].join('\n');
          discardDashboardAfterSettings();
          if (current()) status.textContent = 'Exclusions saved. Refreshing the cockpit…';
          // Provider refresh can take minutes; configuration is already saved.
          // Keep the editor available while collection runs in the background.
          finishSave();
          const refreshed = await loadDashboard({ force: true });
          if (current() && saveSequence === state.settingsSaveSequence && draftSequence === ui.draftSequence) status.textContent = refreshed.ok ? 'Exclusions saved and the cockpit refreshed.' : 'Exclusions saved. The cockpit could not refresh; use Refresh to try again.';
          if (saveSequence === state.settingsSaveSequence && draftSequence === ui.draftSequence) showToast(refreshed.ok ? 'Exclusions saved.' : 'Exclusions saved. Refresh unavailable.');
        } catch (error) {
          if (current() && saveSequence === state.settingsSaveSequence) {
            status.textContent = saved ? `Exclusions were saved. ${error.message}` : `Could not save exclusions: ${error.message}`;
            if (!saved && error.code === 'CONFIG_CHANGED' && ![...actions.children].some((child) => child.dataset?.testid === 'settings-reload')) {
              const reload = node('button', 'copy-button', 'Reload settings');
              reload.type = 'button';
              reload.dataset.testid = 'settings-reload';
              reload.addEventListener('click', () => settingsDrawer(byId('settings-button')));
              actions.appendChild(reload);
            }
          }
        } finally {
          finishSave();
        }
      });
      append(actions, add, save);
      content.appendChild(actions);
      content.appendChild(node('p', 'settings-note', 'Saving replaces only the four exclusion lists in the machine-wide configuration. Other settings are preserved.'));
    } catch (error) {
      if (!current()) return;
      status.textContent = `Could not load exclusion settings: ${error.message}`;
      const retry = node('button', 'copy-button', 'Retry loading settings');
      retry.type = 'button';
      retry.addEventListener('click', () => settingsDrawer(trigger));
      content.appendChild(retry);
    }
  }

  function dailyDrawer(trigger) {
    if (!hasValidDashboard()) return;
    const content = node('div');
    const form = node('section', 'drawer-section');
    append(form, node('p', '', 'This uses the exact cockpit snapshot already on screen. Add only plans you want included; nothing is posted or executed.'));
    const scopeNote = node('p', 'daily-filter-note', dailyScopeNote());
    form.appendChild(scopeNote);
    const planRow = node('div', 'form-row');
    const planLabel = node('label', '', 'Explicit plans · one per line');
    planLabel.htmlFor = 'daily-plans';
    const textarea = node('textarea');
    textarea.id = 'daily-plans';
    textarea.placeholder = 'Finish retry path\nReview API migration';
    append(planRow, planLabel, textarea);
    const formatRow = node('div', 'form-row');
    const formatLabel = node('label', '', 'Copy format');
    formatLabel.htmlFor = 'daily-format';
    const select = node('select');
    select.id = 'daily-format';
    for (const value of ['slack', 'markdown', 'plain']) {
      const option = node('option', '', value[0].toUpperCase() + value.slice(1));
      option.value = value;
      select.appendChild(option);
    }
    append(formatRow, formatLabel, select);
    const actions = node('div', 'drawer-actions');
    const build = node('button', 'primary-button', 'Build daily');
    build.type = 'button';
    build.dataset.testid = 'build-daily';
    actions.appendChild(build);
    append(form, planRow, formatRow, actions);
    const result = node('section', 'drawer-section');
    append(result, node('h3', '', 'Prepared update'), node('p', '', 'Build the update to inspect it before copying.'));
    const dailyUi = { result, build, scopeNote, scopeKey: dailyScopeKey(), requestSequence: 0, snapshotId: state.snapshotId, building: false, showingRecovery: false };
    build.addEventListener('click', async () => {
      if (!hasValidDashboard()) return;
      const requestedSnapshotId = state.snapshotId;
      const requestSequence = ++dailyUi.requestSequence;
      const workstreamIds = filtersActive() ? WORK_GROUPS.flatMap(({ key }) => state.dashboard.groups[key].items.filter(matchesFilters).map((item) => item.id)) : undefined;
      dailyUi.building = true;
      build.disabled = true;
      build.textContent = 'Building…';
      const plans = textarea.value.split('\n').map((text) => text.trim()).filter(Boolean).map((text) => ({ text }));
      try {
        const output = await api(`/api/standup/render?snapshot=${encodeURIComponent(requestedSnapshotId)}`, {
          method: 'POST', body: JSON.stringify({ format: select.value, plans, ...(workstreamIds !== undefined ? { workstreamIds } : {}) }),
        });
        if (state.dailyUi !== dailyUi || requestSequence !== dailyUi.requestSequence || requestedSnapshotId !== state.snapshotId) return;
        dailyUi.showingRecovery = false;
        clear(result);
        result.appendChild(node('h3', '', 'Prepared update'));
        result.appendChild(node('pre', 'daily-output', output.rendered));
        const resultActions = node('div', 'drawer-actions');
        resultActions.appendChild(copyButton(output.rendered, 'Copy daily'));
        result.appendChild(resultActions);
        if (output.document.partial) result.appendChild(node('p', '', 'Partial sources are disclosed in this prepared output. Review them before sharing.'));
      } catch (error) {
        if (state.dailyUi !== dailyUi || requestSequence !== dailyUi.requestSequence || requestedSnapshotId !== state.snapshotId) return;
        if (error.code === 'SNAPSHOT_EXPIRED') {
          state.expiresAt = Date.now();
          refreshAge();
          renderDailyRecovery(error);
        }
        else {
          clear(result);
          result.appendChild(emptyState('Daily preparation unavailable', error.message, true));
        }
      } finally {
        if (requestSequence === dailyUi.requestSequence) {
          dailyUi.building = false;
          build.disabled = !hasValidDashboard();
          build.textContent = 'Build daily';
        }
      }
    });
    append(content, form, result);
    openDrawer('Prepare daily', `Global generation ${state.dashboard.generation}`, content, trigger, 'daily');
    state.dailyUi = dailyUi;
  }

  function resetInitialLoading() {
    for (const name of ['due', 'progress', 'next', 'unassigned', 'week', 'today']) {
      const container = byId(`${name}-list`);
      clear(container);
      container.setAttribute('aria-busy', 'true');
      container.appendChild(node('div', 'skeleton-card'));
      byId(`${name}-count`).textContent = '…';
    }
    byId('workspace-summary').textContent = 'Joining bounded work and calendar evidence.';
    byId('completeness-button').className = 'status-button status-loading';
    byId('completeness-label').textContent = 'Loading';
  }

  function setDashboardBusy(value) {
    for (const name of ['due', 'progress', 'next', 'unassigned', 'week', 'today']) {
      byId(`${name}-list`).setAttribute('aria-busy', String(value));
    }
    byId('calendar-day').setAttribute('aria-busy', String(value));
  }

  function hasValidDashboard() {
    return Boolean(
      state.dashboard
      && typeof state.snapshotId === 'string'
      && state.snapshotId
      && Number.isFinite(state.expiresAt)
      && state.expiresAt > Date.now()
    );
  }

  function updateDependentControls() {
    const disabled = !hasValidDashboard();
    byId('prepare-daily').disabled = disabled;
    byId('completeness-button').disabled = disabled;
    if (state.dailyUi && !state.dailyUi.building) {
      state.dailyUi.build.disabled = disabled;
      if (disabled && state.drawerKind === 'daily' && !state.dailyUi.showingRecovery) {
        renderDailyRecovery(new Error('This cockpit snapshot has expired. Refresh the cockpit to build your daily update without losing your typed plans.'));
      }
    }
  }

  function refreshAge() {
    const refresh = byId('refresh-button');
    refresh.classList.remove('is-expired');
    if (!state.dashboard) {
      byId('refresh-age').textContent = state.loading
        ? 'Loading known work…'
        : state.lastLoadFailed ? 'Collection unavailable' : 'Evidence unavailable';
      updateDependentControls();
      return;
    }
    const evidenceAge = relativeTime(state.dashboard.generatedAt);
    const recency = evidenceAge === 'Recency unavailable' ? 'Evidence time unavailable' : `Evidence updated ${evidenceAge}`;
    if (!hasValidDashboard()) {
      byId('refresh-age').textContent = `Snapshot expired · ${recency}`;
      refresh.classList.add('is-expired');
    } else if (state.lastLoadFailed) {
      byId('refresh-age').textContent = `Refresh failed · ${recency}`;
    } else if (state.loading) {
      byId('refresh-age').textContent = `Refreshing · ${recency}`;
    } else {
      byId('refresh-age').textContent = recency;
    }
    updateDependentControls();
  }

  function moveFocusBeforeRemoval(container, fallback) {
    if (container?.contains?.(document.activeElement) && fallback?.focus && !fallback.disabled) fallback.focus();
  }

  function clearDrawerError() {
    const status = byId('drawer-status');
    status.textContent = '';
    status.hidden = true;
  }

  function clearCollectionError() {
    const status = byId('collection-status');
    // Snapshot controls can expire or become disabled while the retry runs.
    const fallback = byId('drawer').hidden ? byId('workspace-title') : byId('drawer-close');
    moveFocusBeforeRemoval(status, fallback);
    clear(status);
    status.hidden = true;
  }

  function clearCollectionProgress(requestSequence = null) {
    const progress = state.collectionProgress;
    if (requestSequence !== null && progress.requestSequence !== requestSequence) return;
    if (progress.timer !== null) window.clearTimeout(progress.timer);
    state.collectionProgress = { requestSequence: null, timer: null };
    const status = byId('collection-progress');
    status.textContent = '';
    status.hidden = true;
  }

  function scheduleCollectionProgress(requestSequence) {
    const progress = { requestSequence, timer: null };
    state.collectionProgress = progress;
    progress.timer = window.setTimeout(() => {
      if (state.collectionProgress !== progress || requestSequence !== state.requestSequence || !state.loading) return;
      progress.timer = null;
      const status = byId('collection-progress');
      status.textContent = 'Still collecting evidence… Bounded provider calls can take a few minutes.';
      status.hidden = false;
    }, COLLECTION_PROGRESS_DELAY_MS);
  }

  function showCollectionError(error) {
    const status = byId('collection-status');
    const refocus = status.contains?.(document.activeElement);
    clear(status);
    const copy = node('div');
    append(copy,
      node('strong', '', 'Refresh could not complete'),
      node('p', '', `${error.message} The previously collected cockpit remains available.`),
    );
    const retry = node('button', 'retry-button', 'Retry refresh');
    retry.type = 'button';
    retry.dataset.testid = 'retry-collection';
    retry.addEventListener('click', () => loadDashboard({ force: true }));
    append(status, copy, retry);
    status.hidden = false;
    if (refocus) retry.focus();
  }

  function resetDailyResult(message = 'The cockpit refreshed. Build again to use the newly displayed snapshot.') {
    if (!state.dailyUi) return;
    state.dailyUi.requestSequence++;
    state.dailyUi.building = false;
    state.dailyUi.showingRecovery = false;
    state.dailyUi.build.disabled = !hasValidDashboard();
    state.dailyUi.build.textContent = 'Build daily';
    state.dailyUi.scopeKey = dailyScopeKey();
    state.dailyUi.scopeNote.textContent = dailyScopeNote();
    moveFocusBeforeRemoval(
      state.dailyUi.result,
      state.dailyUi.build.disabled ? byId('drawer-close') : state.dailyUi.build,
    );
    clear(state.dailyUi.result);
    append(state.dailyUi.result,
      node('h3', '', 'Prepared update'),
      node('p', '', message),
    );
    state.dailyUi.snapshotId = state.snapshotId;
  }

  function renderDailyRecovery(error, focusRecovery = false) {
    if (!state.dailyUi) return;
    const { result, build } = state.dailyUi;
    state.dailyUi.showingRecovery = true;
    moveFocusBeforeRemoval(result, build.disabled ? byId('drawer-close') : build);
    clear(result);
    append(result, node('h3', '', 'Snapshot refresh required'), node('p', '', error.message));
    const recovery = node('button', 'primary-button', 'Refresh the cockpit');
    recovery.type = 'button';
    recovery.dataset.testid = 'refresh-snapshot';
    recovery.addEventListener('click', async () => {
      recovery.disabled = true;
      recovery.textContent = 'Refreshing…';
      const outcome = await loadDashboard({ force: true });
      if (outcome.ok && state.drawerKind === 'daily') {
        (state.dailyUi?.build.disabled ? byId('drawer-close') : state.dailyUi?.build)?.focus?.();
      } else if (outcome.error && state.drawerKind === 'daily') renderDailyRecovery(outcome.error, true);
    });
    const actions = node('div', 'drawer-actions');
    actions.appendChild(recovery);
    result.appendChild(actions);
    if (focusRecovery) recovery.focus();
  }

  function validTimeline(timeline) {
    const intervals = (list) => Array.isArray(list) && list.every((item) => Number.isFinite(item?.startMs) && Number.isFinite(item?.endMs));
    return Boolean(timeline) && ['workingIntervals', 'breakIntervals', 'focusIntervals', 'busyIntervals'].every((name) => intervals(timeline[name]));
  }

  function validateDashboardResponse(dashboard) {
    const validGroup = (group) => group && Number.isInteger(group.total) && Number.isInteger(group.shown)
      && Array.isArray(group.items) && group.items.every((item) => item && typeof item.id === 'string'
        && typeof item.title === 'string' && item.state && typeof item.state.label === 'string'
        && item.summary && item.detail && Array.isArray(item.detail.tasks)
        && Array.isArray(item.detail.pullRequests) && Array.isArray(item.detail.local));
    const calendar = dashboard?.calendar;
    const validCalendar = calendar && calendar.collection
      && ['complete', 'partial', 'unavailable'].includes(calendar.collection.status)
      && calendar.week && ['complete', 'partial', 'unavailable'].includes(calendar.week.status)
      && typeof calendar.week.message === 'string' && Array.isArray(calendar.week.rows)
      && calendar.week.rows.every((row) => typeof row.date === 'string' && typeof row.weekday === 'string'
        && typeof row.isToday === 'boolean' && Number.isInteger(row.eventCount))
      && calendar.today && ['complete', 'partial', 'unavailable'].includes(calendar.today.status)
      && typeof calendar.today.message === 'string' && Number.isInteger(calendar.today.eventCount)
      && calendar.today.agenda && Number.isInteger(calendar.today.agenda.total)
      && Number.isInteger(calendar.today.agenda.shown) && Array.isArray(calendar.today.agenda.items)
      && calendar.today.capacity && ['available', 'unconfigured', 'unavailable'].includes(calendar.today.capacity.status)
      && validTimeline(calendar.today.timeline)
      && calendar.week.rows.every((row) => validTimeline(row.timeline) && Array.isArray(row.agenda?.items));
    if (!dashboard || dashboard.scope !== 'global-known-work'
      || dashboard.schemaVersion !== 4
      || typeof dashboard.snapshotId !== 'string' || !dashboard.snapshotId
      || !Number.isFinite(dashboard.expiresAt)
      || !dashboard.counts || !Number.isInteger(dashboard.counts.workstreams)
      || !dashboard.groups || !['due', 'inProgress', 'next', 'unassigned'].every((name) => validGroup(dashboard.groups[name]))
      || !Array.isArray(dashboard.completeness) || !Array.isArray(dashboard.limitations)
      || !validCalendar) {
      const error = new Error('The server returned an invalid cockpit snapshot.');
      error.code = 'INVALID_DASHBOARD_SHAPE';
      throw error;
    }
  }

  async function loadDashboard({ force = false } = {}) {
    const requestSequence = ++state.requestSequence;
    const previous = state.hasRendered ? {
      dashboard: state.dashboard,
      snapshotId: state.snapshotId,
      expiresAt: state.expiresAt,
    } : null;
    clearCollectionProgress();
    clearCollectionError();
    clearDrawerError();
    byId('fatal-state').textContent = '';
    byId('fatal-state').hidden = true;
    byId('dashboard').hidden = false;
    if (!state.hasRendered) resetInitialLoading();
    else setDashboardBusy(true);
    state.loading = true;
    state.lastLoadFailed = false;
    refreshAge();
    scheduleCollectionProgress(requestSequence);
    const refresh = byId('refresh-button');
    refresh.disabled = true;
    refresh.classList.add('is-spinning');
    try {
      const dashboard = await api(force ? '/api/dashboard?force=1' : '/api/dashboard');
      if (requestSequence !== state.requestSequence) {
        clearCollectionProgress(requestSequence);
        return { ok: false, stale: true };
      }
      clearCollectionProgress(requestSequence);
      validateDashboardResponse(dashboard);
      renderDashboard(dashboard);
      const priorSnapshotId = state.snapshotId;
      state.dashboard = dashboard;
      state.snapshotId = dashboard.snapshotId;
      state.expiresAt = dashboard.expiresAt;
      state.hasRendered = true;
      state.loading = false;
      state.lastLoadFailed = false;
      updateDependentControls();
      if (state.drawerKind === 'daily') {
        byId('drawer-eyebrow').textContent = `Global generation ${dashboard.generation}`;
        if (priorSnapshotId !== dashboard.snapshotId) resetDailyResult();
      }
      clearCollectionError();
      byId('fatal-state').hidden = true;
      byId('dashboard').hidden = false;
      state.fatal = false;
      applyView();
      refreshAge();
      return { ok: true, dashboard };
    } catch (error) {
      if (requestSequence !== state.requestSequence) {
        clearCollectionProgress(requestSequence);
        return { ok: false, stale: true, error };
      }
      clearCollectionProgress(requestSequence);
      state.loading = false;
      state.lastLoadFailed = true;
      if (previous) {
        state.dashboard = previous.dashboard;
        state.snapshotId = previous.snapshotId;
        state.expiresAt = previous.expiresAt;
        try { renderDashboard(previous.dashboard); } catch { /* The previously complete DOM remains the safest fallback. */ }
        byId('dashboard').hidden = false;
        byId('fatal-state').hidden = true;
        showCollectionError(error);
      } else {
        state.dashboard = null;
        state.snapshotId = null;
        state.expiresAt = null;
        byId('dashboard').hidden = true;
        state.fatal = true;
        byId('calendar-view').hidden = true;
        const fatal = byId('fatal-state');
        fatal.hidden = false;
        fatal.textContent = `DALE could not build this cockpit snapshot: ${error.message}`;
        byId('completeness-button').className = 'status-button status-unavailable';
        byId('completeness-label').textContent = 'Unavailable';
      }
      if (!byId('drawer').hidden) {
        const status = byId('drawer-status');
        status.textContent = `Refresh could not complete: ${error.message}`;
        status.hidden = false;
      }
      refreshAge();
      return { ok: false, error };
    } finally {
      clearCollectionProgress(requestSequence);
      if (requestSequence === state.requestSequence) {
        state.loading = false;
        setDashboardBusy(false);
        refresh.disabled = false;
        refresh.classList.remove('is-spinning');
        refreshAge();
      }
    }
  }

  byId('drawer-close').addEventListener('click', closeDrawer);
  byId('drawer-backdrop').addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (event) => {
    if (byId('drawer').hidden) {
      const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName);
      if (event.key === '/' && !typing && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        // The search lives in the Work view.
        if (state.view === 'calendar') setView('work');
        byId('filter-search').focus();
      }
      return;
    }
    if (event.key === 'Escape') { event.preventDefault(); closeDrawer(); return; }
    if (event.key !== 'Tab') return;
    const drawer = byId('drawer');
    const isVisible = (element) => {
      for (let current = element; current; current = current.parentNode) if (current.hidden) return false;
      return true;
    };
    const focusable = [...drawer.querySelectorAll('button:not([disabled]), a[href], textarea, select, input, summary, [tabindex]:not([tabindex="-1"])')]
      .filter((element) => !element.disabled && isVisible(element));
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (!focusable.includes(active)) { event.preventDefault(); (event.shiftKey ? last : first).focus(); }
    else if (event.shiftKey && active === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && active === last) { event.preventDefault(); first.focus(); }
  });
  byId('completeness-button').addEventListener('click', (event) => completenessDrawer(event.currentTarget));
  byId('prepare-daily').addEventListener('click', (event) => dailyDrawer(event.currentTarget));
  byId('refresh-button').addEventListener('click', () => loadDashboard({ force: true }));
  byId('filter-search').addEventListener('input', () => {
    state.filters.query = byId('filter-search').value.slice(0, 200);
    saveFilters();
    applyFilters();
  });
  byId('filter-clear').addEventListener('click', clearFilters);
  for (const { key, id } of EXCLUSION_FIELDS) byId(`filter-${id}`).addEventListener('change', () => {
    state.filters.facets[key] = byId(`filter-${id}`).value;
    saveFilters();
    applyFilters();
  });
  byId('settings-button').addEventListener('click', (event) => settingsDrawer(event.currentTarget));
  byId('configure-exclusions').addEventListener('click', (event) => settingsDrawer(event.currentTarget));
  byId('density-toggle').addEventListener('click', () => {
    state.layout.compact = !state.layout.compact;
    saveLayout();
    applyLayout();
  });
  for (const name of Object.keys(SECTIONS)) {
    byId(`${name}-collapse`).addEventListener('click', () => {
      if (state.layout.collapsed.has(name)) state.layout.collapsed.delete(name);
      else state.layout.collapsed.add(name);
      saveLayout();
      applyLayout();
    });
  }
  window.setInterval(refreshAge, 30_000);
  // Time-derived calendar text (now-line, next meeting, focus left) re-renders each minute.
  window.setInterval(() => {
    // An open drawer keeps its trigger; re-rendering would detach the control focus returns to.
    if (!state.dashboard?.calendar || !byId('drawer').hidden) return;
    renderToday(state.dashboard.calendar);
    renderCalendarView(state.dashboard.calendar);
  }, 60_000);

  byId('view-work').addEventListener('click', () => setView('work'));
  byId('view-calendar').addEventListener('click', () => setView('calendar'));
  try { state.view = new URLSearchParams(window.location.search).get('view') === 'calendar' ? 'calendar' : 'work'; } catch { state.view = 'work'; }
  applyView();

  loadPreferences();
  applyLayout();
  applyFilters();

  state.token = bootstrapToken();
  if (!state.token) {
    state.lastLoadFailed = true;
    byId('dashboard').hidden = true;
    state.fatal = true;
    byId('calendar-view').hidden = true;
    const fatal = byId('fatal-state');
    fatal.hidden = false;
    fatal.textContent = 'This DALE link is missing its local access token. Launch `dale ui` again and open the complete printed URL.';
    refreshAge();
  } else loadDashboard();
})();
