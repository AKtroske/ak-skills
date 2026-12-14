import { base, lenientProfile, strictProfile, plan, basicTasks, put, report, approve, CHECK_SH } from './common.mjs';

// The build task writes the greeting and also a helper file that is not in its `touches`. A strict
// run fails the audit on every attempt; a lenient run commits the helper and records it.

export const { files, spec, design, scenarios } = base;
export const profile = lenientProfile();
export const strict = strictProfile();

export const agents = {
  planner: plan(basicTasks),
  worker({ task, attempt, worktree, runDir }) {
    if (task === 'T-001') { put(worktree, 'test/check.sh', CHECK_SH); report(runDir, task, attempt, { changed: ['test/check.sh'] }); }
    if (task === 'T-002') {
      put(worktree, 'out.txt', 'hello\n');
      put(worktree, 'lib/helper.txt', 'shared\n');
      report(runDir, task, attempt, { changed: ['out.txt', 'lib/helper.txt'], outside: [{ path: 'lib/helper.txt', why: 'the greeting reads its words from here' }] });
    }
  },
  reviewer: approve,
  decider: ({ mode }) => (mode === 'triage'
    ? { items: [] }
    : { cause: 'plan', action: 'park', text: 'T-002 needs a file outside its touches.', rejected: [] }),
};
