import { execFileSync } from 'node:child_process';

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
