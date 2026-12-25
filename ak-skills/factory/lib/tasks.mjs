import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readJson, writeJsonAtomic } from './fsx.mjs';
import { loadScenarios, parseSections } from './spec.mjs';
import { protectedCommandIn } from './guard.mjs';
import { resolveCommand } from './check.mjs';
import { gitAudit } from './git.mjs';
import { loadRun } from './runs.mjs';

// The planner writes `tasks.json`, the draft. When `factory validate tasks` passes, the CLI
// writes exactly what it validated to `tasks-validated.json`, a factory-owned file. Everything
// the run does after planning reads the plan from that copy, so a later edit of the draft (by a
// worker, say, widening its own touches) changes nothing the run enforces.
export const DRAFT_TASKS = 'tasks.json';
export const VALIDATED_TASKS = 'tasks-validated.json';

function withDefaults(raw) {
  const file = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    ...file,
    checks: Array.isArray(file.checks) ? file.checks : [],
    tasks: Array.isArray(file.tasks) ? file.tasks : [],
    not_built: Array.isArray(file.not_built) ? file.not_built : [],
  };
}

// The plan the run works from: the validated copy. Empty before the first plan is validated.
export function loadTasks(runDir) {
  return withDefaults(readJson(join(runDir, VALIDATED_TASKS)));
}

// The planner's draft, as it is on disk now. Only planning reads it.
export function loadDraftTasks(runDir) {
  return withDefaults(readJson(join(runDir, DRAFT_TASKS)));
}

export const hasValidatedPlan = (runDir) => existsSync(join(runDir, VALIDATED_TASKS));

// True when the draft says something the validated copy does not: the planner has written a
// plan (or a repair) that has not been validated yet, or something else changed the draft.
export function draftDiffers(runDir) {
  if (!existsSync(join(runDir, DRAFT_TASKS))) return false;
  let draft;
  try { draft = readJson(join(runDir, DRAFT_TASKS)); } catch { return true; }
  return !isDeepStrictEqual(draft, readJson(join(runDir, VALIDATED_TASKS)));
}

// The planner dispatch a draft belongs to. `factory next` records it, factory-owned, before it
// dispatches the planner; only a draft written under an open dispatch is ever adopted.
export const PLAN_DISPATCH = 'plan-dispatch.json';

// The valid draft as it was when the planner was sent back about its shape, factory-owned. A
// rework that cannot be made to validate gives way to it, so asking about shape never costs a run.
export const SHAPE_COPY = 'tasks-before-shape.json';

export function openPlanDispatch(runDir) {
  let d = null;
  try { d = readJson(join(runDir, PLAN_DISPATCH)); } catch { d = null; }
  return d && d.open === true ? d : null;
}

// A fresh planner dispatch starts from the trusted plan: the draft is reset to the validated
// copy, or removed when there is none, so a draft written by anyone else is never adopted.
// `ref` says what the dispatch is for: `{round}` for a repair, `{task, decision}` for an amendment.
export function openPlanDispatchFresh(runDir, mode, ref = {}) {
  const copy = join(runDir, VALIDATED_TASKS);
  if (existsSync(copy)) writeJsonAtomic(join(runDir, DRAFT_TASKS), readJson(copy));
  else rmSync(join(runDir, DRAFT_TASKS), { force: true });
  const amend = mode === 'amend' || mode === 'fix' ? { task: checkTaskId(ref.task), decision: ref.decision } : {};
  writeJsonAtomic(join(runDir, PLAN_DISPATCH), { open: true, mode, round: ref.round ?? null, ...amend });
}

// Drops the planner's draft and closes the dispatch: the validated plan stands as it is.
export function closePlanDispatch(runDir) {
  writeJsonAtomic(join(runDir, DRAFT_TASKS), readJson(join(runDir, VALIDATED_TASKS)));
  writeJsonAtomic(join(runDir, PLAN_DISPATCH), { ...readJson(join(runDir, PLAN_DISPATCH)), open: false });
}

// ---- Amending one task ----

