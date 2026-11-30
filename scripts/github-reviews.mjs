import { repoRoot } from './project-config.js';
import { createExclusionFilter } from './exclusions.js';
// Read-only collection of pull-request reviews submitted by the authenticated
// GitHub viewer. GitHub's contribution connection supplies the exact review
// occurrence time and avoids broad PR search followed by per-PR hydration.

import { execFileSync } from 'node:child_process';
import { isRecord } from './records.js';
import { remoteTimeoutMs, transportErrorMetadata } from './remote-timeout.mjs';
import { oneLine } from './text.mjs';

const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const REVIEW_STATES = new Set(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED']);
const QUERY = `
query StandupPullRequestReviews($from: DateTime!, $to: DateTime!, $cursor: String) {
  viewer {
    login
    contributionsCollection(from: $from, to: $to) {
      pullRequestReviewContributions(
        first: ${PAGE_SIZE}
        after: $cursor
        orderBy: { direction: ASC }
      ) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes {
          isRestricted
          occurredAt
          repository { nameWithOwner }
          pullRequest { number title url }
          pullRequestReview { id state submittedAt }
        }
      }
    }
  }
}`;

function parsePage(raw) {
  let payload;
  try { payload = JSON.parse(String(raw || '')); } catch {
    throw Object.assign(new Error('gh returned invalid JSON for GitHub review contributions'), { code: 'INVALID_JSON' });
  }
  const viewer = payload?.data?.viewer;
  const connection = viewer?.contributionsCollection?.pullRequestReviewContributions;
  const viewerLogin = oneLine(viewer?.login);
  if (!isRecord(viewer) || !isRecord(connection) || !Array.isArray(connection.nodes)
    || !viewerLogin || !isRecord(connection.pageInfo) || typeof connection.pageInfo.hasNextPage !== 'boolean') {
    throw Object.assign(new Error('GitHub review contributions returned an unexpected shape'), { code: 'INVALID_SHAPE' });
  }
  return { viewer: viewerLogin, connection };
}

function normalizeContribution(node, startMs, beforeMs) {
  if (!isRecord(node)) return null;
  const occurredAtMs = Date.parse(node.occurredAt || '');
  if (!Number.isFinite(occurredAtMs)) return null;
  // GitHub's contribution interval may include its upper endpoint. Keep the
  // standup contract half-open so a midnight review never enters two reports.
  if (occurredAtMs < startMs || occurredAtMs >= beforeMs) return undefined;
  const repository = oneLine(node.repository?.nameWithOwner);
  const number = node.pullRequest?.number;
  const title = oneLine(node.pullRequest?.title);
  const url = oneLine(node.pullRequest?.url);
  const id = oneLine(node.pullRequestReview?.id);
  const state = oneLine(node.pullRequestReview?.state).toUpperCase();
  if (!repository || !/^[^#/\s]+\/[^#/\s]+$/.test(repository)
    || !Number.isInteger(number) || number < 1 || !title || !url || !id || !REVIEW_STATES.has(state)) return null;
  return {
    id,
    occurredAtMs,
    repository: repository.toLowerCase(),
    number,
    title,
    url,
    state,
    restricted: node.isRestricted === true,
  };
}

function graphqlArgs({ from, to, cursor }) {
  const args = ['api', 'graphql', '-f', `query=${QUERY}`, '-f', `from=${from}`, '-f', `to=${to}`];
  if (cursor) args.push('-f', `cursor=${cursor}`);
  return args;
}

export function collectGithubReviews({
  startMs,
  beforeMs,
  cwd = process.cwd(),
  run = execFileSync,
  timeoutMs = remoteTimeoutMs(),
  maxPages = MAX_PAGES,
} = {}) {
  if (!Number.isFinite(startMs) || !Number.isFinite(beforeMs) || beforeMs <= startMs) {
    throw new Error('GitHub review collection requires a valid half-open timestamp window');
  }
  const from = new Date(startMs).toISOString();
  const to = new Date(beforeMs).toISOString();
  const deadline = Date.now() + timeoutMs;
  const reviewsById = new Map();
  const limitations = [];
  let cursor = null;
  let viewer = null;
  let totalCount = null;
  let pageCount = 0;
  let hasNextPage = true;
  let invalidCount = 0;

  while (hasNextPage && pageCount < maxPages) {
    const remainingMs = Math.max(10, deadline - Date.now());
    if (deadline - Date.now() < 10) {
      limitations.push({
        scope: 'github-reviews', code: 'TRANSPORT_TIMEOUT',
        message: `gh timed out after ${timeoutMs}ms while paginating review contributions`,
      });
      break;
    }
    let page;
    try {
      const raw = run('gh', graphqlArgs({ from, to, cursor }), {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: remainingMs,
        killSignal: 'SIGTERM',
        maxBuffer: 25 * 1024 * 1024,
      });
      page = parsePage(raw);
    } catch (error) {
      if (pageCount === 0 && error?.code === 'ENOENT') {
        return {
          schemaVersion: 1, enabled: false, ok: true, partial: false,
          viewer: null, startMs, beforeMs, totalCount: 0, reviews: [], limitations: [],
        };
      }
      const normalized = transportErrorMetadata(error, 'gh', timeoutMs, 'GitHub review lookup failed');
      limitations.push({
        scope: 'github-reviews', code: normalized.code,
        message: `GitHub review evidence is incomplete: ${normalized.message}`,
      });
      break;
    }

    pageCount++;
    viewer = viewer || page.viewer;
    if (Number.isInteger(page.connection.totalCount) && page.connection.totalCount >= 0) {
      totalCount = page.connection.totalCount;
    }
    for (const node of page.connection.nodes) {
      const review = normalizeContribution(node, startMs, beforeMs);
      if (review === undefined) continue;
      if (!review) {
        invalidCount++;
        continue;
      }
      if (!reviewsById.has(review.id)) reviewsById.set(review.id, review);
    }
    hasNextPage = page.connection.pageInfo.hasNextPage;
    const nextCursor = oneLine(page.connection.pageInfo.endCursor);
    if (hasNextPage && !nextCursor) {
      limitations.push({
        scope: 'github-reviews', code: 'INVALID_SHAPE',
        message: 'GitHub review evidence is incomplete: pagination did not return an end cursor.',
      });
      break;
    }
    cursor = nextCursor || null;
  }

  if (hasNextPage && pageCount >= maxPages) {
    limitations.push({
      scope: 'github-reviews', code: 'RESULT_LIMIT',
      message: `GitHub review evidence is incomplete after ${maxPages * PAGE_SIZE} contributions.`,
    });
  }
  if (invalidCount > 0) {
    limitations.push({
      scope: 'github-reviews', code: 'INVALID_REVIEW_DATA',
      message: `${invalidCount} GitHub review contribution${invalidCount === 1 ? '' : 's'} had invalid or inaccessible data and ${invalidCount === 1 ? 'was' : 'were'} ignored.`,
    });
  }
  const exclusions = createExclusionFilter({ root: repoRoot(cwd) || cwd });
  const reviews = [...reviewsById.values()].filter((review) => !exclusions.record(review)).sort((a, b) => (
    a.occurredAtMs - b.occurredAtMs
      || a.repository.localeCompare(b.repository, 'en')
      || a.number - b.number
      || a.id.localeCompare(b.id, 'en')
  ));
  const partial = limitations.length > 0;
  return {
    schemaVersion: 1,
    enabled: true,
    ok: !partial,
    partial,
    viewer,
    startMs,
    beforeMs,
    totalCount: totalCount ?? reviews.length,
    reviews,
    limitations,
  };
}
