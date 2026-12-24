import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BASE_PROFILE, LENIENT_PROFILE, task } from '../helpers.mjs';

// Pieces shared by the whole-run fixtures. Everything here is invented content.

export const FILES = { '.gitignore': 'node_modules/\n', 'README.md': '# Fixture project\n' };

export const profile = (over = {}) => ({
  ...BASE_PROFILE,
  standing: [],
  pull_request: 'echo pr {branch} {base} {title} {body} {draft_flag}',
  ...over,
});

// The same profile for a lenient run, and a strict twin of it, for fixtures that run both ways.
export const lenientProfile = (over = {}) => ({
  ...LENIENT_PROFILE,
  standing: [],
  pull_request: 'echo pr {branch} {base} {title} {body} {draft_flag}',
  ...over,
});
export const strictProfile = (over = {}) => profile(over);

export const SPEC = `# Spec

## Summary

The build writes a greeting file and a marker file.

## Problem

Nothing writes the greeting file or the marker file today.

## Scope

- In: the two files.
- Out: anything else.

\`\`\`flow
Build -> out.txt
Build -> wired.txt
\`\`\`

## R-1 Greeting file

*The build writes a greeting to out.txt.*

#### Acceptance criteria

- The file out.txt holds the greeting.

## R-2 Wiring marker

*The build also leaves a wired.txt marker.*

#### Acceptance criteria

- The file wired.txt exists after the build.
`;

export const designFor = (serves = 'S-1', files = 'out.txt, test/') => `# Design

\`\`\`flow
Build -> out.txt
\`\`\`

## A-1 Greeting
Serves: ${serves}
Files: ${files}

status: complete
`;

export const scenario = (id, ref, over = {}) => ({
  id, title: `Scenario ${id}`, kind: 'happy', covers: ['R-1', 'R-2'], given: 'an empty project', when: 'the build runs',
  then: [`the check for ${id} passes`], check: { checker: 'cmd', ref }, red_first: false, artifact: `evidence/${id}.json`, ...over,
});

export const S1 = scenario('S-1', 'grep -q hello out.txt', { red_first: true });

// The test a check task writes. Weakening it is what the audit exists to catch.
export const CHECK_SH = '#!/bin/sh\ngrep -q hello out.txt\n';

export function put(worktree, rel, text) {
  const path = join(worktree, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

export function report(runDir, id, attempt, over = {}) {
  const dir = join(runDir, 'tasks', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `report-${attempt}.json`), `${JSON.stringify({
    changed: [], could_not_do: [], context_missing: [], facts: [], question: null, status: 'done', ...over,
  }, null, 2)}\n`);
}

export const approve = () => ({ verdict: 'approve', findings: [], question: null });

export const buildTask = (id, over = {}) => task(id, { cites: ['R-1'], role: 'build', ...over });
export const checkTask = (id, over = {}) => task(id, { cites: ['R-1'], role: 'check', ...over });

export function writeTasks(runDir, tasks, checks = []) {
  writeFileSync(join(runDir, 'tasks.json'), `${JSON.stringify({ checks, tasks, not_built: [] }, null, 2)}\n`);
}

// The plan every simple fixture shares: a check task, then a build task behind it.
export const basicTasks = () => [
  checkTask('T-001', { title: 'Write the check', touches: ['test/'], checks: ['S-1'], after: [] }),
  buildTask('T-002', { title: 'Write the greeting', touches: ['out.txt'], checks: ['S-1'], after: ['T-001'] }),
];

// The pass after the build rewrites the draft from the validated plan, as every fresh planner
// dispatch does. A fixture about what a draft the worker edited can do turns the pass off.
export const withoutPass = (profile) => ({ ...profile, limits: { ...profile.limits, reconcile: 0 } });

export function plan(tasks, checks) {
  return ({ runDir, mode }) => { if (mode === 'tasks') writeTasks(runDir, tasks(), checks); };
}

// A worker that does the right thing for the basic plan.
export function basicWorker({ task: id, attempt, worktree, runDir }) {
  if (id === 'T-001') { put(worktree, 'test/check.sh', CHECK_SH); report(runDir, id, attempt, { changed: ['test/check.sh'] }); }
  if (id === 'T-002') { put(worktree, 'out.txt', 'hello\n'); report(runDir, id, attempt, { changed: ['out.txt'] }); }
}

export const base = {
  files: FILES,
  profile: profile(),
  spec: SPEC,
  design: designFor(),
  scenarios: [S1],
};
