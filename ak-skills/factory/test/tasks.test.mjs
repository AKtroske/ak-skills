import { test } from 'node:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import assert from 'node:assert/strict';
import { tmpRepo, factory, seedRun, task, tasksFile, LOCKED, S1, S2, BASE_PROFILE, openPlannerDispatch } from './helpers.mjs';
import { normalizeTouch, pathsOverlap, matchesTouches, dependsOn, validateTasks, loadTasks, planShape, ownsTests } from '../lib/tasks.mjs';

const repo = tmpRepo({ 'a.txt': 'x' });
const run = (tasks, extra = {}) => seedRun(repo, { ...LOCKED, ...extra, tasks, validated: false });
const codes = (r) => r.json.errors.map((e) => e.code);
const putJson = (path, v) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, JSON.stringify(v)); };

test('a single default task passes', () => {
  const r = factory(['validate', 'tasks', '--run', run(tasksFile([task('T-001')]))]);
  assert.equal(r.code, 0);
  const { next, ...rest } = r.json;
  assert.deepEqual(rest, { ok: true, errors: [], warnings: [], shape: { longest_chain: 1, widest_level: 1, queues: [], unexplained: [], uncited: [] } });
  assert.equal(next.action, 'exec', 'a locked run that is not started is told to start');
});

test('S-11: two unordered tasks sharing a write path fail, and both are named', () => {
  const t = tasksFile([task('T-001', { touches: ['src/a/'] }), task('T-002', { touches: ['src/a/x.js'] })]);
  const r = factory(['validate', 'tasks', '--run', run(t)]);
  assert.equal(r.code, 1);
  const f = r.json.errors.find((e) => e.code === 'overlap');
  assert.match(f.message, /T-001/); assert.match(f.message, /T-002/);
});

test('the same two tasks pass when one is after the other', () => {
  const t = tasksFile([task('T-001', { touches: ['src/a/'] }), task('T-002', { touches: ['src/a/x.js'], after: ['T-001'] })]);
  const r = factory(['validate', 'tasks', '--run', run(t)]);
  assert.equal(r.code, 0);
  assert.equal(dependsOn(t.tasks, 'T-002', 'T-001'), true);
  assert.equal(dependsOn(t.tasks, 'T-001', 'T-002'), false);
});

test('a scenario in no task and not in not_built is uncovered', () => {
  const r = factory(['validate', 'tasks', '--run', run(tasksFile([task('T-001')]), { scenarios: [S1, S2] })]);
  assert.equal(r.code, 1);
  assert.deepEqual(r.json.errors.map((e) => [e.code, e.id]), [['scenario-uncovered', 'S-2']]);
  const ok = factory(['validate', 'tasks', '--run', run(tasksFile([task('T-001')], { not_built: [{ scenario: 'S-2', reason: 'out of scope' }] }), { scenarios: [S1, S2] })]);
  assert.equal(ok.code, 0);
});

test('a dependency cycle is reported', () => {
  const t = tasksFile([task('T-001', { after: ['T-002'] }), task('T-002', { after: ['T-001'] })]);
  const r = factory(['validate', 'tasks', '--run', run(t)]);
  assert.equal(r.code, 1);
  const f = r.json.errors.find((e) => e.code === 'cycle');
  assert.match(f.message, /T-001.*T-002/);
  assert.equal(dependsOn(t.tasks, 'T-001', 'T-001'), true);
});

test('a red-first scenario built with no earlier check task is rejected', () => {
  const rf = { ...S1, red_first: true };
  const build = task('T-002');
  const orderedBuild = task('T-002', { after: ['T-001'] });
  const check = task('T-001', { role: 'check', touches: ['test/t1/'] });
  const bad = factory(['validate', 'tasks', '--run', run(tasksFile([build]), { scenarios: [rf] })]);
  assert.equal(bad.code, 1);
  assert.deepEqual(codes(bad), ['red-first-unchecked']);
  const unordered = factory(['validate', 'tasks', '--run', run(tasksFile([task('T-002'), check]), { scenarios: [rf] })]);
  assert.ok(codes(unordered).includes('red-first-unchecked'));
  const good = factory(['validate', 'tasks', '--run', run(tasksFile([orderedBuild, check]), { scenarios: [rf] })]);
  assert.equal(good.code, 0);
});

test('a red-first check reached through a longer after chain counts', () => {
  const rf = { ...S1, red_first: true };
  const t = tasksFile([
    task('T-001', { role: 'check', touches: ['test/t1/'] }),
    task('T-002', { touches: ['src/y/'], checks: [], after: ['T-001'] }),
    task('T-003', { touches: ['src/z/'], after: ['T-002'] }),
  ]);
  assert.equal(factory(['validate', 'tasks', '--run', run(t, { scenarios: [rf] })]).code, 0);
});

test('a build task may not touch its check task\'s test paths', () => {
  const t = tasksFile([
    task('T-001', { role: 'check', touches: ['test/s1.test.js'] }),
    task('T-002', { touches: ['test/'], after: ['T-001'] }),
  ]);
  const r = factory(['validate', 'tasks', '--run', run(t)]);
  assert.equal(r.code, 1);
  const f = r.json.errors.find((e) => e.code === 'build-touches-test');
  assert.match(f.message, /T-001/); assert.match(f.message, /T-002/);
});

