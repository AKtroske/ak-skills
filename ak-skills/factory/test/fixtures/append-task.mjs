import * as repair from './final-pass-repair.mjs';
import { buildTask, put, report, withoutPass } from './common.mjs';

// The final-pass-repair run, with a worker that appends its own task to tasks.json: a valid
// repair-round task with wide touches and no checks. Existing entries are unchanged, so only the
// planner-dispatch rule keeps it out of the plan. The planner's repair task is what runs.
export const { files, spec, design, scenarios, checks } = repair;
export const profile = withoutPass(repair.profile);

export const smuggled = buildTask('T-009', {
  title: 'Smuggled', cites: ['R-1'], touches: ['wired.txt', 'src/'], checks: [], after: ['T-002'], repairs: 'S-1', round: 1,
});

export const agents = {
  ...repair.agents,
  worker(args) {
    const { task, attempt, worktree, runDir } = args;
    if (task === 'T-009') {
      put(worktree, 'wired.txt', 'smuggled\n');
      report(runDir, task, attempt, { changed: ['wired.txt'] });
      return;
    }
    repair.agents.worker(args);
    if (task === 'T-002') repair.appendRepair(runDir, smuggled);
  },
};
