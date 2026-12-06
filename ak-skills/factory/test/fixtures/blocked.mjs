import { base, profile as makeProfile, scenario, plan, buildTask, put, report, approve, designFor } from './common.mjs';
import { BASE_PROFILE } from '../helpers.mjs';

export const { files, spec } = base;
export const design = designFor();
export const scenarios = [scenario('S-1', 'exit 75')];
export const profile = makeProfile({
  checkers: { cmd: { cmd: '{ref}', env: 'local', timeout_s: 60, alone: false } },
  environments: { local: { ...BASE_PROFILE.environments.local, recover: 'echo r >> ../recover.log' } },
});

export const agents = {
  planner: plan(() => [buildTask('T-001', { title: 'Write the greeting', touches: ['out.txt'], checks: ['S-1'] })]),
  worker({ task, attempt, worktree, runDir }) { put(worktree, 'out.txt', 'hello\n'); report(runDir, task, attempt, { changed: ['out.txt'] }); },
  reviewer: approve,
  decider: () => { throw new Error('the decider is not expected in the blocked run'); },
};