test('Review Focus 3: ../x and /abs are bad-touch; ./a/ equals a/', () => {
  assert.throws(() => normalizeTouch('../x')); assert.throws(() => normalizeTouch('/abs'));
  assert.throws(() => normalizeTouch('a/../b'));
  assert.equal(normalizeTouch('./a/'), 'a/');
  assert.equal(pathsOverlap('./a/', 'a/b.js'), true);
  assert.equal(pathsOverlap('a/b.js', 'a/c.js'), false);
  assert.equal(pathsOverlap('ab/', 'a/b.js'), false);
  assert.equal(matchesTouches('./src/x/y.js', ['src/x/']), true);
  assert.equal(matchesTouches('src/xy.js', ['src/x/']), false);
  const r = factory(['validate', 'tasks', '--run', run(tasksFile([task('T-001', { touches: ['../x'] }), task('T-002', { touches: ['/abs'] })]))]);
  assert.deepEqual(r.json.errors.filter((e) => e.code === 'bad-touch').map((e) => e.id), ['T-001', 'T-002']);
});

test('more touches than files_per_task is a warning, not an error', () => {
  const many = Array.from({ length: BASE_PROFILE.limits.files_per_task + 1 }, (_, i) => `src/m/f${i}.js`);
  const r = factory(['validate', 'tasks', '--run', run(tasksFile([task('T-001', { touches: many })]))]);
  assert.equal(r.code, 0);
  assert.deepEqual(r.json.warnings.map((w) => [w.code, w.id]), [['oversize', 'T-001']]);
});

test('unknown refs and missing touches are errors', () => {
  const t = tasksFile([task('T-001', { cites: ['R-9'], checks: ['S-1', 'S-9'], after: ['T-099'] }), task('T-002', { touches: [] })]);
  const r = factory(['validate', 'tasks', '--run', run(t)]);
  assert.equal(r.code, 1);
  assert.equal(r.json.errors.filter((e) => e.code === 'unknown-ref').length, 3);
  assert.deepEqual(r.json.errors.filter((e) => e.code === 'missing-touches').map((e) => e.id), ['T-002']);
});

test('loadTasks fills defaults when tasks.json is absent', () => {
  const runDir = seedRun(repo, LOCKED);
  assert.deepEqual(loadTasks(runDir), { checks: [], tasks: [], not_built: [] });
  assert.deepEqual(validateTasks(runDir, { ...BASE_PROFILE }).errors.map((e) => e.code), ['scenario-uncovered']);
});

test('a non-array touches yields one missing-touches finding, not one per character', () => {
  const r = factory(['validate', 'tasks', '--run', run(tasksFile([task('T-001', { touches: 'src/a/' })]))]);
  assert.equal(r.code, 1);
  assert.deepEqual(r.json.errors.map((e) => [e.code, e.id]), [['missing-touches', 'T-001']]);
});

test('normalizeTouch collapses repeated slashes and dot segments', () => {
  assert.equal(normalizeTouch('a//b/'), 'a/b/');
  assert.equal(normalizeTouch('a/./b/'), 'a/b/');
  assert.equal(normalizeTouch('./a///b'), 'a/b');
  assert.throws(() => normalizeTouch('./.'));
});

test('oversize does not fire when touches is not an array', () => {
  const t = task('T-001'); t.touches = 'x'.repeat(40);
  const r = factory(['validate', 'tasks', '--run', run(tasksFile([t]))]);
  assert.deepEqual(r.json.warnings.filter((w) => w.code === 'oversize'), []);
});

test('a task id that is not T-<digits> is rejected, because ids become path segments', () => {
  const r = factory(['validate', 'tasks', '--run', run(tasksFile([task('../evil')]))]);
  assert.equal(r.code, 1);
  assert.ok(codes(r).includes('bad-task-id'));
});

test('a later plan may add tasks but may not change or remove a validated one', () => {
  const runDir = run(tasksFile([task('T-001'), task('T-002', { touches: ['src/b/'], after: ['T-001'] })]));
  assert.equal(factory(['validate', 'tasks', '--run', runDir]).code, 0);
  const adopted = JSON.parse(readFileSync(join(runDir, 'tasks-validated.json'), 'utf8'));
  assert.deepEqual(adopted.tasks.map((t) => t.id), ['T-001', 'T-002']);
  const write = (t) => writeFileSync(join(runDir, 'tasks.json'), JSON.stringify(t));
  openPlannerDispatch(runDir);
  write(tasksFile([task('T-001', { touches: ['src/', 'test/'] }), task('T-003', { touches: ['src/c/'], after: ['T-001'] })]));
  const r = factory(['validate', 'tasks', '--run', runDir]);
  assert.equal(r.code, 1);
  assert.deepEqual(r.json.errors.filter((e) => /^(changed|removed)-/.test(e.code)).map((e) => [e.code, e.id]), [['changed-task', 'T-001'], ['removed-task', 'T-002']]);
  assert.deepEqual(JSON.parse(readFileSync(join(runDir, 'tasks-validated.json'), 'utf8')), adopted, 'a failed validate leaves the copy alone');
  write(tasksFile([task('T-001'), task('T-002', { touches: ['src/b/'], after: ['T-001'] }), task('T-003', { touches: ['src/c/'], after: ['T-002'] })]));
  assert.equal(factory(['validate', 'tasks', '--run', runDir]).code, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(runDir, 'tasks-validated.json'), 'utf8')).tasks.map((t) => t.id), ['T-001', 'T-002', 'T-003']);
});

