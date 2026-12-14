import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRun } from '../lib/runs.mjs';
import { addGaps } from '../lib/spec.mjs';
import { loadRun, approvedHead } from '../lib/runs.mjs';
import { treeOf } from '../lib/git.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'cli.mjs');

export function tmpHome() {
  const dir = mkdtempSync(join(tmpdir(), 'factory-home-'));
  process.env.FACTORY_HOME = dir;
  return dir;
}
tmpHome();

// Pinned strict: the tests built on this profile describe strict behaviour. A lenient profile is
// `LENIENT_PROFILE`, below.
export const BASE_PROFILE = {
  build: { mode: 'strict' },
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
  pull_request: 'git push -u origin {branch} && gh pr create --base {base} --head {branch} --title {title} --body-file {body} {draft_flag}',
};

// The same profile for a lenient run: no limit on rulings unless a test sets one.
export const LENIENT_PROFILE = (() => {
  const { limits: { decisions: _unset, ...limits }, ...rest } = BASE_PROFILE;
  return { ...rest, build: { mode: 'lenient' }, limits };
})();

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

## Summary

Buyers can withdraw requests and see an empty list.

## Problem

Buyers cannot take back a request they no longer want.

## Scope

- In: withdrawing a pending request.
- Out: editing a request.

\`\`\`flow
Buyer -> Request list: withdraws a request
Request list -> Buyer: shows the list
\`\`\`

## R-1 Withdraw a request

*A buyer can withdraw a pending request.*

#### Acceptance criteria

- A pending request has a Withdraw action.
- A withdrawn request leaves the list.

## R-2 Empty state

*With no requests the list says so.*

#### Acceptance criteria

- The empty list says "No requests".
`;

export const S1 = {
  id: 'S-1', title: 'Withdraw a pending request', kind: 'happy', covers: ['R-1', 'R-2'],
  given: 'a pending request', when: 'the buyer withdraws it', then: ['the request is gone'],
  check: { checker: 'cmd', ref: 'true' }, red_first: false, artifact: 'evidence/S-1.json',
};

export const S2 = {
  id: 'S-2', title: 'Empty list', kind: 'edge', covers: ['R-2'],
  given: 'no requests', when: 'the list opens', then: ['it says "No requests"'],
  check: { checker: 'cmd', ref: 'true' }, red_first: false, artifact: 'evidence/S-2.json',
};

export const DESIGN = `# Design

\`\`\`flow
Request list -> Store
\`\`\`

## A-1 Request list
Serves: S-1, S-2
Files: src/requests.js, src/ui/

status: complete
`;

export const LOCKED = { spec: SPEC, scenarios: [S1], design: DESIGN, lock: true };

// Writes `tasks` as the planner's draft and, unless `validated` is false, also as the validated
// copy the run reads its plan from, as a passing `factory validate tasks` leaves them. An
// unvalidated draft is written as the planner's, under an open planner dispatch.
export function writePlan(runDir, tasks, { validated = true } = {}) {
  const text = JSON.stringify(tasks, null, 2) + '\n';
  writeFileSync(join(runDir, 'tasks.json'), text);
  if (validated) writeFileSync(join(runDir, 'tasks-validated.json'), text);
  else openPlannerDispatch(runDir);
}

export function openPlannerDispatch(runDir, mode = 'tasks', round = null) {
  writeFileSync(join(runDir, 'plan-dispatch.json'), JSON.stringify({ open: true, mode, round }) + '\n');
}

// Creates a run in `repo`, writes the given files, adds gaps, optionally locks it.
// `format1` seeds a run as one started before spec_format existed, for specs in the old shape.
export function seedRun(repo, { spec, scenarios, design, gaps, lock, tasks, validated = true, format1 = false } = {}) {
  const { runDir } = createRun({ cwd: repo, request: 'seeded run' });
  if (format1) {
    const run = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'));
    delete run.spec_format;
    writeFileSync(join(runDir, 'run.json'), JSON.stringify(run, null, 2) + '\n');
  }
  if (spec !== undefined) writeFileSync(join(runDir, 'spec.md'), spec);
  if (scenarios !== undefined) writeFileSync(join(runDir, 'scenarios.json'), JSON.stringify(scenarios, null, 2) + '\n');
  if (design !== undefined) writeFileSync(join(runDir, 'design.md'), design);
  if (tasks !== undefined) writePlan(runDir, tasks, { validated });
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

// ---- Seeded task attempts ----

const AUDIT_OK = { ok: true, outside: [], protected: [], lock_ok: true, head_moved: false, hidden: [], tampered: [] };
const REPORT_OK = { changed: [], could_not_do: [], context_missing: [], facts: [], question: null, status: 'done' };

function putJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
}

// Writes the files attempt `n` of a task leaves behind, with the shapes the real verbs write.
// `report`, `checks` and `review` are omitted, `true`/a verdict string, or an object of overrides.
export function fakeAttempt(runDir, taskId, n, { rung = 1, report, checks, review } = {}) {
  const dir = join(runDir, 'tasks', taskId);
  const written = [];
  const put = (name, value) => { putJson(join(dir, name), value); written.push(join(dir, name)); };
  mkdirSync(dir, { recursive: true });
  const packet = join(dir, `packet-${n}.md`);
  writeFileSync(packet, `<!-- rung: ${rung} -->\n\n# Packet ${n}\n`);
  written.push(packet);
  if (report !== undefined) put(`report-${n}.json`, { ...REPORT_OK, ...(report === true ? {} : report) });
  if (checks !== undefined) {
    const o = typeof checks === 'string' ? { verdict: checks } : checks === true ? {} : checks;
    const run = loadRun(runDir);
    let tree = null;
    try { tree = treeOf(run); } catch { /* no worktree yet */ }
    put(`checks-${n}.json`, {
      task: taskId, attempt: n, approved_head: approvedHead(run), tree, commit: null, dirty: false,
      results: [], standing: [], audit: { ...AUDIT_OK, ...(o.audit || {}) },
      verdict: 'pass', fingerprint: `fp-${taskId}-${n}`,
      ...Object.fromEntries(Object.entries(o).filter(([k]) => k !== 'audit')),
    });
  }
  if (review !== undefined) {
    const o = typeof review === 'string' ? { verdict: review } : review;
    // Like `record review`, the review carries the tree of this attempt's checks.
    const saw = checks === undefined ? null : JSON.parse(readFileSync(join(dir, `checks-${n}.json`), 'utf8')).tree;
    put(`review-${n}.json`, { verdict: 'approve', findings: [], question: null, tree: saw, ...o });
  }
}

// Writes the next decision file of a task, stamped like `record decision` with the attempt the
// task is on (its highest packet).
export function fakeDecision(runDir, taskId, decision) {
  const dir = join(runDir, 'tasks', taskId);
  mkdirSync(dir, { recursive: true });
  const j = readdirSync(dir).filter((f) => /^decision-\d+\.json$/.test(f)).length + 1;
  const attempt = Math.max(0, ...readdirSync(dir).map((f) => Number(/^packet-(\d+)\.md$/.exec(f)?.[1])).filter(Number.isInteger));
  putJson(join(dir, `decision-${j}.json`), { cause: 'code', action: 'decide', text: 'try another way', rejected: [], attempt, ...decision });
}
