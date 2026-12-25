import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpRepo, factory, seedRun, task, tasksFile, LOCKED, BASE_PROFILE, LENIENT_PROFILE, fakeAttempt, fakeDecision, writePlan, openPlannerDispatch } from './helpers.mjs';
import { nextAction, taskState, resumeRun } from '../lib/next.mjs';
import { loadRun, saveRun, startRun } from '../lib/runs.mjs';

const put = (path, body) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body); };
const putJson = (path, v) => put(path, JSON.stringify(v, null, 2) + '\n');
const readJ = (p) => JSON.parse(readFileSync(p, 'utf8'));
const jsonl = (p) => (existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

const profileWith = (limits = {}, extra = {}) => ({ ...BASE_PROFILE, limits: { ...BASE_PROFILE.limits, ...limits }, ...extra });

// For the tests of what follows the build: they step to the final round without the pass before it.
const NO_PASS = { reconcile: 0 };

// A started run with the given tasks.
function setup(tasks = [task('T-001', { touches: ['src/'] })], { limits, ladder, review, start, models } = {}) {
  const profile = profileWith(limits, { ...(ladder ? { ladder } : {}), ...(review ? { review } : {}), ...(start ? { start } : {}), ...(models ? { models } : {}) });
  const repo = tmpRepo({ 'src/keep.txt': 'keep\n' }, profile);
  // The library start, not the verb: the verb would already have asked for the first action.
  const runDir = seedRun(repo, { ...LOCKED, tasks: tasksFile(tasks) });
  const { worktree, branch } = startRun(runDir);
  return { runDir, worktree, branch, repo };
}

// Back to planning: no plan has validated yet.
const unplan = (runDir) => { rmSync(join(runDir, 'tasks-validated.json'), { force: true }); openPlannerDispatch(runDir); };

const done = (runDir, id, state = 'approved') => putJson(join(runDir, 'tasks', id, 'done.json'), state === 'approved' ? { state, commit: 'abc' } : { state, reason: 'r' });
const halt = (runDir) => loadRun(runDir).halt;

test('S-3: scenarios.json edited after the lock makes next refuse and name the file', () => {
  const repo = tmpRepo();
  const runDir = seedRun(repo, LOCKED);
  writeFileSync(join(runDir, 'scenarios.json'), '[]\n');
  assert.deepEqual(nextAction(runDir), { action: 'refuse', reason: 'lock changed', files: ['scenarios.json'] });
  const r = factory(['next', '--run', runDir]);
  assert.equal(r.code, 1);
  assert.equal(r.json.action, 'refuse');
  assert.deepEqual(r.json.files, ['scenarios.json']);
});

test('a fresh locked run starts, then asks the planner for tasks', () => {
  const repo = tmpRepo();
  const runDir = seedRun(repo, LOCKED);
  const first = nextAction(runDir);
  assert.equal(first.action, 'exec');
  assert.match(first.command, /^factory start /);
  assert.equal(typeof first.timeout_s, 'number');
  const started = factory(['start', '--run', runDir]);
  assert.equal(started.code, 0);
  assert.equal(started.json.next.agent, 'planner');
  const a = nextAction(runDir);
  assert.deepEqual({ ...a, packet: undefined }, { action: 'dispatch', agent: 'planner', model: 'opus', packet: undefined, task: null, attempt: null, after: a.after });
  assert.match(a.after, /factory validate tasks/);
  assert.ok(existsSync(a.packet));
  assert.match(readFileSync(a.packet, 'utf8'), /Planner: tasks/);
});

test('invalid tasks send the planner back with the errors; three failed validations halt the run', () => {
  const { runDir } = setup();
  unplan(runDir);
  putJson(join(runDir, 'tasks.json'), tasksFile([task('T-001', { checks: [] })]));
  const a = nextAction(runDir);
  assert.equal(a.agent, 'planner');
  assert.match(readFileSync(a.packet, 'utf8'), /scenario-uncovered/);
  const plan = join(runDir, 'plan-attempts.jsonl');
  put(plan, '{"ok":false}\n{"ok":false}\n{"ok":false}\n');
  const g = nextAction(runDir);
  assert.match(g.command, /^factory gate /);
  assert.equal(halt(runDir).reason, 'plan');
});

test('a new task dispatches a worker at its start rung with the ladder model', () => {
  const { runDir } = setup([task('T-001', { touches: ['src/'] })]);
  const a = nextAction(runDir);
  assert.equal(a.action, 'dispatch');
  assert.equal(a.agent, 'worker');
  assert.equal(a.model, 'haiku');
  assert.equal(a.attempt, 1);
  assert.equal(a.task, 'T-001');
  assert.match(a.after, /check T-001 --attempt 1/);
  assert.match(readFileSync(a.packet, 'utf8'), /^<!-- rung: 1 -->/);
  assert.deepEqual(taskState(runDir, { id: 'T-001' }), { state: 'pending', attempt: 1, rung: 1, exhausted: false });
});

test('a failed check moves up one rung', () => {
  const { runDir } = setup();
  fakeAttempt(runDir, 'T-001', 1, { rung: 1, report: true, checks: 'fail' });
  const a = nextAction(runDir);
  assert.equal(a.agent, 'worker');
  assert.equal(a.attempt, 2);
  assert.equal(a.model, 'sonnet');
  assert.match(readFileSync(a.packet, 'utf8'), /^<!-- rung: 2 -->/);
  assert.match(a.after, /check T-001 --attempt 2/);
});

test('a passing check whose audit is not ok counts as a failed check', () => {
  const { runDir } = setup();
  fakeAttempt(runDir, 'T-001', 1, { rung: 1, report: true, checks: { verdict: 'pass', audit: { ok: false, outside: ['x'] } } });
  const a = nextAction(runDir);
  assert.equal(a.agent, 'worker');
  assert.equal(a.attempt, 2);
});

test('repeat-marked reviews in a row skip to the top rung', () => {
  const { runDir } = setup([task('T-001', { touches: ['src/'] })], { ladder: ['haiku', 'sonnet', 'opus', 'fable'] });
  const rev = { verdict: 'request-changes', findings: [{ cites: 'R-1', change: 'x', repeats: true }] };
  fakeAttempt(runDir, 'T-001', 1, { rung: 1, report: true, checks: 'pass', review: rev });
  fakeAttempt(runDir, 'T-001', 2, { rung: 2, report: true, checks: 'pass', review: rev });
  // attempt 2 is below the top rung; its stalled review sends the next attempt to the top
  const a = nextAction(runDir);
  assert.equal(a.attempt, 3);
  assert.equal(a.model, 'fable');
});

test('three failed attempts on a three-rung ladder call the decider', () => {
  const { runDir } = setup();
  for (const n of [1, 2, 3]) fakeAttempt(runDir, 'T-001', n, { rung: n, report: true, checks: 'fail' });
  const a = nextAction(runDir);
  assert.equal(a.agent, 'decider');
  assert.match(readFileSync(a.packet, 'utf8'), /Decider: stuck/);
});

test('a report with a question calls the decider before any check', () => {
  const { runDir } = setup();
  fakeAttempt(runDir, 'T-001', 1, { rung: 1, report: { question: 'which table?' } });
  const a = nextAction(runDir);
  assert.equal(a.agent, 'decider');
  assert.match(a.after, /record decision --task T-001/);
});

test('a report without a checks file asks for the check (resume)', () => {
  const { runDir } = setup();
  fakeAttempt(runDir, 'T-001', 1, { rung: 1, report: true });
  const a = nextAction(runDir);
  assert.equal(a.action, 'exec');
  assert.match(a.command, /^factory check T-001 --attempt 1 /);
  assert.equal(typeof a.timeout_s, 'number');
});

test('a blocked check halts the run', () => {
  const { runDir } = setup();
  fakeAttempt(runDir, 'T-001', 1, { rung: 1, report: true, checks: 'blocked' });
  const a = nextAction(runDir);
  assert.match(a.command, /^factory gate /);
  assert.deepEqual(halt(runDir), { reason: 'blocked', detail: 'T-001' });
});

test('a passing check dispatches the reviewer; an approval asks for the commit', () => {
  const { runDir } = setup();
  fakeAttempt(runDir, 'T-001', 1, { rung: 1, report: true, checks: 'pass' });
  const r = nextAction(runDir);
  assert.equal(r.agent, 'reviewer');
  assert.equal(r.model, 'sonnet');
  assert.equal(r.attempt, 1);
  assert.match(r.after, /record review --task T-001 --attempt 1/);
  assert.match(readFileSync(r.packet, 'utf8'), /Task/);
  fakeAttempt(runDir, 'T-001', 1, { rung: 1, report: true, checks: 'pass', review: 'approve' });
  const c = nextAction(runDir);
  assert.equal(c.action, 'exec');
  assert.match(c.command, /^factory commit T-001 --run /);
  assert.ok(!/--park/.test(c.command));
});

test('a decide decision gives one more attempt at the top rung while allowance remains', () => {
  const { runDir } = setup();
  for (const n of [1, 2, 3]) fakeAttempt(runDir, 'T-001', n, { rung: n, report: true, checks: 'fail' });
  fakeDecision(runDir, 'T-001', { action: 'decide', text: 'use the cache table' });
  const a = nextAction(runDir);
  assert.equal(a.agent, 'worker');
  assert.equal(a.attempt, 4);
  assert.equal(a.model, 'opus');
  const packet = readFileSync(a.packet, 'utf8');
  assert.match(packet, /^<!-- rung: 3 -->/);
  assert.match(packet, /use the cache table/);
});

test('a decide decision with no allowance left parks the task', () => {
  const { runDir } = setup([task('T-001', { touches: ['src/'] })], { limits: { decisions: 1 } });
  for (const n of [1, 2, 3]) fakeAttempt(runDir, 'T-001', n, { rung: n, report: true, checks: 'fail' });
  fakeDecision(runDir, 'T-001', { action: 'decide', text: 'first try' });
  fakeAttempt(runDir, 'T-001', 4, { rung: 3, report: true, checks: 'fail' });
  fakeDecision(runDir, 'T-001', { action: 'decide', text: 'second try' });
  const a = nextAction(runDir);
  assert.equal(a.action, 'exec');
  assert.match(a.command, /^factory commit T-001 --park --reason /);
});

test('a park decision parks the task with its text; a halt decision halts the run', () => {
  const { runDir } = setup();
  for (const n of [1, 2, 3]) fakeAttempt(runDir, 'T-001', n, { rung: n, report: true, checks: 'fail' });
  fakeDecision(runDir, 'T-001', { action: 'park', text: 'needs a product call' });
  const p = nextAction(runDir);
  assert.match(p.command, /^factory commit T-001 --park --reason 'needs a product call' /);
  fakeDecision(runDir, 'T-001', { action: 'halt', text: 'stop' });
  const h = nextAction(runDir);
  assert.match(h.command, /^factory gate /);
  assert.equal(halt(runDir).reason, 'decider');
});

test('a task whose dependency is parked is parked', () => {
  const { runDir } = setup([task('T-001'), task('T-002', { after: ['T-001'] })]);
  done(runDir, 'T-001', 'parked');
  const a = nextAction(runDir);
  assert.equal(a.action, 'exec');
  assert.match(a.command, /^factory commit T-002 --park --reason 'depends on parked task' /);
});

test('when all tasks are done the final pass is requested; a pass leads to gate', () => {
  const { runDir } = setup(undefined, { limits: NO_PASS });
  done(runDir, 'T-001');
  const a = nextAction(runDir);
  assert.equal(a.action, 'exec');
  assert.match(a.command, /^factory check --final /);
  putJson(join(runDir, 'final', 'round-1.json'), { round: 1, verdict: 'pass', results: [], standing: [] });
  assert.match(nextAction(runDir).command, /^factory gate /);
});

test('a blocked final round halts the run', () => {
  const { runDir } = setup();
  done(runDir, 'T-001');
  putJson(join(runDir, 'final', 'round-1.json'), { round: 1, verdict: 'blocked', results: [], standing: [] });
  assert.match(nextAction(runDir).command, /^factory gate /);
  assert.equal(halt(runDir).reason, 'blocked');
});

const FAILED_ROUND = (round, ids = ['S-1']) => ({ round, verdict: 'fail', results: ids.map((id) => ({ id, result: 'fail', reason: null })), standing: [] });

test('a failed round under the repair limit dispatches the decider for triage', () => {
  const { runDir } = setup();
  done(runDir, 'T-001');
  putJson(join(runDir, 'final', 'round-1.json'), FAILED_ROUND(1));
  const a = nextAction(runDir);
  assert.equal(a.agent, 'decider');
  assert.equal(a.model, 'opus');
  assert.match(a.after, /record triage --round 1/);
  assert.match(readFileSync(a.packet, 'utf8'), /Decider: triage/);
});

const item = (action, scenario = 'S-1') => ({ scenario, cause: 'code', action, where: [], text: `${action} it` });

test('a repair triage dispatches the planner; finished repair tasks start round 2', () => {
  const { runDir } = setup([task('T-001')]);
  done(runDir, 'T-001');
  putJson(join(runDir, 'final', 'round-1.json'), FAILED_ROUND(1));
  putJson(join(runDir, 'final', 'triage-1.json'), { items: [item('repair')] });
  const p = nextAction(runDir);
  assert.equal(p.agent, 'planner');
  assert.match(p.after, /factory validate tasks/);
  assert.match(readFileSync(p.packet, 'utf8'), /Planner: repair/);
  // the planner adds a repair task for round 1; it is validated before anything uses it
  putJson(join(runDir, 'tasks.json'), tasksFile([task('T-001'), task('T-002', { repairs: 'S-1', round: 1 })]));
  assert.match(nextAction(runDir).command, /^factory validate tasks /);
  assert.equal(factory(['validate', 'tasks', '--run', runDir]).code, 0);
  const w = nextAction(runDir);
  assert.equal(w.agent, 'worker');
  assert.equal(w.task, 'T-002');
  done(runDir, 'T-002');
  const r2 = nextAction(runDir);
  assert.match(r2.command, /^factory check --final /);
});

test('a triage with a repair item and a halt item plans the repair first, then halts', () => {
  const { runDir } = setup([task('T-001')]);
  done(runDir, 'T-001');
  putJson(join(runDir, 'final', 'round-1.json'), FAILED_ROUND(1));
  putJson(join(runDir, 'final', 'triage-1.json'), { items: [item('repair'), item('halt', 'S-2')] });
  assert.equal(nextAction(runDir).agent, 'planner');
  assert.equal(halt(runDir), null);
  writePlan(runDir, tasksFile([task('T-001'), task('T-002', { repairs: 'S-1', round: 1 })]));
  done(runDir, 'T-002');
  assert.match(nextAction(runDir).command, /^factory gate /);
  assert.deepEqual(halt(runDir), { reason: 'triage', detail: 'S-2' });
});

test('an approval goes stale after an edit: check again, then the reviewer sees the new tree before any commit', () => {
  const { runDir, worktree } = setup();
  fakeAttempt(runDir, 'T-001', 1, { rung: 1, report: true, checks: 'pass', review: 'approve' });
  assert.match(nextAction(runDir).command, /^factory commit T-001 /);
  writeFileSync(join(worktree, 'src', 'late.js'), 'late\n');
  assert.match(nextAction(runDir).command, /^factory check T-001 --attempt 1 /);
  // the recheck: same attempt, new tree; the old review still names the old tree
  const c = readJ(join(runDir, 'tasks/T-001/checks-1.json'));
  const fresh = factory(['check', 'T-001', '--attempt', '1', '--run', runDir]);
  assert.equal(fresh.code, 0, fresh.stderr);
  assert.notEqual(readJ(join(runDir, 'tasks/T-001/checks-1.json')).tree, c.tree);
  const a = nextAction(runDir, { log: false });
  assert.equal(a.agent, 'reviewer');
});

test('a repair item still failing after the last repair round is outstanding with its triage text', () => {
  const { runDir } = setup([task('T-001')], { limits: { repair_rounds: 1 } });
  done(runDir, 'T-001');
  putJson(join(runDir, 'final', 'round-1.json'), FAILED_ROUND(1, ['S-1', 'S-2']));
  putJson(join(runDir, 'final', 'triage-1.json'), { items: [{ ...item('repair', 'S-1'), where: ['a.txt'], text: 'a.txt is missing' }, item('repair', 'S-2')] });
  // Repair has not been tried yet: nothing is outstanding.
  writePlan(runDir, tasksFile([task('T-001'), task('T-002', { repairs: 'S-1', round: 1 })]));
  done(runDir, 'T-002');
  nextAction(runDir);
  assert.deepEqual(readJ(join(runDir, 'final', 'outstanding.json')), []);
  // After the last repair round, only the scenario that still fails is listed.
  putJson(join(runDir, 'final', 'round-2.json'), FAILED_ROUND(2, ['S-1']));
  assert.match(nextAction(runDir).command, /^factory gate /);
  assert.deepEqual(readJ(join(runDir, 'final', 'outstanding.json')), [{ round: 1, scenario: 'S-1', cause: 'code', where: ['a.txt'], text: 'a.txt is missing' }]);
});

test('the same dispatch returned a fourth time with no new file halts the run as stuck', () => {
  const { runDir } = setup();
  const seen = [nextAction(runDir), nextAction(runDir), nextAction(runDir)];
  assert.ok(seen.every((a) => a.agent === 'worker'));
  assert.deepEqual(seen[1], seen[0]);
  const fourth = nextAction(runDir);
  assert.match(fourth.command, /^factory gate /);
  assert.equal(halt(runDir).reason, 'stuck');
  assert.equal(jsonl(join(runDir, 'actions.jsonl')).length, 3);
  // the gate that follows a halt is not itself counted as a repeat
  assert.match(nextAction(runDir).command, /^factory gate /);
  assert.equal(halt(runDir).reason, 'stuck');
});

test('resume clears the halt and deletes blocked checks files only', () => {
  const { runDir } = setup([task('T-001'), task('T-002')]);
  fakeAttempt(runDir, 'T-001', 1, { rung: 1, report: true, checks: 'blocked' });
  fakeAttempt(runDir, 'T-001', 2, { rung: 1, report: true, checks: 'fail' });
  fakeAttempt(runDir, 'T-002', 1, { rung: 1, report: true, checks: 'pass' });
  saveRun(runDir, { ...loadRun(runDir), halt: { reason: 'stuck', detail: 'x' } });
  const r = factory(['next', '--resume', '--run', runDir]);
  assert.equal(r.code, 0);
  assert.equal(loadRun(runDir).halt, null);
  assert.equal(existsSync(join(runDir, 'tasks/T-001/checks-1.json')), false);
  assert.equal(existsSync(join(runDir, 'tasks/T-001/checks-2.json')), true);
  assert.equal(existsSync(join(runDir, 'tasks/T-002/checks-1.json')), true);
  assert.notEqual(r.json.action, 'exec', 'the run is not still halted');
});

test('a failing scenario with no item in a triage that leads to the gate is outstanding as not triaged', () => {
  const { runDir } = setup();
  done(runDir, 'T-001');
  putJson(join(runDir, 'final', 'round-1.json'), FAILED_ROUND(1, ['S-1', 'S-2']));
  putJson(join(runDir, 'final', 'triage-1.json'), { items: [item('park', 'S-1')] });
  assert.match(nextAction(runDir).command, /^factory gate /);
  const out = readJ(join(runDir, 'final', 'outstanding.json'));
  assert.deepEqual(out.map((o) => o.scenario), ['S-1', 'S-2']);
  assert.equal(out[1].text, 'not triaged');
});

test('a leftover reply_file is removed before its dispatch is returned, and a successful record --from removes it', () => {
  const { runDir } = setup();
  fakeAttempt(runDir, 'T-001', 1, { rung: 1, report: true, checks: 'pass' });
  const replyFile = join(runDir, 'replies', 'reviewer-T-001-1.json');
  putJson(replyFile, { stale: true });
  const r = nextAction(runDir);
  assert.equal(r.reply_file, replyFile);
  assert.equal(existsSync(replyFile), false, 'the stale reply is gone, so the session writes a fresh file');
  writeFileSync(replyFile, 'not json at all');
  const bad = factory(['record', 'review', '--task', 'T-001', '--attempt', '1', '--run', runDir, '--from', replyFile]);
  assert.notEqual(bad.code, 0);
  assert.equal(existsSync(replyFile), true, 'a failed record keeps the reply for the retry');
  writeFileSync(replyFile, JSON.stringify({ verdict: 'approve', findings: [], question: null }));
  const ok = factory(['record', 'review', '--task', 'T-001', '--attempt', '1', '--run', runDir, '--from', replyFile]);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(existsSync(replyFile), false);
});

// ---- Correcting a task's paths mid-run ----

const REPLAN = { cause: 'plan', action: 'replan', text: 'the task also needs src/shared.js' };
const narrow = () => [task('T-001', { touches: ['src/t-001/'] }), task('T-002', { touches: ['src/t-002/'] })];
const widened = (extra = {}) => tasksFile([task('T-001', { touches: ['src/t-001/', 'src/shared.js'], ...extra }), task('T-002', { touches: ['src/t-002/'] })]);

// A task whose worker asked for a path and whose decider answered `replan`.
function replanned(tasks = narrow(), opts = {}) {
  const s = setup(tasks, opts);
  fakeAttempt(s.runDir, 'T-001', 1, { rung: 1, report: { question: 'I need src/shared.js, which is outside touches' } });
  fakeDecision(s.runDir, 'T-001', REPLAN);
  return s;
}

test('an adopted amendment gives the task one more attempt at the same rung, with the new touches', () => {
  const { runDir } = replanned();
  nextAction(runDir);
  putJson(join(runDir, 'tasks.json'), widened());
  assert.match(nextAction(runDir).command, /^factory validate tasks /);
  const v = factory(['validate', 'tasks', '--run', runDir]);
  assert.equal(v.code, 0, v.stderr);
  assert.deepEqual(readJ(join(runDir, 'tasks', 'T-001', 'amend-1.json')), {
    decision: 1, changed: true,
    before: { touches: ['src/t-001/'], after: [] },
    now: { touches: ['src/t-001/', 'src/shared.js'], after: [] },
  });
  assert.deepEqual(readJ(join(runDir, 'tasks-validated.json')).tasks[0].touches, ['src/t-001/', 'src/shared.js']);
  const w = v.json.next;
  assert.equal(w.agent, 'worker');
  assert.equal(w.task, 'T-001');
  assert.equal(w.attempt, 2);
  assert.equal(w.model, 'haiku');
  const packet = readFileSync(w.packet, 'utf8');
  assert.match(packet, /^<!-- rung: 1 -->/);
  assert.match(packet, /src\/shared\.js/);
  assert.match(packet, /The plan for this task was corrected/);
});

test('an amendment may change only the touches and after of its one task, and adds nothing', () => {
  const cases = [
    [widened({ checks: [] }), 'changed-task', 'T-001'],
    [widened({ title: 'Another task' }), 'changed-task', 'T-001'],
    [tasksFile([task('T-001', { touches: ['src/t-001/'] }), task('T-002', { touches: ['src/t-002/', 'src/shared.js'] })]), 'changed-task', 'T-002'],
    [tasksFile([...widened().tasks, task('T-003')]), 'amend-adds', 'T-003'],
    [tasksFile(widened().tasks, { checks: [{ id: 'C-1', checker: 'cmd', ref: 'true' }] }), 'amend-adds', 'C-1'],
  ];
  for (const [draft, code, id] of cases) {
    const { runDir } = replanned();
    nextAction(runDir);
    const before = readFileSync(join(runDir, 'tasks-validated.json'), 'utf8');
    putJson(join(runDir, 'tasks.json'), draft);
    const v = factory(['validate', 'tasks', '--run', runDir]);
    assert.equal(v.code, 1, `${code} ${id}`);
    assert.ok(v.json.errors.some((e) => e.code === code && e.id === id), `${code} ${id}: ${JSON.stringify(v.json.errors)}`);
    assert.equal(readFileSync(join(runDir, 'tasks-validated.json'), 'utf8'), before);
    assert.equal(existsSync(join(runDir, 'tasks', 'T-001', 'amend-1.json')), false);
    assert.equal(v.json.next.agent, 'planner');
    assert.match(readFileSync(v.json.next.packet, 'utf8'), /Planner: amend[\s\S]*Errors in the current tasks\.json/);
  }
});

test('a task gets limits.replans path corrections; one more replan parks it', () => {
  assert.equal(BASE_PROFILE.limits.replans, undefined, 'the default applies');
  const { runDir } = setup(narrow());
  const dir = join(runDir, 'tasks', 'T-001');
  for (const j of [1, 2]) {
    fakeAttempt(runDir, 'T-001', j, { rung: 1, report: { question: 'another path' } });
    fakeDecision(runDir, 'T-001', REPLAN);
    putJson(join(dir, `amend-${j}.json`), { decision: j, changed: true, before: {}, now: {} });
    const w = nextAction(runDir);
    assert.deepEqual([w.agent, w.attempt], ['worker', j + 1]);
  }
  fakeAttempt(runDir, 'T-001', 3, { rung: 1, report: { question: 'yet another path' } });
  fakeDecision(runDir, 'T-001', REPLAN);
  assert.match(nextAction(runDir).command, /^factory commit T-001 --park --reason 'path corrections spent: /);
});

// ---- review.tasks: "final" ----

// The run approved something: the approved head is a commit after the base commit.
function approveSomething(runDir, worktree) {
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'task'], { cwd: worktree });
  saveRun(runDir, { ...loadRun(runDir), approved_head: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktree, encoding: 'utf8' }).trim() });
}

