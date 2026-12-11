import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BASE_PROFILE } from '../helpers.mjs';
import { FILES, base, buildTask, plan, report, approve, scenario, put, profile as baseProfile } from './common.mjs';

// A check that cannot rule on its own. Run bare it exits 76; run with a judge's answers it exits
// 0 on yes, 1 on no, and 76 again when the answer says neither.
export const SCREENS = `#!/bin/sh
if [ -z "$2" ]; then echo "does out.txt greet the reader? the check needs a ruling"; exit 76; fi
if grep -q '"verdict": "yes"' "$2"; then exit 0; fi
if grep -q '"verdict": "no"' "$2"; then echo "the judge said no: $(cat "$2")"; exit 1; fi
echo "the answer does not say yes or no"
exit 76
`;

export const files = { ...FILES, 'tools/screens.sh': SCREENS };
export const { spec, design } = base;
export const profile = baseProfile({
  checkers: {
    ...BASE_PROFILE.checkers,
    screens: {
      cmd: 'sh tools/screens.sh {id}', env: null, timeout_s: 60, alone: false,
      judge: { agent: 'greeting-judge', cmd: 'sh tools/screens.sh {id} {answers}', brief: 'Read out.txt in {worktree}. Answer {"verdict": "yes"} or {"verdict": "no"}.' },
    },
  },
});
export const scenarios = [scenario('S-1', 'greeting', { check: { checker: 'screens', ref: 'greeting' } })];

// The judge says yes when the worktree's out.txt says hello, and no otherwise.
export const judge = ({ worktree }) => ({ verdict: /hello/.test(readFileSync(join(worktree, 'out.txt'), 'utf8')) ? 'yes' : 'no' });

export const agents = {
  planner: plan(() => [buildTask('T-001', { title: 'Write the greeting', touches: ['out.txt'], checks: ['S-1'] })]),
  // The first attempt has a typo the judge sees; the second does not.
  worker: ({ task, attempt, worktree, runDir }) => {
    put(worktree, 'out.txt', attempt === 1 ? 'helo\n' : 'hello\n');
    report(runDir, task, attempt, { changed: ['out.txt'] });
  },
  reviewer: approve,
  judge,
  decider: () => { throw new Error('the decider is not expected in the judge run'); },
};
