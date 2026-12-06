import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export function git(cwd, ...args) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (e) {
    const err = (e.stderr || e.message || '').toString().trim();
    throw new Error(`git ${args.join(' ')} failed: ${err}`);
  }
}

export function head(cwd) {
  return git(cwd, 'rev-parse', 'HEAD');
}

// ---- The audit's view of git ----
//
// A worker controls the repository's config, replace refs, exclude files and even the `.git`
// file of its worktree, so everything the audit reads runs through `gitAudit`: no replace
// objects, no system or global config, no fsmonitor or untracked cache, no excludes file, no
// hooks, and, when the run recorded one, an explicit git dir and work tree. `ctx` is the
// worktree path, or `{worktree, git_dir}` (see `auditCtx`).

const AUDIT_FLAGS = ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', 'core.excludesFile=/dev/null', '-c', 'core.hooksPath=/dev/null'];
const auditEnv = () => ({ ...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' });
const NO_EXTERNAL_DIFF = ['--no-ext-diff', '--no-textconv'];

// What the audit passes for a run: its recorded git dir and worktree. A run started before the
// git dir was recorded gets the plain worktree path.
export function auditCtx(run) {
  return run.git_dir ? { worktree: run.worktree, git_dir: run.git_dir } : run.worktree;
}

function whereOf(ctx) {
  if (typeof ctx === 'string') return { cwd: ctx, pre: [] };
  return { cwd: ctx.worktree, pre: ctx.git_dir ? [`--git-dir=${ctx.git_dir}`, `--work-tree=${ctx.worktree}`] : [] };
}

// Returns stdout untouched and tolerates the listed exit codes.
export function gitAudit(ctx, args, okCodes = [0], input, extraEnv = {}) {
  const { cwd, pre } = whereOf(ctx);
  const r = spawnSync('git', [...AUDIT_FLAGS, ...pre, ...args], { cwd, env: { ...auditEnv(), ...extraEnv }, encoding: 'utf8', input, maxBuffer: 256 * 1024 * 1024 });
  if (r.error) throw r.error;
  if (!okCodes.includes(r.status)) throw new Error(`git ${args.join(' ')} failed: ${(r.stderr || '').trim()}`);
  return r.stdout;
}
const gitRaw = gitAudit;

// HEAD as the audit reads it.
export function auditHead(ctx) {
  return gitAudit(ctx, ['rev-parse', 'HEAD']).trim();
}

// A hash of the local config, which a worker could edit to add filters, a work tree or includes.
export function gitConfigHash(ctx, gitDir) {
  const hash = createHash('sha256');
  hash.update(gitAudit(ctx, ['config', '--local', '--list', '-z']));
  const perWorktree = join(gitDir, 'config.worktree');
  hash.update('\0worktree\0');
  if (existsSync(perWorktree)) hash.update(readFileSync(perWorktree));
  return hash.digest('hex');
}

// What a worker may have done to hide changes from the audit.
export function tamperingIn(run) {
  const ctx = auditCtx(run);
  const worktree = run.worktree;
  const out = [];
  for (const ref of gitAudit(ctx, ['for-each-ref', '--format=%(refname)', 'refs/replace/']).split('\n').filter(Boolean)) out.push(ref);
  const path = resolve(worktree, gitAudit(ctx, ['rev-parse', '--git-path', 'info/exclude']).trim());
  if (existsSync(path)) {
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (line.trim() && !line.trimStart().startsWith('#')) out.push(`info/exclude: ${line.trim()}`);
    }
  }
  if (run.git_dir) {
    if (run.git_config_hash && gitConfigHash(ctx, run.git_dir) !== run.git_config_hash) out.push('git config changed since the run started');
    if (!dotGitPointsTo(worktree, run.git_dir)) out.push('.git file does not point at the recorded git dir');
  }
  return out;
}

function dotGitPointsTo(worktree, gitDir) {
  try {
    const dotGit = join(worktree, '.git');
    if (!statSync(dotGit).isFile()) return false;
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'));
    return !!m && realpathSync(resolve(worktree, m[1])) === realpathSync(gitDir);
  } catch { return false; }
}

// Ignore rules come only from the .gitignore files as committed at `since`: a worker's new or
// edited .gitignore must not hide anything. Returns the subset of `paths` those rules ignore.
function ignoredByApproved(ctx, since, paths) {
  if (!paths.length) return new Set();
  const dir = mkdtempSync(join(tmpdir(), 'factory-ignore-'));
  try {
    const env = auditEnv();
    const init = spawnSync('git', [...AUDIT_FLAGS, 'init', '-q'], { cwd: dir, env, encoding: 'utf8' });
    if (init.status !== 0) throw new Error(`git init failed: ${init.stderr}`);
    const files = gitAudit(ctx, ['ls-tree', '-r', '-z', '--name-only', since]).split('\0').filter((f) => f === '.gitignore' || f.endsWith('/.gitignore'));
    for (const f of files) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), gitAudit(ctx, ['cat-file', 'blob', `${since}:${f}`]));
    }
    const r = spawnSync('git', [...AUDIT_FLAGS, 'check-ignore', '--no-index', '--stdin', '-z'], {
      cwd: dir, env, encoding: 'utf8', input: paths.join('\0') + '\0', maxBuffer: 256 * 1024 * 1024,
    });
    if (r.status !== 0 && r.status !== 1) throw new Error(`git check-ignore failed: ${r.stderr}`);
    return new Set(r.stdout.split('\0').filter(Boolean));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Untracked paths the approved .gitignore files do not ignore.
