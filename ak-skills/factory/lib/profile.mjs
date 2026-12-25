import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, sha256File } from './fsx.mjs';

export const REQUIRED_SECTIONS = ['branch', 'ladder', 'limits', 'checkers', 'standing', 'environments', 'protected', 'pull_request'];

// `replans` is how many times the planner may correct one task's paths during the run.
// `revivals` is how many times a parked task is retried after other work lands; 0 turns it off.
// `reconcile` is how many times a finished build is looked over as a whole to simplify its
// shape, 0 or 1; 0 turns the pass off.
// `decisions` is the number of `decide` rulings a run may make without its owner. Its default
// depends on the build mode: 3 in strict mode, none (null, no limit) in lenient mode.
const DEFAULT_LIMITS = { tasks_at_once: 1, decisions: 3, repeats: 2, repair_rounds: 2, files_per_task: 8, replans: 2, revivals: 1, reconcile: 1, strong_review_dependents: 3 };

// `strong_review_dependents` is how many tasks must name a task in their `after` for the
// strong model to review it instead of `models.review`; 0 has the strong model review every task.

// The most tasks a pool may write at the same time. `limits.tasks_at_once` is capped here: the
// setting is a measured step, and a larger pool is for a later change.
export const POOL_MAX = 2;

// How a run builds. `lenient` keeps the build going and judges it at the end; `strict` stops
// or sets work aside at the first sign of trouble. Lenient is the default.
export const BUILD_MODES = ['lenient', 'strict'];
export const DEFAULT_BUILD_MODE = 'lenient';
// The share of scenarios that must pass for the end score to count as met.
export const DEFAULT_PASS_MARK = 0.9;

// When tasks are reviewed: `every` has the reviewer judge each attempt whose checks pass;
// `final` commits such an attempt at once and has the reviewer judge the whole change once.
export const REVIEW_TASKS = ['every', 'final'];

// The roles a task can have, and so the keys of the profile's `start` section.
export const TASK_ROLES = ['build', 'check'];

export class ProfileError extends Error {
  constructor(message, missing) {
    super(message);
    this.name = 'ProfileError';
    this.missing = missing;
  }
}

// A checker's judge: an agent of the repository that answers the questions the check leaves.
export const JUDGE_AGENT_RE = /^[A-Za-z0-9_.:-]{1,100}$/;

function judgeOf(name, judge) {
  const bad = (what) => { throw new ProfileError(`profile checker ${JSON.stringify(name)} judge ${what}`, []); };
  if (judge === null || typeof judge !== 'object' || Array.isArray(judge)) bad('must be an object with agent and cmd');
  if (typeof judge.agent !== 'string' || !JUDGE_AGENT_RE.test(judge.agent)) bad('agent must be a subagent type of 1 to 100 letters, digits, and _ . : -');
  if (typeof judge.cmd !== 'string' || !judge.cmd.trim()) bad('cmd must be a non-empty string');
  if (!judge.cmd.includes('{answers}')) bad('cmd must contain {answers}, the path of the file that holds the judge\'s reply');
  if (judge.brief !== undefined && typeof judge.brief !== 'string') bad('brief must be a string');
  if (judge.model !== undefined && (typeof judge.model !== 'string' || !judge.model.trim())) bad('model must be a non-empty string');
}

// The subagent types the profile's checkers name as judges.
export function judgeAgents(profile) {
  const out = new Set();
  for (const def of Object.values(profile?.checkers ?? {})) if (typeof def?.judge?.agent === 'string') out.add(def.judge.agent);
  return out;
}

// How a checker exercises the product: `e2e` runs it the way a user or caller does, `unit` tests
// a piece of it. The field is optional; an absent one is `unstated`. Advice only: nothing blocks.
export const CHECKER_LEVELS = ['e2e', 'unit'];

export function checkerLevel(profile, name) {
  const def = profile?.checkers && Object.hasOwn(profile.checkers, name) ? profile.checkers[name] : null;
  return def && CHECKER_LEVELS.includes(def.level) ? def.level : 'unstated';
}