// The fields of a task an amendment may change. Its checks, cites and role never change, so a
// correction to a task's paths cannot drop what the task has to pass.
const AMENDABLE = ['touches', 'after'];
const amendable = (t) => Object.fromEntries(AMENDABLE.map((k) => [k, t?.[k] ?? []]));
const withoutAfter = (t) => Object.fromEntries(Object.entries(t ?? {}).filter(([k]) => k !== 'after'));
// `why_after` only explains `after`, so it may change with it. It is not a change of its own.
const withoutAmendable = (t) => Object.fromEntries(Object.entries(t ?? {}).filter(([k]) => !AMENDABLE.includes(k) && k !== 'why_after'));

// The open dispatch when it is an amendment. `target` is the one task whose paths may change, or
// null when that task is already approved or parked: a finished task is never amended.
function amendment(runDir) {
  const d = openPlanDispatch(runDir);
  if (d?.mode !== 'amend' || typeof d.task !== 'string' || !/^T-\d+$/.test(d.task)) return null;
  const finished = existsSync(join(runDir, 'tasks', d.task, 'done.json'));
  return { target: finished ? null : d.task, task: d.task, decision: d.decision };
}

// The open dispatch when it is a fix: the planner adds one task for a stuck task to wait for.
function fixDispatch(runDir) {
  const d = openPlanDispatch(runDir);
  return d?.mode === 'fix' && typeof d.task === 'string' && /^T-\d+$/.test(d.task) ? { task: d.task, decision: d.decision } : null;
}

const taskDone = (runDir, id) => readJson(join(runDir, 'tasks', id, 'done.json'));
// A task no attempt has been made at and that is not finished.
const untried = (runDir, id) => !taskDone(runDir, id) && !(existsSync(join(runDir, 'tasks', id)) && readdirSync(join(runDir, 'tasks', id)).some((f) => /^packet-\d+\.md$/.test(f)));

// The draft, parsed, with a draft that is not JSON reported as an error like any other.
export function validateDraft(runDir, profile) {
  let raw = null;
  let parseError = null;
  try { raw = readJson(join(runDir, DRAFT_TASKS)); } catch (e) { parseError = e.message; }
  const result = validateTasks(runDir, profile, raw);
  if (parseError) result.errors.unshift({ code: 'bad-json', id: null, message: `tasks.json is not valid JSON: ${parseError}` });
  return { ...result, raw };
}

// Validates the draft and, when it passes and a planner dispatch is open, writes it as the
// validated copy and closes the dispatch. The object that was validated is the object written.
export function validateAndAdopt(runDir, profile) {
  const { raw, ...result } = validateDraft(runDir, profile);
  const dispatch = openPlanDispatch(runDir);
  if (result.errors.length === 0 && !dispatch) {
    result.errors.push({ code: 'no-planner-dispatch', id: null, message: 'tasks.json is adopted only after factory next has dispatched the planner for it' });
  }
  if (result.errors.length === 0) {
    // An amendment leaves a record in the task's folder, written first: `factory next` reads it
    // to know the decision was acted on, and the gate lists what changed.
    const amend = amendment(runDir);
    if (amend) {
      const entry = (file) => withDefaults(file).tasks.find((t) => t?.id === amend.task);
      const before = amendable(entry(readJson(join(runDir, VALIDATED_TASKS))));
      const now = amendable(entry(raw));
      writeJsonAtomic(join(runDir, 'tasks', amend.task, `amend-${amend.decision}.json`), { decision: amend.decision, changed: !isDeepStrictEqual(before, now), before, now });
    }
    const fix = fixDispatch(runDir);
    if (fix) {
      const kept = new Set(loadTasks(runDir).tasks.map((t) => t?.id));
      const added = withDefaults(raw).tasks.find((t) => !kept.has(t?.id));
      writeJsonAtomic(join(runDir, 'tasks', fix.task, `fix-${fix.decision}.json`), { task: added.id });
    }
    writeJsonAtomic(join(runDir, VALIDATED_TASKS), raw ?? {});
    writeJsonAtomic(join(runDir, PLAN_DISPATCH), { ...dispatch, open: false });
    rmSync(join(runDir, SHAPE_COPY), { force: true });
  }
  return result;
}