function untrackedFiles(ctx, since) {
  const all = gitAudit(ctx, ['ls-files', '--others', '-z']).split('\0').filter(Boolean);
  const ignored = ignoredByApproved(ctx, since, all);
  return all.filter((p) => !ignored.has(p));
}

// Every path that differs between commit `since` and the working tree: committed, staged,
// unstaged and untracked changes. A rename yields both paths. Ignored files are not listed.
export function changedFiles(ctx, since = 'HEAD') {
  const tracked = gitAudit(ctx, ['diff', ...NO_EXTERNAL_DIFF, '--name-only', '-z', '--no-renames', since, '--']).split('\0');
  return [...new Set([...tracked, ...untrackedFiles(ctx, since)].filter(Boolean))].sort();
}

// The tree of the approved head with every changed path applied, built in a temporary index so
// the worktree's real index is never touched. This is the content a check ran against and the
// content approve commits.
export function treeOf(run) {
  const ctx = auditCtx(run);
  const since = run.approved_head ?? run.base_commit;
  const dir = mkdtempSync(join(tmpdir(), 'factory-index-'));
  try {
    const env = { GIT_INDEX_FILE: join(dir, 'index') };
    gitAudit(ctx, ['read-tree', since], [0], undefined, env);
    const changed = changedFiles(ctx, since);
    if (changed.length) gitAudit(ctx, ['--literal-pathspecs', 'add', '-A', '--', ...changed], [0], undefined, env);
    return gitAudit(ctx, ['write-tree'], [0], undefined, env).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Tracked paths whose index flag (skip-worktree or assume-unchanged) hides edits from git.
export function hiddenFiles(worktree) {
  const out = [];
  for (const entry of gitRaw(worktree, ['ls-files', '-v', '-z']).split('\0')) {
    if (entry.length < 3) continue;
    const tag = entry[0];
    if (tag === 'S' || (tag >= 'a' && tag <= 'z')) out.push(entry.slice(2));
  }
  return out.sort();
}

export function createWorktree(repoRoot, branch, baseCommit, dir) {
  mkdirSync(dirname(dir), { recursive: true });
  const exists = spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repoRoot }).status === 0;
  if (exists) {
    const ancestor = spawnSync('git', ['merge-base', '--is-ancestor', baseCommit, `refs/heads/${branch}`], { cwd: repoRoot }).status === 0;
    if (!ancestor) throw new Error(`branch ${branch} already exists and does not contain base commit ${baseCommit}`);
    git(repoRoot, 'worktree', 'add', dir, branch);
  }
  else git(repoRoot, 'worktree', 'add', '-b', branch, dir, baseCommit);
}

// The patch of the given paths against `since` (default HEAD), untracked files included.
export function diffOf(worktree, paths, since = 'HEAD') {
  if (!paths.length) return '';
  const wanted = new Set(paths);
  const untracked = new Set(untrackedFiles(worktree, since).filter((p) => wanted.has(p)));
  const tracked = paths.filter((p) => !untracked.has(p));
  let out = tracked.length ? gitRaw(worktree, ['--literal-pathspecs', 'diff', ...NO_EXTERNAL_DIFF, since, '--', ...tracked]) : '';
  for (const p of paths.filter((x) => untracked.has(x))) {
    out += gitRaw(worktree, ['diff', ...NO_EXTERNAL_DIFF, '--no-index', '--', '/dev/null', p], [0, 1]);
  }
  return out;
}

// Everything that differs from commit `since`, untracked files and commits made since included,
// as one binary patch. Stages the working tree to see it.
export function patchSince(worktree, since) {
  const hidden = hiddenFiles(worktree);
  if (hidden.length) gitRaw(worktree, ['--literal-pathspecs', 'update-index', '--no-skip-worktree', '--no-assume-unchanged', '--', ...hidden]);
  gitRaw(worktree, ['add', '-A']);
  return gitRaw(worktree, ['diff', ...NO_EXTERNAL_DIFF, '--cached', '--binary', since, '--']);
}

// Puts the working tree and the branch back to `commit`. Ignored files are left alone.
export function resetTo(worktree, commit) {
  gitRaw(worktree, ['reset', '-q', '--hard', commit]);
  gitRaw(worktree, ['clean', '-fdq']);
}

// The parents and tree of a commit, as the audit reads them.
export function commitShape(worktree, commit) {
  const [, ...parents] = gitAudit(worktree, ['rev-list', '--parents', '-n', '1', commit]).trim().split(' ');
  const tree = gitAudit(worktree, ['rev-parse', `${commit}^{tree}`]).trim();
  return { parents, tree };
}

// Paths in one commit.
export function filesInCommit(worktree, commit) {
  return gitRaw(worktree, ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', '--root', commit]).split('\0').filter(Boolean);
}
