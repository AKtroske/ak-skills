import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { readJson, writeJsonAtomic, writeTextAtomic, sha256File } from './fsx.mjs';
import { git, head } from './git.mjs';
import { profilePath } from './profile.mjs';

export function factoryHome() {
  return process.env.FACTORY_HOME || join(homedir(), '.factory');
}

function slugOf(request) {
  return request.toLowerCase().split(/\s+/).map((w) => w.replace(/[^a-z0-9]/g, '')).filter(Boolean).slice(0, 4).join('-') || 'run';
}

function stamp(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

export function createRun({ cwd, request }) {
  const repoRoot = git(cwd, 'rev-parse', '--show-toplevel');
  const repo = basename(repoRoot);
  const now = new Date();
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
