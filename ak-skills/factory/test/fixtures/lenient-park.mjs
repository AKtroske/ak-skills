import { base, scenario, designFor, lenientProfile, strictProfile, plan, checkTask, buildTask, put, report, approve, CHECK_SH } from './common.mjs';
import { readFileSync } from 'node:fs';

// The decider parks T-002, whose build never makes S-1 pass. T-003 comes after T-002. A strict run
// parks T-003 with it; a lenient run attempts it, and the run reaches its final round.

export const { files, spec } = base;
export const design = designFor('S-1, S-2', 'out.txt, side.txt, test/');
export const scenarios = [scenario('S-1', 'grep -q hello out.txt', { red_first: true }), scenario('S-2', 'grep -q ok side.txt')];
export const profile = lenientProfile();
export const strict = strictProfile();

// What T-003's worker packet said about the task that was set aside.
export const seen = { packet: '' };

export const agents = {
  planner: plan(() => [
    checkTask('T-001', { title: 'Write the check', touches: ['test/'], checks: ['S-1'] }),
    buildTask('T-002', { title: 'Write the greeting', touches: ['out.txt'], checks: ['S-1'], after: ['T-001'] }),
    buildTask('T-003', { title: 'Write the side file', touches: ['side.txt'], checks: ['S-2'], after: ['T-002'], why_after: { 'T-002': 'uses what it adds' } }),
  ]),
  worker({ task, attempt, worktree, runDir, packet }) {
    if (task === 'T-003') seen.packet = readFileSync(packet, 'utf8');
    const out = { 'T-001': ['test/check.sh', CHECK_SH], 'T-002': ['out.txt', 'nope\n'], 'T-003': ['side.txt', 'ok\n'] }[task];
    put(worktree, out[0], out[1]);
    report(runDir, task, attempt, { changed: [out[0]] });
  },
  reviewer: approve,
  decider: ({ mode }) => (mode === 'triage'
    ? { items: [{ scenario: 'S-1', cause: 'code', action: 'park', where: ['out.txt'], text: 'S-1 cannot pass: T-002 was parked.' }] }
    : { cause: 'code', action: 'park', text: 'T-002 never writes the greeting.', rejected: [] }),
};