// A task id becomes a folder name, so only `T-<digits>` is accepted anywhere.
export function checkTaskId(id) {
  if (typeof id !== 'string' || !/^T-\d+$/.test(id)) throw new Error(`task id must look like T-001; got ${JSON.stringify(id)}`);
  return id;
}

// ---- Paths ----

// Collapses repeated slashes and `.` segments. A directory entry keeps its trailing `/`.
export function normalizeTouch(p) {
  if (typeof p !== 'string' || !p.trim()) throw new Error('touch path is empty');
  let s = p.trim().replaceAll('\\', '/');
  if (s.startsWith('/') || /^[A-Za-z]:/.test(s)) throw new Error(`touch path ${p} is absolute`);
  const parts = s.split('/').filter((seg) => seg !== '' && seg !== '.');
  if (parts.includes('..')) throw new Error(`touch path ${p} escapes the repository`);
  if (!parts.length) throw new Error(`touch path ${p} names nothing`);
  return parts.join('/') + (s.endsWith('/') ? '/' : '');
}

const isDir = (p) => p.endsWith('/');

export function pathsOverlap(a, b) {
  const x = normalizeTouch(a);
  const y = normalizeTouch(b);
  if (x === y) return true;
  const xd = isDir(x) ? x : `${x}/`;
  const yd = isDir(y) ? y : `${y}/`;
  if (isDir(x) && y.startsWith(x)) return true;
  if (isDir(y) && x.startsWith(y)) return true;
  return xd === yd; // `a` and `a/` name the same path
}

export function matchesTouches(file, touches) {
  const f = normalizeTouch(file);
  return touches.some((t) => {
    const n = normalizeTouch(t);
    return n === f || (isDir(n) && f.startsWith(n));
  });
}

// ---- Graph ----

// True when task `a` is transitively after task `b`.
export function dependsOn(tasks, a, b) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const seen = new Set();
  const stack = [...(byId.get(a)?.after ?? [])];
  while (stack.length) {
    const id = stack.pop();
    if (id === b) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(byId.get(id)?.after ?? []));
  }
  return false;
}

// The model that reviews a task: the strong one for a reconcile task, or one that many others
// name in their `after`; otherwise the review model. Only direct links count: through chains
// nearly every task of a plan has many dependents.
export function reviewModel(profile, tasks, task) {
  const many = () => tasks.filter((t) => t.id !== task.id && (t.after ?? []).includes(task.id)).length >= profile.limits.strong_review_dependents;
  return task.role === 'reconcile' || many() ? profile.models.strong : profile.models.review;
}

function findCycles(tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const state = new Map(); // id -> 1 on the path, 2 done
  const cycles = [];
  const walk = (id, path) => {
    state.set(id, 1);
    path.push(id);
    for (const next of byId.get(id)?.after ?? []) {
      if (!byId.has(next)) continue;
      if (state.get(next) === 1) cycles.push([...path.slice(path.indexOf(next)), next]);
      else if (!state.has(next)) walk(next, path);
    }
    path.pop();
    state.set(id, 2);
  };
  for (const t of tasks) if (!state.has(t.id)) walk(t.id, []);
  return cycles;
}

// ---- Shape ----

const listOf = (v) => (Array.isArray(v) ? v : []);
// A touch path in one spelling, or null for one that validation refuses anyway.
const tidyTouch = (p) => { try { return normalizeTouch(p); } catch { return null; } };
const tidyTouches = (t) => listOf(t.touches).map(tidyTouch).filter((p) => p !== null);

const TITLE_ID_RE = /\b[RAS]-\d+\b/g;

