import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readJson } from './fsx.mjs';

export const REQUIRED_SECTIONS = ['branch', 'ladder', 'limits', 'checkers', 'standing', 'environments', 'protected', 'pull_request'];

const DEFAULT_LIMITS = { tasks_at_once: 1, decisions: 3, repeats: 2, repair_rounds: 2, files_per_task: 8 };

export class ProfileError extends Error {
  constructor(message, missing) {
    super(message);
    this.name = 'ProfileError';
    this.missing = missing;
  }
}

export function profilePath(repoRoot) {
  return join(repoRoot, '.factory', 'profile.json');
}

export function loadProfile(repoRoot) {
  const path = profilePath(repoRoot);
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
  if (typeof raw.pull_request === 'string') {
    for (const m of raw.pull_request.matchAll(/\{(branch|title|body|draft_flag)\}/g)) {
      const before = raw.pull_request[m.index - 1];
      const after = raw.pull_request[m.index + m[0].length];
      if ((before !== undefined && !/\s/.test(before)) || (after !== undefined && !/\s/.test(after))) {
        throw new ProfileError(`profile pull_request: ${m[0]} must stand alone as a shell word, with whitespace or the string edge on both sides (no quotes around it)`, []);
      }
    }
  }
  return {
    ...raw,
    limits: { ...DEFAULT_LIMITS, ...raw.limits },
    models: { strong: 'opus', small: 'haiku', ...(raw.models || {}) },
    plan: { design: true, ...(raw.plan || {}) },
    review: { perspectives: [], ...(raw.review || {}) },
    context: raw.context ?? null,
  };
}
