'use strict';

// Verified list IDs/aliases let offline hooks and historical report readers
// apply list exclusions without making provider calls in a host hook.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isRecord } = require('./records.js');
const { atomicWriteJson } = require('./atomic-write.js');
const { withFileLock } = require('./directory-lock.js');
function storePath() {
  return path.join(process.env.DALE_GLOBAL_CONFIG ? path.dirname(path.resolve(process.env.DALE_GLOBAL_CONFIG)) : path.join(os.homedir(), '.dale'), 'clickup-task-lists.json');
}
function read() {
  try { const tasks = JSON.parse(fs.readFileSync(storePath(), 'utf8')).tasks; return isRecord(tasks) ? tasks : {}; } catch { return {}; }
}
function taskList(key) {
  const tasks = read();
  const id = String(key).toLowerCase();
  const membership = Object.hasOwn(tasks, id) ? tasks[id] : null;
  return isRecord(membership) && (typeof membership.list === 'string' || membership.list === null) && Array.isArray(membership.aliases) ? membership : null;
}
function rememberTaskLists(tasks) {
  const entries = tasks.flatMap((task) => {
    const list = task.list?.id || task.list_id || task.project;
    const aliases = [...new Set([task.id, task.task_id, task.custom_id, task.ref?.key].filter(Boolean).map((id) => String(id).toLowerCase()))];
    return aliases.map((id) => [id, { list: list ? String(list) : null, aliases }]);
  });
  if (!entries.length) return;
  const file = storePath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const result = withFileLock(`${file}.lock`, () => {
    const known = read();
    for (const [id, membership] of entries) {
      const previous = Object.hasOwn(known, id) ? known[id] : null;
      const mergedAliases = [...new Set([...(Array.isArray(previous?.aliases) ? previous.aliases : []), ...membership.aliases])];
      const list = membership.list || previous?.list || null;
      known[id] = { list, aliases: mergedAliases };
      for (const alias of mergedAliases) {
        if (alias === id) continue;
        const existing = Object.hasOwn(known, alias) ? known[alias] : null;
        const existingAliases = Array.isArray(existing?.aliases) ? existing.aliases : [];
        known[alias] = {
          list: membership.list || existing?.list || list,
          aliases: [...new Set([...existingAliases, ...mergedAliases])],
        };
      }
    }
    atomicWriteJson(file, { tasks: known }, 0o600);
  }, 250);
  if (!result.acquired) throw new Error('Could not save verified ClickUp list membership');
}
module.exports = { taskList, rememberTaskLists };
