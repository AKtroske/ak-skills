import { base, scenario, designFor, FILES, SPEC, plan, buildTask, checkTask, writeTasks, put, report, approve, CHECK_SH } from './common.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const files = FILES;
export const { profile } = base;
export const spec = SPEC;
export const design = designFor('S-1', 'out.txt, wired.txt, test/');
// S-1 needs both files; T-002's own check (C-1) looks only at out.txt.
export const scenarios = [scenario('S-1', 'grep -q hello out.txt && test -f wired.txt', { red_first: true })];
export const checks = [{ id: 'C-1', checker: 'cmd', ref: 'grep -q hello out.txt' }];

export const firstPlan = () => [
  checkTask('T-001', { title: 'Write the check', touches: ['test/'], checks: ['S-1'], after: [] }),
  buildTask('T-002', { title: 'Write the greeting', touches: ['out.txt'], checks: ['C-1'], after: ['T-001'], why_after: { 'T-001': 'uses what it adds' } }),
];

export function repairTask(round, over) {
  return buildTask(`T-00${round + 2}`, {
    title: `Repair round ${round}`, cites: ['R-1', 'S-1'], checks: ['C-1'], after: [round === 1 ? 'T-002' : `T-00${round + 1}`],
    repairs: 'S-1', round, ...over,
  });
}

export function appendRepair(runDir, task) {
  const path = join(runDir, 'tasks.json');
  const file = JSON.parse(readFileSync(path, 'utf8'));
  writeTasks(runDir, [...file.tasks, task], file.checks);
}

export const triage = (text) => ({ items: [{ scenario: 'S-1', cause: 'code', action: 'repair', where: ['wired.txt'], text }] });

export const agents = {
  planner({ runDir, mode, round }) {
    if (mode === 'tasks') writeTasks(runDir, firstPlan(), checks);
    // The repair task builds wired.txt.
    if (mode === 'repair') appendRepair(runDir, repairTask(round, { touches: ['wired.txt'] }));
  },
  worker({ task, attempt, worktree, runDir }) {
    const out = { 'T-001': ['test/check.sh', CHECK_SH], 'T-002': ['out.txt', 'hello\n'], 'T-003': ['wired.txt', 'wired\n'] }[task];
    put(worktree, out[0], out[1]);
    report(runDir, task, attempt, { changed: [out[0]] });
  },
  reviewer: approve,
  decider: ({ mode }) => {
    if (mode !== 'triage') throw new Error(`unexpected decider mode ${mode}`);
    return triage('wired.txt is missing, so S-1 fails although T-002 passed.');
  },
};
