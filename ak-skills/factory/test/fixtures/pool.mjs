import { base, lenientProfile, profile, scenario, designFor, buildTask, checkTask, writeTasks, put, report, approve } from './common.mjs';

// Two independent chains for a pool of tasks written at the same time: T-001 and T-002 write a
// check each (under test/a/ and test/b/), then T-003 builds a.txt behind T-001 and T-004 builds
// b.txt behind T-002. With `extra` a fifth task builds c.txt behind T-001, so a failed build has a
// partner for a later round. Everything here is invented content.

export const scenarios = (extra) => [
  scenario('S-1', 'grep -q hello a.txt', { red_first: true }),
  scenario('S-2', 'grep -q hello b.txt', { red_first: true }),
  ...(extra ? [scenario('S-3', 'grep -q hello c.txt')] : []),
];

const OUT = { 'T-001': 'test/a/check.sh', 'T-002': 'test/b/check.sh', 'T-003': 'a.txt', 'T-004': 'b.txt', 'T-005': 'c.txt' };
const BODY = { 'T-001': '#!/bin/sh\ngrep -q hello a.txt\n', 'T-002': '#!/bin/sh\ngrep -q hello b.txt\n' };

export const plan = (extra) => [
  checkTask('T-001', { title: 'Write the first check', touches: ['test/a/'], checks: ['S-1'], after: [] }),
  checkTask('T-002', { title: 'Write the second check', touches: ['test/b/'], checks: ['S-2'], after: [] }),
  buildTask('T-003', { title: 'Build the first file', touches: ['a.txt'], checks: ['S-1'], after: ['T-001'] }),
  buildTask('T-004', { title: 'Build the second file', touches: ['b.txt'], checks: ['S-2'], after: ['T-002'] }),
  ...(extra ? [buildTask('T-005', { title: 'Build the third file', touches: ['c.txt'], checks: ['S-3'], after: ['T-001'] })] : []),
];

// The worker that does the right thing for the plan. A test's `worker` runs first and returns
// true when it handled the attempt itself.
export function doTask({ task, attempt, worktree, runDir }, over = {}) {
  put(worktree, OUT[task], BODY[task] ?? 'hello\n');
  report(runDir, task, attempt, { changed: [OUT[task]], ...over });
}

export function poolFixture({ atOnce = 2, lenient = false, extra = false, worker = null, reviewer = null, usage = null } = {}) {
  const limits = { ...(lenient ? lenientProfile() : profile()).limits, tasks_at_once: atOnce };
  const fixture = {
    files: base.files,
    profile: lenient ? lenientProfile({ limits }) : profile({ limits }),
    spec: base.spec,
    design: designFor(extra ? 'S-1, S-2, S-3' : 'S-1, S-2', 'a.txt, b.txt, c.txt, test/'),
    scenarios: scenarios(extra),
    agents: {
      planner: ({ runDir, mode }) => { if (mode === 'tasks') writeTasks(runDir, plan(extra), []); },
      worker: (ctx) => { if (!worker?.(ctx)) doTask(ctx); },
      reviewer: reviewer ?? approve,
      decider: () => { throw new Error('the decider is not expected in a pool fixture'); },
    },
  };
  if (usage) fixture.usage = usage;
  return fixture;
}
