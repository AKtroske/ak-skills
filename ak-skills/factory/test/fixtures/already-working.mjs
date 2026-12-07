import { FILES, base, buildTask, plan, report, approve, scenario } from './common.mjs';

// The feature is already in the repository and the scenario is not red-first. The worker finds
// nothing to change, so the checked tree is the approved head's tree; approval needs no commit.
export const files = { ...FILES, 'out.txt': 'hello\n' };
export const { profile, spec, design } = base;
export const scenarios = [scenario('S-1', 'grep -q hello out.txt')];

export const agents = {
  planner: plan(() => [buildTask('T-001', { title: 'Write the greeting', touches: ['out.txt'], checks: ['S-1'] })]),
  worker: ({ task, attempt, runDir }) => report(runDir, task, attempt, { facts: ['out.txt already says hello'] }),
  reviewer: approve,
  decider: () => { throw new Error('the decider is not expected when the feature already works'); },
};
