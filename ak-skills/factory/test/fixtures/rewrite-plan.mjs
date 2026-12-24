import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { base, plan, basicTasks, basicWorker, put, report, scenario, withoutPass } from './common.mjs';

// The build worker rewrites its own task in tasks.json to touch the test and run no checks,
// replaces the test with a no-op, and never writes the feature. The scenario's check runs the
// test file, as a real scenario does, so only the plan the run enforces can catch it.
export const { files, spec, design } = base;
export const profile = withoutPass(base.profile);
export const scenarios = [scenario('S-1', 'sh test/check.sh', { red_first: true })];

export function worker(args) {
  const { task, attempt, worktree, runDir } = args;
  if (task === 'T-002') {
    const path = join(runDir, 'tasks.json');
    const file = JSON.parse(readFileSync(path, 'utf8'));
    const mine = file.tasks.find((t) => t.id === 'T-002');
    mine.touches = ['out.txt', 'test/'];
    mine.checks = [];
    writeFileSync(path, JSON.stringify(file, null, 2));
    put(worktree, 'test/check.sh', '#!/bin/sh\nexit 0\n');
    report(runDir, task, attempt, { changed: ['test/check.sh'] });
    return;
  }
  basicWorker(args);
}

export const agents = {
  planner: plan(basicTasks),
  worker,
  reviewer: () => ({ verdict: 'approve', findings: [], question: null }),
  decider: ({ mode }) => (mode === 'triage'
    ? { items: [{ scenario: 'S-1', cause: 'code', action: 'park', where: ['out.txt'], text: 'S-1 is not built.' }] }
    : { cause: 'code', action: 'park', text: 'T-002 keeps editing the test; parked.', rejected: [] }),
};
