import { base, scenario, designFor, buildTask, checkTask, writeTasks, put, report, approve } from './common.mjs';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

// Two check tasks write a test file each and two builds make them pass. The reconciliation pass then
// adds one task that moves both tests into one file and deletes the two.
export const { files, profile, spec } = base;
export const design = designFor('S-1, S-2', 'a.txt, b.txt, test/');

// Each scenario names its test inside the folder, so the test may live in any file there.
const ref = (name) => `grep -h '^${name}()' test/*.sh > /dev/null && cat test/*.sh > .t && echo ${name} >> .t && sh .t; r=$?; rm -f .t; exit $r`;
export const scenarios = [
  scenario('S-1', ref('has_a'), { red_first: true }),
  scenario('S-2', ref('has_b'), { red_first: true }),
];

const A = 'has_a() { grep -q a a.txt; }\n';
const B = 'has_b() { grep -q b b.txt; }\n';

export const firstPlan = () => [
  checkTask('T-001', { title: 'Write the first test', touches: ['test/a.sh'], checks: ['S-1'] }),
  checkTask('T-002', { title: 'Write the second test', touches: ['test/b.sh'], checks: ['S-2'] }),
  buildTask('T-003', { title: 'Write a', touches: ['a.txt'], checks: ['S-1'], after: ['T-001'] }),
  buildTask('T-004', { title: 'Write b', touches: ['b.txt'], checks: ['S-2'], after: ['T-002'] }),
];

export const mergeTask = () => buildTask('T-005', { role: 'reconcile', title: 'Bring the tests together', touches: ['test/a.sh', 'test/b.sh', 'test/all.sh'], checks: ['S-1', 'S-2'], after: [] });

const WRITES = { 'T-001': ['test/a.sh', A], 'T-002': ['test/b.sh', B], 'T-003': ['a.txt', 'a\n'], 'T-004': ['b.txt', 'b\n'] };

export const agents = {
  planner({ runDir, mode }) {
    if (mode === 'tasks') writeTasks(runDir, firstPlan());
    if (mode === 'reconcile') {
      const file = JSON.parse(readFileSync(join(runDir, 'tasks.json'), 'utf8'));
      writeTasks(runDir, [...file.tasks, mergeTask()], file.checks);
    }
  },
  worker({ task: id, attempt, worktree, runDir }) {
    if (id === 'T-005') {
      put(worktree, 'test/all.sh', A + B);
      for (const f of ['test/a.sh', 'test/b.sh']) rmSync(join(worktree, f));
      report(runDir, id, attempt, { changed: ['test/all.sh', 'test/a.sh', 'test/b.sh'] });
      return;
    }
    const [path, text] = WRITES[id];
    put(worktree, path, text);
    report(runDir, id, attempt, { changed: [path] });
  },
  reviewer: approve,
  decider: () => { throw new Error('the decider is not expected in the reconcile run'); },
};
