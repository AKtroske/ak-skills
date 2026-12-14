import { base, lenientProfile, strictProfile, plan, basicTasks, basicWorker, approve, FILES } from './common.mjs';

// The file the red-first scenario looks at already exists, so its test passes before the build.
// A strict run fails the check task for it; a lenient run keeps the reason as a note.

export const files = { ...FILES, 'out.txt': 'hello\n' };
export const { spec, design, scenarios } = base;
export const profile = lenientProfile();
export const strict = strictProfile();

export const agents = {
  planner: plan(basicTasks),
  worker: basicWorker,
  reviewer: approve,
  decider: ({ mode }) => (mode === 'triage'
    ? { items: [] }
    : { cause: 'check', action: 'park', text: 'The test passes before the build.', rejected: [] }),
};
