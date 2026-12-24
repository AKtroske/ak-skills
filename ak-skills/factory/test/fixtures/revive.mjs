import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { base, scenario, designFor, FILES, SPEC, buildTask, checkTask, writeTasks, put, report, approve, CHECK_SH } from './common.mjs';

// A build task fails a check because of a fault in a file outside its touches (shared.txt). It
// climbs the ladder and is parked, and the two tasks after it are parked with it. The final round
// fails, the planner's first repair draft puts a task after the parked one and is refused, its
// second draft fixes the faulty file in a task that depends on nothing parked, and once that
// lands the parked task is retried, reviewed and committed, and the two tasks after it run.

export const files = { ...FILES, 'shared.txt': 'bad\n' };
export const { profile, spec } = base;
export const design = designFor('S-1', 'b1.txt, b2.txt, b3.txt, shared.txt, test/');
export const scenarios = [scenario('S-1', 'grep -q good shared.txt && grep -q ok b1.txt && grep -q ok b2.txt && grep -q ok b3.txt', { red_first: true })];
export const checks = [
  { id: 'C-1', checker: 'cmd', ref: 'grep -q ok b1.txt && grep -q good shared.txt' },
  { id: 'C-2', checker: 'cmd', ref: 'grep -q ok b2.txt' },
  { id: 'C-3', checker: 'cmd', ref: 'grep -q good shared.txt' },
];

export const firstPlan = () => [
  checkTask('T-001', { title: 'Write the check', touches: ['test/'], checks: ['S-1'] }),
  buildTask('T-002', { title: 'Build the first part', touches: ['b1.txt'], checks: ['C-1'], after: ['T-001'], why_after: { 'T-001': 'uses what it adds' } }),
  buildTask('T-003', { title: 'Build the second part', touches: ['b2.txt'], checks: ['C-2'], after: ['T-002'], why_after: { 'T-002': 'uses what it adds' } }),
  buildTask('T-004', { title: 'Build the third part', touches: ['b3.txt'], checks: ['S-1'], after: ['T-002'], why_after: { 'T-002': 'uses what it adds' } }),
];

// What the agents saw, for the test to read.
export const seen = { repairDrafts: 0, retryFoundItsWork: null };

const repairTask = (round, over) => buildTask('T-005', {
  title: 'Fix the shared file', cites: ['R-1', 'S-1'], touches: ['shared.txt'], checks: ['C-3'], repairs: 'S-1', round, ...over,
});

// The planner's repair draft replaces any earlier draft of the same round.
export function writeRepair(runDir, task, round) {
  const path = join(runDir, 'tasks.json');
  const file = JSON.parse(readFileSync(path, 'utf8'));
  writeTasks(runDir, [...file.tasks.filter((t) => t.round !== round), task], file.checks);
}

export const triage = () => ({ items: [{ scenario: 'S-1', cause: 'code', action: 'repair', where: ['shared.txt'], text: 'shared.txt holds a wrong value, so the first part cannot pass.' }] });

export const agents = {
  planner({ runDir, mode, round, packet }) {
    if (mode === 'tasks') writeTasks(runDir, firstPlan(), checks);
    if (mode === 'repair') {
      seen.repairDrafts++;
      // The first draft waits on the parked task; the second, written after the errors came back, does not.
      const refused = readFileSync(packet, 'utf8').includes('after-parked');
      writeRepair(runDir, repairTask(round, { after: refused ? [] : ['T-002'] }), round);
    }
  },
  worker({ task, attempt, worktree, runDir }) {
    // The retry finds its earlier work back in the tree.
    if (task === 'T-002' && attempt === 4) seen.retryFoundItsWork = existsSync(join(worktree, 'b1.txt'));
    const out = {
      'T-001': ['test/check.sh', CHECK_SH], 'T-002': ['b1.txt', 'ok\n'], 'T-003': ['b2.txt', 'ok\n'], 'T-004': ['b3.txt', 'ok\n'], 'T-005': ['shared.txt', 'good\n'],
    }[task];
    put(worktree, out[0], out[1]);
    report(runDir, task, attempt, { changed: [out[0]] });
  },
  reviewer: approve,
  decider: ({ mode }) => (mode === 'triage'
    ? triage()
    : { cause: 'code', action: 'park', text: 'T-002 fails C-1 on a file outside its touches.', rejected: [] }),
};
