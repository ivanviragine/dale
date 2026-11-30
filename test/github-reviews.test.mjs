import test from 'node:test';
import assert from 'node:assert/strict';

import { collectGithubReviews } from '../scripts/github-reviews.mjs';

const START = Date.parse('2026-08-16T03:00:00Z');
const BEFORE = Date.parse('2026-08-18T03:00:00Z');

function contribution({
  id, occurredAt, repository = 'Acme/App', number = 17,
  title = 'Review this change', url = 'https://github.test/acme/app/pull/17', state = 'APPROVED',
} = {}) {
  return {
    isRestricted: false,
    occurredAt,
    repository: { nameWithOwner: repository },
    pullRequest: { number, title, url },
    pullRequestReview: { id, state, submittedAt: occurredAt },
  };
}

function page(nodes, { hasNextPage = false, endCursor = null, totalCount = nodes.length } = {}) {
  return JSON.stringify({
    data: {
      viewer: {
        login: 'reviewer',
        contributionsCollection: {
          pullRequestReviewContributions: {
            totalCount,
            pageInfo: { hasNextPage, endCursor },
            nodes,
          },
        },
      },
    },
  });
}

test('GitHub review collection paginates, deduplicates, and enforces the half-open window', () => {
  const calls = [];
  const responses = [
    page([
      contribution({ id: 'review-1', occurredAt: '2026-08-16T12:00:00Z' }),
      contribution({ id: 'boundary', occurredAt: '2026-08-18T03:00:00Z' }),
    ], { hasNextPage: true, endCursor: 'next-page', totalCount: 3 }),
    page([
      contribution({ id: 'review-1', occurredAt: '2026-08-16T12:00:00Z' }),
      contribution({
        id: 'review-2', occurredAt: '2026-08-17T15:00:00Z', number: 18,
        title: 'Another review', url: 'https://github.test/acme/app/pull/18', state: 'CHANGES_REQUESTED',
      }),
    ], { totalCount: 3 }),
  ];
  const result = collectGithubReviews({
    startMs: START,
    beforeMs: BEFORE,
    run(command, args, options) {
      calls.push({ command, args, options });
      return responses.shift();
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.partial, false);
  assert.equal(result.viewer, 'reviewer');
  assert.equal(result.totalCount, 3);
  assert.deepEqual(result.reviews.map(({ id, repository, number, state }) => ({ id, repository, number, state })), [
    { id: 'review-1', repository: 'acme/app', number: 17, state: 'APPROVED' },
    { id: 'review-2', repository: 'acme/app', number: 18, state: 'CHANGES_REQUESTED' },
  ]);
  assert.equal(calls.length, 2);
  assert.equal(calls.every((call) => call.command === 'gh'), true);
  assert.deepEqual(calls[0].args.slice(0, 2), ['api', 'graphql']);
  assert.equal(calls[0].args.some((arg) => arg === `from=${new Date(START).toISOString()}`), true);
  assert.equal(calls[0].args.some((arg) => arg === `to=${new Date(BEFORE).toISOString()}`), true);
  assert.equal(calls[0].args.some((arg) => arg.startsWith('cursor=')), false);
  assert.equal(calls[1].args.includes('cursor=next-page'), true);
  assert.equal(calls.every((call) => call.options.stdio[0] === 'ignore'), true);
});

test('GitHub review collection is unavailable rather than partial when gh is not installed', () => {
  const result = collectGithubReviews({
    startMs: START,
    beforeMs: BEFORE,
    run() {
      const error = new Error('spawn gh ENOENT');
      error.code = 'ENOENT';
      throw error;
    },
  });
  assert.deepEqual(result, {
    schemaVersion: 1,
    enabled: false,
    ok: true,
    partial: false,
    viewer: null,
    startMs: START,
    beforeMs: BEFORE,
    totalCount: 0,
    reviews: [],
    limitations: [],
  });
});

test('GitHub review collection keeps bounded partial evidence on invalid responses', () => {
  const result = collectGithubReviews({ startMs: START, beforeMs: BEFORE, run: () => '{"data":{}}' });
  assert.equal(result.enabled, true);
  assert.equal(result.ok, false);
  assert.equal(result.partial, true);
  assert.deepEqual(result.reviews, []);
  assert.equal(result.limitations[0].code, 'INVALID_SHAPE');
  assert.match(result.limitations[0].message, /unexpected shape/);
});