const FINAL = { perspectives: [], tasks: 'final' };
const PASSED_ROUND = { round: 1, verdict: 'pass', results: [], standing: [] };
const finalDir = (runDir, name) => join(runDir, 'final', name);

test('final mode: with every task done and the final round passed, the whole-change review comes before the gate', () => {
  const { runDir, worktree } = setup(undefined, { review: FINAL, limits: NO_PASS });
  done(runDir, 'T-001');
  approveSomething(runDir, worktree);
  assert.match(nextAction(runDir).command, /^factory check --final /);
  putJson(finalDir(runDir, 'round-1.json'), PASSED_ROUND);
  const r = nextAction(runDir);
  assert.equal(r.action, 'dispatch');
  assert.equal(r.agent, 'reviewer');
  assert.equal(r.model, 'opus');
  assert.equal(r.task, null);
  assert.equal(r.attempt, null);
  assert.equal(r.reply_file, join(runDir, 'replies', 'reviewer-final.json'));
  assert.match(r.after, /^factory record review --final --run .* --from /);
  assert.equal(r.packet, finalDir(runDir, 'review-packet.md'));
  assert.ok(existsSync(r.packet));
});

test('final mode: a review made at an older head does not count and is asked for again', () => {
  const { runDir, worktree } = setup(undefined, { review: FINAL });
  done(runDir, 'T-001');
  approveSomething(runDir, worktree);
  putJson(finalDir(runDir, 'round-1.json'), PASSED_ROUND);
  const head = loadRun(runDir).approved_head;
  putJson(finalDir(runDir, 'review.json'), { verdict: 'approve', findings: [], question: null, commit: 'a'.repeat(40) });
  assert.equal(nextAction(runDir).agent, 'reviewer');
  putJson(finalDir(runDir, 'review.json'), { verdict: 'approve', findings: [], question: null, commit: head });
  assert.match(nextAction(runDir).command, /^factory gate /);
});

