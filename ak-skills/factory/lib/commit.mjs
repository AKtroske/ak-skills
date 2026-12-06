import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { appendLine, readJson, writeJsonAtomic, writeTextAtomic } from './fsx.mjs';
import { loadRun, saveRun, approvedHead } from './runs.mjs';
import { loadTasks, matchesTouches, dependsOn } from './tasks.mjs';
import { changedFiles, commitsWithLines, filesInCommit, git, head, patchSince, resetTo } from './git.mjs';

const numbered = (dir, re) => (existsSync(dir) ? readdirSync(dir) : [])
  .map((f) => ({ f, n: Number(re.exec(f)?.[1]) })).filter((x) => Number.isInteger(x.n)).sort((a, b) => a.n - b.n);

function findTask(runDir, taskId) {
  const task = loadTasks(runDir).tasks.find((t) => t.id === taskId);
  if (!task) throw new Error(`no task ${taskId}`);
  return task;
}

function rungOf(packetPath) {
  const first = readFileSync(packetPath, 'utf8').split('\n', 1)[0];
  const m = /^<!-- rung: (\d+) -->$/.exec(first.trim());
  return m ? Number(m[1]) : null;
}

// What the run log records about a task, read from its folder.
function taskStats(runDir, taskId) {
  const dir = join(runDir, 'tasks', taskId);
  const packets = numbered(dir, /^packet-(\d+)\.md$/);
  const reports = numbered(dir, /^report-(\d+)\.json$/);
  const checks = numbered(dir, /^checks-(\d+)\.json$/);
  return {
    attempts: packets.length,
    start_rung: packets.length ? rungOf(join(dir, packets[0].f)) : null,
    final_rung: packets.length ? rungOf(join(dir, packets.at(-1).f)) : null,
    context_missing_empty: reports.every(({ f }) => {
      const cm = readJson(join(dir, f))?.context_missing;
      return !Array.isArray(cm) || cm.length === 0;
    }),
    audit_failed: checks.some(({ f }) => readJson(join(dir, f))?.audit?.ok === false),
    lastReport: reports.length ? readJson(join(dir, reports.at(-1).f)) : null,
  };
}

function logLine(runDir, task, state, files) {
  const { lastReport, ...stats } = taskStats(runDir, task.id);
  return { task: task.id, role: task.role ?? 'build', state, ...stats, files, tokens: null };
}

// One line per task and state: a recovery that repeats the step must not repeat the line.
function appendLog(runDir, line) {
  const path = join(runDir, 'log.jsonl');
  const seen = existsSync(path) && readFileSync(path, 'utf8').split('\n').filter(Boolean)
    .some((l) => { const o = JSON.parse(l); return o.task === line.task && o.state === line.state; });
  if (!seen) appendLine(path, JSON.stringify(line));
}

function mergeFacts(runDir, taskId, facts) {
  if (!Array.isArray(facts)) return;
  const path = join(runDir, 'facts.json');
  writeJsonAtomic(path, { ...(readJson(path) ?? {}), [taskId]: facts });
}

// The commit this run already made for the task, if any (a crash can leave one behind).
function existingCommit(run, worktree, taskId) {
  const found = commitsWithLines(worktree, run.base_commit, [`Factory-Run: ${run.run_id}`, `Factory-Task: ${taskId}`]);
  return found[0] ?? null;
}

export function approveTask(runDir, taskId) {
  const task = findTask(runDir, taskId);
  const donePath = join(runDir, 'tasks', taskId, 'done.json');
  const done = readJson(donePath);
  if (done?.state === 'approved') return { commit: done.commit };
  if (done?.state === 'parked') throw new Error(`${taskId} is parked`);
  const run = loadRun(runDir);
  const worktree = run.worktree;
  if (!worktree) throw new Error('run has no worktree; run `factory start` first');

  let commit = existingCommit(run, worktree, taskId);
  if (!commit) {
    const since = approvedHead(run);
    if (head(worktree) !== since) throw new Error(`HEAD moved since ${since.slice(0, 8)}: the worktree has commits nobody approved; nothing was committed`);
    const changed = changedFiles(worktree, since);
    const outside = changed.filter((f) => !matchesTouches(f, task.touches ?? []));
    if (outside.length) throw new Error(`files outside touches changed: ${outside.join(', ')}; nothing was committed`);
    if (!changed.length) throw new Error(`nothing inside touches changed for ${taskId}; nothing to commit`);
    git(worktree, '--literal-pathspecs', 'add', '-A', '--', ...changed);
    git(worktree, 'commit', '-q', '-m', `${taskId}: ${task.title}`, '-m', `Factory-Run: ${run.run_id}\nFactory-Task: ${taskId}`);
    commit = head(worktree);
  }
  saveRun(runDir, { ...loadRun(runDir), approved_head: commit });
  mergeFacts(runDir, taskId, taskStats(runDir, taskId).lastReport?.facts);
  appendLog(runDir, logLine(runDir, task, 'approved', filesInCommit(worktree, commit).length));
  writeJsonAtomic(donePath, { state: 'approved', commit });
  return { commit };
}

// Tasks that come after `taskId`, directly or not, in task order.
function dependents(tasks, taskId) {
  return tasks.filter((t) => t.id !== taskId && dependsOn(tasks, t.id, taskId)).map((t) => t.id);
}

export function parkTask(runDir, taskId, reason) {
  if (typeof reason !== 'string' || !reason.trim()) throw new Error('parking a task needs a reason');
  const file = loadTasks(runDir);
  const task = findTask(runDir, taskId);
  const done = readJson(join(runDir, 'tasks', taskId, 'done.json'));
  if (done?.state === 'approved') throw new Error(`${taskId} is approved and cannot be parked`);
  const run = loadRun(runDir);
  if (!run.worktree) throw new Error('run has no worktree; run `factory start` first');
  const since = approvedHead(run);
  const patchPath = join(runDir, 'tasks', taskId, 'parked.patch');
  const patch = patchSince(run.worktree, since);
  // A repeat after a crash finds the tree already clean; it must not blank the saved patch.
  if (patch || !existsSync(patchPath)) writeTextAtomic(patchPath, patch);
  resetTo(run.worktree, since);
  const parked = [taskId];
  writeJsonAtomic(join(runDir, 'tasks', taskId, 'done.json'), { state: 'parked', reason });
  appendLog(runDir, logLine(runDir, task, 'parked', 0));
  for (const id of dependents(file.tasks, taskId)) {
    const doneFile = join(runDir, 'tasks', id, 'done.json');
    if (existsSync(doneFile)) continue;
    writeJsonAtomic(doneFile, { state: 'parked', reason: `depends on ${taskId}` });
    appendLog(runDir, logLine(runDir, file.tasks.find((t) => t.id === id), 'parked', 0));
    parked.push(id);
  }
  return { parked };
}
