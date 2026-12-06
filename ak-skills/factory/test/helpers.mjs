import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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

// Added to in later tasks.
export function seedRun(repo, parts = {}) {
  throw new Error('seedRun is not implemented yet');
}