// ---- A parked task, retried ----

const OLD = 'a'.repeat(40);
const parkedAt = (runDir, id, { head = OLD, reason = 'cannot be done', ...rest } = {}) => putJson(join(runDir, 'tasks', id, 'done.json'), { state: 'parked', reason, ...(head === null ? {} : { head }), ...rest });
const revived = (runDir, id, n, over = {}) => putJson(join(runDir, 'tasks', id, `revived-${n}.json`), { at: 'x', head: OLD, attempt: 0, applied: true, reason: 'cannot be done', ...over });
// A final round that was checked at another head than the approved head now: a repair landed since.
const roundBefore = (runDir, head = 'c'.repeat(40)) => putJson(join(runDir, 'final', 'round-1.json'), { ...FAILED_ROUND(1), approved_head: head });
const TWO = () => [task('T-001', { touches: ['src/a/'] }), task('T-002', { touches: ['src/b/'] })];

test('revival: with nothing pending, a parked task that has not been seen at this head is brought back before the final rounds, the first in plan order', () => {
  const { runDir } = setup(TWO());
  parkedAt(runDir, 'T-001');
  parkedAt(runDir, 'T-002', { head: 'b'.repeat(40) });
  roundBefore(runDir);
  const a = nextAction(runDir);
  assert.equal(a.action, 'exec');
  assert.match(a.command, /^factory commit T-001 --unpark --run /);
});

