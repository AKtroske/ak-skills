import { base, put, report, approve, CHECK_SH } from './common.mjs';
import * as repair from './final-pass-repair.mjs';

export const { files, spec, design, scenarios } = repair;
export const profile = { ...base.profile, limits: { ...base.profile.limits, repair_rounds: 2 } };

// Repair tasks write notes that satisfy their own check and never create wired.txt.
export const agents = {
  planner({ runDir, mode, round }) {
    if (mode === 'tasks') repair.agents.planner({ runDir, mode });
    if (mode === 'repair') repair.appendRepair(runDir, repair.repairTask(round, { touches: [`repair-${round}.txt`] }));
  },
  worker({ task, attempt, worktree, runDir }) {
    const out = {
      'T-001': ['test/check.sh', CHECK_SH], 'T-002': ['out.txt', 'hello\n'],
      'T-003': ['repair-1.txt', 'tried\n'], 'T-004': ['repair-2.txt', 'tried again\n'],
    }[task];
    put(worktree, out[0], out[1]);
    report(runDir, task, attempt, { changed: [out[0]] });
  },
  reviewer: approve,
  decider: ({ mode }) => {
    if (mode !== 'triage') throw new Error(`unexpected decider mode ${mode}`);
    return repair.triage('wired.txt is still missing; no task creates it.');
  },
};
