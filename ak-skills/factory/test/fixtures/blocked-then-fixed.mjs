import * as blocked from './blocked.mjs';
import { scenario } from './common.mjs';

// The blocked run, with an environment a person can fix: the check reports blocked (exit 75)
// until a marker file exists beside the worktree. After the fix, `factory next --resume` carries on.
export const { files, spec, design, profile, agents } = blocked;
export const scenarios = [scenario('S-1', 'test -f ../env-ok || exit 75')];
