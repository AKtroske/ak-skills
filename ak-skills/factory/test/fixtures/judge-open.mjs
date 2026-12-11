import { put, report } from './common.mjs';
import * as loop from './judge-loop.mjs';

// The judge's answer says neither yes nor no, so the check asks again and the question stays open.
export const { files, spec, design, profile, scenarios } = loop;

export const agents = {
  ...loop.agents,
  worker: ({ task, attempt, worktree, runDir }) => {
    put(worktree, 'out.txt', 'hello\n');
    report(runDir, task, attempt, { changed: ['out.txt'] });
  },
  judge: () => ({ verdict: 'unsure', note: 'the screen is too small to tell' }),
};
