import { base, scenario, designFor, lenientProfile, plan, checkTask, buildTask, put, report, approve, CHECK_SH } from './common.mjs';

// The decider keeps T-002 as it is although S-1 fails on it. T-003 builds on it, the final round
// fails S-1, and the gate lists the landed task as a note and S-1 as outstanding.

export const { files, spec } = base;
export const design = designFor('S-1, S-2', 'out.txt, side.txt, test/');
export const scenarios = [scenario('S-1', 'grep -q hello out.txt', { red_first: true }), scenario('S-2', 'grep -q ok side.txt')];
export const profile = lenientProfile();

export const agents = {
  planner: plan(() => [
    checkTask('T-001', { title: 'Write the check', touches: ['test/'], checks: ['S-1'] }),
    buildTask('T-002', { title: 'Write the greeting', touches: ['out.txt'], checks: ['S-1'], after: ['T-001'] }),
    buildTask('T-003', { title: 'Write the side file', touches: ['side.txt'], checks: ['S-2'], after: ['T-002'], why_after: { 'T-002': 'uses what it adds' } }),
  ]),
  worker({ task, attempt, worktree, runDir }) {
    const out = { 'T-001': ['test/check.sh', CHECK_SH], 'T-002': ['out.txt', 'almost\n'], 'T-003': ['side.txt', 'ok\n'] }[task];
    put(worktree, out[0], out[1]);
    report(runDir, task, attempt, { changed: [out[0]] });
  },
  reviewer: approve,
  decider: ({ mode }) => (mode === 'triage'
    ? { items: [{ scenario: 'S-1', cause: 'code', action: 'park', where: ['out.txt'], text: 'The greeting says almost, not hello.' }] }
    : { cause: 'code', action: 'land', text: 'The greeting is nearly right and T-003 needs the file.', rejected: [] }),
};
