import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { readJson, writeJsonAtomic, writeTextAtomic, sha256File, markdownTokens } from './fsx.mjs';
import { git, head, createWorktree, gitConfigHash, onBranchAt, newestBase, commitsBetween, isAncestor } from './git.mjs';
import { profilePath, loadRunProfile } from './profile.mjs';

export function factoryHome() {
  return process.env.FACTORY_HOME || join(homedir(), '.factory');
}

function slugOf(request) {
  return request.toLowerCase().split(/\s+/).slice(0, 4).map((w) => w.replace(/[^a-z0-9]/g, '')).filter(Boolean).join('-') || 'run';
}

function stamp(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

// The format of spec.md and scenarios.json that new runs are written in. A run.json without
// `spec_format` was started before the field existed and is format 1: the validation rules
// added with format 2 do not apply to it. Format 3 adds the state sketches of `ui` surfaces.
export const SPEC_FORMAT = 3;

export function specFormat(run) {
  const f = run?.spec_format;
  return Number.isInteger(f) && f >= 1 ? f : 1;
}

// How a run builds. A run that never recorded a mode started before there was one: strict.
export function buildMode(run) {
  return run?.build_mode ?? 'strict';
}

export const isLenient = (run) => buildMode(run) === 'lenient';

export function createRun({ cwd, request, now = new Date() }) {
  const repoRoot = git(cwd, 'rev-parse', '--show-toplevel');
  const repo = basename(repoRoot);
  const base = `${stamp(now)}-${slugOf(request)}`;
  const parent = join(factoryHome(), 'runs', repo);
  mkdirSync(parent, { recursive: true });
  let runId = base;
  for (let n = 2; existsSync(join(parent, runId)); n++) runId = `${base}-${n}`;
  const runDir = join(parent, runId);
  mkdirSync(runDir);
  writeTextAtomic(join(runDir, 'request.md'), request.endsWith('\n') ? request : request + '\n');
  const pp = profilePath(repoRoot);
  saveRun(runDir, {
    run_id: runId,
    repo,
    repo_root: repoRoot,
    base_commit: head(repoRoot),
    base_branch: git(repoRoot, 'rev-parse', '--abbrev-ref', 'HEAD'),
    profile_digest: existsSync(pp) ? sha256File(pp) : null,
    spec_format: SPEC_FORMAT,
    stage: 'spec',
    branch: null,
    worktree: null,
    end_state: null,
    halt: null,
    created: now.toISOString(),
  });
  return { runId, runDir };
}

// Accepts a run id or a path; reads the flag value, else FACTORY_RUN.
export function resolveRun(flagOrEnv) {
  const v = flagOrEnv || process.env.FACTORY_RUN;
  if (!v) throw new Error('no run given: pass --run <id|path> or set FACTORY_RUN');
  if (v.includes('/') || existsSync(join(v, 'run.json'))) {
    const p = resolve(v);
    if (!existsSync(join(p, 'run.json'))) throw new Error(`no run at ${p}`);
    return p;
  }
  const runsDir = join(factoryHome(), 'runs');
  if (existsSync(runsDir)) {
    for (const repo of readdirSync(runsDir)) {
      const p = join(runsDir, repo, v);
      if (statSync(join(runsDir, repo)).isDirectory() && existsSync(join(p, 'run.json'))) return p;
    }
  }
  throw new Error(`run not found: ${v}`);
}

export function loadRun(runDir) {
  const run = readJson(join(runDir, 'run.json'));
  if (!run) throw new Error(`no run.json in ${runDir}`);
  return run;
}

export function saveRun(runDir, run) {
  writeJsonAtomic(join(runDir, 'run.json'), run);
}

// Creates the run's branch and worktree from the base commit and moves the run to
// stage `run`. Calling it again returns the same values.
// The commit the audit measures a task against: where approved work ends. A run started
// before the field existed has approved nothing yet, so it falls back to the base commit.
export function approvedHead(run) {
  return run.approved_head ?? run.base_commit;
}

// The branch checked out in the repository: the pull request's base when the profile names none.
function startBranch(repoRoot) {
  let name = '';
  try { name = git(repoRoot, 'symbolic-ref', '--short', '-q', 'HEAD'); } catch { name = ''; }
  if (!name) throw new Error('the repository HEAD is detached, so the pull request has no base branch; check out a branch or set pull_request.base in .factory/profile.json');
  return name;
}

// The most changed paths a base move lists.
const GROUNDED_LIMIT = 50;

// The paths changed between two commits that the run's grounding.md names, as a code span
// (`path:12-40`, `path:12`) or a bare word. Sorted, and cut at GROUNDED_LIMIT.
function groundedChanged(run, runDir, from, to) {
  const file = join(runDir, 'grounding.md');
  if (!existsSync(file)) return [];
  const changed = new Set(git(run.repo_root, 'diff', '--name-only', '--no-ext-diff', '--no-renames', from, to).split('\n').filter(Boolean));
  const named = new Set();
  for (const t of markdownTokens(readFileSync(file, 'utf8'))) {
    const p = t.trim().replace(/^`+|`+$/g, '').replace(/:\d+(-\d+)?$/, '').replace(/^\.\//, '');
    if (changed.has(p)) named.add(p);
  }
  return [...named].sort().slice(0, GROUNDED_LIMIT);
}

// What moved since the spec was started, or null when nothing did. `fetch: false` reads refs only.
export function baseMove(run, runDir, { fetch = true } = {}) {
  const from = run.base_commit;
  const { commit: to, source } = newestBase(run.repo_root, from, run.base_branch, { fetch });
  if (to === from) return null;
  const rewritten = !isAncestor(run.repo_root, from, to);
  return {
    from, to, source,
    commits: rewritten ? null : commitsBetween(run.repo_root, from, to),
    rewritten,
    grounded_changed: groundedChanged(run, runDir, from, to),
  };
}

export function startRun(runDir) {
  const run = loadRun(runDir);
  if (run.stage !== 'locked' && run.stage !== 'run') throw new Error(`cannot start a run in stage ${run.stage}; lock it first`);
  const profile = loadRunProfile(runDir, run);
  const branch = profile.branch.pattern.replaceAll('{run}', run.run_id);
  if ((profile.branch.never_commit ?? []).includes(branch)) throw new Error(`branch ${branch} is in never_commit`);
  const prBase = run.pr_base ?? profile.pull_request.base ?? startBranch(run.repo_root);
  const worktree = join(factoryHome(), 'worktrees', run.repo, run.run_id);
  const fresh = !existsSync(worktree);
  // The first start builds from the newest commit of the base branch, not the spec-time one. A
  // resume never moves the base. The move is saved before the worktree exists.
  if (fresh) {
    const move = baseMove(run, runDir);
    if (move) {
      run.base_commit = move.to;
      run.base_moved = move;
      saveRun(runDir, run);
    }
  }
  if (fresh) createWorktree(run.repo_root, branch, run.base_commit, worktree);
  // The baseline is the recorded approved head, else the base commit; never what the worktree
  // happens to hold, which an existing branch could have filled with unapproved commits.
  const approved = approvedHead(run);
  const actual = head(worktree);
  if (!onBranchAt(run.git_dir ? { worktree, git_dir: run.git_dir } : worktree, branch, approved)) {
    throw new Error(`worktree ${worktree} is at ${actual} (on ${git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD')}) but must be on branch ${branch} at the approved head ${approved}; refusing to start. Remove the worktree and branch ${branch} if they are stale`);
  }
  // The audit pins the git dir and config as they were when the worktree was created. A run that
  // started before this was recorded keeps working without it.
  const pinned = {};
  if (fresh) {
    pinned.git_dir = git(worktree, 'rev-parse', '--absolute-git-dir');
    pinned.git_config_hash = gitConfigHash({ worktree, git_dir: pinned.git_dir }, pinned.git_dir);
  }
  // The mode is written once, at the first start, from the frozen profile; a resume leaves it.
  const mode = run.stage === 'locked' && run.build_mode === undefined ? { build_mode: profile.build.mode } : {};
  const next = { ...run, stage: 'run', branch, worktree, approved_head: approved, pr_base: prBase, ...pinned, ...mode };
  if (JSON.stringify(next) !== JSON.stringify(run)) saveRun(runDir, next);
  return { branch, worktree };
}
