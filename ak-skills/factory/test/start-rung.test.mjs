import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpRepo, startedRun, seedRun, task, tasksFile, LOCKED, BASE_PROFILE, fakeAttempt } from './helpers.mjs';
import { drive, cleanup } from './drive.mjs';
import * as happy from './fixtures/happy.mjs';
import { loadProfile, ProfileError, startRung } from '../lib/profile.mjs';
import { nextAction } from '../lib/next.mjs';
import { startRun } from '../lib/runs.mjs';
import { buildWorkerPacket, buildPlannerPacket } from '../lib/packet.mjs';

after(() => cleanup());

const LADDER = ['haiku', 'sonnet', 'opus'];
const withStart = (start) => ({ ...BASE_PROFILE, start });
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const firstLine = (path) => readFileSync(path, 'utf8').split('\n')[0];

// ---- Loading ----

test('start rung: a profile without start loads with rung 1 for both roles', () => {
  assert.deepEqual(loadProfile(tmpRepo({}, BASE_PROFILE)).start, { build: 1, check: 1, plan: false });
});

test('start rung: a profile with start keeps it and fills the other role with 1', () => {
  assert.deepEqual(loadProfile(tmpRepo({}, withStart({ check: 2 }))).start, { build: 1, check: 2, plan: false });
});

test('start rung: a start section of the wrong shape is a profile error that names the value', () => {
  const bad = [
    [[], /profile start must be an object such as \{ "check": 2 \}/],
    [null, /profile start must be an object such as \{ "check": 2 \}/],
    [{ review: 2 }, /profile start has an unknown role "review"; roles are "build" and "check"/],
    [{ check: 0 }, /profile start\.check must be a rung from 1 to 3, the length of the ladder; got 0/],
    [{ check: 1.5 }, /profile start\.check must be a rung from 1 to 3, the length of the ladder; got 1\.5/],
    [{ build: '2' }, /profile start\.build must be a rung from 1 to 3, the length of the ladder; got "2"/],
    [{ check: 4 }, /profile start\.check must be a rung from 1 to 3, the length of the ladder; got 4/],
  ];
  for (const [start, message] of bad) {
    assert.throws(() => loadProfile(tmpRepo({}, withStart(start))), (e) => e instanceof ProfileError && message.test(e.message), JSON.stringify(start));
  }
});

// ---- startRung ----

const profileOf = (start) => ({ ladder: LADDER, ...(start === undefined ? {} : { start }) });

test('startRung: with no setting, or 1, a task starts on rung 1', () => {
  assert.equal(startRung(profileOf(), task('T-001')), 1);
  assert.equal(startRung(profileOf({ build: 1, check: 1 }), task('T-001', { role: 'check' })), 1);
});

test('startRung: the profile sets a floor for a role only', () => {
  const profile = profileOf({ check: 2 });
  assert.equal(startRung(profile, task('T-001', { role: 'check' })), 2);
  assert.equal(startRung(profile, task('T-002', { role: 'build' })), 1);
  const noRole = task('T-003');
  delete noRole.role;
  assert.equal(startRung(profile, noRole), 1);
});

test('startRung: the plan\'s start does not raise the rung', () => {
  assert.equal(startRung(profileOf(), task('T-001', { start: 3 })), 1);
  assert.equal(startRung(profileOf({ check: 2, plan: false }), task('T-001', { role: 'check', start: 3 })), 2);
});

test('startRung: a reconcile task has no floor of its own; with start.plan it starts where the planner says', () => {
  const profile = profileOf({ build: 3, check: 2, plan: true });
  assert.equal(startRung(profile, task('T-001', { role: 'reconcile' })), 1);
  assert.equal(startRung(profile, task('T-002', { role: 'reconcile', start: 2 })), 2);
});

test('startRung: with start.plan the planner may start a task higher than the floor, never lower', () => {
  const profile = profileOf({ check: 2, plan: true });
  assert.equal(startRung(profile, task('T-001', { role: 'check', start: 3 })), 3);
  assert.equal(startRung(profile, task('T-001', { role: 'check', start: 1 })), 2);
});

test('startRung: never above the top of the ladder', () => {
  assert.equal(startRung(profileOf({ plan: true }), task('T-001', { start: 9 })), 3);
});

test('startRung: a task start that is not an integer of at least 1 counts as 1', () => {
  for (const start of [undefined, null, 'x', 1.5, 0, -2]) {
    assert.equal(startRung(profileOf({ plan: true }), task('T-001', { start })), 1, String(start));
  }
});

// ---- A driven run ----

const firstWorkerDispatch = (r, id) => r.actions.find((a) => a.action === 'dispatch' && a.agent === 'worker' && a.task === id);
const rungOfDispatch = (a) => /^<!-- rung: (\d+) -->/.exec(readFileSync(a.packet, 'utf8'))?.[1];
const idsOfRole = (r, role) => json(join(r.runDir, 'tasks-validated.json')).tasks.filter((t) => (t.role ?? 'build') === role).map((t) => t.id);

