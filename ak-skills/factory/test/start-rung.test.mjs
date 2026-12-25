import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpRepo, seedRun, task, tasksFile, LOCKED, BASE_PROFILE, fakeAttempt } from './helpers.mjs';
import { drive, cleanup } from './drive.mjs';
import * as happy from './fixtures/happy.mjs';
import { loadProfile, ProfileError, startRung } from '../lib/profile.mjs';
import { nextAction } from '../lib/next.mjs';
import { startRun } from '../lib/runs.mjs';

after(() => cleanup());

const LADDER = ['haiku', 'sonnet', 'opus'];
const withStart = (start) => ({ ...BASE_PROFILE, start });
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const firstLine = (path) => readFileSync(path, 'utf8').split('\n')[0];

// ---- Loading ----

test('start rung: a profile without start loads with rung 1 for both roles', () => {
  assert.deepEqual(loadProfile(tmpRepo({}, BASE_PROFILE)).start, { build: 1, check: 1, plan: false });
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

test('startRung: the profile sets a floor for a role only', () => {
  const profile = profileOf({ check: 2 });
  assert.equal(startRung(profile, task('T-001', { role: 'check' })), 2);
  assert.equal(startRung(profile, task('T-002', { role: 'build' })), 1);
  const noRole = task('T-003');
  delete noRole.role;
  assert.equal(startRung(profile, noRole), 1);
});

test('startRung: with start.plan the planner may start a task higher than the floor, never lower', () => {
  const profile = profileOf({ check: 2, plan: true });
  assert.equal(startRung(profile, task('T-001', { role: 'check', start: 3 })), 3);
  assert.equal(startRung(profile, task('T-001', { role: 'check', start: 1 })), 2);
});

test('startRung: never above the top of the ladder', () => {
  assert.equal(startRung(profileOf({ plan: true }), task('T-001', { start: 9 })), 3);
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

// ---- The library ----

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
