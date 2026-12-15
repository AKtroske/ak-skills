import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';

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

const AUDIT_FLAGS = ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', 'core.excludesFile=/dev/null', '-c', 'core.hooksPath=/dev/null',
  // Stat-comparison settings a worker could weaken to make an edit look unchanged.
  '-c', 'core.checkStat=default', '-c', 'core.trustctime=true', '-c', 'core.ignoreStat=false'];
// The caller's own GIT_* variables (GIT_DIR, GIT_INDEX_FILE, GIT_CONFIG_*...) never reach the audit.
const auditEnv = () => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))),
  GIT_NO_REPLACE_OBJECTS: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
});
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

// For the few writes that need the user's normal config (a commit identity) but must never run
// a hook: explicit git dir and work tree, hooks off, everything else as the user has it.
export function gitHookless(ctx, args) {
  const { cwd, pre } = whereOf(ctx);
  const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...pre, ...args], { cwd, encoding: 'utf8' });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${(r.stderr || '').trim()}`);
  return r.stdout.trim();
}

// True when HEAD is on refs/heads/<branch> and that branch is at `commit`.
export function onBranchAt(ctx, branch, commit) {
  const ref = gitAudit(ctx, ['symbolic-ref', '-q', 'HEAD'], [0, 1]).trim();
  if (ref !== `refs/heads/${branch}`) return false;
  const tip = gitAudit(ctx, ['rev-parse', '--verify', '-q', ref], [0, 1]).trim();
  return tip === commit && auditHead(ctx) === commit;
}

// HEAD as the audit reads it.
export function auditHead(ctx) {
  return gitAudit(ctx, ['rev-parse', 'HEAD']).trim();
}

// A hash of the local config, which a worker could edit to add filters, a work tree or includes.
// Config keys that can change what a git read prints: filters, diff drivers, includes, and the
// handful of core settings that move the work tree or the rules. Everything else (remotes,
// upstreams, identity) is the user's to change during a run.
const RELEVANT_KEY = /^(filter\.|diff\.|include\.|includeif\.|core\.(worktree|attributesfile|fsmonitor|excludesfile|hookspath|bare|sparsecheckout)$)/i;

export function gitConfigHash(ctx, gitDir) {
  const hash = createHash('sha256');
  const entries = gitAudit(ctx, ['config', '--local', '--list', '-z']).split('\0').filter((e) => RELEVANT_KEY.test(e.split('\n')[0]));
  hash.update(entries.map((e) => `${e.split('\n')[0].toLowerCase()}\n${e.slice(e.indexOf('\n') + 1)}`).sort().join('\0'));
  const perWorktree = join(gitDir, 'config.worktree');
  hash.update('\0worktree\0');
  if (existsSync(perWorktree)) hash.update(readFileSync(perWorktree));
  return hash.digest('hex');
}

// What a worker may have done to change what the audit sees. info/exclude and global excludes
// need no check: ignore rules come only from the approved .gitignore files.
export function tamperingIn(run) {
  const ctx = auditCtx(run);
  const worktree = run.worktree;
  const out = [];
  for (const ref of gitAudit(ctx, ['for-each-ref', '--format=%(refname)', 'refs/replace/']).split('\n').filter(Boolean)) out.push(ref);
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
    if (changed.length) gitAudit(ctx, ['--literal-pathspecs', 'add', '-A', '-f', '--', ...changed], [0], undefined, env);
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

// ---- The newest commit of a base branch ----

const quiet = (cwd, ...args) => spawnSync('git', args, { cwd, encoding: 'utf8' });

// The commit refs/heads/<name> points at, or null when there is no such local branch.
export function branchTip(repoRoot, name) {
  const r = quiet(repoRoot, 'rev-parse', '--verify', '--quiet', `refs/heads/${name}^{commit}`);
  return r.status === 0 ? r.stdout.trim() : null;
}

// True when `a` is `b` or one of its ancestors.
export function isAncestor(repoRoot, a, b) {
  return quiet(repoRoot, 'merge-base', '--is-ancestor', a, b).status === 0;
}

// The commits in from..to, or null when `from` is not an ancestor of `to`.
export function commitsBetween(repoRoot, from, to) {
  if (!isAncestor(repoRoot, from, to)) return null;
  return Number(git(repoRoot, 'rev-list', '--count', `${from}..${to}`));
}

// The upstream of a local branch as {remote, ref (its branch name there), tracking (the local
// ref that mirrors it)}, or null when it has none. Reads config and refs only.
export function upstreamOf(repoRoot, name) {
  if (name.startsWith('-')) return null;
  const tracking = quiet(repoRoot, 'rev-parse', '--symbolic-full-name', `${name}@{upstream}`);
  if (tracking.status !== 0) return null;
  const remote = quiet(repoRoot, 'config', '--get', `branch.${name}.remote`).stdout.trim();
  const merge = quiet(repoRoot, 'config', '--get', `branch.${name}.merge`).stdout.trim();
  if (!remote || !merge.startsWith('refs/heads/')) return null;
  return { remote, ref: merge.slice('refs/heads/'.length), tracking: tracking.stdout.trim() };
}

// The commit an upstream's tracking ref points at, or null.
export function trackingTip(repoRoot, tracking) {
  const r = quiet(repoRoot, 'rev-parse', '--verify', '--quiet', `${tracking}^{commit}`);
  return r.status === 0 ? r.stdout.trim() : null;
}

// Refreshes one upstream branch. It never asks for a password, gives up after 20 seconds and
// ignores every failure: the run goes on with what is on disk. A remote of "." is this repository.
export function fetchUpstream(repoRoot, up) {
  if (up.remote === '.') return;
  // Names come from git config: never let one read as an option or hold odd characters.
  const unsafe = (v) => v.startsWith('-') || /[\s\x00-\x1f\x7f]/.test(v);
  if (unsafe(up.remote) || unsafe(up.ref)) return;
  spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', 'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', up.remote, up.ref], {
    cwd: repoRoot, stdio: 'ignore', timeout: 20000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
}

// The newest commit of the branch a run was specified on: its local tip, or the upstream's tip
// when the local branch is only behind it. Only reads refs and, when asked, fetches. Never moves
// the branch. `reason` says why the recorded commit stays: `detached` or `branch-gone`.
export function newestBase(repoRoot, recorded, branchName, { fetch = true } = {}) {
  if (!branchName || branchName === 'HEAD') return { commit: recorded, source: null, reason: 'detached' };
  const local = branchTip(repoRoot, branchName);
  if (!local) return { commit: recorded, source: null, reason: 'branch-gone' };
  const up = upstreamOf(repoRoot, branchName);
  if (up) {
    if (fetch) fetchUpstream(repoRoot, up);
    const remote = trackingTip(repoRoot, up.tracking);
    if (remote && remote !== local && isAncestor(repoRoot, local, remote)) return { commit: remote, source: 'upstream', reason: null };
  }
  return { commit: local, source: 'local', reason: null };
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

// Everything that differs from the approved head, as one binary patch: the diff against the
// same tree `treeOf` builds, so it holds exactly the paths `changedFiles` reports.
export function parkPatch(run) {
  const ctx = auditCtx(run);
  const since = run.approved_head ?? run.base_commit;
  return gitAudit(ctx, ['diff', ...NO_EXTERNAL_DIFF, '--binary', since, treeOf(run), '--']);
}

// The changes to the given paths only, as one binary patch: the approved head against `tree` (by
// default the tree `treeOf` builds from the worktree). Empty for no paths. A pool lifts each
// task's files out of the shared tree with this, so a path never means a pattern.
export function patchOf(run, paths, tree = treeOf(run)) {
  if (!paths.length) return '';
  const since = run.approved_head ?? run.base_commit;
  return gitAudit(auditCtx(run), ['--literal-pathspecs', 'diff', ...NO_EXTERNAL_DIFF, '--binary', '--no-renames', since, tree, '--', ...paths]);
}

// Puts a patch made by `parkPatch` back into the worktree: tracked changes and new files, all or
// nothing, with no hooks and none of the user's config. Returns false, with the worktree as it
// was, when the patch does not apply cleanly.
export function applyPatch(run, patch) {
  try {
    gitAudit(auditCtx(run), ['apply', '--whitespace=nowarn'], [0], patch);
    return true;
  } catch { return false; }
}

// True when the worktree already holds every change of the patch: taking it back out would apply
// cleanly. A repeat after a crash uses this to tell work that is in the tree from work that is not.
export function patchIsIn(run, patch) {
  try {
    gitAudit(auditCtx(run), ['apply', '--reverse', '--check', '--whitespace=nowarn'], [0], patch);
    return true;
  } catch { return false; }
}

// Is `path`'s parent directory really inside the worktree (no symlink leads out of it)?
function parentInside(worktree, path) {
  try {
    const root = realpathSync(worktree);
    const parent = realpathSync(dirname(join(worktree, path)));
    return parent === root || parent.startsWith(root + sep);
  } catch { return false; }
}

// Puts HEAD back on the run branch at the approved head, resets tracked files, and deletes the
// paths `changedFiles` reports that the approved tree does not contain, whatever the index says,
// and the directories that leaves empty. The deletes come first, and none follows a symlink out
// of the worktree: such a path is skipped and returned. Files the approved .gitignore files
// ignore are left alone; there is no `git clean`.
export function restoreWorktree(run) {
  const ctx = auditCtx(run);
  const since = run.approved_head ?? run.base_commit;
  const approved = new Set(gitAudit(ctx, ['ls-tree', '-r', '--name-only', '-z', since]).split('\0').filter(Boolean));
  const doomed = changedFiles(ctx, since).filter((p) => !approved.has(p));
  const skipped = [];
  for (const p of doomed) {
    if (!existsSync(join(run.worktree, p)) && !lstatOk(join(run.worktree, p))) continue;
    if (!parentInside(run.worktree, p)) { skipped.push(p); continue; }
    rmSync(join(run.worktree, p), { force: true });
    for (let dir = dirname(join(run.worktree, p)); dir !== run.worktree; dir = dirname(dir)) {
      if (!parentInside(run.worktree, relative(run.worktree, dir)) || lstatSync(dir).isSymbolicLink() || readdirSync(dir).length) break;
      rmdirSync(dir);
    }
  }
  const hidden = hiddenFiles(ctx);
  if (hidden.length) gitAudit(ctx, ['--literal-pathspecs', 'update-index', '--no-skip-worktree', '--no-assume-unchanged', '--', ...hidden]);
  gitAudit(ctx, ['update-ref', `refs/heads/${run.branch}`, since]);
  gitAudit(ctx, ['symbolic-ref', 'HEAD', `refs/heads/${run.branch}`]);
  gitAudit(ctx, ['reset', '-q', '--hard', since]);
  return { skipped };
}

function lstatOk(path) {
  try { lstatSync(path); return true; } catch { return false; }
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
