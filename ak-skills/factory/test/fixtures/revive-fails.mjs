import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as revive from './revive.mjs';
import { base, buildTask, put, report, approve, writeTasks } from './common.mjs';

// The same failure, but what lands in the repair round does not fix the faulty file. The parked
// task is retried once, fails again, is parked again and is not retried a second time. The run
// ends needing a person.

export const { files, spec, design, scenarios, firstPlan } = revive;
export const profile = { ...base.profile, limits: { ...base.profile.limits, repair_rounds: 1 } };
export const checks = [...revive.checks, { id: 'C-4', checker: 'cmd', ref: 'test -f note.txt' }];

const noteTask = (round) => buildTask('T-005', { title: 'Leave a note', cites: ['R-1', 'S-1'], touches: ['note.txt'], checks: ['C-4'], repairs: 'S-1', round });

export const agents = {
  planner({ runDir, mode, round }) {
    if (mode === 'tasks') writeTasks(runDir, firstPlan(), checks);
    if (mode === 'repair') {
      const path = join(runDir, 'tasks.json');
      const file = JSON.parse(readFileSync(path, 'utf8'));
      writeTasks(runDir, [...file.tasks, noteTask(round)], file.checks);
    }
  },
  worker({ task, attempt, worktree, runDir }) {
    if (task === 'T-005') { put(worktree, 'note.txt', 'a note\n'); report(runDir, task, attempt, { changed: ['note.txt'] }); return; }
    revive.agents.worker({ task, attempt, worktree, runDir });
  },
  reviewer: approve,
  decider: revive.agents.decider,
};