// The rung a task's first attempt runs on: rung 1 unless the profile gives a floor for the role.
// The plan's `start` counts only when the profile sets `start.plan`, and then only raises the rung.
// The rung never goes above the top of the ladder.
export function startRung(profile, task) {
  const own = profile?.start?.plan === true && Number.isInteger(task?.start) && task.start >= 1 ? task.start : 1;
  const floor = profile?.start?.[task?.role ?? 'build'];
  const wanted = Math.max(own, Number.isInteger(floor) && floor >= 1 ? floor : 1);
  return Math.min(wanted, profile?.ladder?.length ?? wanted);
}

// `start` maps a task role to the rung of the ladder its tasks start on; `start.plan` is a switch.
function checkStart(start, ladder) {
  if (start === undefined) return;
  if (start === null || typeof start !== 'object' || Array.isArray(start)) {
    throw new ProfileError('profile start must be an object such as { "check": 2 }: the rung of the ladder a task of that role starts on', []);
  }
  const top = Array.isArray(ladder) ? ladder.length : null;
  for (const [role, rung] of Object.entries(start)) {
    if (role === 'plan') {
      if (typeof rung !== 'boolean') throw new ProfileError(`profile start.plan must be true or false: whether the plan's own start may raise a task's rung; got ${JSON.stringify(rung)}`, []);
      continue;
    }
    if (!TASK_ROLES.includes(role)) {
      throw new ProfileError(`profile start has an unknown role ${JSON.stringify(role)}; roles are "build" and "check"`, []);
    }
    if (!Number.isInteger(rung) || rung < 1 || (top !== null && rung > top)) {
      throw new ProfileError(`profile start.${role} must be a rung from 1 to ${top ?? 'n'}, the length of the ladder; got ${JSON.stringify(rung)}`, []);
    }
  }
}

export const PR_PLACEHOLDERS = /\{(branch|base|title|body|draft_flag)\}/g;

// `pull_request` is the command, or `{ command, base, skill }` where `base` names the branch the
// pull request targets and `skill` (plugin:skill) opens it, with `command` as the fallback.
// Without `base`, `{base}` is the branch checked out when the run started.
function pullRequestOf(value) {
  const pr = typeof value === 'string' ? { command: value, base: null, skill: null } : value;
  if (!pr || typeof pr !== 'object' || typeof pr.command !== 'string' || !pr.command.trim()) {
    throw new ProfileError('profile pull_request must be a command string, or an object with a command string and an optional base branch', []);
  }
  if (pr.base !== undefined && pr.base !== null && (typeof pr.base !== 'string' || !pr.base.trim())) {
    throw new ProfileError('profile pull_request.base must be a branch name', []);
  }
  if (pr.skill !== undefined && pr.skill !== null && (typeof pr.skill !== 'string' || !/^[a-z0-9-]+:[a-z0-9-]+$/.test(pr.skill))) {
    throw new ProfileError('profile pull_request.skill must name a plugin skill, as in plugin:skill', []);
  }
  for (const m of pr.command.matchAll(PR_PLACEHOLDERS)) {
    const before = pr.command[m.index - 1];
    const after = pr.command[m.index + m[0].length];
    if ((before !== undefined && !/\s/.test(before)) || (after !== undefined && !/\s/.test(after))) {
      throw new ProfileError(`profile pull_request: ${m[0]} must stand alone as a shell word, with whitespace or the string edge on both sides (no quotes around it)`, []);
    }
  }
  return { command: pr.command, base: pr.base ?? null, skill: pr.skill ?? null };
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
  // A run that started without a recorded mode is strict; before it starts, the profile decides.
  return readProfileFile(path, run.build_mode ?? (run.stage === 'locked' ? null : 'strict'));
}

export function loadProfile(repoRoot) {
  return readProfileFile(profilePath(repoRoot));
}

