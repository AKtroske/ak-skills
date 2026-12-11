import { base, plan, basicTasks, basicWorker, approve, profile as baseProfile } from './common.mjs';

// The happy plan with `review.tasks` set to `final`: no task is reviewed, the whole change is.
export const { files, spec, design, scenarios } = base;
export const profile = baseProfile({ review: { perspectives: [], tasks: 'final' } });
export const agents = {
  planner: plan(basicTasks),
  worker: basicWorker,
  reviewer: approve,
  decider: () => { throw new Error('the decider is not expected in the final-review run'); },
};