// What makes the tasks of a plan wait for each other, and ids its titles name but do not cite. It reads drafts that validation may still
// refuse, so it never throws: cycles, unknown ids and bad paths are passed over.
export function planShape(tasks) {
  const list = listOf(tasks).filter((t) => t && typeof t === 'object');
  const byId = new Map(list.map((t) => [t.id, t]));
  const depths = new Map();
  const onPath = new Set();
  const depth = (id) => {
    if (depths.has(id)) return depths.get(id);
    onPath.add(id);
    const before = listOf(byId.get(id).after).filter((a) => byId.has(a) && !onPath.has(a));
    const d = 1 + Math.max(0, ...before.map(depth));
    onPath.delete(id);
    depths.set(id, d);
    return d;
  };
  const perLevel = new Map();
  for (const id of byId.keys()) perLevel.set(depth(id), (perLevel.get(depth(id)) ?? 0) + 1);

  // `a` and `a/` name the same path, so they count together under the spelling seen first.
  const paths = new Map();
  for (const t of list) {
    for (const p of tidyTouches(t)) {
      const key = p.replace(/\/$/, '');
      if (!paths.has(key)) paths.set(key, { path: p, tasks: new Set() });
      paths.get(key).tasks.add(t.id);
    }
  }
  const queues = [...paths.values()].filter((q) => q.tasks.size >= 3)
    .map((q) => ({ path: q.path, tasks: [...q.tasks] }))
    .sort((a, b) => b.tasks.length - a.tasks.length);

  const unexplained = [];
  for (const t of list) {
    for (const a of new Set(listOf(t.after))) {
      const earlier = byId.get(a);
      if (!earlier || t.why_after?.[a]) continue;
      const theirs = tidyTouches(earlier);
      const sharedPath = tidyTouches(t).some((x) => theirs.some((y) => pathsOverlap(x, y)));
      const sharedCheck = listOf(t.checks).some((c) => listOf(earlier.checks).includes(c));
      if (!sharedPath && !sharedCheck) unexplained.push({ task: t.id, after: a });
    }
  }
  // A title that names an id the task does not cite: its worker never sees that text.
  const uncited = [];
  for (const t of list) {
    const cites = new Set(listOf(t.cites));
    const ids = [...new Set(String(t.title ?? '').match(TITLE_ID_RE) ?? [])].filter((id) => !cites.has(id));
    if (ids.length) uncited.push({ task: t.id, ids });
  }
  return {
    longest_chain: Math.max(0, ...depths.values()),
    widest_level: Math.max(0, ...perLevel.values()),
    queues,
    unexplained,
    uncited,
  };
}

// The same findings as warnings. They say the run will be slower, never that the plan is wrong.
function shapeWarnings(shape) {
  return [
    ...shape.queues.map((q) => ({ code: 'file-queue', id: q.tasks[0], message: `${q.path} is in the touches of ${q.tasks.length} tasks (${q.tasks.join(', ')}), so they are written one after another; you may give each its own file, or give the file to one task that comes after them` })),
    ...shape.unexplained.map((u) => ({ code: 'after-no-reason', id: u.task, message: `${u.task} comes after ${u.after} with no shared path or check and no why_after entry; drop the link if it is not needed, or give the reason in why_after` })),
    ...shape.uncited.map((u) => ({ code: 'uncited-id', id: u.task, message: `the title of ${u.task} names ${u.ids.join(', ')}, which its cites do not list, so its worker is not given that text; add to cites what the task needs` })),
  ];
}

// ---- Validation ----

// `why_after` is optional: one short reason for some of the ids in the task's `after`.
function badReasons(t, errors) {
  if (t.why_after === undefined) return;
  const bad = (message) => errors.push({ code: 'bad-why-after', id: t.id, message: `${t.id} ${message}` });
  if (!t.why_after || typeof t.why_after !== 'object' || Array.isArray(t.why_after)) {
    bad('why_after must be an object from a task id in its after to a reason');
    return;
  }
  for (const [id, reason] of Object.entries(t.why_after)) {
    if (!listOf(t.after).includes(id)) bad(`why_after names ${id}, which is not in its after`);
    else if (typeof reason !== 'string' || !reason.trim()) bad(`why_after gives no reason for ${id}; it must be a non-empty string`);
  }
}

function safeTouches(task, findings) {
  const out = [];
  if (!Array.isArray(task.touches)) return out;
  for (const t of task.touches) {
    try { out.push(normalizeTouch(t)); } catch (e) {
      findings.push({ code: 'bad-touch', id: task.id, message: `${task.id}: ${e.message}` });
    }
  }
  return out;
}

