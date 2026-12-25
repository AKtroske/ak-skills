import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpRepo, factory, seedRun, task, tasksFile, LOCKED, BASE_PROFILE, LENIENT_PROFILE, fakeAttempt, fakeDecision, writePlan, openPlannerDispatch } from './helpers.mjs';
import { nextAction, taskState, resumeRun, plainFailure, plainNext } from '../lib/next.mjs';
import { loadRun, saveRun, startRun } from '../lib/runs.mjs';
import { computeGate } from '../lib/gate.mjs';
import { loadProfile, loadRunProfile } from '../lib/profile.mjs';
import { loadTasks } from '../lib/tasks.mjs';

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

test('S-18: design.md edited after the lock makes next refuse', () => {
  const repo = tmpRepo();
  const runDir = seedRun(repo, LOCKED);
  writeFileSync(join(runDir, 'design.md'), '# Design\n\nstatus: complete\n');
  const a = nextAction(runDir);
  assert.equal(a.action, 'refuse');
  assert.deepEqual(a.files, ['design.md']);
});

test('a run that is not locked is refused with a reason', () => {
  const repo = tmpRepo();
  const runDir = seedRun(repo, {});
  const a = nextAction(runDir);
  assert.equal(a.action, 'refuse');
  assert.match(a.reason, /not locked/);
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

test('an end state is done, and a halt goes to the gate', () => {
  const { runDir } = setup();
  saveRun(runDir, { ...loadRun(runDir), halt: { reason: 'x', detail: null } });
  const g = nextAction(runDir);
  assert.equal(g.action, 'exec');
  assert.match(g.command, /^factory gate /);
  saveRun(runDir, { ...loadRun(runDir), end_state: 'blocked' });
  assert.deepEqual(nextAction(runDir), { action: 'done', state: 'blocked' });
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

test('factory validate tasks appends its outcome to plan-attempts.jsonl and prints the next action', () => {
  const { runDir } = setup();
  unplan(runDir);
  putJson(join(runDir, 'tasks.json'), tasksFile([task('T-001', { checks: [] })]));
  const bad = factory(['validate', 'tasks', '--run', runDir]);
  assert.equal(bad.code, 1);
  assert.equal(bad.json.next.agent, 'planner');
  putJson(join(runDir, 'tasks.json'), tasksFile([task('T-001')]));
  const ok = factory(['validate', 'tasks', '--run', runDir]);
  assert.equal(ok.code, 0);
  assert.equal(ok.json.next.agent, 'worker');
  assert.deepEqual(jsonl(join(runDir, 'plan-attempts.jsonl')).map((l) => l.ok), [false, true]);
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

test('the plan\'s start does not raise the first attempt', () => {
  const { runDir } = setup([task('T-001', { touches: ['src/'], start: 3 })]);
  assert.equal(nextAction(runDir).model, 'haiku');
});

test('with start.plan a task that starts on rung 2 gets the second ladder model', () => {
  const { runDir } = setup([task('T-001', { touches: ['src/'], start: 2 })], { start: { plan: true } });
  const a = nextAction(runDir);
  assert.equal(a.model, 'sonnet');
  assert.match(readFileSync(a.packet, 'utf8'), /^<!-- rung: 2 -->/);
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

test('the same fingerprint twice skips to the top rung', () => {
  const { runDir } = setup();
  fakeAttempt(runDir, 'T-001', 1, { rung: 1, report: true, checks: { verdict: 'fail', fingerprint: 'same' } });
  fakeAttempt(runDir, 'T-001', 2, { rung: 2, report: true, checks: { verdict: 'fail', fingerprint: 'same' } });
  const a = nextAction(runDir);
  assert.equal(a.attempt, 3);
  assert.equal(a.model, 'opus');
  assert.match(readFileSync(a.packet, 'utf8'), /^<!-- rung: 3 -->/);
});

test('two review rejections with passing checks do not count as a stall', () => {
  const { runDir } = setup([task('T-001', { touches: ['src/'] })], { ladder: ['haiku', 'sonnet', 'opus', 'fable'] });
  fakeAttempt(runDir, 'T-001', 1, { rung: 1, report: true, checks: 'pass', review: { verdict: 'request-changes', findings: [{ cites: 'R-1', change: 'x', repeats: false }] } });
  fakeAttempt(runDir, 'T-001', 2, { rung: 2, report: true, checks: 'pass', review: { verdict: 'request-changes', findings: [{ cites: 'R-1', change: 'x', repeats: false }] } });
  const a = nextAction(runDir);
  assert.equal(a.attempt, 3);
  assert.equal(a.model, 'opus', 'one rung up, not the top of four');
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

test('two repeat-marked reviews at the top rung exhaust the task and call the decider', () => {
  const { runDir } = setup([task('T-001', { touches: ['src/'], start: 3 })]);
  const rev = { verdict: 'request-changes', findings: [{ cites: 'R-1', change: 'x', repeats: true }] };
  fakeAttempt(runDir, 'T-001', 1, { rung: 3, report: true, checks: 'pass', review: rev });
  fakeAttempt(runDir, 'T-001', 2, { rung: 3, report: true, checks: 'pass', review: rev });
  const a = nextAction(runDir);
  assert.equal(a.agent, 'decider');
  assert.equal(a.model, 'opus');
  assert.equal(a.task, 'T-001');
  assert.match(a.after, /record decision --task T-001/);
  assert.ok(existsSync(a.packet));
  assert.equal(taskState(runDir, { id: 'T-001' }).exhausted, true);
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

test('a packet without a report dispatches the same attempt again (resume)', () => {
  const { runDir } = setup();
  const first = nextAction(runDir);
  const again = nextAction(runDir);
  assert.deepEqual(again, first);
  assert.match(readFileSync(first.packet, 'utf8'), /The tree may hold partial work from an interrupted attempt\./);
  nextAction(runDir);
  const text = readFileSync(first.packet, 'utf8');
  assert.equal(text.split('The tree may hold partial work').length, 2, 'the line is added once');
});

test('a worker that returned without its report is sent back with a note naming the report and the Write tool', () => {
  const { runDir } = setup();
  // The check ran, so the worker returned; it left no report (a refused shell write, say).
  fakeAttempt(runDir, 'T-001', 1, { rung: 1, checks: 'pass' });
  const a = nextAction(runDir);
  assert.equal(a.action, 'dispatch');
  assert.equal(a.agent, 'worker');
  assert.equal(a.attempt, 1);
  const report = join(runDir, 'tasks', 'T-001', 'report-1.json');
  let text = readFileSync(a.packet, 'utf8');
  assert.ok(text.includes(`The last return of this attempt left no report at ${report}.`), text);
  assert.match(text, /Write it with the Write tool/);
  assert.ok(!text.includes('The tree may hold partial work'), 'not the note for an interrupted attempt');
  nextAction(runDir);
  text = readFileSync(a.packet, 'utf8');
  assert.equal(text.split('left no report at').length, 2, 'the note is added once');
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

test('an approval is not committed when the tree moved since the check; the check runs again', () => {
  const { runDir, worktree } = setup();
  fakeAttempt(runDir, 'T-001', 1, { rung: 1, report: true, checks: 'pass', review: 'approve' });
  writeFileSync(join(worktree, 'src', 'late.js'), 'late\n');
  const a = nextAction(runDir);
  assert.equal(a.action, 'exec');
  assert.match(a.command, /^factory check T-001 --attempt 1 /);
});

test('an open-question review calls the decider', () => {
  const { runDir } = setup();
  fakeAttempt(runDir, 'T-001', 1, { rung: 1, report: true, checks: 'pass', review: { verdict: 'open-question', question: 'why?' } });
  assert.equal(nextAction(runDir).agent, 'decider');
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

test('the first ready task in file order is the one worked on', () => {
  const { runDir } = setup([task('T-001'), task('T-002'), task('T-003', { after: ['T-001'] })]);
  done(runDir, 'T-001');
  assert.equal(nextAction(runDir).task, 'T-002');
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

test('a triage with only park and decide items goes to the gate, with both scenarios outstanding', () => {
  const { runDir } = setup();
  done(runDir, 'T-001');
  putJson(join(runDir, 'final', 'round-1.json'), FAILED_ROUND(1, ['S-1', 'S-2']));
  putJson(join(runDir, 'final', 'triage-1.json'), { items: [item('park', 'S-1'), item('decide', 'S-2')] });
  const a = nextAction(runDir);
  assert.match(a.command, /^factory gate /);
  assert.deepEqual(readJ(join(runDir, 'final', 'outstanding.json')).map((o) => o.scenario), ['S-1', 'S-2']);
});

test('a triage with only decide items records the decision, lists the scenario as outstanding and runs no further round', () => {
  const { runDir } = setup();
  done(runDir, 'T-001');
  putJson(join(runDir, 'final', 'round-1.json'), FAILED_ROUND(1, ['S-1']));
  const triage = { items: [{ scenario: 'S-1', cause: 'spec-gap', action: 'decide', where: [], text: 'Empty carts show the default banner.' }] };
  const r = factory(['record', 'triage', '--round', '1', '--run', runDir], { input: JSON.stringify(triage) });
  assert.equal(r.code, 0, r.stderr);
  assert.match(readFileSync(join(runDir, 'decisions.md'), 'utf8'), /## D-1 S-1\n\nEmpty carts show the default banner\./);
  const a = nextAction(runDir);
  assert.match(a.command, /^factory gate /);
  assert.deepEqual(readJ(join(runDir, 'final', 'outstanding.json')), [{ round: 1, scenario: 'S-1', cause: 'spec-gap', where: [], text: 'Empty carts show the default banner.' }]);
  assert.equal(existsSync(join(runDir, 'final', 'round-2.json')), false);
});

test('a triage with repair and decide items plans the repair, records the decision, and the decide scenario stays outstanding', () => {
  const { runDir } = setup([task('T-001')]);
  done(runDir, 'T-001');
  putJson(join(runDir, 'final', 'round-1.json'), FAILED_ROUND(1, ['S-1', 'S-2']));
  const triage = { items: [item('repair', 'S-1'), { scenario: 'S-2', cause: 'spec-gap', action: 'decide', where: [], text: 'Keep the old label.' }] };
  assert.equal(factory(['record', 'triage', '--round', '1', '--run', runDir], { input: JSON.stringify(triage) }).code, 0);
  assert.match(readFileSync(join(runDir, 'decisions.md'), 'utf8'), /## D-1 S-2/);
  assert.equal(nextAction(runDir).agent, 'planner');
  assert.deepEqual(readJ(join(runDir, 'final', 'outstanding.json')).map((o) => o.scenario), ['S-2']);
  writePlan(runDir, tasksFile([task('T-001'), task('T-002', { repairs: 'S-1', round: 1 })]));
  done(runDir, 'T-002');
  // The repair is checked in round 2; the decide scenario alone does not cause a round.
  assert.match(nextAction(runDir).command, /^factory check --final /);
  putJson(join(runDir, 'final', 'round-2.json'), FAILED_ROUND(2, ['S-2']));
  assert.match(nextAction(runDir).command, /^factory gate /);
});

test('a decide item with no allowance left is treated as park', () => {
  const { runDir } = setup([task('T-001')], { limits: { decisions: 0 } });
  done(runDir, 'T-001');
  putJson(join(runDir, 'final', 'round-1.json'), FAILED_ROUND(1, ['S-2']));
  putJson(join(runDir, 'final', 'triage-1.json'), { items: [item('decide', 'S-2')] });
  nextAction(runDir);
  assert.deepEqual(readJ(join(runDir, 'final', 'outstanding.json')).map((o) => o.scenario), ['S-2']);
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

test('a triage with only a halt item halts the run', () => {
  const { runDir } = setup();
  done(runDir, 'T-001');
  putJson(join(runDir, 'final', 'round-1.json'), FAILED_ROUND(1));
  putJson(join(runDir, 'final', 'triage-1.json'), { items: [item('halt', 'S-2')] });
  assert.match(nextAction(runDir).command, /^factory gate /);
  assert.equal(halt(runDir).reason, 'triage');
});

test('invalid tasks in a repair round send the planner back to the repair packet with the errors', () => {
  const { runDir } = setup([task('T-001')]);
  done(runDir, 'T-001');
  putJson(join(runDir, 'final', 'round-1.json'), FAILED_ROUND(1));
  putJson(join(runDir, 'final', 'triage-1.json'), { items: [item('repair')] });
  openPlannerDispatch(runDir, 'repair', 1);
  putJson(join(runDir, 'tasks.json'), tasksFile([task('T-001'), task('T-002', { repairs: 'S-1', round: 1, touches: [] })]));
  const a = nextAction(runDir);
  assert.equal(a.agent, 'planner');
  const text = readFileSync(a.packet, 'utf8');
  assert.match(text, /Planner: repair/);
  assert.match(text, /Do not change existing tasks/);
  assert.match(text, /missing-touches/);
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

test('a decision made on an earlier attempt is not newer than a later one', () => {
  const { runDir } = setup();
  for (const n of [1, 2, 3]) fakeAttempt(runDir, 'T-001', n, { rung: n, report: true, checks: 'fail' });
  fakeDecision(runDir, 'T-001', { action: 'park', text: 'stale' });
  fakeAttempt(runDir, 'T-001', 4, { rung: 3, report: true, checks: 'fail' });
  const a = nextAction(runDir);
  assert.equal(a.agent, 'decider', 'the park decision predates attempt 4; the task is exhausted again');
});

test('a torn last line in actions.jsonl or plan-attempts.jsonl is skipped; a bad earlier line is an error', () => {
  const { runDir } = setup();
  nextAction(runDir);
  const log = join(runDir, 'actions.jsonl');
  writeFileSync(log, readFileSync(log, 'utf8') + '{"action":"disp');
  assert.equal(nextAction(runDir).agent, 'worker');
  assert.equal(factory(['next', '--resume', '--run', runDir]).code, 0);
  assert.ok(jsonl(log).length >= 2, 'the torn line did not swallow the next write');
  unplan(runDir);
  putJson(join(runDir, 'tasks.json'), tasksFile([task('T-001', { checks: [] })]));
  put(join(runDir, 'plan-attempts.jsonl'), '{"ok":false}\n{"ok":false}\n{"ok"');
  assert.equal(nextAction(runDir).agent, 'planner', 'two failures plus a torn line is not three');
  put(join(runDir, 'plan-attempts.jsonl'), '{"ok":false}\nnot json\n{"ok":false}\n');
  assert.throws(() => nextAction(runDir), /not valid JSON/);
  put(join(runDir, 'plan-attempts.jsonl'), '');
  put(log, '{"a":1}\nnot json\n{"b":2}\n');
  assert.throws(() => nextAction(runDir), /not valid JSON/);
});

test('a failed round at the repair limit goes to gate', () => {
  const { runDir } = setup([task('T-001')], { limits: { repair_rounds: 2 } });
  done(runDir, 'T-001');
  putJson(join(runDir, 'final', 'round-1.json'), FAILED_ROUND(1));
  putJson(join(runDir, 'final', 'triage-1.json'), { items: [item('park')] });
  putJson(join(runDir, 'final', 'round-2.json'), FAILED_ROUND(2, ['S-2']));
  putJson(join(runDir, 'final', 'triage-2.json'), { items: [item('park', 'S-2')] });
  putJson(join(runDir, 'final', 'round-3.json'), FAILED_ROUND(3, ['S-3']));
  assert.match(nextAction(runDir).command, /^factory gate /);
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

test('a failed round whose failures are all outstanding goes to gate without another triage', () => {
  const { runDir } = setup();
  done(runDir, 'T-001');
  putJson(join(runDir, 'final', 'round-1.json'), FAILED_ROUND(1));
  putJson(join(runDir, 'final', 'triage-1.json'), { items: [item('park')] });
  putJson(join(runDir, 'final', 'round-2.json'), FAILED_ROUND(2));
  assert.match(nextAction(runDir).command, /^factory gate /);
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

test('a changing action is not stuck', () => {
  const { runDir } = setup();
  nextAction(runDir);
  nextAction(runDir);
  fakeAttempt(runDir, 'T-001', 1, { rung: 1, report: true });
  nextAction(runDir);
  fakeAttempt(runDir, 'T-001', 1, { rung: 1, report: true, checks: 'pass' });
  assert.equal(nextAction(runDir).agent, 'reviewer');
  assert.equal(halt(runDir), null);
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

test('after a stuck halt, resume lets the same dispatch go out again', () => {
  const { runDir } = setup();
  for (let i = 0; i < 4; i++) nextAction(runDir);
  assert.equal(halt(runDir).reason, 'stuck');
  resumeRun(runDir);
  const a = nextAction(runDir);
  assert.equal(a.agent, 'worker');
  assert.equal(halt(runDir), null);
});

test('state-changing verbs print the next action', () => {
  const { runDir } = setup();
  fakeAttempt(runDir, 'T-001', 1, { rung: 1, report: true });
  const c = factory(['check', 'T-001', '--attempt', '1', '--run', runDir]);
  assert.equal(c.code, 0);
  assert.equal(typeof c.json.next.action, 'string');
  const rec = factory(['record', 'review', '--task', 'T-001', '--attempt', '1', '--run', runDir], { input: '{"verdict":"approve","findings":[]}' });
  assert.equal(rec.code, 0);
  assert.equal(typeof rec.json.next.action, 'string');
});

test('the next verb prints the action as its last line and exits 0', () => {
  const { runDir } = setup();
  const r = factory(['next', '--run', runDir]);
  assert.equal(r.code, 0);
  assert.equal(r.json.agent, 'worker');
});

test('a task id read from tasks.json that is not a task id is refused before any path is built', () => {
  const { runDir } = setup();
  unplan(runDir);
  putJson(join(runDir, 'tasks.json'), tasksFile([task('../evil')]));
  const a = nextAction(runDir);
  assert.equal(a.agent, 'planner', 'validation catches it first');
  assert.ok(!existsSync(join(runDir, '..', 'evil')));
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

test('a halt triage and a failed round at the repair limit also list untriaged failures', () => {
  const a = setup();
  done(a.runDir, 'T-001');
  putJson(join(a.runDir, 'final', 'round-1.json'), FAILED_ROUND(1, ['S-1', 'S-3']));
  putJson(join(a.runDir, 'final', 'triage-1.json'), { items: [item('halt', 'S-1')] });
  assert.match(nextAction(a.runDir).command, /^factory gate /);
  assert.deepEqual(readJ(join(a.runDir, 'final', 'outstanding.json')).map((o) => [o.scenario, o.text]), [['S-3', 'not triaged']]);

  const b = setup([task('T-001')], { limits: { repair_rounds: 0 } });
  done(b.runDir, 'T-001');
  putJson(join(b.runDir, 'final', 'round-1.json'), FAILED_ROUND(1, ['S-1']));
  assert.match(nextAction(b.runDir).command, /^factory gate /);
  assert.deepEqual(readJ(join(b.runDir, 'final', 'outstanding.json')), [{ round: 1, scenario: 'S-1', cause: null, where: [], text: 'not triaged' }]);
});

test('a dispatch whose reply is recorded names a reply_file in replies/ and its after reads that file', () => {
  const quoted = (p) => (/^[\w@%+=:,./-]+$/.test(p) ? p : `'${p}'`);
  const { runDir } = setup();
  // worker: no reply to record
  const w = nextAction(runDir);
  assert.equal(w.agent, 'worker');
  assert.equal('reply_file' in w, false);
  fakeAttempt(runDir, 'T-001', 1, { rung: 1, report: true, checks: 'pass' });
  const r = nextAction(runDir);
  assert.equal(r.agent, 'reviewer');
  assert.equal(r.reply_file, join(runDir, 'replies', 'reviewer-T-001-1.json'));
  assert.ok(r.after.endsWith(` --from ${quoted(r.reply_file)}`), r.after);
  // the decider, for a stuck task and for a triage
  const s = setup([task('T-001', { touches: ['src/'], start: 3 })]);
  fakeAttempt(s.runDir, 'T-001', 1, { rung: 3, report: true, checks: 'fail' });
  const d = nextAction(s.runDir);
  assert.equal(d.agent, 'decider');
  assert.equal(d.reply_file, join(s.runDir, 'replies', 'decider-T-001-1.json'));
  assert.ok(d.after.endsWith(` --from ${quoted(d.reply_file)}`), d.after);
  const t = setup();
  done(t.runDir, 'T-001');
  putJson(join(t.runDir, 'final', 'round-1.json'), FAILED_ROUND(1));
  const tr = nextAction(t.runDir);
  assert.equal(tr.reply_file, join(t.runDir, 'replies', 'decider-triage-1.json'));
  assert.match(tr.after, /record triage --round 1 --run .* --from /);
});

test('the planner of the run stage has no reply_file: its after validates the file it wrote', () => {
  const repo = tmpRepo();
  const runDir = seedRun(repo, LOCKED);
  assert.equal(factory(['start', '--run', runDir]).code, 0);
  const a = nextAction(runDir);
  assert.equal(a.agent, 'planner');
  assert.equal('reply_file' in a, false);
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

test('the planner tasks and repair packets list design.md only when it exists', () => {
  const repo = tmpRepo({ 'a.txt': 'x' }, { ...BASE_PROFILE, plan: { design: false } });
  const runDir = seedRun(repo, { ...LOCKED, design: undefined });
  assert.equal(factory(['start', '--run', runDir]).code, 0);
  const a = nextAction(runDir);
  assert.equal(a.agent, 'planner');
  assert.doesNotMatch(readFileSync(a.packet, 'utf8'), /design\.md/);
  const withDesign = seedRun(tmpRepo({ 'a.txt': 'x' }), LOCKED);
  assert.equal(factory(['start', '--run', withDesign]).code, 0);
  assert.match(readFileSync(nextAction(withDesign).packet, 'utf8'), /design\.md/);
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

test('a replan decision dispatches the planner to amend that one task', () => {
  const { runDir } = replanned();
  const a = nextAction(runDir);
  assert.equal(a.agent, 'planner');
  assert.equal(a.model, 'opus');
  assert.match(a.after, /^factory validate tasks /);
  assert.equal(a.reply_file, undefined);
  const text = readFileSync(a.packet, 'utf8');
  assert.match(text, /^# Planner: amend/);
  assert.match(text, /T-001/);
  assert.match(text, /the task also needs src\/shared\.js/);
  assert.match(text, /only its `touches` and its `after`/);
  assert.deepEqual(readJ(join(runDir, 'plan-dispatch.json')), { open: true, mode: 'amend', round: null, task: 'T-001', decision: 1 });
});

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

test('an amendment may change why_after along with after', () => {
  const tasks = [task('T-001', { touches: ['src/t-001/'], after: ['T-002'], why_after: { 'T-002': 'uses it' } }), task('T-002', { touches: ['src/t-002/'] })];
  const { runDir } = replanned(tasks);
  done(runDir, 'T-002');
  assert.equal(nextAction(runDir).agent, 'planner');
  const amended = { ...tasks[0], touches: ['src/t-001/', 'src/shared.js'], why_after: { 'T-002': 'uses what it adds' } };
  putJson(join(runDir, 'tasks.json'), tasksFile([amended, tasks[1]]));
  const v = factory(['validate', 'tasks', '--run', runDir]);
  assert.equal(v.code, 0, v.stdout);
});

test('an amendment may order its task after another to settle an overlap', () => {
  const { runDir } = replanned([task('T-001', { touches: ['src/t-001/'] }), task('T-002', { touches: ['src/shared.js'] })]);
  nextAction(runDir);
  const both = (after) => tasksFile([task('T-001', { touches: ['src/t-001/', 'src/shared.js'], after }), task('T-002', { touches: ['src/shared.js'] })]);
  putJson(join(runDir, 'tasks.json'), both([]));
  const bad = factory(['validate', 'tasks', '--run', runDir]);
  assert.ok(bad.json.errors.some((e) => e.code === 'overlap'));
  putJson(join(runDir, 'tasks.json'), both(['T-002']));
  const ok = factory(['validate', 'tasks', '--run', runDir]);
  assert.equal(ok.code, 0, ok.stderr);
  // T-001 now waits for T-002, so T-002 is worked on first.
  assert.equal(ok.json.next.task, 'T-002');
  done(runDir, 'T-002');
  const w = nextAction(runDir);
  assert.deepEqual([w.agent, w.task, w.attempt], ['worker', 'T-001', 2]);
});

test('a build task is never given a path a check task owns, even in an amendment', () => {
  const tasks = [task('T-001', { role: 'check', touches: ['test/a.test.js'] }), task('T-002', { touches: ['src/t-002/'], after: ['T-001'] })];
  const { runDir } = setup(tasks);
  done(runDir, 'T-001');
  fakeAttempt(runDir, 'T-002', 1, { rung: 1, report: { question: 'I need to change test/a.test.js' } });
  fakeDecision(runDir, 'T-002', REPLAN);
  nextAction(runDir);
  putJson(join(runDir, 'tasks.json'), tasksFile([tasks[0], { ...tasks[1], touches: ['src/t-002/', 'test/a.test.js'] }]));
  const v = factory(['validate', 'tasks', '--run', runDir]);
  assert.equal(v.code, 1);
  assert.ok(v.json.errors.some((e) => e.code === 'build-touches-test'));
});

test('an amendment that changes nothing parks the task', () => {
  const { runDir } = replanned();
  nextAction(runDir);
  const v = factory(['validate', 'tasks', '--run', runDir]);
  assert.equal(v.code, 0, v.stderr);
  assert.equal(readJ(join(runDir, 'tasks', 'T-001', 'amend-1.json')).changed, false);
  assert.match(v.json.next.command, /^factory commit T-001 --park --reason 'the planner made no path correction: /);
});

test('three failed validations of an amendment park the task; the run goes on', () => {
  const { runDir } = replanned();
  nextAction(runDir);
  putJson(join(runDir, 'tasks.json'), widened({ checks: [] }));
  for (const _ of [1, 2]) assert.equal(factory(['validate', 'tasks', '--run', runDir]).json.next.agent, 'planner');
  const third = factory(['validate', 'tasks', '--run', runDir]);
  assert.match(third.json.next.command, /^factory commit T-001 --park --reason 'the path correction failed validation three times' /);
  assert.equal(halt(runDir), null);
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

test('an amendment is not offered for a task that is already finished', () => {
  const { runDir } = replanned();
  nextAction(runDir);
  done(runDir, 'T-001', 'parked');
  putJson(join(runDir, 'tasks.json'), widened());
  const v = factory(['validate', 'tasks', '--run', runDir]);
  assert.equal(v.code, 1);
  assert.ok(v.json.errors.some((e) => e.code === 'changed-task' && e.id === 'T-001'));
});

test('a draft that is not valid JSON sends the planner back with the error', () => {
  const { runDir } = setup();
  unplan(runDir);
  put(join(runDir, 'tasks.json'), '{"tasks": [');
  const a = nextAction(runDir);
  assert.equal(a.agent, 'planner');
  assert.match(readFileSync(a.packet, 'utf8'), /bad-json/);
});

test('a fresh planner dispatch starts the count of failed validations over', () => {
  const { runDir } = setup([task('T-001')]);
  put(join(runDir, 'plan-attempts.jsonl'), '{"ok":false}\n{"ok":false}\n{"ok":false}\n');
  done(runDir, 'T-001');
  putJson(join(runDir, 'final', 'round-1.json'), FAILED_ROUND(1));
  putJson(join(runDir, 'final', 'triage-1.json'), { items: [item('repair')] });
  assert.equal(nextAction(runDir).agent, 'planner');
  putJson(join(runDir, 'tasks.json'), tasksFile([task('T-001'), task('T-002', { repairs: 'S-1', round: 1, touches: [] })]));
  const a = nextAction(runDir);
  assert.equal(a.agent, 'planner', 'the first failure of the repair plan goes back to the planner');
  assert.equal(halt(runDir), null);
});

test('resuming a run that halted on its plan gives the planner three more validations', () => {
  const { runDir } = setup();
  unplan(runDir);
  putJson(join(runDir, 'tasks.json'), tasksFile([task('T-001', { checks: [] })]));
  put(join(runDir, 'plan-attempts.jsonl'), '{"ok":false}\n{"ok":false}\n{"ok":false}\n');
  assert.match(nextAction(runDir).command, /^factory gate /);
  resumeRun(runDir);
  const a = nextAction(runDir);
  assert.equal(a.agent, 'planner');
  assert.match(readFileSync(a.packet, 'utf8'), /scenario-uncovered/);
});

test('recording a replan decision prints the planner amendment as the next action', () => {
  const { runDir } = setup(narrow());
  fakeAttempt(runDir, 'T-001', 1, { rung: 1, report: { question: 'I need src/shared.js' } });
  const r = factory(['record', 'decision', '--task', 'T-001', '--run', runDir], { input: JSON.stringify({ ...REPLAN, rejected: [] }) });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.next.agent, 'planner');
  assert.match(r.json.next.packet, /planner-amend-T-001-1\.md$/);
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

test('final mode: an attempt whose checks pass is committed with no reviewer', () => {
  const { runDir } = setup(undefined, { review: FINAL });
  fakeAttempt(runDir, 'T-001', 1, { rung: 1, report: true, checks: 'pass' });
  const c = nextAction(runDir);
  assert.equal(c.action, 'exec');
  assert.match(c.command, /^factory commit T-001 --run /);
});

test('final mode: checks made on a tree that moved are made again, and a failed attempt climbs the ladder', () => {
  const { runDir, worktree } = setup(undefined, { review: FINAL });
  fakeAttempt(runDir, 'T-001', 1, { rung: 1, report: true, checks: 'pass' });
  writeFileSync(join(worktree, 'src', 'late.js'), 'late\n');
  assert.match(nextAction(runDir).command, /^factory check T-001 --attempt 1 /);
  const f = setup(undefined, { review: FINAL });
  fakeAttempt(f.runDir, 'T-001', 1, { rung: 1, report: true, checks: 'fail' });
  const w = nextAction(f.runDir);
  assert.equal(w.agent, 'worker');
  assert.equal(w.attempt, 2);
});

test('every mode, by default or by name, still sends a passing attempt to the reviewer', () => {
  for (const review of [undefined, { perspectives: [], tasks: 'every' }]) {
    const { runDir } = setup(undefined, { review });
    fakeAttempt(runDir, 'T-001', 1, { rung: 1, report: true, checks: 'pass' });
    assert.equal(nextAction(runDir).agent, 'reviewer');
  }
});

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

test('final mode: after the review is recorded the next action is the gate, whatever the verdict', () => {
  for (const verdict of ['approve', 'request-changes', 'open-question']) {
    const { runDir, worktree } = setup(undefined, { review: FINAL });
    done(runDir, 'T-001');
    approveSomething(runDir, worktree);
    putJson(finalDir(runDir, 'round-1.json'), PASSED_ROUND);
    assert.equal(nextAction(runDir).agent, 'reviewer');
    const reply = { verdict, findings: verdict === 'request-changes' ? [{ cites: 'R-1', change: 'Wire it.', repeats: false }] : [], question: verdict === 'open-question' ? 'Which one?' : null };
    const r = factory(['record', 'review', '--final', '--run', runDir], { input: JSON.stringify(reply) });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.json.next.command, /^factory gate /);
    assert.match(nextAction(runDir).command, /^factory gate /);
  }
});

test('final mode: a halted run goes to the gate with no review, whether it halted earlier or on the way', () => {
  const a = setup(undefined, { review: FINAL });
  done(a.runDir, 'T-001');
  saveRun(a.runDir, { ...loadRun(a.runDir), halt: { reason: 'x', detail: null } });
  assert.match(nextAction(a.runDir).command, /^factory gate /);
  const b = setup(undefined, { review: FINAL });
  done(b.runDir, 'T-001');
  putJson(finalDir(b.runDir, 'round-1.json'), { round: 1, verdict: 'blocked', results: [], standing: [] });
  assert.match(nextAction(b.runDir).command, /^factory gate /);
  assert.equal(halt(b.runDir).reason, 'blocked');
  assert.equal(existsSync(finalDir(b.runDir, 'review-packet.md')), false);
});

test('every mode: the gate follows the final round with no review dispatched', () => {
  const { runDir } = setup();
  done(runDir, 'T-001');
  putJson(finalDir(runDir, 'round-1.json'), PASSED_ROUND);
  assert.match(nextAction(runDir).command, /^factory gate /);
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

test('final mode: a run that approved nothing goes to the gate with no review', () => {
  const { runDir } = setup(undefined, { review: FINAL });
  putJson(join(runDir, 'tasks', 'T-001', 'done.json'), { state: 'parked', reason: 'r', head: loadRun(runDir).base_commit });
  putJson(finalDir(runDir, 'round-1.json'), PASSED_ROUND);
  assert.equal(loadRun(runDir).approved_head ?? loadRun(runDir).base_commit, loadRun(runDir).base_commit);
  assert.match(nextAction(runDir).command, /^factory gate /);
});

// ---- A parked task, retried ----

const headOf = (runDir) => loadRun(runDir).approved_head ?? loadRun(runDir).base_commit;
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

test('revival: an unrelated task landing in the main phase does not spend the retry; a repair that lands after a final round does', () => {
  const { runDir, worktree } = setup([task('T-001', { touches: ['src/a/'] }), task('T-002', { touches: ['src/b/'] })], { limits: NO_PASS });
  parkedAt(runDir, 'T-001', { head: headOf(runDir) });
  // T-002 lands after the park: the head moved, but no final round has run.
  put(join(worktree, 'src/b/x.js'), 'x\n');
  execFileSync('git', ['add', '-A'], { cwd: worktree });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'T-002'], { cwd: worktree });
  const landed = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktree, encoding: 'utf8' }).trim();
  saveRun(runDir, { ...loadRun(runDir), approved_head: landed });
  done(runDir, 'T-002');
  assert.match(nextAction(runDir).command, /^factory check --final /);
  // Round 1 ran at that head and failed: still no retry, since nothing landed since.
  putJson(join(runDir, 'final', 'round-1.json'), { ...FAILED_ROUND(1), approved_head: landed });
  assert.doesNotMatch(nextAction(runDir).command ?? '', /--unpark/);
  // A repair lands after round 1: now the parked task is retried.
  roundBefore(runDir);
  assert.match(nextAction(runDir).command, /^factory commit T-001 --unpark /);
});

test('revival: a parked task whose recorded head is the approved head now is not retried', () => {
  const { runDir } = setup(TWO());
  parkedAt(runDir, 'T-001', { head: headOf(runDir) });
  parkedAt(runDir, 'T-002', { head: headOf(runDir) });
  assert.match(nextAction(runDir).command, /^factory check --final /);
});

test('revival: a done.json with no head counts as a different head', () => {
  const { runDir } = setup(TWO());
  parkedAt(runDir, 'T-001', { head: null });
  parkedAt(runDir, 'T-002', { head: headOf(runDir) });
  roundBefore(runDir);
  assert.match(nextAction(runDir).command, /^factory commit T-001 --unpark /);
});

test('revival: limits.revivals of 0 turns it off', () => {
  const { runDir } = setup(TWO(), { limits: { revivals: 0 } });
  parkedAt(runDir, 'T-001');
  parkedAt(runDir, 'T-002');
  assert.match(nextAction(runDir).command, /^factory check --final /);
});

test('revival: a task parked only for another is never asked for, and a task already retried the limit is skipped', () => {
  const { runDir } = setup([...TWO(), task('T-003', { touches: ['src/c/'], after: ['T-001'] })]);
  parkedAt(runDir, 'T-001');
  parkedAt(runDir, 'T-003', { reason: 'depends on T-001' });
  parkedAt(runDir, 'T-002');
  revived(runDir, 'T-001', 1);
  roundBefore(runDir);
  assert.match(nextAction(runDir).command, /^factory commit T-002 --unpark /);
  revived(runDir, 'T-002', 1);
  assert.equal(nextAction(runDir).agent, 'decider', 'nothing is left to retry, so the failed round is triaged');
});

test('revival: limits.revivals of 2 allows a second retry, and a record made for a dependent does not count as a retry', () => {
  const { runDir } = setup(TWO(), { limits: { revivals: 2 } });
  parkedAt(runDir, 'T-001');
  parkedAt(runDir, 'T-002');
  revived(runDir, 'T-001', 1);
  revived(runDir, 'T-002', 1, { via: 'T-001', applied: false });
  roundBefore(runDir);
  assert.match(nextAction(runDir).command, /^factory commit T-001 --unpark /);
  revived(runDir, 'T-001', 2);
  assert.match(nextAction(runDir).command, /^factory commit T-002 --unpark /);
});

test('revival: a pending task still runs first, and the revival waits for nothing to be pending', () => {
  const { runDir } = setup(TWO());
  parkedAt(runDir, 'T-001');
  const a = nextAction(runDir);
  assert.equal(a.agent, 'worker');
  assert.equal(a.task, 'T-002');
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

test('revival: the retry is attempt k + 1 at the rung attempt k ran on, with a note that the earlier work is back', () => {
  const { runDir } = revivedTask();
  const a = nextAction(runDir);
  assert.equal(a.action, 'dispatch');
  assert.equal(a.agent, 'worker');
  assert.equal(a.attempt, 3);
  assert.equal(a.model, 'sonnet');
  const text = readFileSync(a.packet, 'utf8');
  assert.match(text, /^<!-- rung: 2 -->/);
  assert.match(text, /This task was set aside because the plan is fine; a file outside touches is wrong\./);
  assert.match(text, /Something has landed since that may have fixed the cause/);
  assert.match(text, /Your earlier work is back in the worktree: check that it still fits, change only what is needed, and write your report\./);
  assert.match(text, /only retry/);
  assert.match(text, /Failing checks 1/, 'the earlier attempts are in the packet');
});

test('revival: when the work could not be put back, the note names the saved patch by its absolute path', () => {
  const { runDir } = revivedTask({ applied: false });
  const text = readFileSync(nextAction(runDir).packet, 'utf8');
  assert.ok(text.includes(`could not be put back; it is saved at ${join(runDir, 'tasks', 'T-001', 'parked.patch')} to read.`), text);
  assert.ok(!text.includes('Your earlier work is back in the worktree'));
});

test('revival: the decision that parked the task, stamped with attempt k, does not act once packet k + 1 exists', () => {
  const { runDir } = revivedTask();
  assert.equal(nextAction(runDir).attempt, 3);
  // The retry is under way and returned a report with passing checks: nothing reads the old park decision.
  fakeAttempt(runDir, 'T-001', 3, { rung: 2, report: true, checks: 'pass', review: 'approve' });
  assert.match(nextAction(runDir).command, /^factory commit T-001 /);
});

test('revival: a revived task that was never attempted starts as any new task does, and a dependent record starts no retry', () => {
  const { runDir } = revivedTask({ k: 0 });
  const a = nextAction(runDir);
  assert.equal(a.attempt, 1);
  assert.doesNotMatch(readFileSync(a.packet, 'utf8'), /set aside/);
  const s = setup();
  fakeAttempt(s.runDir, 'T-001', 1, { rung: 1, report: true, checks: 'fail' });
  revived(s.runDir, 'T-001', 1, { attempt: 1, via: 'T-009', applied: false });
  const b = nextAction(s.runDir);
  assert.equal(b.attempt, 2);
  assert.doesNotMatch(readFileSync(b.packet, 'utf8'), /set aside/);
});

const STILL = /^factory commit T-001 --park --reason 'still failing after it was retried: the plan is fine; a file outside touches is wrong' --run /;

test('retry: an attempt after a revival whose checks fail parks the task again, with no climb and no decider', () => {
  const { runDir } = revivedTask();
  fakeAttempt(runDir, 'T-001', 3, { rung: 2, report: true, checks: 'fail' });
  const a = nextAction(runDir);
  assert.equal(a.action, 'exec');
  assert.match(a.command, STILL);
});

test('retry: a failed attempt on the top rung also parks, and a request for changes parks too', () => {
  const top = revivedTask({ rung2: 3 });
  fakeAttempt(top.runDir, 'T-001', 3, { rung: 3, report: true, checks: 'fail' });
  assert.match(nextAction(top.runDir).command, STILL);
  const changes = revivedTask();
  fakeAttempt(changes.runDir, 'T-001', 3, { rung: 2, report: true, checks: 'pass', review: { verdict: 'request-changes', findings: [{ cites: 'R-1', change: 'x', repeats: false }] } });
  assert.match(nextAction(changes.runDir).command, STILL);
});

test('retry: a question from the worker or the reviewer parks the task again instead of going to a decider', () => {
  const worker = revivedTask();
  fakeAttempt(worker.runDir, 'T-001', 3, { rung: 2, report: { question: 'which one?' }, checks: 'pass' });
  assert.match(nextAction(worker.runDir).command, STILL);
  const reviewer = revivedTask();
  fakeAttempt(reviewer.runDir, 'T-001', 3, { rung: 2, report: true, checks: 'pass', review: { verdict: 'open-question', question: 'which one?' } });
  assert.match(nextAction(reviewer.runDir).command, STILL);
});

test('retry: a passing retry goes to review and commit as usual, and a blocked one halts', () => {
  const pass = revivedTask();
  fakeAttempt(pass.runDir, 'T-001', 3, { rung: 2, report: true, checks: 'pass' });
  assert.equal(nextAction(pass.runDir).agent, 'reviewer');
  const blocked = revivedTask();
  fakeAttempt(blocked.runDir, 'T-001', 3, { rung: 2, report: true, checks: 'blocked' });
  assert.match(nextAction(blocked.runDir).command, /^factory gate /);
  assert.equal(halt(blocked.runDir).reason, 'blocked');
});

test('retry: a task that was never revived climbs the ladder as before', () => {
  const { runDir } = setup();
  fakeAttempt(runDir, 'T-001', 1, { rung: 1, report: true, checks: 'fail' });
  assert.equal(nextAction(runDir).attempt, 2);
});

test('retry: a retry that parks the task again leaves it parked at the new head, and it is not retried a second time', () => {
  const { runDir } = revivedTask();
  fakeAttempt(runDir, 'T-001', 3, { rung: 2, report: true, checks: 'fail' });
  const r = factory(['commit', 'T-001', '--park', '--reason', 'still failing after it was retried: x', '--run', runDir]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(readJ(join(runDir, 'tasks/T-001/done.json')).head, headOf(runDir));
  assert.match(nextAction(runDir).command, /^factory check --final /);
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

test('no commit, no new round: a failing scenario the triage did not name is listed as not triaged, and every failing scenario is listed', () => {
  const runDir = repairPlanned();
  saveRun(runDir, { ...loadRun(runDir), approved_head: headOf(runDir) });
  putJson(join(runDir, 'final', 'round-1.json'), { ...FAILED_ROUND(1, ['S-1', 'S-2']), approved_head: headOf(runDir) });
  assert.match(nextAction(runDir).command, /^factory gate /);
  const out = readJ(join(runDir, 'final', 'outstanding.json'));
  assert.deepEqual(out.map((o) => [o.scenario, o.text]), [['S-1', 'a.txt is missing'], ['S-2', 'not triaged']]);
});

test('no commit, no new round: with a new commit since round 1 the next final round runs', () => {
  const runDir = repairPlanned({ approved_head: OLD });
  assert.match(nextAction(runDir).command, /^factory check --final /);
});

test('no commit, no new round: a round file with no approved_head falls back to its commit', () => {
  const runDir = repairPlanned({ commit: OLD });
  const same = repairPlanned({});
  putJson(join(same, 'final', 'round-1.json'), { ...FAILED_ROUND(1, ['S-1']), commit: headOf(same) });
  assert.match(nextAction(same).command, /^factory gate /);
  assert.match(nextAction(runDir).command, /^factory check --final /);
});

test('no commit, no new round: a task parked in the repair round that changed nothing still goes to the gate', () => {
  const runDir = repairPlanned();
  parkedAt(runDir, 'T-002', { head: headOf(runDir) });
  putJson(join(runDir, 'final', 'round-1.json'), { ...FAILED_ROUND(1, ['S-1']), approved_head: headOf(runDir) });
  assert.match(nextAction(runDir).command, /^factory gate /);
});

test('the final round file records the approved head it was checked at', () => {
  const { runDir } = setup([task('T-001')]);
  const r = factory(['check', '--final', '--run', runDir]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(readJ(join(runDir, 'final', 'round-1.json')).approved_head, headOf(runDir));
});

test('status shows whether a parked task has been retried', () => {
  const { runDir } = setup(TWO());
  parkedAt(runDir, 'T-001');
  parkedAt(runDir, 'T-002');
  revived(runDir, 'T-002', 1);
  const r = factory(['status', '--run', runDir]);
  assert.deepEqual(r.json.parked.map((p) => [p.task, p.retried]), [['T-001', 0], ['T-002', 1]]);
  assert.match(r.stdout, /parked: T-001, not retried \(cannot be done\)/);
  assert.match(r.stdout, /parked: T-002, retried once \(cannot be done\)/);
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

test('fix-first (a): with no fix file the planner is dispatched in mode fix for that task and decision', () => {
  const { runDir } = stuckWithFix();
  const a = nextAction(runDir);
  assert.equal(a.agent, 'planner');
  assert.match(a.after, /factory validate tasks/);
  assert.match(a.packet, /planner-fix-T-001-1\.md$/);
  assert.deepEqual(readJ(join(runDir, 'plan-dispatch.json')), { open: true, mode: 'fix', round: null, task: 'T-001', decision: 1 });
  // A draft the planner wrote goes to validation; an invalid one goes back with the errors.
  const draft = readJ(join(runDir, 'tasks.json'));
  putJson(join(runDir, 'tasks.json'), { ...draft, tasks: [...draft.tasks, task('T-003', { touches: ['test/'], checks: [], after: ['T-001'] })] });
  const again = nextAction(runDir);
  assert.equal(again.agent, 'planner');
  assert.match(readFileSync(again.packet, 'utf8'), /fix-after-unapproved/);
  putJson(join(runDir, 'tasks.json'), { ...draft, tasks: [...draft.tasks, task('T-003', { touches: ['test/'], checks: [] })] });
  assert.match(nextAction(runDir).command, /^factory validate tasks /);
});

test('fix-first (a): more fix-first decisions than limits.replans park the task with the reason', () => {
  const { runDir } = stuckWithFix({ replans: 0 });
  const a = nextAction(runDir);
  assert.match(a.command, /^factory commit T-001 --park --reason 'fix-first requests spent: the test asserts the wrong value' /);
});

test('fix-first (a): three failed validations park the stuck task', () => {
  const { runDir } = stuckWithFix();
  nextAction(runDir);
  const draft = readJ(join(runDir, 'tasks.json'));
  putJson(join(runDir, 'tasks.json'), { ...draft, tasks: [...draft.tasks, task('T-003', { touches: ['test/'], after: ['T-001'] })] });
  put(join(runDir, 'plan-attempts.jsonl'), '{"fresh":"fix"}\n{"ok":false}\n{"ok":false}\n{"ok":false}\n');
  assert.match(nextAction(runDir).command, /^factory commit T-001 --park --reason 'the task that was to make the fix first failed validation three times' /);
});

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

test('fix-first (f): a task waiting for a task that is now approved is brought back before any ready task is picked', () => {
  const { runDir } = waiting('approved');
  putJson(join(runDir, 'tasks', 'T-003', 'done.json'), { state: 'approved', commit: 'abc' });
  fs_rm(join(runDir, 'tasks', 'T-001', 'revived-1.json'));
  assert.match(nextAction(runDir).command, /^factory commit T-001 --unpark /);
});

test('fix-first (f): not before the awaited task is approved, and not twice for the same wait', () => {
  const { runDir } = waiting('pending');
  assert.equal(nextAction(runDir).task, 'T-003');
  const g = waiting('approved');
  revived(g.runDir, 'T-001', 1, { for: 'fix', awaited: 'T-003', attempt: 2 });
  assert.doesNotMatch(nextAction(g.runDir).command ?? '', /--unpark/);
});

test('fix-first (f): a revival for a fix is not counted toward limits.revivals, and the retry note says the fix landed', () => {
  const { runDir } = waiting('approved');
  fs_rm(join(runDir, 'tasks', 'T-001', 'done.json'));
  fakeDecision(runDir, 'T-001', FIXFIRST);
  revived(runDir, 'T-001', 1, { attempt: 2, applied: true, for: 'fix', awaited: 'T-003', reason: 'waiting for T-003: the test asserts the wrong value' });
  const a = nextAction(runDir);
  assert.equal(a.agent, 'worker');
  assert.equal(a.attempt, 3);
  const text = readFileSync(a.packet, 'utf8');
  assert.match(text, /set aside while another task made a change first \(waiting for T-003: the test asserts the wrong value\)\. T-003 has landed and made that change\./);
  assert.match(text, /Your earlier work is back in the worktree/);
  // The retry fails: parked again at once, once, and the fix-for revival did not use up the retry.
  fakeAttempt(runDir, 'T-001', 3, { rung: 2, report: true, checks: 'fail' });
  assert.match(nextAction(runDir).command, /--reason 'still failing after it was retried: waiting for T-003: /);
  // After a final round and a repair, the ordinary retry is still available.
  putJson(join(runDir, 'tasks', 'T-001', 'done.json'), { state: 'parked', reason: 'x', head: OLD });
  roundBefore(runDir);
  assert.match(nextAction(runDir).command, /^factory commit T-001 --unpark /);
});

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

test('a bringing-back cut short is finished before anything else', () => {
  const { runDir } = setup(TWO());
  saveRun(runDir, { ...loadRun(runDir), pending_unpark: { task: 'T-002', at: 'x' } });
  assert.match(nextAction(runDir).command, /^factory commit T-002 --unpark /);
});
const fs_rm = (p) => rmSync(p, { force: true });

test('fix-first: a task waiting for a pending task is skipped by the ordinary retry; once that task is parked, it is an ordinary candidate', () => {
  const pending = waiting('pending');
  roundBefore(pending.runDir);
  assert.equal(nextAction(pending.runDir).task, 'T-003', 'the awaited task runs; nothing is unparked');
  const parked = waiting('parked');
  roundBefore(parked.runDir);
  assert.match(nextAction(parked.runDir).command, /^factory commit T-001 --unpark /);
});

test('fix-first: a task whose awaited task is parked is not retried when nothing has landed since a final round', () => {
  const { runDir } = waiting('parked');
  putJson(join(runDir, 'tasks', 'T-001', 'done.json'), { state: 'parked', reason: 'waiting for T-003: x', waits_for: 'T-003', head: headOf(runDir) });
  parkedAt(runDir, 'T-003', { head: headOf(runDir) });
  assert.doesNotMatch(nextAction(runDir).command ?? '', /--unpark/);
  roundBefore(runDir, headOf(runDir));
  assert.doesNotMatch(nextAction(runDir).command ?? '', /--unpark/);
});

// ---- The one shape round ----

// A valid plan in which three tasks queue on one file.
const queued = () => tasksFile([
  task('T-001', { touches: ['src/one.js'] }),
  task('T-002', { touches: ['src/one.js'], checks: [], after: ['T-001'] }),
  task('T-003', { touches: ['src/one.js'], checks: [], after: ['T-002'] }),
]);
const SHAPE_HEADING = '## Shape of the current tasks.json';
const shapeLines = (runDir) => jsonl(join(runDir, 'plan-attempts.jsonl')).filter((l) => l.shape);

// A run that is planning, with `draft` written by the planner.
function drafted(draft = queued()) {
  const s = setup();
  unplan(s.runDir);
  putJson(join(s.runDir, 'tasks.json'), draft);
  return s;
}

test('a first plan with shape warnings goes back to the planner once, with them in the packet', () => {
  const { runDir } = drafted();
  const a = nextAction(runDir);
  assert.equal(a.agent, 'planner');
  const text = readFileSync(a.packet, 'utf8');
  assert.ok(text.includes(SHAPE_HEADING));
  assert.match(text, /The file is valid\./);
  assert.match(text, /- file-queue T-001: src\/one\.js is in the touches of 3 tasks/);
  assert.doesNotMatch(text, /## Errors in the current/);
  assert.deepEqual(readJ(join(runDir, 'tasks.json')), queued(), 'the planner keeps its draft');
  assert.equal(shapeLines(runDir).length, 1);
  // Unchanged: adopted, with no third dispatch.
  assert.match(nextAction(runDir).command, /^factory validate tasks /);
});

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

test('a first plan with no shape warnings is adopted at once', () => {
  const { runDir } = drafted(tasksFile([task('T-001')]));
  assert.match(nextAction(runDir).command, /^factory validate tasks /);
  const v = factory(['validate', 'tasks', '--run', runDir]);
  assert.equal(v.json.next.agent, 'worker');
  assert.equal(shapeLines(runDir).length, 0);
});

test('a repair plan with shape warnings gets no shape round', () => {
  const s = setup([task('T-001', { touches: ['src/one.js'] })]);
  openPlannerDispatch(s.runDir, 'repair', 1);
  const q = queued();
  putJson(join(s.runDir, 'tasks.json'), tasksFile([task('T-001', { touches: ['src/one.js'] }), ...q.tasks.slice(1)]));
  const v = factory(['validate', 'tasks', '--run', s.runDir]);
  assert.equal(v.code, 0, v.stderr);
  assert.ok(v.json.warnings.some((w) => w.code === 'file-queue'), 'the draft is one that would be held as a first plan');
  assert.equal(v.json.adopted, undefined);
  assert.equal(readJ(join(s.runDir, 'tasks-validated.json')).tasks.length, 3);
  assert.equal(shapeLines(s.runDir).length, 0);
});

test('the shape round does not use up the three validations or trip the stuck stop', () => {
  const { runDir } = setup();
  rmSync(join(runDir, 'tasks-validated.json'));
  assert.equal(nextAction(runDir).agent, 'planner');
  const validate = () => factory(['validate', 'tasks', '--run', runDir]).json.next;
  const broken = () => putJson(join(runDir, 'tasks.json'), tasksFile([task('T-001', { checks: [] })]));
  // Two failures, then a valid plan that earns the shape round, then two more failures.
  broken();
  assert.equal(validate().agent, 'planner');
  assert.equal(validate().agent, 'planner');
  putJson(join(runDir, 'tasks.json'), queued());
  assert.equal(validate().agent, 'planner', 'the shape round goes out though the dispatch looks the same');
  broken();
  assert.equal(validate().agent, 'planner');
  assert.equal(validate().agent, 'planner');
  // The third failure after a shape round gives way to the plan from before it.
  assert.match(validate().command, /^factory validate tasks /);
  assert.equal(halt(runDir), null);
});

test('a run gets one shape round, resumed or not', () => {
  const { runDir } = drafted();
  assert.equal(nextAction(runDir).agent, 'planner');
  resumeRun(runDir);
  assert.match(nextAction(runDir).command, /^factory validate tasks /);
  assert.equal(shapeLines(runDir).length, 1);
});

test('a rework after the shape round that fails three times gives way to the plan from before it', () => {
  const { runDir } = setup();
  rmSync(join(runDir, 'tasks-validated.json'));
  assert.equal(nextAction(runDir).agent, 'planner');
  const validate = () => factory(['validate', 'tasks', '--run', runDir]).json.next;
  const copy = join(runDir, 'tasks-before-shape.json');
  putJson(join(runDir, 'tasks.json'), queued());
  assert.equal(validate().agent, 'planner', 'the shape round');
  assert.deepEqual(readJ(copy), queued());
  put(join(runDir, 'tasks.json'), '{ broken');
  assert.equal(validate().agent, 'planner');
  assert.equal(validate().agent, 'planner');
  const third = validate();
  assert.match(third.command, /^factory validate tasks /);
  assert.equal(halt(runDir), null);
  assert.deepEqual(readJ(join(runDir, 'tasks.json')), queued());
  assert.equal(validate().agent, 'worker');
  assert.deepEqual(readJ(join(runDir, 'tasks-validated.json')), queued());
  assert.equal(existsSync(copy), false, 'the copy goes once a plan is adopted');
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
const isReconcilePass = (a) => a.action === 'dispatch' && a.agent === 'planner' && a.packet.endsWith('planner-reconcile.md');
const planLines = (runDir) => jsonl(join(runDir, 'plan-attempts.jsonl'));
const writeDraft = (runDir, added) => {
  const file = readJ(join(runDir, 'tasks-validated.json'));
  putJson(join(runDir, 'tasks.json'), { ...file, tasks: [...file.tasks, ...added] });
};
const validate = (runDir) => factory(['validate', 'tasks', '--run', runDir]);

test('reconcile: the pass is dispatched when every task is finished, before the first final round', () => {
  const { runDir } = built();
  assert.ok(isReconcilePass(nextAction(runDir)));
  assert.equal(planLines(runDir).filter((l) => l.reconcile).length, 1);
  // Cut short before the planner wrote anything: it is asked again.
  assert.ok(isReconcilePass(nextAction(runDir)));
});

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

test('reconcile: an appended task runs through the ordinary path', () => {
  const { runDir } = built();
  nextAction(runDir);
  writeDraft(runDir, [reconciler({ after: [] })]);
  const r = validate(runDir);
  assert.equal(r.json.ok, true, r.stdout);
  assert.deepEqual([r.json.next.agent, r.json.next.task], ['worker', 'T-002']);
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

test('reconcile: a pass that was cut short and then fails is dropped, never halted as stuck', () => {
  const { runDir } = built();
  nextAction(runDir);
  let a = nextAction(runDir);
  assert.ok(isReconcilePass(a));
  for (let i = 0; i < 3 && isReconcilePass(a); i++) {
    writeDraft(runDir, [reconciler({ touches: ['src/keep.txt'] })]);
    a = validate(runDir).json.next;
  }
  assert.ok(isFinalRound(a), JSON.stringify(a));
  assert.equal(halt(runDir), null);
  assert.equal(readJ(join(runDir, 'plan-dispatch.json')).open, false);
});

test('reconcile: a planner that never writes its draft is given up on, not halted as stuck', () => {
  const { runDir } = built();
  let a;
  for (let i = 0; i < 4; i++) a = nextAction(runDir);
  assert.ok(isFinalRound(a), JSON.stringify(a));
  assert.equal(halt(runDir), null);
});

test('reconcile: no pass when the profile turns it off, after a final round, or with nothing approved', () => {
  const off = built(undefined, { limits: { reconcile: 0 } });
  assert.ok(isFinalRound(nextAction(off.runDir)));
  const late = built();
  putJson(join(late.runDir, 'final', 'round-1.json'), { verdict: 'pass', approved_head: loadRun(late.runDir).base_commit, results: [], standing: [] });
  assert.ok(!isReconcilePass(nextAction(late.runDir)));
  const none = setup();
  done(none.runDir, 'T-001', 'parked');
  assert.ok(!isReconcilePass(nextAction(none.runDir)));
});

test('reconcile: limits.reconcile is 0 or 1, and 1 by default', () => {
  assert.equal(loadProfile(tmpRepo()).limits.reconcile, 1);
  assert.equal(loadProfile(tmpRepo(undefined, profileWith({ reconcile: 0 }))).limits.reconcile, 0);
  assert.throws(() => loadProfile(tmpRepo(undefined, profileWith({ reconcile: 2 }))), /limits\.reconcile/);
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

test('reconcile: a task set aside is never brought back, and the gate keeps it as a note', () => {
  for (const profile of [BASE_PROFILE, LENIENT_PROFILE]) {
    const { runDir } = failedReconcile(profile);
    const park = factory(['commit', 'T-002', '--park', '--reason', 'reconciliation dropped: its checks fail', '--run', runDir]);
    assert.equal(park.code, 0, park.stderr);
    // Even with something landed since, which is what brings other parked tasks back.
    const record = join(runDir, 'tasks', 'T-002', 'done.json');
    putJson(record, { ...readJ(record), head: 'older' });
    putJson(join(runDir, 'final', 'round-1.json'), { verdict: 'pass', approved_head: 'older', results: [], standing: [] });
    assert.doesNotMatch(nextAction(runDir).command ?? '', /--unpark/);
    const g = computeGate(runDir);
    assert.deepEqual(g.outstanding.filter((o) => o.kind === 'parked' || o.kind === 'task'), []);
    assert.deepEqual(g.notes.filter((n) => n.kind === 'dropped').map((n) => n.id), ['T-002']);
    // The note reaches the pull request body in a strict run too, which has no other notes.
    const gated = factory(['gate', '--run', runDir]);
    assert.equal(gated.code, 0, gated.stderr);
    assert.match(readFileSync(join(runDir, 'pr-body.md'), 'utf8'), /### Reconciliation dropped\n\n- T-002 /);
  }
});

// A title that names an id the task does not cite is said in the shape round, never its cause.
const uncitedTitle = (plan) => tasksFile(plan.tasks.map((t) => (t.id === 'T-002' ? { ...t, title: 'Also R-9' } : t)));

test('shape round: an uncited id in a title is listed in the note of a round that is due', () => {
  const { runDir } = drafted(uncitedTitle(queued()));
  const a = nextAction(runDir);
  assert.match(readFileSync(a.packet, 'utf8'), /- uncited-id T-002: the title of T-002 names R-9/);
});

test('shape round: an uncited id alone causes no round and keeps the plan valid', () => {
  const { runDir } = drafted(uncitedTitle(tasksFile([task('T-001', { touches: ['src/a.js'] }), task('T-002', { touches: ['src/b.js'] })])));
  assert.equal(nextAction(runDir).command.includes('validate tasks'), true);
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

test('review model: the review model by default, and the first task of a long chain is no exception', () => {
  assert.equal(reviewerOf(chainOf(1)), 'sonnet');
  assert.equal(reviewerOf(chainOf(6)), 'sonnet', 'only one task names it directly');
  assert.equal(reviewerOf(fanOut(2)), 'sonnet');
});

test('review model: the strong one when three tasks name the task in their after', () => {
  assert.equal(reviewerOf(fanOut(3)), 'opus');
});

test('review model: models.review and limits.strong_review_dependents change it', () => {
  const models = { strong: 'opus', review: 'haiku' };
  assert.equal(reviewerOf(chainOf(1), { models }), 'haiku');
  assert.equal(reviewerOf(chainOf(2), { limits: { strong_review_dependents: 1 } }), 'opus');
  assert.equal(reviewerOf(chainOf(1), { limits: { strong_review_dependents: 0 } }), 'opus');
});

test('review model: a reconcile task is reviewed by the strong model', () => {
  assert.equal(reviewerOf([task('T-001', { touches: ['src/'], role: 'reconcile' })]), 'opus');
});

test('review model: the profile refuses a bad models.review or limits.strong_review_dependents', () => {
  const load = (extra) => () => loadProfile(tmpRepo({}, { ...BASE_PROFILE, ...extra }));
  for (const review of ['', '  ', 1, null]) assert.throws(load({ models: { review } }), /models\.review/, String(review));
  for (const n of [-1, 1.5, '3', null]) assert.throws(load({ limits: { strong_review_dependents: n } }), /strong_review_dependents/, String(n));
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

test('same rung: it comes before the jump to the top for a stalled task', () => {
  const same = { verdict: 'fail', fingerprint: 'same' };
  assert.equal(rungOfAction(nextAfter([{ rung: 1, checks: same }, { rung: 2, checks: same, report: BLOCKED }])), 2);
});

test('same rung: a ruling that finds a cause other than the code, or answers a question, keeps the rung', () => {
  const ruled = (cause, report = true) => nextAfter([{ rung: 1, report }], (runDir) => fakeDecision(runDir, 'T-001', { cause }));
  assert.equal(rungOfAction(ruled('spec-gap')), 1);
  assert.equal(rungOfAction(ruled('environment')), 1);
  assert.equal(rungOfAction(ruled('code')), 3, 'the code was the cause: the top rung, as before');
  assert.equal(rungOfAction(ruled('code', { question: 'which table?' })), 1);
  const twice = nextAfter([{ rung: 1 }, { rung: 1 }], (runDir) => fakeDecision(runDir, 'T-001', { cause: 'spec-gap' }));
  assert.equal(rungOfAction(twice), 3);
});

test('same rung: at the top, a blocked attempt gets one more before the decider', () => {
  const again = nextAfter([{ rung: 2 }, { rung: 3, report: BLOCKED }]);
  assert.deepEqual([again.agent, rungOfAction(again)], ['worker', 3]);
  assert.equal(nextAfter([{ rung: 3, report: BLOCKED }, { rung: 3, report: BLOCKED }]).agent, 'decider');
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

test('same rung: a retry that fails the same way goes up one rung, not to the top', () => {
  assert.equal(rungOfAction(nextAfter([{ rung: 1, checks: SAME_FAILURE, report: BLOCKED }, { rung: 1, checks: SAME_FAILURE }])), 2);
  const top = nextAfter([{ rung: 3, checks: SAME_FAILURE, report: BLOCKED }, { rung: 3, checks: SAME_FAILURE }]);
  assert.equal(top.agent, 'decider');
});

test('same rung: after the retry, a stall between two rungs still jumps to the top', () => {
  const { runDir } = setup(undefined, { ladder: ['haiku', 'sonnet', 'opus', 'fable'] });
  [1, 1, 2].forEach((rung, i) => fakeAttempt(runDir, 'T-001', i + 1, { rung, report: i ? true : BLOCKED, checks: SAME_FAILURE }));
  assert.equal(rungOfAction(nextAction(runDir)), 4);
});

// Every try on the same rung runs alone, so that it can run its checks.
test('same rung: a blocked attempt that ran alone is retried alone, with no shared-attempt rule', () => {
  const tasks = [task('T-001', { touches: ['src/'] }), task('T-002', { touches: ['docs/'], checks: [] })];
  const { runDir } = setup(tasks, { limits: { tasks_at_once: 2 } });
  fakeAttempt(runDir, 'T-001', 1, { rung: 1, report: BLOCKED, checks: 'fail' });
  const c = { profile: loadRunProfile(runDir, loadRun(runDir)), tasks: loadTasks(runDir).tasks };
  assert.equal(plainFailure(runDir, c, c.tasks[0], 1), false);
  assert.equal(plainNext(runDir, c, c.tasks[0]), null);
  const a = nextAction(runDir);
  assert.deepEqual([a.action, a.agent, a.task, a.attempt, rungOfAction(a)], ['dispatch', 'worker', 'T-001', 2, 1]);
  assert.ok(!readFileSync(a.packet, 'utf8').includes('runs at the same time as other tasks'));
});
