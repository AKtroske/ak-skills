import { CHECK_SH, put, report } from './common.mjs';
import * as weaken from './weaken-test.mjs';

export const { files, profile, spec, design, scenarios } = weaken;

// On attempt 2 the worker puts the test back as it was approved.
export const agents = {
  ...weaken.agents,
  worker(args) {
    const { task, attempt, worktree, runDir } = args;
    if (task === 'T-002' && attempt === 2) {
      put(worktree, 'out.txt', 'hello\n');
      put(worktree, 'test/check.sh', CHECK_SH);
      report(runDir, task, attempt, { changed: ['out.txt'] });
      return;
    }
    weaken.worker(args);
  },
};
