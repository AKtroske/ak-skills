#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { matchesTouches } from '../lib/tasks.mjs';

// True when `file` is under one of the touches. A touch that is not a valid relative path
// covers nothing, because a planner's output may hold anything.
function covers(touches, file) {
  if (!Array.isArray(touches)) return false;
  return touches.some((t) => {
    try { return matchesTouches(file, [t]); } catch { return false; }
  });
}

// How much of a reference list a plan's `touches` reaches. `tasksFile` is a tasks.json object or
// its path. A reference file is covered when some task's `touches` matches it.
// Returns {tasks, covered, missed, coverage}; coverage is 0 for an empty reference list.
export function gradePlan(tasksFile, referenceFiles) {
  const plan = typeof tasksFile === 'string' ? JSON.parse(readFileSync(tasksFile, 'utf8')) : tasksFile;
  const tasks = Array.isArray(plan?.tasks) ? plan.tasks : [];
  const missed = referenceFiles.filter((f) => !tasks.some((t) => covers(t?.touches, f)));
  const covered = referenceFiles.length - missed.length;
  return { tasks: tasks.length, covered, missed, coverage: referenceFiles.length ? covered / referenceFiles.length : 0 };
}

// One path per line; blank lines and lines starting with `#` are skipped.
export function readReferenceFiles(path) {
  return readFileSync(path, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [tasks, refs] = process.argv.slice(2);
  if (!tasks || !refs) {
    process.stderr.write('usage: grade-plan.mjs <tasks.json> <reference-files.txt>\n');
    process.exit(2);
  }
  process.stdout.write(`${JSON.stringify(gradePlan(resolve(tasks), readReferenceFiles(refs)))}\n`);
}
