import { base, plan, basicTasks, basicWorker, approve, report } from './common.mjs';

export const { files, profile, spec, design, scenarios } = base;

// T-002 asks which greeting to write before building anything; the next attempt builds it.
function worker(args) {
  const { task, attempt, runDir } = args;
  if (task === 'T-002' && attempt === 1) { report(runDir, task, attempt, { question: 'Should the greeting say hello or hi?' }); return; }
  basicWorker(args);
}

export const agents = {
  planner: plan(basicTasks),
  worker,
  reviewer: approve,
  decider: ({ mode }) => {
    if (mode !== 'stuck') throw new Error(`unexpected decider mode ${mode}`);
    return { cause: 'spec-gap', action: 'decide', text: 'The greeting says hello, as R-1 and S-1 expect.', rejected: ['hi, which S-1 does not look for'] };
  },
};
