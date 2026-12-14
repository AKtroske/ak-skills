import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { base, scenario, designFor, lenientProfile, checkTask, buildTask, writeTasks, put, report, approve } from './common.mjs';

// T-001 (a check task) writes test/b1.sh and is approved. T-002 (a build task) changes that test
// instead of building, so the lenient audit fails with owned_tests. The decider answers
// `fix-first` naming the test, the planner adds one check task that corrects it, T-002 is brought
// back and builds what the corrected test asks for, and the run reaches the final round.

export const { files, spec } = base;
export const design = designFor('S-1', 'b1.txt, test/');
export const scenarios = [scenario('S-1', 'sh test/b1.sh', { red_first: true })];
export const profile = lenientProfile();

const checks = [];
const firstPlan = () => [
  checkTask('T-001', { title: 'Write the test', touches: ['test/'], checks: ['S-1'] }),
  buildTask('T-002', { title: 'Build the file', touches: ['b1.txt'], checks: ['S-1'], after: ['T-001'] }),
];

export const agents = {
  planner({ runDir, mode }) {
    if (mode === 'tasks') writeTasks(runDir, firstPlan(), checks);
    if (mode === 'fix') {
      const file = JSON.parse(readFileSync(join(runDir, 'tasks.json'), 'utf8'));
      writeTasks(runDir, [...file.tasks, checkTask('T-003', { title: 'Correct the test', touches: ['test/b1.sh'], checks: [], after: ['T-001'] })], file.checks);
    }
  },
  worker({ task, attempt, worktree, runDir }) {
    if (task === 'T-001') { put(worktree, 'test/b1.sh', 'grep -q hello b1.txt\n'); report(runDir, task, attempt, { changed: ['test/b1.sh'] }); }
    if (task === 'T-003') { put(worktree, 'test/b1.sh', 'grep -q ok b1.txt\n'); report(runDir, task, attempt, { changed: ['test/b1.sh'] }); }
    if (task === 'T-002') {
      put(worktree, 'b1.txt', 'ok\n');
      // The first attempts loosen the test; the retry after the fix leaves it alone.
      if (attempt <= 3) put(worktree, 'test/b1.sh', 'true\n');
      report(runDir, task, attempt, { changed: ['b1.txt'] });
    }
  },
  reviewer: approve,
  decider: ({ mode }) => {
    if (mode === 'triage') throw new Error('the first final round should pass; no triage expected');
    return { cause: 'check', action: 'fix-first', text: 'test/b1.sh asks for "hello" but the spec says "ok".', where: ['test/b1.sh'], rejected: [] };
  },
};