test('a duplicate task id and a role other than build or check are errors', () => {
  const r = factory(['validate', 'tasks', '--run', run(tasksFile([task('T-001'), task('T-001', { touches: ['src/z/'], after: [] }), task('T-002', { role: 'deploy', touches: ['src/y/'] })]))]);
  assert.equal(r.code, 1);
  assert.deepEqual(r.json.errors.filter((e) => e.code === 'duplicate-task-id').map((e) => e.id), ['T-001']);
  assert.deepEqual(r.json.errors.filter((e) => e.code === 'bad-role').map((e) => e.id), ['T-002']);
});

test('a build task may not touch any check task\'s test paths, even for another scenario', () => {
  const t = tasksFile([
    task('T-001', { role: 'check', touches: ['test/s2.test.js'], checks: ['S-2'] }),
    task('T-002', { touches: ['test/'], checks: ['S-1'], after: ['T-001'] }),
  ]);
  const r = factory(['validate', 'tasks', '--run', run(t, { scenarios: [S1, S2] })]);
  assert.equal(r.code, 1);
  const f = r.json.errors.find((e) => e.code === 'build-touches-test');
  assert.match(f.message, /build task T-002 touches paths owned by check task T-001/);
});

test('a planner check that starts a command with a protected command is refused', () => {
  const checks = [{ id: 'C-1', checker: 'cmd', ref: 'npm test && git push origin HEAD' }];
  const r = factory(['validate', 'tasks', '--run', run(tasksFile([task('T-001', { checks: ['S-1', 'C-1'] })], { checks }))]);
  assert.equal(r.code, 1);
  assert.deepEqual(r.json.errors.filter((e) => e.code === 'protected-command').map((e) => [e.id, e.message]), [['C-1', 'C-1 runs the protected command "git push"']]);
  const fine = [{ id: 'C-1', checker: 'cmd', ref: 'echo git push' }];
  assert.equal(factory(['validate', 'tasks', '--run', run(tasksFile([task('T-001', { checks: ['S-1', 'C-1'] })], { checks: fine }))]).code, 0);
});

test('a planner check needs a non-empty string ref and a known checker', () => {
  for (const bad of [{ id: 'C-1', checker: 'cmd' }, { id: 'C-1', checker: 'cmd', ref: '' }, { id: 'C-1', checker: 'cmd', ref: 7 }, { id: 'C-1', checker: 'nope', ref: 'true' }]) {
    const r = factory(['validate', 'tasks', '--run', run(tasksFile([task('T-001', { checks: ['S-1', 'C-1'] })], { checks: [bad] }))]);
    assert.equal(r.code, 1, JSON.stringify(bad));
    assert.deepEqual(r.json.errors.filter((e) => e.code === 'bad-check').map((e) => e.id), ['C-1'], JSON.stringify(bad));
  }
});

test('a check that becomes a protected command only once the runner resolves it is refused', () => {
  const profile = { ...BASE_PROFILE, checkers: { ...BASE_PROFILE.checkers, git: { cmd: 'git {ref}', env: null, timeout_s: 60, alone: false } } };
  const r2 = tmpRepo({ 'a.txt': 'x' }, profile);
  const checks = [{ id: 'C-1', checker: 'git', ref: 'push origin HEAD' }];
  const runDir = seedRun(r2, { ...LOCKED, tasks: tasksFile([task('T-001', { checks: ['S-1', 'C-1'] })], { checks }), validated: false });
  const r = factory(['validate', 'tasks', '--run', runDir]);
  assert.equal(r.code, 1);
  assert.deepEqual(r.json.errors.filter((e) => e.code === 'protected-command').map((e) => e.id), ['C-1']);
});

test('check ids are unique, and a kept id must appear exactly once, unchanged, for tasks and checks', () => {
  const c1 = { id: 'C-1', checker: 'cmd', ref: 'true' };
  const dup = factory(['validate', 'tasks', '--run', run(tasksFile([task('T-001', { checks: ['S-1', 'C-1'] })], { checks: [c1, { ...c1, ref: 'false' }] }))]);
  assert.equal(dup.code, 1);
  assert.deepEqual(dup.json.errors.filter((e) => e.code === 'duplicate-check-id').map((e) => e.id), ['C-1']);
  const runDir = run(tasksFile([task('T-001', { checks: ['S-1', 'C-1'] })], { checks: [c1] }));
  assert.equal(factory(['validate', 'tasks', '--run', runDir]).code, 0);
  openPlannerDispatch(runDir);
  writeFileSync(join(runDir, 'tasks.json'), JSON.stringify(tasksFile(
    [task('T-001', { checks: ['S-1', 'C-1'] }), task('T-001', { checks: ['S-1', 'C-1'], touches: ['src/', 'test/'] })],
    { checks: [c1, { ...c1, ref: 'false' }] },
  )));
  const r = factory(['validate', 'tasks', '--run', runDir]);
  assert.equal(r.code, 1);
  assert.deepEqual(r.json.errors.filter((e) => /^changed-/.test(e.code)).map((e) => [e.code, e.id]), [['changed-task', 'T-001'], ['changed-check', 'C-1']]);
});

