import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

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

// Like `git`, but returns stdout untouched and tolerates the listed exit codes.
function gitRaw(cwd, args, okCodes = [0]) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.error) throw r.error;
  if (!okCodes.includes(r.status)) throw new Error(`git ${args.join(' ')} failed: ${(r.stderr || '').trim()}`);
  return r.stdout;
}

// Every path that differs from HEAD in the working tree, tracked or untracked.
// A rename yields both paths. Ignored files are not listed.
export function changedFiles(worktree) {
  const parts = gitRaw(worktree, ['status', '--porcelain=v1', '-z', '-uall']).split('\0');
  const out = new Set();
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    out.add(entry.slice(3));
    if (entry[0] === 'R' || entry[0] === 'C' || entry[1] === 'R' || entry[1] === 'C') {
      const from = parts[++i];
      if (from) out.add(from);
    }
  }
  return [...out].sort();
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

// The patch of the given paths against HEAD, untracked files included.
export function diffOf(worktree, paths) {
  if (!paths.length) return '';
  const untracked = new Set(gitRaw(worktree, ['--literal-pathspecs', 'ls-files', '--others', '--exclude-standard', '-z', '--', ...paths]).split('\0').filter(Boolean));
  const tracked = paths.filter((p) => !untracked.has(p));
  let out = tracked.length ? gitRaw(worktree, ['--literal-pathspecs', 'diff', 'HEAD', '--', ...tracked]) : '';
  for (const p of paths.filter((x) => untracked.has(x))) {
    out += gitRaw(worktree, ['diff', '--no-index', '--', '/dev/null', p], [0, 1]);
  }
  return out;
}