function readProfileFile(path, forceMode = null) {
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
  if (raw.checkers && typeof raw.checkers === 'object') {
    for (const [name, def] of Object.entries(raw.checkers)) {
      if (def && typeof def === 'object' && def.judge !== undefined) judgeOf(name, def.judge);
      if (def && typeof def === 'object' && def.level !== undefined && !CHECKER_LEVELS.includes(def.level)) {
        throw new ProfileError(`profile checker ${JSON.stringify(name)} level must be ${CHECKER_LEVELS.map((v) => JSON.stringify(v)).join(' or ')}; got ${JSON.stringify(def.level)}`, []);
      }
    }
  }
  const reviewTasks = raw.review?.tasks;
  if (reviewTasks !== undefined && !REVIEW_TASKS.includes(reviewTasks)) {
    throw new ProfileError(`profile review.tasks must be ${REVIEW_TASKS.map((v) => JSON.stringify(v)).join(' or ')}; got ${JSON.stringify(reviewTasks)}`, []);
  }
  if (raw.build !== undefined && (raw.build === null || typeof raw.build !== 'object' || Array.isArray(raw.build))) {
    throw new ProfileError(`profile build must be an object such as { "mode": "lenient" }; modes are ${BUILD_MODES.map((v) => JSON.stringify(v)).join(' and ')}`, []);
  }
  const mode = raw.build?.mode;
  if (mode !== undefined && !BUILD_MODES.includes(mode)) {
    throw new ProfileError(`profile build.mode must be ${BUILD_MODES.map((v) => JSON.stringify(v)).join(' or ')}; got ${JSON.stringify(mode)}`, []);
  }
  if (raw.verify !== undefined && (raw.verify === null || typeof raw.verify !== 'object' || Array.isArray(raw.verify))) {
    throw new ProfileError('profile verify must be an object such as { "pass_mark": 0.9 }', []);
  }
  const passMark = raw.verify?.pass_mark;
  if (passMark !== undefined && !(typeof passMark === 'number' && Number.isFinite(passMark) && passMark > 0 && passMark <= 1)) {
    throw new ProfileError(`profile verify.pass_mark must be a number greater than 0 and at most 1; got ${JSON.stringify(passMark)}`, []);
  }
  const atOnce = raw.limits?.tasks_at_once;
  if (atOnce !== undefined && !(Number.isInteger(atOnce) && atOnce >= 1 && atOnce <= POOL_MAX)) {
    throw new ProfileError(`profile limits.tasks_at_once must be a whole number from 1 to ${POOL_MAX}: how many tasks are written at the same time in one worktree (1 writes one task at a time); got ${JSON.stringify(atOnce)}`, []);
  }
  const reconcile = raw.limits?.reconcile;
  if (reconcile !== undefined && reconcile !== 0 && reconcile !== 1) {
    throw new ProfileError(`profile limits.reconcile must be 0 or 1: how many times the finished build is looked over to simplify its shape; got ${JSON.stringify(reconcile)}`, []);
  }
  const review = raw.models?.review;
  if (review !== undefined && !(typeof review === 'string' && review.trim())) {
    throw new ProfileError(`profile models.review must be a model name: the model that reviews a task; got ${JSON.stringify(review)}`, []);
  }
  const dependents = raw.limits?.strong_review_dependents;
  if (dependents !== undefined && !(Number.isInteger(dependents) && dependents >= 0)) {
    throw new ProfileError(`profile limits.strong_review_dependents must be a whole number of at least 0: how many tasks naming it in their after send a review to the strong model (0 sends every review there); got ${JSON.stringify(dependents)}`, []);
  }
  checkStart(raw.start, raw.ladder);
  const pullRequest = pullRequestOf(raw.pull_request);
  const buildMode = forceMode ?? mode ?? DEFAULT_BUILD_MODE;
  return {
    ...raw,
    build: { ...(raw.build || {}), mode: buildMode },
    verify: { ...(raw.verify || {}), pass_mark: passMark ?? DEFAULT_PASS_MARK },
    limits: { ...DEFAULT_LIMITS, decisions: buildMode === 'lenient' ? null : DEFAULT_LIMITS.decisions, ...raw.limits },
    models: { strong: 'opus', small: 'haiku', review: 'sonnet', ...(raw.models || {}) },
    plan: { design: true, ...(raw.plan || {}) },
    review: { perspectives: [], tasks: 'every', ...(raw.review || {}) },
    start: { build: 1, check: 1, plan: false, ...(raw.start || {}) },
    context: raw.context ?? null,
    pull_request: pullRequest,
  };
}
