import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readJson, writeJsonAtomic } from './fsx.mjs';
import { loadScenarios, parseSections } from './spec.mjs';
import { protectedCommandIn } from './guard.mjs';
import { resolveCommand } from './check.mjs';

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
  const amend = mode === 'amend' ? { task: checkTaskId(ref.task), decision: ref.decision } : {};
  writeJsonAtomic(join(runDir, PLAN_DISPATCH), { open: true, mode, round: ref.round ?? null, ...amend });
}

// ---- Amending one task ----

// The fields of a task an amendment may change. Its checks, cites and role never change, so a
// correction to a task's paths cannot drop what the task has to pass.
const AMENDABLE = ['touches', 'after'];
const amendable = (t) => Object.fromEntries(AMENDABLE.map((k) => [k, t?.[k] ?? []]));
const withoutAmendable = (t) => Object.fromEntries(Object.entries(t ?? {}).filter(([k]) => !AMENDABLE.includes(k)));

// The open dispatch when it is an amendment. `target` is the one task whose paths may change, or
// null when that task is already approved or parked: a finished task is never amended.
function amendment(runDir) {
  const d = openPlanDispatch(runDir);
  if (d?.mode !== 'amend' || typeof d.task !== 'string' || !/^T-\d+$/.test(d.task)) return null;
  const finished = existsSync(join(runDir, 'tasks', d.task, 'done.json'));
  return { target: finished ? null : d.task, task: d.task, decision: d.decision };
}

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
    writeJsonAtomic(join(runDir, VALIDATED_TASKS), raw ?? {});
    writeJsonAtomic(join(runDir, PLAN_DISPATCH), { ...dispatch, open: false });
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

// ---- Validation ----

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

const anyOverlap = (xs, ys) => xs.some((x) => ys.some((y) => pathsOverlap(x, y)));

// Entries of the validated copy must stay exactly as they are; a later plan may only add. An
// amendment is the one exception, and it is narrower still: the `touches` and `after` of its one
// task may change, and nothing is added.
function unchangedEntries(runDir, file, errors) {
  if (!hasValidatedPlan(runDir)) return;
  const kept = loadTasks(runDir);
  const amend = amendment(runDir);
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
      } else if (!isDeepStrictEqual(now[0], old)) {
        const why = amend ? `this amendment is for ${amend.task} only` : `existing ${field} cannot change, only new ones can be added`;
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

const ROLES = new Set(['build', 'check']);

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

  const touches = new Map();
  const seen = new Set();
  for (const t of tasks) {
    if (typeof t.id !== 'string' || !/^T-\d+$/.test(t.id)) {
      errors.push({ code: 'bad-task-id', id: String(t.id), message: `task id ${JSON.stringify(t.id)} must look like T-001` });
    }
    if (seen.has(t.id)) errors.push({ code: 'duplicate-task-id', id: t.id, message: `${t.id} is used by more than one task` });
    seen.add(t.id);
    if (!ROLES.has(t.role)) errors.push({ code: 'bad-role', id: t.id, message: `${t.id} has role ${JSON.stringify(t.role)}; it must be "build" or "check"` });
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
    if (Array.isArray(t.touches) && t.touches.length > profile.limits.files_per_task) {
      warnings.push({ code: 'oversize', id: t.id, message: `${t.id} touches ${t.touches.length} paths; the limit is ${profile.limits.files_per_task}` });
    }
  }

  for (const cycle of findCycles(tasks)) {
    errors.push({ code: 'cycle', id: cycle[0], message: `dependency cycle: ${cycle.join(' -> ')}` });
  }

  const covered = new Set([...tasks.flatMap((t) => t.checks ?? []), ...file.not_built.map((n) => n.scenario)]);
  for (const s of scenarios) {
    if (!covered.has(s.id)) {
      errors.push({ code: 'scenario-uncovered', id: s.id, message: `${s.id} is in no task's checks and not in not_built` });
    }
  }

  for (let i = 0; i < tasks.length; i++) {
    for (let j = i + 1; j < tasks.length; j++) {
      const a = tasks[i];
      const b = tasks[j];
      if (dependsOn(tasks, a.id, b.id) || dependsOn(tasks, b.id, a.id)) continue;
      if (anyOverlap(touches.get(a.id), touches.get(b.id))) {
        errors.push({ code: 'overlap', id: a.id, message: `${a.id} and ${b.id} touch overlapping paths and neither comes after the other` });
      }
    }
  }

  const isCheck = (t) => t.role === 'check';
  for (const t of tasks.filter((x) => !isCheck(x))) {
    for (const s of (t.checks ?? []).filter((c) => redFirst.has(c))) {
      const hasEarlierCheck = tasks.some((k) => isCheck(k) && (k.checks ?? []).includes(s) && dependsOn(tasks, t.id, k.id));
      if (!hasEarlierCheck) {
        errors.push({ code: 'red-first-unchecked', id: t.id, message: `${t.id} builds ${s}, which is red-first, with no earlier check task for ${s}` });
      }
    }
    // Every check task's test paths, whatever scenario either task lists: a test is only ever
    // extended by another check task.
    for (const k of tasks.filter(isCheck)) {
      if (anyOverlap(touches.get(t.id), touches.get(k.id))) {
        errors.push({ code: 'build-touches-test', id: t.id, message: `build task ${t.id} touches paths owned by check task ${k.id}` });
      }
    }
  }

  return { errors, warnings };
}
