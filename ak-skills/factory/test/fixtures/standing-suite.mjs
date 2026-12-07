import { base, plan, basicTasks, basicWorker, approve, profile as baseProfile } from './common.mjs';

// The project's test suite is a standing check over the test and the feature. The red-first
// test fails it until the build lands, so the check task's attempt skips it; the build's runs it.
export const { files, spec, design, scenarios } = base;
export const profile = baseProfile({ standing: [{ id: 'suite', checker: 'cmd', ref: 'sh test/check.sh', paths: ['test/', 'out.txt'] }] });

export const agents = {
  planner: plan(basicTasks),
  worker: basicWorker,
  reviewer: approve,
  decider: () => { throw new Error('the decider is not expected in the standing-suite run'); },
};
