import { base, scenario, designFor, plan, buildTask, put, report, approve } from './common.mjs';

export const { files, profile, spec } = base;
export const design = designFor('S-1, S-2', 'out.txt, side.txt, base.txt, late.txt');
// S-1 prints out.txt before it greps, so a different failure shows in each attempt's log.
export const scenarios = [scenario('S-1', 'cat out.txt; grep -q hello out.txt'), scenario('S-2', 'grep -q ok side.txt')];

const WORDS = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];

export const agents = {
  planner: plan(() => [
    buildTask('T-001', { title: 'Prepare the base', touches: ['base.txt'], checks: [] }),
    buildTask('T-002', { title: 'Write the greeting', touches: ['out.txt'], checks: ['S-1'], after: ['T-001'], why_after: { 'T-001': 'uses what it adds' } }),
    buildTask('T-003', { title: 'Write the side file', touches: ['side.txt'], checks: ['S-2'], after: ['T-001'], why_after: { 'T-001': 'uses what it adds' } }),
    buildTask('T-004', { title: 'Write the late file', touches: ['late.txt'], checks: ['S-2'], after: ['T-002'], why_after: { 'T-002': 'uses what it adds' } }),
  ]),
  worker({ task, attempt, worktree, runDir }) {
    const files = {
      'T-001': ['base.txt', 'base\n'],
      'T-002': ['out.txt', `${WORDS[(attempt - 1) % WORDS.length]}\n`],
      'T-003': ['side.txt', 'ok\n'],
      'T-004': ['late.txt', 'late\n'],
    };
    const [rel, text] = files[task];
    put(worktree, rel, text);
    report(runDir, task, attempt, { changed: [rel] });
  },
  reviewer: approve,
  decider: ({ mode }) => (mode === 'triage'
    ? { items: [{ scenario: 'S-1', cause: 'code', action: 'park', where: ['out.txt'], text: 'S-1 cannot pass: T-002 was parked.' }] }
    : { cause: 'code', action: 'park', text: 'T-002 never produces the greeting.', rejected: [] }),
};