test('a draft is adopted only under an open planner dispatch', () => {
  const runDir = seedRun(repo, { ...LOCKED, tasks: tasksFile([task('T-001')]), validated: false });
  rmSync(join(runDir, 'plan-dispatch.json'));
  const r = factory(['validate', 'tasks', '--run', runDir]);
  assert.equal(r.code, 1);
  assert.deepEqual(codes(r), ['no-planner-dispatch']);
  assert.equal(existsSync(join(runDir, 'tasks-validated.json')), false);
  openPlannerDispatch(runDir);
  assert.equal(factory(['validate', 'tasks', '--run', runDir]).code, 0);
  assert.equal(JSON.parse(readFileSync(join(runDir, 'plan-dispatch.json'), 'utf8')).open, false, 'adoption closes the dispatch');
  assert.deepEqual(codes(factory(['validate', 'tasks', '--run', runDir])), ['no-planner-dispatch']);
});

// ---- Parked work and repair drafts ----

// A run whose validated plan holds `kept`, with the listed tasks parked.
function withParked(kept, parked) {
  const runDir = seedRun(repo, { ...LOCKED, tasks: tasksFile(kept) });
  for (const id of parked) {
    mkdirSync(join(runDir, 'tasks', id), { recursive: true });
    writeFileSync(join(runDir, 'tasks', id, 'done.json'), JSON.stringify({ state: 'parked', reason: 'stuck' }));
  }
  return runDir;
}
const errorsOf = (runDir, tasks) => validateTasks(runDir, { ...BASE_PROFILE }, tasksFile(tasks)).errors;

test('after-parked: a new task after a parked task, directly or through new tasks, is refused and names the parked task', () => {
  const kept = [task('T-001'), task('T-002', { after: ['T-001'] })];
  const runDir = withParked(kept, ['T-001', 'T-002']);
  const direct = errorsOf(runDir, [...kept, task('T-003', { after: ['T-002'] })]);
  assert.deepEqual(direct.map((e) => [e.code, e.id]), [['after-parked', 'T-003']]);
  assert.match(direct[0].message, /T-001|T-002/);
  assert.match(direct[0].message, /never runs/);
  assert.match(direct[0].message, /does not depend on it/);
  assert.match(direct[0].message, /retried once that lands/);
  const through = errorsOf(runDir, [...kept, task('T-003', { checks: [] }), task('T-004', { checks: [], after: ['T-003', 'T-002'] }), task('T-005', { checks: [], after: ['T-004'] })]);
  assert.deepEqual(through.map((e) => [e.code, e.id]), [['after-parked', 'T-004'], ['after-parked', 'T-005']]);
});

test('after-parked: a new task that depends on nothing parked passes, and so does one after an unparked task', () => {
  const kept = [task('T-001'), task('T-002', { after: ['T-001'] }), task('T-003')];
  const runDir = withParked(kept, ['T-001', 'T-002']);
  assert.deepEqual(errorsOf(runDir, [...kept, task('T-004'), task('T-005', { after: ['T-003'] })]), []);
});

test('after-parked: only tasks new in the draft are refused; the validated plan is left alone', () => {
  const kept = [task('T-001'), task('T-002', { after: ['T-001'] })];
  const runDir = withParked(kept, ['T-001', 'T-002']);
  assert.deepEqual(errorsOf(runDir, kept), []);
});

test('overlap is not forced between a new task and a parked one, but is between two new tasks', () => {
  const kept = [task('T-001', { touches: ['src/a/'] })];
  const runDir = withParked(kept, ['T-001']);
  assert.deepEqual(errorsOf(runDir, [...kept, task('T-002', { touches: ['src/a/x.js'] })]), []);
  const both = errorsOf(runDir, [...kept, task('T-002', { touches: ['src/n/'] }), task('T-003', { touches: ['src/n/x.js'] })]);
  assert.deepEqual(both.map((e) => e.code), ['overlap']);
  // With no task parked the old rule stands.
  const running = withParked(kept, []);
  assert.deepEqual(errorsOf(running, [...kept, task('T-002', { touches: ['src/a/x.js'] })]).map((e) => e.code), ['overlap']);
});

test('check-on-most-tasks: one scenario in the checks of more than half of the build tasks, and at least three, is refused', () => {
  const runDir = seedRun(repo, { ...LOCKED, tasks: tasksFile([]), validated: false });
  const many = [1, 2, 3].map((n) => task(`T-00${n}`));
  const errors = validateTasks(runDir, { ...BASE_PROFILE }, tasksFile(many)).errors;
  assert.deepEqual(errors.map((e) => [e.code, e.id]), [['check-on-most-tasks', 'S-1']]);
  assert.match(errors[0].message, /S-1/);
  assert.match(errors[0].message, /3 of 3/);
  assert.match(errors[0].message, /the one task that completes it/);
  assert.match(errors[0].message, /final round checks every scenario/);
});