// Two failed attempts, a decision that parked the task (stamped with attempt 2), then the revival.
function revivedTask({ applied = true, k = 2, rung2 = 2 } = {}) {
  const s = setup();
  if (k >= 1) fakeAttempt(s.runDir, 'T-001', 1, { rung: 1, report: true, checks: 'fail' });
  if (k >= 2) fakeAttempt(s.runDir, 'T-001', 2, { rung: rung2, report: true, checks: { verdict: 'fail', fingerprint: 'other' } });
  if (k >= 1) fakeDecision(s.runDir, 'T-001', { action: 'park', text: 'the plan is fine; a file outside touches is wrong' });
  revived(s.runDir, 'T-001', 1, { attempt: k, applied, reason: 'the plan is fine; a file outside touches is wrong' });
  return s;
}

const STILL = /^factory commit T-001 --park --reason 'still failing after it was retried: the plan is fine; a file outside touches is wrong' --run /;

test('retry: an attempt after a revival whose checks fail parks the task again, with no climb and no decider', () => {
  const { runDir } = revivedTask();
  fakeAttempt(runDir, 'T-001', 3, { rung: 2, report: true, checks: 'fail' });
  const a = nextAction(runDir);
  assert.equal(a.action, 'exec');
  assert.match(a.command, STILL);
});

