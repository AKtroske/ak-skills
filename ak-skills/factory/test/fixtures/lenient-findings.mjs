import { base, lenientProfile, strictProfile, plan, basicTasks, basicWorker, approve } from './common.mjs';

// The build task's checks pass, but the reviewer asks for changes on every attempt. A strict run
// sends the task to the decider; a lenient run keeps the work and the findings.

export const { files, spec, design, scenarios } = base;
export const profile = lenientProfile();
export const strict = strictProfile();

export const agents = {
  planner: plan(basicTasks),
  worker: basicWorker,
  reviewer({ task }) {
    if (task !== 'T-002') return approve();
    return { verdict: 'request-changes', findings: [{ cites: 'R-1', change: 'Name the greeting constant in out.txt.', repeats: false }], question: null };
  },
  decider: ({ mode }) => (mode === 'triage'
    ? { items: [] }
    : { cause: 'code', action: 'park', text: 'The reviewer and the worker disagree.', rejected: [] }),
};