test('check-on-most-tasks: two tasks, exactly half, and check tasks do not count', () => {
  const runDir = seedRun(repo, { ...LOCKED, tasks: tasksFile([]), validated: false });
  const codesOf = (tasks) => validateTasks(runDir, { ...BASE_PROFILE }, tasksFile(tasks)).errors.map((e) => e.code);
  assert.deepEqual(codesOf([task('T-001'), task('T-002')]), []);
  assert.deepEqual(codesOf([task('T-001'), task('T-002'), task('T-003', { checks: [] }), task('T-004', { checks: [] }), task('T-005', { checks: [] }), task('T-006', { checks: [] })]), []);
  const tests = [1, 2, 3].map((n) => task(`T-00${n}`, { role: 'check', touches: [`test/t${n}/`] }));
  assert.deepEqual(codesOf([...tests, task('T-004')]), []);
});

test('check-on-most-tasks counts the tasks a draft adds, so a repair round is not held to the old plan', () => {
  const kept = [1, 2, 3].map((n) => task(`T-00${n}`));
  const runDir = withParked(kept, []);
  assert.deepEqual(errorsOf(runDir, [...kept, task('T-004', { touches: ['src/n/'] })]), []);
});

// ---- A fix for a stuck task ----

// A validated plan of T-001 (stuck, attempted), T-002 (untried, after T-001), T-003 (approved) and
// T-004 (attempted), with a fix dispatch open for T-001.
function fixRun() {
  const kept = [task('T-001', { touches: ['src/a/'] }), task('T-002', { touches: ['src/b/'], after: ['T-001'] }), task('T-003', { touches: ['test/'] }), task('T-004', { touches: ['src/d/'] })];
  const runDir = seedRun(repo, { ...LOCKED, tasks: tasksFile(kept) });
  const dir = (id) => join(runDir, 'tasks', id);
  for (const id of ['T-001', 'T-003', 'T-004']) mkdirSync(dir(id), { recursive: true });
  writeFileSync(join(dir('T-001'), 'packet-1.md'), 'x');
  writeFileSync(join(dir('T-004'), 'packet-1.md'), 'x');
  writeFileSync(join(dir('T-003'), 'done.json'), JSON.stringify({ state: 'approved', commit: 'abc' }));
  writeFileSync(join(runDir, 'plan-dispatch.json'), JSON.stringify({ open: true, mode: 'fix', round: null, task: 'T-001', decision: 1 }));
  return { runDir, kept };
}
const fixTask = (over = {}) => task('T-005', { touches: ['test/fix/'], checks: [], after: ['T-003'], ...over });
const fixErrors = (runDir, tasks) => validateTasks(runDir, { ...BASE_PROFILE }, tasksFile(tasks)).errors.map((e) => e.code);

test('a fix draft that adds one task after approved work, and changes nothing else, passes', () => {
  const { runDir, kept } = fixRun();
  assert.deepEqual(fixErrors(runDir, [...kept, fixTask()]), []);
});

test('a fix draft must add exactly one task', () => {
  const { runDir, kept } = fixRun();
  assert.deepEqual(fixErrors(runDir, kept), ['fix-one-task']);
  assert.ok(fixErrors(runDir, [...kept, fixTask(), fixTask({ id: 'T-006', touches: ['test/other/'] })]).includes('fix-one-task'));
});

test('a fix draft may put a task nothing was tried at after the new task, and no other existing task may change', () => {
  const { runDir, kept } = fixRun();
  const gained = kept.map((t) => (t.id === 'T-002' ? { ...t, after: ['T-001', 'T-005'] } : t));
  assert.deepEqual(fixErrors(runDir, [...gained, fixTask()]), []);
  const tried = kept.map((t) => (t.id === 'T-004' ? { ...t, after: ['T-005'] } : t));
  assert.deepEqual(fixErrors(runDir, [...tried, fixTask()]), ['changed-task']);
  const stuck = kept.map((t) => (t.id === 'T-001' ? { ...t, after: ['T-005'] } : t));
  assert.deepEqual(fixErrors(runDir, [...stuck, fixTask()]), ['changed-task']);
  const other = kept.map((t) => (t.id === 'T-002' ? { ...t, touches: ['src/z/'] } : t));
  assert.deepEqual(fixErrors(runDir, [...other, fixTask()]), ['changed-task']);
  const extra = kept.map((t) => (t.id === 'T-002' ? { ...t, after: ['T-001', 'T-005', 'T-003'] } : t));
  assert.deepEqual(fixErrors(runDir, [...extra, fixTask()]), ['changed-task']);
});

test('the fix task must be able to run now: its after is approved, and it is not after the stuck task', () => {
  const { runDir, kept } = fixRun();
  assert.deepEqual(fixErrors(runDir, [...kept, fixTask({ after: ['T-003', 'T-004'] })]), ['fix-after-unapproved']);
  assert.deepEqual(fixErrors(runDir, [...kept, fixTask({ after: ['T-003', 'T-001'] })]).sort(), ['fix-after-stuck', 'fix-after-unapproved']);
});

test('the usual rules still apply to a fix: an overlap with an untried task needs an order', () => {
  const { runDir, kept } = fixRun();
  assert.deepEqual(fixErrors(runDir, [...kept, fixTask({ touches: ['src/b/x.js'] })]), ['overlap']);
});