// ---- No commit, no new round ----

// A repair round 1 that was planned, and whose one task is done.
function repairPlanned(roundOver = {}) {
  const { runDir } = setup([task('T-001')]);
  writePlan(runDir, tasksFile([task('T-001'), task('T-002', { repairs: 'S-1', round: 1 })]));
  done(runDir, 'T-001');
  done(runDir, 'T-002');
  putJson(join(runDir, 'final', 'round-1.json'), { ...FAILED_ROUND(1, ['S-1']), ...roundOver });
  putJson(join(runDir, 'final', 'triage-1.json'), { items: [{ ...item('repair', 'S-1'), where: ['a.txt'], text: 'a.txt is missing' }] });
  return runDir;
}

test('no commit, no new round: when the repair tasks changed nothing, round 1 failures go to the gate as outstanding with the triage finding', () => {
  const runDir = repairPlanned({ approved_head: OLD });
  saveRun(runDir, { ...loadRun(runDir), approved_head: OLD });
  const a = nextAction(runDir);
  assert.match(a.command, /^factory gate /);
  assert.deepEqual(readJ(join(runDir, 'final', 'outstanding.json')), [{ round: 1, scenario: 'S-1', cause: 'code', where: ['a.txt'], text: 'a.txt is missing' }]);
  assert.equal(existsSync(join(runDir, 'final', 'round-2.json')), false);
});

