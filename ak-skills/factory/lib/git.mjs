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

// Every path that differs between commit `since` and the working tree: committed, staged,
// unstaged and untracked changes. A rename yields both paths. Ignored files are not listed.
export function changedFiles(worktree, since = 'HEAD') {
  const tracked = gitRaw(worktree, ['diff', '--name-only', '-z', '--no-renames', since, '--']).split('\0');
  const untracked = gitRaw(worktree, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0');
  return [...new Set([...tracked, ...untracked].filter(Boolean))].sort();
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
  const untracked = new Set(gitRaw(worktree, ['--literal-pathspecs', 'ls-files', '--others', '--exclude-standard', '-z', '--', ...paths]).split('\0').filter(Boolean));
  const tracked = paths.filter((p) => !untracked.has(p));
  let out = tracked.length ? gitRaw(worktree, ['--literal-pathspecs', 'diff', since, '--', ...tracked]) : '';
  for (const p of paths.filter((x) => untracked.has(x))) {
    out += gitRaw(worktree, ['diff', '--no-index', '--', '/dev/null', p], [0, 1]);
  }
  return out;
}

// Everything that differs from commit `since`, untracked files and commits made since included,
// as one binary patch. Stages the working tree to see it.
export function patchSince(worktree, since) {
  const hidden = hiddenFiles(worktree);
  if (hidden.length) gitRaw(worktree, ['--literal-pathspecs', 'update-index', '--no-skip-worktree', '--no-assume-unchanged', '--', ...hidden]);
  gitRaw(worktree, ['add', '-A']);
  return gitRaw(worktree, ['diff', '--cached', '--binary', since, '--']);
}

// Puts the working tree and the branch back to `commit`. Ignored files are left alone.
export function resetTo(worktree, commit) {
  gitRaw(worktree, ['reset', '-q', '--hard', commit]);
  gitRaw(worktree, ['clean', '-fdq']);
}

// The commit ids on HEAD after `since` whose message carries every given line, newest first.
export function commitsWithLines(worktree, since, lines) {
  const args = ['log', '--format=%H', '--all-match', ...lines.map((l) => `--grep=^${l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`), `${since}..HEAD`];
  return gitRaw(worktree, args).split('\n').filter(Boolean);
}

// Paths in one commit.
export function filesInCommit(worktree, commit) {
  return gitRaw(worktree, ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', '--root', commit]).split('\0').filter(Boolean);
}