test('adopting a fix draft writes fix-<decision>.json into the stuck task\'s folder', () => {
  const { runDir, kept } = fixRun();
  writeFileSync(join(runDir, 'tasks.json'), JSON.stringify(tasksFile([...kept, fixTask()])));
  const r = factory(['validate', 'tasks', '--run', runDir]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(runDir, 'tasks', 'T-001', 'fix-1.json'), 'utf8')), { task: 'T-005' });
  assert.deepEqual(loadTasks(runDir).tasks.map((t) => t.id), ['T-001', 'T-002', 'T-003', 'T-004', 'T-005']);
});

test('a refused fix draft writes no fix file', () => {
  const { runDir, kept } = fixRun();
  writeFileSync(join(runDir, 'tasks.json'), JSON.stringify(tasksFile(kept)));
  assert.equal(factory(['validate', 'tasks', '--run', runDir]).code, 1);
  assert.equal(existsSync(join(runDir, 'tasks', 'T-001', 'fix-1.json')), false);
});

// ---- The shape of a plan ----

// A task with its own path and its own check, so that a link to it says nothing by itself.
const lone = (n, over = {}) => task(`T-00${n}`, { checks: [`C-${n}`], ...over });

test('planShape gives the longest after chain and the widest level', () => {
  const s = planShape([lone(1), lone(2), lone(3, { after: ['T-001'] }), lone(4, { after: ['T-003', 'T-002'] }), lone(5)]);
  assert.equal(s.longest_chain, 3);
  assert.equal(s.widest_level, 3);
  assert.deepEqual(planShape([]), { longest_chain: 0, widest_level: 0, queues: [], unexplained: [], uncited: [] });
});

test('planShape lists a path that three tasks name as a queue, the longest first', () => {
  const tasks = [
    lone(1, { touches: ['src/one.js', 'src/two.js', './src/one.js'] }),
    lone(2, { touches: ['src/one.js', 'src/two.js'] }),
    lone(3, { touches: ['src/one.js', 'src/two.js', 'src/three.js'] }),
    lone(4, { touches: ['src//one.js', 'src/three.js'] }),
  ];
  assert.deepEqual(planShape(tasks).queues, [
    { path: 'src/one.js', tasks: ['T-001', 'T-002', 'T-003', 'T-004'] },
    { path: 'src/two.js', tasks: ['T-001', 'T-002', 'T-003'] },
  ]);
});

test('planShape lists an after link that nothing explains', () => {
  assert.deepEqual(planShape([lone(1), lone(2, { after: ['T-001'] })]).unexplained, [{ task: 'T-002', after: 'T-001' }]);
});

test('a link is explained by why_after, by overlapping touches, or by a shared check', () => {
  const links = (over, first = {}) => planShape([lone(1, first), lone(2, { after: ['T-001'], ...over })]).unexplained;
  assert.deepEqual(links({ why_after: { 'T-001': 'uses its type' } }), []);
  assert.deepEqual(links({ touches: ['src/a/x.js'] }, { touches: ['src/a/'] }), []);
  assert.deepEqual(links({ checks: ['C-1'] }), []);
});

test('planShape copes with a draft that validation will refuse', () => {
  const s = planShape([
    lone(1, { after: ['T-002'], touches: ['/abs'] }),
    lone(2, { after: ['T-001', 'T-009'], touches: 'no', checks: 'no' }),
    lone(3, { after: 'no' }), null,
  ]);
  assert.ok(s.longest_chain >= 2);
  assert.deepEqual(s.unexplained, [{ task: 'T-001', after: 'T-002' }, { task: 'T-002', after: 'T-001' }]);
});

test('why_after is accepted when its keys are in after and its reasons are text', () => {
  const t = tasksFile([task('T-001'), task('T-002', { after: ['T-001'], why_after: { 'T-001': 'uses what it adds' } })]);
  const r = factory(['validate', 'tasks', '--run', run(t)]);
  assert.equal(r.code, 0, r.stdout);
});

test('a malformed why_after, or a key that is not in after, is refused', () => {
  for (const why_after of ['because', ['T-001'], { 'T-001': '' }, { 'T-001': 3 }, { 'T-003': 'not in after' }, null]) {
    const t = tasksFile([task('T-001'), task('T-002', { after: ['T-001'], why_after })]);
    const r = factory(['validate', 'tasks', '--run', run(t)]);
    assert.equal(r.code, 1, JSON.stringify(why_after));
    assert.deepEqual(codes(r), ['bad-why-after'], JSON.stringify(why_after));
  }
});

test('queues and unexplained links are warnings, and the plan is still adopted', () => {
  const checks = [1, 2].map((n) => ({ id: `C-${n}`, checker: 'cmd', ref: 'true' }));
  const tasks = [
    task('T-001', { touches: ['src/one.js'] }),
    task('T-002', { touches: ['src/one.js'], after: ['T-001'] }),
    task('T-003', { touches: ['src/one.js'], checks: ['C-2'], after: ['T-002'] }),
    task('T-004', { touches: ['src/four.js'], checks: ['C-1'], after: ['T-003'] }),
  ];
  const runDir = run(tasksFile(tasks, { checks }));
  // A shape round waits for a first plan in `factory next`; here one is already recorded as spent.
  writeFileSync(join(runDir, 'plan-attempts.jsonl'), '{"shape":true}\n');
  const r = factory(['validate', 'tasks', '--run', runDir]);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(r.json.warnings.map((w) => [w.code, w.id]), [['file-queue', 'T-001'], ['after-no-reason', 'T-004']]);
  assert.equal(r.json.warnings[0].message, 'src/one.js is in the touches of 3 tasks (T-001, T-002, T-003), so they are written one after another; you may give each its own file, or give the file to one task that comes after them');
  assert.match(r.json.warnings[1].message, /T-004 comes after T-003/);
  assert.equal(r.json.shape.longest_chain, 4);
  assert.equal(loadTasks(runDir).tasks.length, 4);
});

