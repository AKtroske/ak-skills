import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readJson } from './fsx.mjs';
import { loadScenarios, parseSections } from './spec.mjs';

export function loadTasks(runDir) {
  const raw = readJson(join(runDir, 'tasks.json')) ?? {};
  return {
    ...raw,
    checks: Array.isArray(raw.checks) ? raw.checks : [],
    tasks: Array.isArray(raw.tasks) ? raw.tasks : [],
    not_built: Array.isArray(raw.not_built) ? raw.not_built : [],
  };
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

export function validateTasks(runDir, profile) {
  const errors = [];
  const warnings = [];
  const file = loadTasks(runDir);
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

  const touches = new Map();
  for (const t of tasks) {
    if (typeof t.id !== 'string' || !/^T-\d+$/.test(t.id)) {
      errors.push({ code: 'bad-task-id', id: String(t.id), message: `task id ${JSON.stringify(t.id)} must look like T-001` });
    }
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
    for (const k of tasks.filter((x) => isCheck(x) && (x.checks ?? []).some((c) => (t.checks ?? []).includes(c)))) {
      if (anyOverlap(touches.get(t.id), touches.get(k.id))) {
        errors.push({ code: 'build-touches-test', id: t.id, message: `build task ${t.id} touches paths owned by check task ${k.id}` });
      }
    }
  }

  return { errors, warnings };
}