// ---- fix-first ----

const FIXFIRST = { cause: 'check', action: 'fix-first', text: 'the test asserts the wrong value', where: ['test/check.sh'] };
// A task stuck after two failed attempts, with a fix-first decision made for it.
function stuckWithFix(limits) {
  const s = setup([task('T-001', { touches: ['src/a/'] }), task('T-002', { touches: ['src/b/'], after: ['T-001'] })], { limits });
  fakeAttempt(s.runDir, 'T-001', 1, { rung: 1, report: true, checks: 'fail' });
  fakeAttempt(s.runDir, 'T-001', 2, { rung: 2, report: true, checks: { verdict: 'fail', fingerprint: 'other' } });
  fakeDecision(s.runDir, 'T-001', FIXFIRST);
  return s;
}

test('fix-first (d): with the fix file present the stuck task is parked waiting for the new task, and (e) the new task runs next', () => {
  const { runDir } = stuckWithFix();
  nextAction(runDir);
  const draft = readJ(join(runDir, 'tasks.json'));
  putJson(join(runDir, 'tasks.json'), { ...draft, tasks: [...draft.tasks, task('T-003', { touches: ['test/'], checks: [] })] });
  assert.equal(factory(['validate', 'tasks', '--run', runDir]).code, 0);
  const a = nextAction(runDir);
  assert.equal(a.action, 'exec');
  assert.match(a.command, /^factory commit T-001 --park --reason 'waiting for T-003: the test asserts the wrong value' --waits-for T-003 --run /);
  assert.equal(factory(['commit', 'T-001', '--park', '--reason', 'waiting for T-003: x', '--waits-for', 'T-003', '--run', runDir]).code, 0);
  assert.deepEqual([readJ(join(runDir, 'tasks/T-001/done.json')).waits_for, readJ(join(runDir, 'tasks/T-002/done.json')).reason], ['T-003', 'depends on T-001']);
  const next = nextAction(runDir);
  assert.equal(next.agent, 'worker');
  assert.equal(next.task, 'T-003');
});

