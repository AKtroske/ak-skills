import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRun } from '../lib/runs.mjs';
import { addGaps } from '../lib/spec.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'cli.mjs');

export function tmpHome() {
  const dir = mkdtempSync(join(tmpdir(), 'factory-home-'));
  process.env.FACTORY_HOME = dir;
  return dir;
}
tmpHome();

export const BASE_PROFILE = {
  branch: { pattern: 'factory/{run}', never_commit: ['main'] },
  ladder: ['haiku', 'sonnet', 'opus'],
  models: { strong: 'opus', small: 'haiku' },
  limits: { tasks_at_once: 1, decisions: 3, repeats: 2, repair_rounds: 2, files_per_task: 8 },
  plan: { design: true },
  review: { perspectives: [] },
  checkers: { cmd: { cmd: '{ref}', env: null, timeout_s: 600, alone: false } },
  standing: [{ id: 'tests', checker: 'cmd', ref: 'node --test', paths: ['src/'] }],
  environments: { local: { start: '', stop: '', health: '', recover: '' } },
  protected: { paths: ['.github/'], commands: ['git push', 'gh pr merge'] },
  context: null,
  pull_request: 'git push -u origin {branch} && gh pr create --title {title} --body-file {body} {draft_flag}',
};

function sh(cwd, ...args) {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

export function tmpRepo(files = {}, profile = BASE_PROFILE) {
  const dir = mkdtempSync(join(tmpdir(), 'factory-repo-'));
  sh(dir, 'init', '-q', '-b', 'main');
  sh(dir, 'config', 'user.name', 'Factory Test');
  sh(dir, 'config', 'user.email', 'factory-test@example.invalid');
  sh(dir, 'config', 'commit.gpgsign', 'false');
  const all = { ...files };
  if (profile !== null) all['.factory/profile.json'] = JSON.stringify(profile, null, 2);
  for (const [rel, body] of Object.entries(all)) {
    const p = join(dir, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
  }
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '--allow-empty', '-m', 'initial');
  return dir;
}

export function factory(args, { cwd, input, env } = {}) {
  const r = spawnSync('node', [CLI, ...args], {
    cwd, input, encoding: 'utf8',
    env: { ...process.env, ...(env || {}) },
  });
  const lines = (r.stdout || '').split('\n').filter((l) => l.trim());
  let json = null;
  try { json = lines.length ? JSON.parse(lines[lines.length - 1]) : null; } catch { json = null; }
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, json };
}

export const SPEC = `# Spec

## R-1 Withdraw a request
A buyer can withdraw a pending request.

## R-2 Empty state
With no requests the list says "No requests".
`;

export const S1 = {
  id: 'S-1', title: 'Withdraw a pending request', kind: 'happy',
  given: 'a pending request', when: 'the buyer withdraws it', then: ['the request is gone'],
  check: { checker: 'cmd', ref: 'true' }, red_first: false, artifact: 'evidence/S-1.json',
};

export const S2 = {
  id: 'S-2', title: 'Empty list', kind: 'edge',
  given: 'no requests', when: 'the list opens', then: ['it says "No requests"'],
  check: { checker: 'cmd', ref: 'true' }, red_first: false, artifact: 'evidence/S-2.json',
};

export const DESIGN = `# Design

## A-1 Request list
Serves: S-1, S-2
Files: src/requests.js, src/ui/

status: complete
`;

export const LOCKED = { spec: SPEC, scenarios: [S1], design: DESIGN, lock: true };

// Creates a run in `repo`, writes the given files, adds gaps, optionally locks it.
export function seedRun(repo, { spec, scenarios, design, gaps, lock, tasks } = {}) {
  const { runDir } = createRun({ cwd: repo, request: 'seeded run' });
  if (spec !== undefined) writeFileSync(join(runDir, 'spec.md'), spec);
  if (scenarios !== undefined) writeFileSync(join(runDir, 'scenarios.json'), JSON.stringify(scenarios, null, 2) + '\n');
  if (design !== undefined) writeFileSync(join(runDir, 'design.md'), design);
  if (tasks !== undefined) writeFileSync(join(runDir, 'tasks.json'), JSON.stringify(tasks, null, 2) + '\n');
  for (const g of gaps || []) addGaps(runDir, g.perspective, [g]);
  if (lock) {
    const r = factory(['lock', '--run', runDir]);
    if (r.code !== 0) throw new Error(`seedRun: lock failed: ${r.stderr}`);
  }
  return runDir;
}

// A build task citing R-1 and checking S-1. Its default touches are private to the id,
// so it passes validation on its own against LOCKED.
export function task(id, overrides = {}) {
  return {
    id, title: `Task ${id}`, cites: ['R-1'], touches: [`src/${id.toLowerCase()}/`], checks: ['S-1'],
    after: [], start: 1, role: 'build', repairs: null, round: null, ...overrides,
  };
}

export function tasksFile(tasks, extra = {}) {
  return { checks: [], tasks, not_built: [], ...extra };
}

// Seeds a locked run (LOCKED plus `parts`), runs `start`, returns where it landed.
export function startedRun(repo, parts = {}) {
  const runDir = seedRun(repo, { ...LOCKED, ...parts });
  const r = factory(['start', '--run', runDir]);
  if (r.code !== 0) throw new Error(`startedRun: start failed: ${r.stderr}`);
  return { runDir, worktree: r.json.worktree, branch: r.json.branch };
}