// Ids of the tasks of the validated plan that are parked now.
function parkedIds(runDir) {
  if (!hasValidatedPlan(runDir)) return new Set();
  return new Set(loadTasks(runDir).tasks.map((t) => t?.id)
    .filter((id) => typeof id === 'string' && /^T-\d+$/.test(id) && readJson(join(runDir, 'tasks', id, 'done.json'))?.state === 'parked'));
}

const anyOverlap = (xs, ys) => xs.some((x) => ys.some((y) => pathsOverlap(x, y)));

// Entries of the validated copy must stay exactly as they are; a later plan may only add. An
// amendment is the one exception, and it is narrower still: the `touches` and `after` of its one
// task may change, and nothing is added.
function unchangedEntries(runDir, file, errors) {
  if (!hasValidatedPlan(runDir)) return;
  const kept = loadTasks(runDir);
  const amend = amendment(runDir);
  const fix = fixDispatch(runDir);
  const keptTaskIds = new Set(kept.tasks.map((x) => x?.id));
  const added = file.tasks.filter((x) => x && !keptTaskIds.has(x.id)).map((x) => x.id);
  if (fix) {
    if (added.length !== 1) errors.push({ code: 'fix-one-task', id: fix.task, message: `a fix adds exactly one task; the draft adds ${added.length}` });
    for (const id of added.slice(0, 1)) {
      const t = file.tasks.find((x) => x.id === id);
      for (const a of t.after ?? []) {
        if (taskDone(runDir, a)?.state !== 'approved') errors.push({ code: 'fix-after-unapproved', id, message: `${id} comes after ${a}, which is not approved; the fix must be able to run now, so everything in its after is already approved` });
      }
      if ((t.after ?? []).includes(fix.task)) errors.push({ code: 'fix-after-stuck', id, message: `${id} may not come after ${fix.task}, the task that waits for it` });
    }
  }
  for (const [field, what] of [['tasks', 'task'], ['checks', 'check']]) {
    const keptIds = new Set(kept[field].map((x) => x?.id));
    for (const old of kept[field]) {
      const now = file[field].filter((x) => x && x.id === old?.id);
      const target = what === 'task' && amend?.target === old?.id;
      // Exactly one entry per kept id, equal to the old one: with two, which a reader picks is undefined.
      if (now.length > 1) errors.push({ code: `changed-${what}`, id: old?.id, message: `${old?.id} appears ${now.length} times; an entry of the validated plan must appear once, unchanged` });
      else if (now.length === 0) errors.push({ code: `removed-${what}`, id: old?.id, message: `${old?.id} is in the validated plan and was removed; existing ${field} cannot change, only new ones can be added` });
      else if (target) {
        if (!isDeepStrictEqual(withoutAmendable(now[0]), withoutAmendable(old))) errors.push({ code: 'changed-task', id: old.id, message: `${old.id}: an amendment may change only its ${AMENDABLE.join(' and ')}; every other field must stay as it is` });
      } else if (fix && what === 'task' && old?.id !== fix.task && added.length === 1 && untried(runDir, old.id)
        && isDeepStrictEqual(withoutAfter(now[0]), withoutAfter(old)) && isDeepStrictEqual(now[0].after, [...(old.after ?? []), added[0]])) {
        // A task nothing has been tried at may be put after the fix.
      } else if (!isDeepStrictEqual(now[0], old)) {
        const why = amend ? `this amendment is for ${amend.task} only` : fix ? 'a fix changes no existing task, except that a task nothing was tried at may gain the new task in its after' : `existing ${field} cannot change, only new ones can be added`;
        errors.push({ code: `changed-${what}`, id: old?.id, message: `${old?.id} differs from the validated plan; ${why}` });
      }
    }
    if (amend) {
      for (const x of file[field]) {
        if (!keptIds.has(x?.id)) errors.push({ code: 'amend-adds', id: x?.id ?? null, message: `${x?.id} is new; an amendment adds no ${what}` });
      }
    }
  }
}

const ROLES = new Set(['build', 'check', 'reconcile']);

