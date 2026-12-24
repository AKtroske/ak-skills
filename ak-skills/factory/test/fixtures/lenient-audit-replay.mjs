import { base, scenario, designFor, lenientProfile, plan, checkTask, buildTask, put, report, approve, FILES } from './common.mjs';

// A run shaped like a real audit: five tasks. T-001 writes a test that passes before the build;
// T-002 needs a helper file outside its touches; T-003 gets a change request from the reviewer at
// every rung; T-004 never passes and the decider parks it; T-005 comes after T-004.

export const files = { ...FILES, 'seed.txt': 'seed\n' };
export const { spec } = base;
export const design = designFor('S-1, S-2, S-3, S-4', 'seed.txt, b.txt, c.txt, d.txt, e.txt, test/');
export const scenarios = [
  scenario('S-1', 'grep -q seed seed.txt', { red_first: true }),
  scenario('S-2', 'grep -q ok b.txt'),
  scenario('S-3', 'grep -q ok c.txt'),
  scenario('S-4', 'grep -q ok d.txt'),
];
export const profile = lenientProfile();

export const agents = {
  planner: plan(() => [
    checkTask('T-001', { title: 'Write the seed test', touches: ['test/'], checks: ['S-1'] }),
    buildTask('T-002', { title: 'Write b', touches: ['b.txt'], checks: ['S-2'], after: ['T-001'], why_after: { 'T-001': 'uses what it adds' } }),
    buildTask('T-003', { title: 'Write c', touches: ['c.txt'], checks: ['S-3'], after: ['T-002'], why_after: { 'T-002': 'uses what it adds' } }),
    buildTask('T-004', { title: 'Write d', touches: ['d.txt'], checks: ['S-4'], after: ['T-003'], why_after: { 'T-003': 'uses what it adds' } }),
    buildTask('T-005', { title: 'Write e', touches: ['e.txt'], checks: [], after: ['T-004'], why_after: { 'T-004': 'uses what it adds' } }),
  ]),
  worker({ task, attempt, worktree, runDir }) {
    const out = {
      'T-001': ['test/seed.sh', 'grep -q seed seed.txt\n'],
      'T-002': ['b.txt', 'ok\n'],
      'T-003': ['c.txt', 'ok\n'],
      'T-004': ['d.txt', 'bad\n'],
      'T-005': ['e.txt', 'ok\n'],
    }[task];
    put(worktree, out[0], out[1]);
    if (task === 'T-002') put(worktree, 'b.helper.txt', 'help\n');
    report(runDir, task, attempt, { changed: [out[0]] });
  },
  reviewer({ task }) {
    if (task !== 'T-003') return approve();
    return { verdict: 'request-changes', findings: [{ cites: 'S-3', change: 'Explain why c.txt says ok.', repeats: false }], question: null };
  },
  decider: ({ mode }) => (mode === 'triage'
    ? { items: [{ scenario: 'S-4', cause: 'code', action: 'park', where: ['d.txt'], text: 'T-004 was set aside.' }] }
    : { cause: 'code', action: 'park', text: 'T-004 never writes ok.', rejected: [] }),
};
