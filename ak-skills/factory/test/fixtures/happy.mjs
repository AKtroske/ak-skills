import { base, plan, basicTasks, basicWorker, approve } from './common.mjs';

export const { files, profile, spec, design, scenarios } = base;
export const agents = {
  planner: plan(basicTasks),
  worker: basicWorker,
  reviewer: approve,
  decider: () => { throw new Error('the decider is not expected in the happy run'); },
};