// A stuck task parked waiting for T-003, which is now in the given state.
function waiting(state) {
  const s = setup([task('T-001', { touches: ['src/a/'] }), task('T-003', { touches: ['test/'] })]);
  fakeAttempt(s.runDir, 'T-001', 1, { rung: 1, report: true, checks: 'fail' });
  fakeAttempt(s.runDir, 'T-001', 2, { rung: 2, report: true, checks: 'fail' });
  parkedAt(s.runDir, 'T-001', { reason: 'waiting for T-003: the test asserts the wrong value', waits_for: 'T-003' });
  if (state === 'approved') done(s.runDir, 'T-003');
  if (state === 'parked') parkedAt(s.runDir, 'T-003', { reason: 'stuck itself' });
  return s;
}

test('fix-first (g): when the awaited task is itself parked the task stays parked, and status and the gate say why', () => {
  const { runDir } = waiting('parked');
  assert.doesNotMatch(nextAction(runDir).command ?? '', /--unpark/);
  const st = factory(['status', '--run', runDir]);
  assert.match(st.stdout, /parked: T-001, not retried \(waiting for T-003: the test asserts the wrong value; T-003 was itself set aside: stuck itself\)/);
  const g = factory(['gate', '--run', runDir]);
  assert.equal(g.code, 0, g.stderr);
  const body = readFileSync(join(runDir, 'outstanding.md'), 'utf8');
  assert.match(body, /waiting for T-003: the test asserts the wrong value/);
  assert.match(body, /It waited for T-003, which was itself set aside: stuck itself/);
});

// ---- The one shape round ----

// A valid plan in which three tasks queue on one file.
const queued = () => tasksFile([
  task('T-001', { touches: ['src/one.js'] }),
  task('T-002', { touches: ['src/one.js'], checks: [], after: ['T-001'] }),
  task('T-003', { touches: ['src/one.js'], checks: [], after: ['T-002'] }),
]);
const SHAPE_HEADING = '## Shape of the current tasks.json';

// A run that is planning, with `draft` written by the planner.
function drafted(draft = queued()) {
  const s = setup();
  unplan(s.runDir);
  putJson(join(s.runDir, 'tasks.json'), draft);
  return s;
}

test('validate tasks holds a warned first plan for the shape round, then adopts it unchanged', () => {
  const { runDir } = drafted();
  const first = factory(['validate', 'tasks', '--run', runDir]);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(first.json.adopted, false);
  assert.equal(first.json.next.agent, 'planner');
  assert.ok(readFileSync(first.json.next.packet, 'utf8').includes(SHAPE_HEADING));
  assert.equal(existsSync(join(runDir, 'tasks-validated.json')), false);
  const second = factory(['validate', 'tasks', '--run', runDir]);
  assert.equal(second.code, 0, second.stderr);
  assert.equal(second.json.next.agent, 'worker');
  assert.equal(second.json.shape.longest_chain, 3);
  assert.equal(existsSync(join(runDir, 'tasks-validated.json')), true);
});

// ---- The reconciliation pass ----

// A started run whose first task is finished.
function built(tasks = [task('T-001', { touches: ['src/'] })], opts = {}) {
  const run = setup(tasks, opts);
  done(run.runDir, 'T-001');
  return run;
}
const reconciler = (over = {}) => task('T-002', { role: 'reconcile', touches: ['src/added.js'], after: ['T-001'], ...over });
const isFinalRound = (a) => a.action === 'exec' && /^factory check --final /.test(a.command);
const writeDraft = (runDir, added) => {
  const file = readJ(join(runDir, 'tasks-validated.json'));
  putJson(join(runDir, 'tasks.json'), { ...file, tasks: [...file.tasks, ...added] });
};
const validate = (runDir) => factory(['validate', 'tasks', '--run', runDir]);

test('reconcile: a planner that appends nothing leads to the final round, and the pass is not made again', () => {
  const { runDir } = built();
  nextAction(runDir);
  const r = validate(runDir);
  assert.equal(r.json.ok, true, r.stdout);
  assert.ok(isFinalRound(r.json.next), r.stdout);
  resumeRun(runDir);
  assert.ok(isFinalRound(nextAction(runDir)));
  assert.equal(halt(runDir), null);
});

test('reconcile: a draft that fails validation three times is dropped, and the run goes on', () => {
  const { runDir } = built();
  nextAction(runDir);
  const before = readJ(join(runDir, 'tasks-validated.json'));
  let r;
  for (let i = 0; i < 3; i++) {
    writeDraft(runDir, [reconciler({ touches: ['src/keep.txt'] })]);
    r = validate(runDir);
    assert.equal(r.json.ok, false);
  }
  assert.ok(isFinalRound(r.json.next), r.stdout);
  assert.deepEqual(readJ(join(runDir, 'tasks.json')), before);
  assert.deepEqual(readJ(join(runDir, 'tasks-validated.json')), before);
  assert.equal(readJ(join(runDir, 'plan-dispatch.json')).open, false);
  assert.equal(halt(runDir), null);
  assert.ok(isFinalRound(nextAction(runDir)));
});