// True for a task whose files are tests that only a check or reconcile task may change after it: a
// check task, and a reconcile task that works on a path holding tests, so it moved them. Where it
// moved them to holds tests too. One that only regroups code owns nothing, or no later repair could
// fix a bug in that code.
export function ownsTests(task, tasks) {
  if (task.role === 'check') return true;
  if (task.role !== 'reconcile') return false;
  let tests = tasks.filter((t) => t.role === 'check').flatMap(tidyTouches);
  const owners = new Set();
  for (let grew = true; grew;) {
    grew = false;
    for (const t of tasks) {
      if (t.role !== 'reconcile' || owners.has(t.id) || !anyOverlap(tidyTouches(t), tests)) continue;
      owners.add(t.id);
      tests = tests.concat(tidyTouches(t));
      grew = true;
    }
  }
  return owners.has(task.id);
}

// A reconcile task changes only what this run added, so none of its paths, a file or a folder, is
// in the base commit. A base commit that cannot be read refuses the path rather than trusting it.
function changesOldFiles(runDir, id, paths, errors) {
  const run = loadRun(runDir);
  for (const path of paths) {
    let held;
    try {
      held = gitAudit(run.repo_root, ['--literal-pathspecs', 'ls-tree', '-r', '-z', '--name-only', run.base_commit, '--', path]).split('\0').filter(Boolean);
    } catch (e) {
      errors.push({ code: 'reconcile-old-file', id, message: `${id}: ${path} could not be looked up in the base commit (${e.message})` });
      continue;
    }
    if (held.length) errors.push({ code: 'reconcile-old-file', id, message: `${id} touches ${path}, which was there before the run; a reconcile task changes only files this run added` });
  }
}

// A planner-written check runs inside `factory check`, which the guard exempts. One that starts a
// command with a protected command is refused here, with the guard's own matcher.
function protectedChecks(file, profile, errors) {
  const entries = profile.protected?.commands ?? [];
  const seen = new Set();
  for (const c of file.checks) {
    const id = c?.id;
    if (seen.has(id)) errors.push({ code: 'duplicate-check-id', id, message: `${id} is used by more than one check` });
    seen.add(id);
    if (!c || typeof c.ref !== 'string' || !c.ref.trim()) {
      errors.push({ code: 'bad-check', id: id ?? null, message: `${id} has no ref: a check needs a non-empty string ref` });
      continue;
    }
    // The command the runner will execute, resolved by the runner's own function.
    const resolved = resolveCommand(profile, c, { worktree: '', artifactsDir: '' });
    if (resolved === null) {
      errors.push({ code: 'bad-check', id, message: `${id} names checker ${JSON.stringify(c.checker)}, which the profile does not define` });
      continue;
    }
    const hit = protectedCommandIn(c.ref, entries) ?? protectedCommandIn(resolved, entries);
    if (hit) errors.push({ code: 'protected-command', id: c.id, message: `${c.id} runs the protected command ${JSON.stringify(hit)}` });
  }
}