// ---- Reconcile tasks: tests written apart are moved together at the end ----

const chk = (id, over = {}) => task(id, { role: 'check', ...over });
const reconcile_ = (over = {}) => task('T-005', { role: 'reconcile', touches: ['test/a.sh', 'test/b.sh', 'test/all.sh'], checks: ['S-1', 'S-2'], after: ['T-003', 'T-004'], ...over });
const RED = [{ ...S1, red_first: true }, { ...S2, red_first: true }];
const reconcilePlan = (over = {}) => [
  chk('T-001', { touches: ['test/a.sh'], checks: ['S-1'] }),
  chk('T-002', { touches: ['test/b.sh'], checks: ['S-2'] }),
  task('T-003', { checks: ['S-1'], after: ['T-001'] }),
  task('T-004', { checks: ['S-2'], after: ['T-002'] }),
  reconcile_(over),
];
const validateReconcile = (tasks) => factory(['validate', 'tasks', '--run', run(tasksFile(tasks), { scenarios: RED })]);

test('a plan that ends with a reconcile task over two check tasks passes', () => {
  const r = validateReconcile(reconcilePlan());
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(r.json.errors, []);
});

test('a reconcile task before a build of one of its checks is refused', () => {
  const r = validateReconcile(reconcilePlan({ after: ['T-003', 'T-002'] }));
  assert.equal(r.code, 1);
  assert.deepEqual(r.json.errors.map((e) => [e.code, e.id]), [['reconcile-too-early', 'T-005']]);
  assert.match(r.json.errors[0].message, /T-005 must come after T-004/);
});

test('a reconcile task comes after every task that touches its paths, shared check or not', () => {
  const extra = task('T-006', { touches: ['test/all.sh'], checks: [] });
  const r = validateReconcile([...reconcilePlan(), extra]);
  assert.ok(codes(r).includes('reconcile-too-early'), r.stdout);
});

test('a reconcile task must list checks', () => {
  const r = validateReconcile(reconcilePlan({ checks: [] }));
  assert.ok(codes(r).includes('reconcile-no-checks'), r.stdout);
});

test('a scenario that only a reconcile task lists is refused', () => {
  const only = reconcile_({ id: 'T-001', after: [], checks: ['S-1', 'S-2'] });
  const r = validateReconcile([only]);
  assert.deepEqual(r.json.errors.map((e) => [e.code, e.id]), [['reconcile-only-scenario', 'S-1'], ['reconcile-only-scenario', 'S-2']]);
});

test('a reconcile task is neither the red-first test nor a build of a scenario', () => {
  // With only a reconcile task before it, a red-first build still has no earlier check task.
  const t = [reconcile_({ id: 'T-001', after: [], touches: ['test/a.sh'] }), task('T-002', { after: ['T-001'] })];
  assert.deepEqual(validateReconcile(t).json.errors.filter((e) => e.code === 'red-first-unchecked').map((e) => e.id), ['T-002']);
  // And reconcile tasks do not water down the count of tasks that are not check tasks.
  const builds = [1, 2, 3].map((n) => task(`T-00${n}`));
  const moves = [4, 5, 6, 7].map((n) => task(`T-00${n}`, { role: 'reconcile', checks: ['S-2'], after: ['T-001', 'T-002', 'T-003'] }));
  const r = factory(['validate', 'tasks', '--run', run(tasksFile([...builds, ...moves]), { scenarios: [S1, S2] })]);
  assert.deepEqual(r.json.errors.filter((e) => e.code === 'check-on-most-tasks').map((e) => e.id), ['S-1']);
});

// A repair round's draft over an adopted plan that ends in a reconcile task.
function repairAfterReconcile(later) {
  const runDir = seedRun(repo, { ...LOCKED, scenarios: RED, tasks: tasksFile(reconcilePlan()) });
  writeFileSync(join(runDir, 'tasks.json'), JSON.stringify(tasksFile([...reconcilePlan(), ...later])));
  openPlannerDispatch(runDir, 'repair', 1);
  return factory(['validate', 'tasks', '--run', runDir]);
}

test('tasks added after an adopted reconcile need not come before it', () => {
  const r = repairAfterReconcile([chk('T-006', { touches: ['test/all.sh'], checks: ['S-1'], after: ['T-005'] }), task('T-007', { checks: ['S-1'], after: ['T-006'] })]);
  assert.equal(r.code, 0, r.stdout);
});

test('a build task may not touch the files a reconcile task owns', () => {
  const r = repairAfterReconcile([chk('T-006', { touches: ['test/c.sh'], checks: ['S-1'] }), task('T-007', { touches: ['test/all.sh'], checks: ['S-1'], after: ['T-006', 'T-005'] })]);
  assert.deepEqual(r.json.errors.map((e) => [e.code, e.id]), [['build-touches-test', 'T-007']]);
});

// ---- The reconciliation pass ----