// A reconcile task that has failed on every rung, in a run of each build mode.
function failedReconcile(profile, attempt = () => ({ checks: 'fail' })) {
  const repo = tmpRepo({ 'src/keep.txt': 'keep\n' }, profile);
  const tasks = [task('T-001', { touches: ['src/'] }), reconciler()];
  const runDir = seedRun(repo, { ...LOCKED, tasks: tasksFile(tasks) });
  const { worktree } = startRun(runDir);
  done(runDir, 'T-001');
  for (let n = 1; n <= profile.ladder.length; n++) fakeAttempt(runDir, 'T-002', n, { rung: n, report: true, ...attempt(n) });
  return { runDir, worktree };
}
const dropped = (a, why) => {
  assert.equal(a.action, 'exec');
  assert.match(a.command, /^factory commit T-002 --park --reason 'reconciliation dropped: /);
  assert.match(a.command, why);
};

test('reconcile: a task that fails on the last rung is set aside, not sent to the decider', () => {
  for (const profile of [BASE_PROFILE, LENIENT_PROFILE]) {
    dropped(nextAction(failedReconcile(profile).runDir), /checks/);
    const asked = failedReconcile(profile, (n) => (n === profile.ladder.length ? { report: { question: 'which file?' } } : { checks: 'fail' }));
    dropped(nextAction(asked.runDir), /which file\?/);
    const refused = failedReconcile(profile, () => ({ checks: 'pass', review: { verdict: 'request-changes', findings: [{ cites: 'R-1', change: 'x', repeats: false }] } }));
    dropped(nextAction(refused.runDir), /review/);
  }
});

// ---- Which model reviews ----

const passed = (runDir, id) => fakeAttempt(runDir, id, 1, { rung: 1, report: true, checks: 'pass' });
const chainOf = (n) => Array.from({ length: n }, (_, i) => task(`T-00${i + 1}`, { touches: [`src/${i}/`], checks: i ? [] : ['S-1'], after: i ? [`T-00${i}`] : [] }));
const reviewerOf = (tasks, opts) => {
  const { runDir } = setup(tasks, opts);
  passed(runDir, 'T-001');
  const a = nextAction(runDir);
  assert.equal(a.agent, 'reviewer');
  return a.model;
};

// T-001 named directly in the `after` of `n` other tasks.
const fanOut = (n) => [...chainOf(1), ...Array.from({ length: n }, (_, i) => task(`T-00${i + 2}`, { touches: [`src/f${i}/`], checks: [], after: ['T-001'] }))];

test('review model: the strong one when three tasks name the task in their after', () => {
  assert.equal(reviewerOf(fanOut(3)), 'opus');
});

// ---- One more try on the same rung when the worker was not the cause ----

const BLOCKED = { status: 'blocked', changed: [] };
const nextAfter = (attempts, tweak) => {
  const { runDir } = setup();
  attempts.forEach((a, i) => fakeAttempt(runDir, 'T-001', i + 1, { report: true, checks: 'fail', ...a }));
  tweak?.(runDir);
  return nextAction(runDir);
};
const rungOfAction = (a) => Number(/^<!-- rung: (\d+) -->/.exec(readFileSync(a.packet, 'utf8'))[1]);

test('same rung: a report that says blocked is tried once more on its rung, then climbs', () => {
  assert.equal(rungOfAction(nextAfter([{ rung: 1, report: BLOCKED }])), 1);
  assert.equal(rungOfAction(nextAfter([{ rung: 1, report: BLOCKED }, { rung: 1, report: BLOCKED }])), 2);
  assert.equal(rungOfAction(nextAfter([{ rung: 1 }, { rung: 2, report: BLOCKED }])), 2);
});

test('same rung: a worker that always reports blocked ends at the decider after two tries a rung', () => {
  const { runDir } = setup();
  const rungs = [];
  let a = nextAction(runDir);
  while (a.agent === 'worker' && rungs.length < 20) {
    rungs.push(rungOfAction(a));
    fakeAttempt(runDir, 'T-001', a.attempt, { rung: rungs.at(-1), report: BLOCKED, checks: 'fail' });
    a = nextAction(runDir);
  }
  assert.deepEqual(rungs, [1, 1, 2, 2, 3, 3]);
  assert.equal(a.agent, 'decider');
});

// A stall between a try and its one more try says nothing new about the next model up.
const SAME_FAILURE = { verdict: 'fail', fingerprint: 'same' };

test('same rung: after the retry, a stall between two rungs still jumps to the top', () => {
  const { runDir } = setup(undefined, { ladder: ['haiku', 'sonnet', 'opus', 'fable'] });
  [1, 1, 2].forEach((rung, i) => fakeAttempt(runDir, 'T-001', i + 1, { rung, report: i ? true : BLOCKED, checks: SAME_FAILURE }));
  assert.equal(rungOfAction(nextAction(runDir)), 4);
});

test('review model: the review model by default, and the first task of a long chain is no exception', () => {
  assert.equal(reviewerOf(chainOf(1)), 'sonnet');
  assert.equal(reviewerOf(chainOf(6)), 'sonnet', 'only one task names it directly');
  assert.equal(reviewerOf(fanOut(2)), 'sonnet');
});

test('review model: a reconcile task is reviewed by the strong model', () => {
  assert.equal(reviewerOf([task('T-001', { touches: ['src/'], role: 'reconcile' })]), 'opus');
});

