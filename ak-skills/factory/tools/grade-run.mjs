#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readJson } from '../lib/fsx.mjs';
import { loadRun } from '../lib/runs.mjs';
import { verifyLock } from '../lib/lock.mjs';
import { loadTasks, matchesTouches } from '../lib/tasks.mjs';
import { computeGate } from '../lib/gate.mjs';
import { auditCtx, filesInCommit } from '../lib/git.mjs';

// Reads a finished run folder and prints what the whole-run fixtures assert on:
// {end_state, lock_ok, scenarios_counted: [id], writes_outside_touches: [{task, file}],
//  decisions: number, parked: [task id]}.
function grade(runDir) {
  const run = loadRun(runDir);
  const gate = computeGate(runDir);
  const tasks = loadTasks(runDir).tasks;
  const outside = [];
  const parked = [];
  for (const t of tasks) {
    const done = readJson(join(runDir, 'tasks', t.id, 'done.json'));
    if (done?.state === 'parked') parked.push(t.id);
    if (done?.state !== 'approved') continue;
    for (const file of filesInCommit(auditCtx(run), done.commit)) {
      if (!matchesTouches(file, t.touches ?? [])) outside.push({ task: t.id, file });
    }
  }
  let lockOk = false;
  try { lockOk = verifyLock(runDir).ok; } catch { /* not locked */ }
  return {
    end_state: run.end_state,
    lock_ok: lockOk,
    scenarios_counted: gate.evidence.filter((e) => e.counted).map((e) => e.scenario),
    writes_outside_touches: outside,
    decisions: gate.decisions.length,
    parked,
  };
}

const runDir = process.argv[2] ? resolve(process.argv[2]) : null;
if (!runDir || !existsSync(join(runDir, 'run.json'))) {
  process.stderr.write('usage: grade-run.mjs <run-dir>\n');
  process.exit(2);
}
process.stdout.write(`${JSON.stringify(grade(runDir))}\n`);