// `raw` is the parsed draft; when omitted the draft is read from disk.
export function validateTasks(runDir, profile, raw = readJson(join(runDir, DRAFT_TASKS))) {
  const errors = [];
  const warnings = [];
  const file = withDefaults(raw);
  const tasks = file.tasks;
  const scenariosRaw = loadScenarios(runDir);
  const scenarios = Array.isArray(scenariosRaw) ? scenariosRaw.filter((s) => s && s.id) : [];
  const scenarioIds = new Set(scenarios.map((s) => s.id));
  const redFirst = new Set(scenarios.filter((s) => s.red_first).map((s) => s.id));
  const read = (name) => (existsSync(join(runDir, name)) ? readFileSync(join(runDir, name), 'utf8') : '');
  const known = new Set([
    ...parseSections(read('spec.md'), 'R').keys(),
    ...parseSections(read('design.md'), 'A').keys(),
    ...scenarioIds,
  ]);
  const taskIds = new Set(tasks.map((t) => t.id));
  const checkIds = new Set(file.checks.map((c) => c.id));

  unchangedEntries(runDir, file, errors);
  protectedChecks(file, profile, errors);

  // A task is new when the validated plan does not have it: before the first plan, all are.
  const keptIds = new Set(hasValidatedPlan(runDir) ? loadTasks(runDir).tasks.map((t) => t?.id) : []);
  const isNew = (t) => !keptIds.has(t.id);
  const parked = parkedIds(runDir);
  const isCheck = (t) => t.role === 'check';
  // A reconcile task changes the shape of what others wrote: it is neither a scenario's test nor its build.
  const isReconcile = (t) => t.role === 'reconcile';
  const isBuild = (t) => !isCheck(t) && !isReconcile(t);
  // A reconcile task added once a task is finished comes after it whatever its `after` says.
  const finished = (t) => !isNew(t) && ['approved', 'parked'].includes(taskDone(runDir, t.id)?.state);
  const follows = (j, o) => isReconcile(j) && isNew(j) && finished(o);

  const touches = new Map();
  const seen = new Set();
  for (const t of tasks) {
    if (typeof t.id !== 'string' || !/^T-\d+$/.test(t.id)) {
      errors.push({ code: 'bad-task-id', id: String(t.id), message: `task id ${JSON.stringify(t.id)} must look like T-001` });
    }
    if (seen.has(t.id)) errors.push({ code: 'duplicate-task-id', id: t.id, message: `${t.id} is used by more than one task` });
    seen.add(t.id);
    if (!ROLES.has(t.role)) errors.push({ code: 'bad-role', id: t.id, message: `${t.id} has role ${JSON.stringify(t.role)}; it must be "build", "check" or "reconcile"` });
    if (!Array.isArray(t.touches) || t.touches.length === 0) {
      errors.push({ code: 'missing-touches', id: t.id, message: `${t.id} lists no touches` });
    }
    touches.set(t.id, safeTouches(t, errors));
    const bad = (list, ok, field) => {
      for (const ref of list ?? []) {
        if (!ok(ref)) errors.push({ code: 'unknown-ref', id: t.id, message: `${t.id} ${field} names ${ref}, which does not exist` });
      }
    };
    bad(t.cites, (r) => known.has(r), 'cites');
    bad(t.checks, (r) => scenarioIds.has(r) || checkIds.has(r), 'checks');
    bad(t.after, (r) => taskIds.has(r), 'after');
    badReasons(t, errors);
    if (Array.isArray(t.touches) && t.touches.length > profile.limits.files_per_task) {
      warnings.push({ code: 'oversize', id: t.id, message: `${t.id} touches ${t.touches.length} paths; the limit is ${profile.limits.files_per_task}` });
    }
  }

  for (const cycle of findCycles(tasks)) {
    errors.push({ code: 'cycle', id: cycle[0], message: `dependency cycle: ${cycle.join(' -> ')}` });
  }

  for (const t of tasks.filter((x) => isReconcile(x) && isNew(x))) changesOldFiles(runDir, t.id, touches.get(t.id), errors);
  if (openPlanDispatch(runDir)?.mode === 'reconcile') {
    for (const t of tasks.filter((x) => isNew(x) && !isReconcile(x))) errors.push({ code: 'reconcile-only-adds', id: t.id, message: `${t.id} is new and not a reconcile task; the reconciliation pass appends only tasks with role "reconcile"` });
  }

  // A reconcile task writes no new test, so it alone neither writes nor builds a scenario.
  const listed = (list) => list.flatMap((t) => t.checks ?? []);
  const covered = new Set([...listed(tasks.filter((t) => t.role !== 'reconcile')), ...file.not_built.map((n) => n.scenario)]);
  const joined = new Set(listed(tasks.filter((t) => t.role === 'reconcile')));
  for (const s of scenarios) {
    if (covered.has(s.id)) continue;
    errors.push(joined.has(s.id)
      ? { code: 'reconcile-only-scenario', id: s.id, message: `${s.id} is only in the checks of reconcile tasks, which move code and tests and write none; give it a check or build task, or put it in not_built` }
      : { code: 'scenario-uncovered', id: s.id, message: `${s.id} is in no task's checks and not in not_built` });
  }

  for (let i = 0; i < tasks.length; i++) {
    for (let j = i + 1; j < tasks.length; j++) {
      const a = tasks[i];
      const b = tasks[j];
      if (dependsOn(tasks, a.id, b.id) || dependsOn(tasks, b.id, a.id)) continue;
      // A parked task is not running, so a new task over its files needs no order with it. If
      // the files moved under it, its retry finds that its saved work does not apply.
      if ((parked.has(a.id) && isNew(b)) || (parked.has(b.id) && isNew(a))) continue;
      if (follows(a, b) || follows(b, a)) continue;
      if (anyOverlap(touches.get(a.id), touches.get(b.id))) {
        errors.push({ code: 'overlap', id: a.id, message: `${a.id} and ${b.id} touch overlapping paths and neither comes after the other` });
      }
    }
  }

  // A task that never runs: new, and after a parked task, directly or through other tasks.
  for (const t of tasks.filter(isNew)) {
    const stuck = [...parked].find((p) => dependsOn(tasks, t.id, p));
    if (stuck) errors.push({ code: 'after-parked', id: t.id, message: `${t.id} comes after ${stuck}, which is parked; a task after a parked task never runs. Put the fix in a task that does not depend on it: ${stuck} is retried once that lands` });
  }

  // Work is regrouped once it is written and passes, so a reconcile task comes after every other
  // task that has one of its checks or touches one of its paths. Two reconcile tasks only need an
  // order when they share a path, which the overlap rule above asks for.
  for (const j of tasks.filter(isReconcile)) {
    if (!(j.checks?.length > 0)) errors.push({ code: 'reconcile-no-checks', id: j.id, message: `${j.id} is a reconcile task and lists no checks; it lists the scenarios that exercise what it changes` });
    for (const o of tasks) {
      if (o === j || isReconcile(o) || dependsOn(tasks, j.id, o.id) || follows(j, o)) continue;
      // A task added after an adopted reconcile, or a reconcile added after a task was parked,
      // cannot be put before it.
      if ((!isNew(j) && isNew(o)) || (parked.has(o.id) && isNew(j))) continue;
      const sharesCheck = listOf(o.checks).some((c) => listOf(j.checks).includes(c));
      if (sharesCheck || anyOverlap(touches.get(j.id), touches.get(o.id))) {
        errors.push({ code: 'reconcile-too-early', id: j.id, message: `${j.id} must come after ${o.id}: a reconcile task comes after every task that has one of its checks or touches one of its paths` });
      }
    }
  }

  // A rule about the whole product is not a per-task check. Counted over the tasks this draft
  // adds, because the tasks of the validated plan can no longer change.
  const counted = tasks.filter((t) => isNew(t) && isBuild(t));
  const perScenario = new Map();
  for (const t of counted) for (const id of new Set((t.checks ?? []).filter((c) => scenarioIds.has(c)))) perScenario.set(id, (perScenario.get(id) ?? 0) + 1);
  for (const [id, n] of perScenario) {
    if (n >= 3 && n > counted.length / 2) {
      errors.push({ code: 'check-on-most-tasks', id, message: `${id} is in the checks of ${n} of ${counted.length} tasks that are not check tasks; a rule about the whole product belongs on the one task that completes it, because the final round checks every scenario anyway` });
    }
  }

  for (const t of tasks.filter(isBuild)) {
    for (const s of (t.checks ?? []).filter((c) => redFirst.has(c))) {
      const hasEarlierCheck = tasks.some((k) => isCheck(k) && (k.checks ?? []).includes(s) && dependsOn(tasks, t.id, k.id));
      if (!hasEarlierCheck) {
        errors.push({ code: 'red-first-unchecked', id: t.id, message: `${t.id} builds ${s}, which is red-first, with no earlier check task for ${s}` });
      }
    }
    // Every test path a task owns, whatever scenario either task lists: a test is only ever changed
    // by another check or reconcile task. A reconcile task that was set aside moved nothing.
    for (const k of tasks.filter((x) => ownsTests(x, tasks))) {
      if (follows(k, t) || (isReconcile(k) && parked.has(k.id))) continue;
      if (anyOverlap(touches.get(t.id), touches.get(k.id))) {
        errors.push({ code: 'build-touches-test', id: t.id, message: `build task ${t.id} touches paths owned by ${k.role} task ${k.id}` });
      }
    }
  }

  const shape = planShape(tasks);
  warnings.push(...shapeWarnings(shape));

  return { errors, warnings, shape };
}
