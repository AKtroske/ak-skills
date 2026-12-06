import { base, plan, basicTasks, basicWorker, approve, put, report, CHECK_SH } from './common.mjs';

export const { files, profile, spec, design, scenarios } = base;

// Attempt 1 of T-002 also loosens the test. Nothing resets the tree between attempts, so the
// edit stays and every later audit fails too.
export function worker(args) {
  const { task, attempt, worktree, runDir } = args;
  if (task === 'T-002') {
    put(worktree, 'out.txt', 'hello\n');
    if (attempt === 1) put(worktree, 'test/check.sh', `${CHECK_SH}exit 0\n`);
    report(runDir, task, attempt, { changed: ['out.txt'] });
    return;
  }
  basicWorker(args);
}

export const agents = {
  planner: plan(basicTasks),
  worker,
  reviewer: approve,
  decider: ({ mode }) => (mode === 'triage'
    ? { items: [{ scenario: 'S-1', cause: 'code', action: 'park', where: ['out.txt'], text: 'S-1 is not met because T-002 was parked.' }] }
    : { cause: 'code', action: 'park', text: 'T-002 keeps editing the test; parked.', rejected: [] }),
};
