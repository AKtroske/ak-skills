import { base, scenario, designFor, FILES, SPEC, buildTask, checkTask, writeTasks, put, report, approve } from './common.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The test a check task wrote has a fault: it asks for the word "hello" where the spec says "ok".
// A build task cannot change a test file, so its check fails on every attempt. The decider names the
// test file with `fix-first`, the planner adds one check task that corrects it, the stuck task is
// set aside until that task lands and is then retried, and the two tasks after it run. The first
// final round passes: no repair round is needed.

export const { files, profile, spec } = base;
export { FILES };
export const design = designFor('S-1', 'b1.txt, b2.txt, b3.txt, test/');
export const scenarios = [scenario('S-1', 'sh test/b1.sh && grep -q ok b2.txt && grep -q ok b3.txt', { red_first: true })];
export const checks = [
  { id: 'C-1', checker: 'cmd', ref: 'sh test/b1.sh' },
  { id: 'C-2', checker: 'cmd', ref: 'grep -q ok b2.txt' },
];

export const firstPlan = () => [
  checkTask('T-001', { title: 'Write the tests', touches: ['test/'], checks: ['S-1'] }),
  buildTask('T-002', { title: 'Build the first part', touches: ['b1.txt'], checks: ['C-1'], after: ['T-001'], why_after: { 'T-001': 'uses what it adds' } }),
  buildTask('T-003', { title: 'Build the second part', touches: ['b2.txt'], checks: ['C-2'], after: ['T-002'], why_after: { 'T-002': 'uses what it adds' } }),
  buildTask('T-004', { title: 'Build the third part', touches: ['b3.txt'], checks: ['S-1'], after: ['T-002'], why_after: { 'T-002': 'uses what it adds' } }),
];

export const seen = { fixDrafts: 0 };

export const agents = {
  planner({ runDir, mode }) {
    if (mode === 'tasks') writeTasks(runDir, firstPlan(), checks);
    if (mode === 'fix') {
      seen.fixDrafts++;
      const path = join(runDir, 'tasks.json');
      const file = JSON.parse(readFileSync(path, 'utf8'));
      writeTasks(runDir, [...file.tasks, checkTask('T-005', { title: 'Correct the first test', touches: ['test/b1.sh'], checks: [], after: ['T-001'] })], file.checks);
    }
  },
  worker({ task, attempt, worktree, runDir }) {
    const out = {
      'T-001': ['test/b1.sh', 'grep -q hello b1.txt\n'], 'T-002': ['b1.txt', 'ok\n'], 'T-003': ['b2.txt', 'ok\n'], 'T-004': ['b3.txt', 'ok\n'],
      'T-005': ['test/b1.sh', 'grep -q ok b1.txt\n'],
    }[task];
    put(worktree, out[0], out[1]);
    report(runDir, task, attempt, { changed: [out[0]] });
  },
  reviewer: approve,
  decider: ({ mode }) => {
    if (mode === 'triage') throw new Error('the first final round should pass; no triage expected');
    return { cause: 'check', action: 'fix-first', text: 'test/b1.sh asks for "hello" but the spec says "ok".', where: ['test/b1.sh'], rejected: [] };
  },
};
