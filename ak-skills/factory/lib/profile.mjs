import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, sha256File } from './fsx.mjs';

export const REQUIRED_SECTIONS = ['branch', 'ladder', 'limits', 'checkers', 'standing', 'environments', 'protected', 'pull_request'];

// `replans` is how many times the planner may correct one task's paths during the run.
const DEFAULT_LIMITS = { tasks_at_once: 1, decisions: 3, repeats: 2, repair_rounds: 2, files_per_task: 8, replans: 2 };

// When tasks are reviewed: `every` has the reviewer judge each attempt whose checks pass;
// `final` commits such an attempt at once and has the reviewer judge the whole change once.
export const REVIEW_TASKS = ['every', 'final'];

export class ProfileError extends Error {
  constructor(message, missing) {
    super(message);
    this.name = 'ProfileError';
    this.missing = missing;
  }
}

export const PR_PLACEHOLDERS = /\{(branch|base|title|body|draft_flag)\}/g;

// `pull_request` is the command, or `{ command, base }` where `base` names the branch the pull
// request targets. Without `base`, `{base}` is the branch checked out when the run started.
function pullRequestOf(value) {
  const pr = typeof value === 'string' ? { command: value, base: null } : value;
  if (!pr || typeof pr !== 'object' || typeof pr.command !== 'string' || !pr.command.trim()) {
    throw new ProfileError('profile pull_request must be a command string, or an object with a command string and an optional base branch', []);
  }
  if (pr.base !== undefined && pr.base !== null && (typeof pr.base !== 'string' || !pr.base.trim())) {
    throw new ProfileError('profile pull_request.base must be a branch name', []);
  }
  for (const m of pr.command.matchAll(PR_PLACEHOLDERS)) {
    const before = pr.command[m.index - 1];
    const after = pr.command[m.index + m[0].length];
    if ((before !== undefined && !/\s/.test(before)) || (after !== undefined && !/\s/.test(after))) {
      throw new ProfileError(`profile pull_request: ${m[0]} must stand alone as a shell word, with whitespace or the string edge on both sides (no quotes around it)`, []);
    }
  }
  return { command: pr.command, base: pr.base ?? null };
}

export function profilePath(repoRoot) {
  return join(repoRoot, '.factory', 'profile.json');
}

// The snapshot of the profile that `factory lock` writes into the run folder. From the lock on,
// the run reads only this, so editing or deleting the repository's profile changes nothing.
export const RUN_PROFILE = 'profile.json';

// The profile a run reads: the repository's file before the lock, the snapshot after it. A
// snapshot that is missing or does not match run.json's profile_digest is an error naming it.
export function loadRunProfile(runDir, run) {
  if (run.stage === 'spec') return loadProfile(run.repo_root);
  const path = join(runDir, RUN_PROFILE);
  if (!existsSync(path)) throw new ProfileError(`the run's profile snapshot ${path} is missing`, []);
  if (sha256File(path) !== run.profile_digest) throw new ProfileError(`the run's profile snapshot ${path} does not match the profile_digest recorded at lock`, []);
  return readProfileFile(path);
}

export function loadProfile(repoRoot) {
  return readProfileFile(profilePath(repoRoot));
}

function readProfileFile(path) {
  if (!existsSync(path)) {
    throw new ProfileError(`no profile at ${path}; required sections: ${REQUIRED_SECTIONS.join(', ')}`, [...REQUIRED_SECTIONS]);
  }
  let raw;
  try { raw = readJson(path); } catch (e) {
    throw new ProfileError(`profile at ${path} is not valid JSON: ${e.message}`, [...REQUIRED_SECTIONS]);
  }
  const missing = REQUIRED_SECTIONS.filter((s) => raw == null || raw[s] === undefined || raw[s] === null);
  if (missing.length) throw new ProfileError(`profile is missing required sections: ${missing.join(', ')}`, missing);
  if (raw.protected.paths !== undefined && !Array.isArray(raw.protected.paths)) {
    throw new ProfileError('profile protected.paths must be an array of relative paths', []);
  }
  for (const entry of raw.protected?.paths ?? []) {
    const s = typeof entry === 'string' ? entry.replaceAll('\\', '/') : '';
    if (!s || s.startsWith('/') || /^[A-Za-z]:/.test(s) || s.split('/').includes('..')) {
      throw new ProfileError(`profile protected.paths entry ${JSON.stringify(entry)} must be a relative path without ..`, []);
    }
  }
  const reviewTasks = raw.review?.tasks;
  if (reviewTasks !== undefined && !REVIEW_TASKS.includes(reviewTasks)) {
    throw new ProfileError(`profile review.tasks must be ${REVIEW_TASKS.map((v) => JSON.stringify(v)).join(' or ')}; got ${JSON.stringify(reviewTasks)}`, []);
  }
  const pullRequest = pullRequestOf(raw.pull_request);
  return {
    ...raw,
    limits: { ...DEFAULT_LIMITS, ...raw.limits },
    models: { strong: 'opus', small: 'haiku', ...(raw.models || {}) },
    plan: { design: true, ...(raw.plan || {}) },
    review: { perspectives: [], tasks: 'every', ...(raw.review || {}) },
    context: raw.context ?? null,
    pull_request: pullRequest,
  };
}
