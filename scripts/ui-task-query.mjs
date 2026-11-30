#!/usr/bin/env node

import { createAdapter as clickupAdapter } from './task-store/clickup.mjs';
import { createAdapter as githubAdapter } from './task-store/github.mjs';
import { createAdapter as markdownAdapter } from './task-store/markdown.mjs';
import { isCliEntry } from './cli-entry.mjs';
import { isRecord } from './records.js';

const factories = { clickup: clickupAdapter, github: githubAdapter, markdown: markdownAdapter };

export function listConfiguredTasks({ provider, root, config }) {
  if (!Object.hasOwn(factories, provider)) throw Object.assign(new Error('Configured tracker provider is unsupported'), { code: 'UNSUPPORTED_PROVIDER' });
  if (typeof root !== 'string' || !root) throw Object.assign(new Error('Configured tracker collection requires an execution directory'), { code: 'ROOT_REQUIRED' });
  if (!isRecord(config)) throw Object.assign(new Error('Configured tracker collection requires a configuration object'), { code: 'INVALID_CONFIG' });
  const listed = factories[provider]({ root, config }).list();
  if (!isRecord(listed) || !Array.isArray(listed.tasks)) throw Object.assign(new Error('Task provider returned an unexpected list shape'), { code: 'INVALID_SHAPE' });
  return listed;
}

async function readInput() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  if (!isRecord(value)) throw Object.assign(new Error('Task query input must be an object'), { code: 'INVALID_INPUT' });
  return value;
}

export const TASK_QUERY_RESULT_CAP = 1_000;
export const BOUNDED_QUERY_TRANSFER_CAP = TASK_QUERY_RESULT_CAP + 1;
export const TASK_QUERY_BYTE_BUDGET = 20 * 1024 * 1024;

export function transferTask(task) {
  if (!isRecord(task)) return task;
  const { description: _ignored, ...rest } = task;
  return rest;
}

export function boundedTransferPayload(tasks, doneTasks, {
  itemCap = BOUNDED_QUERY_TRANSFER_CAP,
  byteBudget = TASK_QUERY_BYTE_BUDGET,
} = {}) {
  let truncated = false;
  const safeTasks = [];
  const safeDoneTasks = [];
  let currentBytes = 120;

  for (const raw of tasks.slice(0, itemCap)) {
    const item = transferTask(raw);
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 1;
    if (currentBytes + itemBytes > byteBudget) {
      truncated = true;
      break;
    }
    safeTasks.push(item);
    currentBytes += itemBytes;
  }

  for (const raw of doneTasks.slice(0, itemCap)) {
    const item = transferTask(raw);
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 1;
    if (currentBytes + itemBytes > byteBudget) {
      truncated = true;
      break;
    }
    safeDoneTasks.push(item);
    currentBytes += itemBytes;
  }

  return {
    tasks: safeTasks,
    doneTasks: safeDoneTasks,
    truncated,
  };
}

export async function main() {
  try {
    const listed = listConfiguredTasks(await readInput());
    const tasks = Array.isArray(listed.tasks) ? listed.tasks : [];
    const doneTasks = Array.isArray(listed.doneTasks) ? listed.doneTasks : [];
    const countTruncated = listed.truncated === true
      || tasks.length > TASK_QUERY_RESULT_CAP
      || doneTasks.length > TASK_QUERY_RESULT_CAP;
    const bounded = boundedTransferPayload(tasks, doneTasks);
    process.stdout.write(`${JSON.stringify({
      ok: true,
      data: bounded.tasks,
      doneTasks: bounded.doneTasks,
      truncated: countTruncated || bounded.truncated,
    })}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({
      ok: false,
      error: {
        code: typeof error?.code === 'string' ? error.code : 'COLLECTION_FAILED',
        message: String(error?.message || error).slice(0, 1_000),
      },
    })}\n`);
    process.exitCode = 1;
  }
}

if (isCliEntry(import.meta.url)) await main();