test('start rung: a driven run starts a check task on the profile\'s rung and a build task on rung 1', () => {
  const r = drive({ ...happy, profile: { ...happy.profile, start: { check: 2 } } });
  assert.equal(r.actions.at(-1).action, 'open_pr');
  const [checkId] = idsOfRole(r, 'check');
  const [buildId] = idsOfRole(r, 'build');
  assert.ok(checkId && buildId);
  const check = firstWorkerDispatch(r, checkId);
  assert.equal(check.model, LADDER[1]);
  assert.equal(rungOfDispatch(check), '2');
  assert.equal(firstLine(join(r.runDir, 'tasks', checkId, 'packet-1.md')), '<!-- rung: 2 -->');
  const build = firstWorkerDispatch(r, buildId);
  assert.equal(build.model, LADDER[0]);
  assert.equal(rungOfDispatch(build), '1');
});

test('start rung: without the setting every task starts on rung 1', () => {
  const r = drive(happy);
  assert.equal(r.actions.at(-1).action, 'open_pr');
  const ids = new Set(r.actions.filter((a) => a.action === 'dispatch' && a.agent === 'worker').map((a) => a.task));
  assert.ok(ids.size >= 2);
  for (const id of ids) {
    const a = firstWorkerDispatch(r, id);
    assert.equal(a.model, LADDER[0]);
    assert.equal(rungOfDispatch(a), '1');
  }
});

// ---- The library ----

test('start rung: a worker packet built with no rung option uses the profile\'s rung for the role', () => {
  const { runDir } = startedRun(tmpRepo({ 'src/keep.txt': 'keep\n' }, withStart({ check: 2 })), {
    tasks: tasksFile([task('T-001', { role: 'check' }), task('T-002')]),
  });
  assert.equal(firstLine(buildWorkerPacket(runDir, 'T-001', 1)), '<!-- rung: 2 -->');
  assert.equal(firstLine(buildWorkerPacket(runDir, 'T-002', 1)), '<!-- rung: 1 -->');
});

test('start rung: the tasks and repair planner packets carry the start rule', () => {
  const rulesOf = (profile) => {
    const { runDir } = startedRun(tmpRepo({ 'src/keep.txt': 'keep\n' }, profile), { tasks: tasksFile([task('T-001')]) });
    return [['tasks', undefined], ['repair', { round: 1 }]].map(([mode, opts]) => {
      const text = readFileSync(buildPlannerPacket(runDir, mode, opts), 'utf8');
      return { mode, text, rules: text.slice(text.indexOf('## Rules')) };
    });
  };
  for (const { mode, text, rules } of rulesOf(BASE_PROFILE)) {
    assert.ok(rules.includes('Every task starts on the lowest model of the ladder, and only the repository\'s profile starts a role higher, so give no `start`.'), mode);
    assert.ok(!text.includes('"start"'), mode);
  }
  for (const { mode, text, rules } of rulesOf(withStart({ plan: true }))) {
    assert.ok(text.includes('"start": 1'), mode);
    assert.ok(rules.includes('`start` is the rung of the model ladder a task begins on, counted from 1.'), mode);
    assert.ok(rules.includes('The repository\'s profile may start a role higher, and `start` never lowers that.'), mode);
  }
});

// ---- A failed first attempt ----

// Seeded with fakeAttempt and asked with nextAction: simpler than finding a driven fixture whose
// first attempt fails on the check task.
test('start rung: a failed first attempt on a raised start moves up from that rung', () => {
  const repo = tmpRepo({ 'src/keep.txt': 'keep\n' }, withStart({ check: 2 }));
  const runDir = seedRun(repo, { ...LOCKED, tasks: tasksFile([task('T-001', { touches: ['src/'], role: 'check' })]) });
  startRun(runDir);
  const first = nextAction(runDir);
  assert.equal(first.model, 'sonnet');
  assert.equal(firstLine(first.packet), '<!-- rung: 2 -->');
  fakeAttempt(runDir, 'T-001', 1, { rung: 2, report: true, checks: 'fail' });
  const next = nextAction(runDir);
  assert.equal(next.attempt, 2);
  assert.equal(next.model, 'opus');
  assert.equal(firstLine(next.packet), '<!-- rung: 3 -->');
});

test('start rung: start.plan must be true or false', () => {
  assert.equal(loadProfile(tmpRepo({}, withStart({ plan: true }))).start.plan, true);
  for (const plan of [1, 'yes', null]) {
    assert.throws(() => loadProfile(tmpRepo({}, withStart({ plan }))), (e) => e instanceof ProfileError && /start\.plan must be true or false/.test(e.message), String(plan));
  }
});