// An adopted plan whose tasks are all finished, and the draft the reconcile pass wrote over it.
function reconcileDraft(added, { kept = [task('T-001', { touches: ['src/a.js'], checks: ['S-1', 'S-2'] })], files } = {}) {
  const at = files ? tmpRepo(files) : repo;
  const runDir = seedRun(at, { ...LOCKED, scenarios: [S1, S2], tasks: tasksFile(kept) });
  for (const t of kept) putJson(join(runDir, 'tasks', t.id, 'done.json'), { state: 'approved' });
  writeFileSync(join(runDir, 'tasks.json'), JSON.stringify(tasksFile([...kept, ...added])));
  openPlannerDispatch(runDir, 'reconcile');
  return { runDir, r: factory(['validate', 'tasks', '--run', runDir]) };
}
const move = (over = {}) => task('T-009', { role: 'reconcile', touches: ['src/a.js', 'src/all.js'], checks: ['S-1'], ...over });
const found = (r) => r.json.errors.map((e) => [e.code, e.id]);

test('a reconcile task added after the build needs no order with the finished tasks', () => {
  const { r } = reconcileDraft([move()]);
  assert.deepEqual(found(r), []);
});

test('two reconcile tasks over different files need no order, even with a check in common', () => {
  const { r } = reconcileDraft([move(), move({ id: 'T-010', touches: ['src/other.js'] })]);
  assert.deepEqual(found(r), []);
});

test('two new reconcile tasks over the same file still need an order', () => {
  const { r } = reconcileDraft([move(), move({ id: 'T-010' })]);
  assert.ok(codes(r).includes('overlap'), r.stdout);
});

test('a reconcile task may not change a file that was there before the run', () => {
  const files = { 'src/old.js': 'old\n', 'lib/kept.js': 'kept\n' };
  for (const path of ['src/old.js', 'lib/', 'lib', './src//old.js']) {
    const { r } = reconcileDraft([move({ touches: [path] })], { files });
    assert.deepEqual(found(r), [['reconcile-old-file', 'T-009']], path);
    assert.match(r.json.errors[0].message, /a reconcile task changes only files this run added/);
  }
});

test('a reconcile task may name a path the base commit does not have', () => {
  const { r } = reconcileDraft([move({ touches: ['src/added.js', 'src/new/'] })], { files: { 'src/old.js': 'old\n' } });
  assert.deepEqual(found(r), []);
});

test('the reconcile pass adds only reconcile tasks and changes no existing one', () => {
  const { r } = reconcileDraft([task('T-009', { touches: ['src/more.js'] })]);
  assert.ok(codes(r).includes('reconcile-only-adds'), r.stdout);
  const kept = [task('T-001', { touches: ['src/a.js'], checks: ['S-1', 'S-2'] })];
  const runDir = seedRun(repo, { ...LOCKED, scenarios: [S1, S2], tasks: tasksFile(kept) });
  writeFileSync(join(runDir, 'tasks.json'), JSON.stringify(tasksFile([{ ...kept[0], title: 'Other' }])));
  openPlannerDispatch(runDir, 'reconcile');
  assert.ok(codes(factory(['validate', 'tasks', '--run', runDir])).includes('changed-task'));
});

test('a reconcile draft that adds nothing is adopted', () => {
  const { r } = reconcileDraft([]);
  assert.equal(r.code, 0, r.stdout);
});

test('a later build may change code a reconcile task regrouped, when no test moved', () => {
  const kept = [task('T-001', { touches: ['src/a.js'], checks: ['S-1', 'S-2'] }), move({ id: 'T-002', after: ['T-001'] })];
  const later = task('T-003', { touches: ['src/all.js'], after: ['T-002'] });
  const runDir = seedRun(repo, { ...LOCKED, scenarios: [S1, S2], tasks: tasksFile(kept) });
  writeFileSync(join(runDir, 'tasks.json'), JSON.stringify(tasksFile([...kept, later])));
  openPlannerDispatch(runDir, 'repair', 1);
  assert.deepEqual(found(factory(['validate', 'tasks', '--run', runDir])), []);
});

test('tests a reconcile task moved stay protected when a second one moves them again', () => {
  const tasks = [
    task('T-001', { role: 'check', touches: ['test/a.sh'] }),
    task('T-002', { role: 'reconcile', touches: ['test/a.sh', 'test/all.sh'], after: ['T-001'] }),
    task('T-003', { role: 'reconcile', touches: ['test/all.sh', 'test/grouped.sh'], after: ['T-002'] }),
    task('T-004', { role: 'reconcile', touches: ['src/all.js'], after: ['T-001'] }),
  ];
  assert.deepEqual(tasks.map((t) => ownsTests(t, tasks)), [true, true, true, false]);
});

test('planShape lists the R-, A- and S- ids a title names that the task does not cite', () => {
  const s = planShape([
    lone(1, { title: 'Build R-2 and A-1, proved by S-3', cites: ['A-1'] }),
    lone(2, { title: 'Nothing to name', cites: [] }),
    lone(3, { title: 'R-1 again, and R-1', cites: ['R-1'] }),
    lone(4, { title: undefined, cites: undefined }),
  ]);
  assert.deepEqual(s.uncited, [{ task: 'T-001', ids: ['R-2', 'S-3'] }]);
});
