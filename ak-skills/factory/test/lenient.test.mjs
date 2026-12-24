import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpRepo, factory, seedRun, startedRun, task, tasksFile, LOCKED, BASE_PROFILE, LENIENT_PROFILE, S1, fakeAttempt, fakeDecision } from './helpers.mjs';
import { loadProfile, loadRunProfile, ProfileError } from '../lib/profile.mjs';
import { loadRun, saveRun, buildMode, startRun } from '../lib/runs.mjs';
import { auditTask } from '../lib/audit.mjs';
import { approveTask, landTask } from '../lib/commit.mjs';
import { nextAction } from '../lib/next.mjs';
import { computeGate, writeGate, buildSummary, scoreSentence } from '../lib/gate.mjs';
import { statusInfo, statusText } from '../lib/status.mjs';
import { recordResult } from '../lib/record.mjs';
import { validateSpec } from '../lib/spec.mjs';
import { buildWorkerPacket, buildDeciderPacket, buildReviewPacket } from '../lib/packet.mjs';
import { summarize } from '../lib/check.mjs';
import { head } from '../lib/git.mjs';

const putJson = (p, v) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(v, null, 2) + '\n'); };
const put = (p, body) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body); };
const readJ = (p) => JSON.parse(readFileSync(p, 'utf8'));
const withLimits = (profile, limits) => ({ ...profile, limits: { ...profile.limits, ...limits } });
const scenario = (id, over = {}) => ({ ...S1, id, title: `Scenario ${id}`, artifact: `evidence/${id}.json`, ...over });

// A started run in the given mode with the given tasks.
function started(profile, tasks, extra = {}) {
  const repo = tmpRepo({ 'src/keep.txt': 'keep\n', 'test/old.txt': 'old\n' }, profile);
  const r = startedRun(repo, { tasks: tasksFile(tasks), ...extra });
  return { ...r, repo };
}
const approvedDone = (runDir, id, over = {}) => putJson(join(runDir, 'tasks', id, 'done.json'), { state: 'approved', commit: 'abc', ...over });

// ---- 1. The setting ----

test('build.mode: lenient is the default and strict is accepted; any other value names the allowed ones', () => {
  const dir = (b) => tmpRepo({}, b === undefined ? (() => { const { build: _b, ...rest } = BASE_PROFILE; return rest; })() : { ...BASE_PROFILE, build: b });
  assert.equal(loadProfile(dir()).build.mode, 'lenient');
  assert.equal(loadProfile(dir({ mode: 'strict' })).build.mode, 'strict');
  assert.equal(loadProfile(dir({ mode: 'lenient' })).build.mode, 'lenient');
  for (const bad of [{ mode: 'sloppy' }, { mode: 3 }, 'lenient', null]) {
    assert.throws(() => loadProfile(dir(bad)), (e) => e instanceof ProfileError && /"lenient"/.test(e.message) && /"strict"/.test(e.message), JSON.stringify(bad));
  }
});

test('verify.pass_mark: default 0.9; above 0 and at most 1; anything else is a profile error', () => {
  const dir = (v) => tmpRepo({}, { ...BASE_PROFILE, ...(v === undefined ? {} : { verify: v }) });
  assert.equal(loadProfile(dir()).verify.pass_mark, 0.9);
  assert.equal(loadProfile(dir({ pass_mark: 1 })).verify.pass_mark, 1);
  assert.equal(loadProfile(dir({ pass_mark: 0.5 })).verify.pass_mark, 0.5);
  for (const bad of [{ pass_mark: 0 }, { pass_mark: 1.1 }, { pass_mark: -1 }, { pass_mark: '0.9' }, { pass_mark: null }, 'x']) {
    assert.throws(() => loadProfile(dir(bad)), (e) => e instanceof ProfileError && /pass_mark|verify/.test(e.message), JSON.stringify(bad));
  }
});

test('limits.decisions: no limit (null) in a lenient profile, 3 in a strict one, and a number in the profile is kept', () => {
  const { limits: { decisions: _d, ...noDecisions }, ...rest } = BASE_PROFILE;
  const dir = (mode, limits = noDecisions) => tmpRepo({}, { ...rest, build: { mode }, limits });
  assert.equal(loadProfile(dir('lenient')).limits.decisions, null);
  assert.equal(loadProfile(dir('strict')).limits.decisions, 3);
  assert.equal(loadProfile(dir('lenient', { ...noDecisions, decisions: 2 })).limits.decisions, 2);
});

test('buildMode: a run.json with no build_mode is strict, and a profile read for it keeps the strict limit', () => {
  assert.equal(buildMode({}), 'strict');
  assert.equal(buildMode({ build_mode: 'lenient' }), 'lenient');
  const { limits: { decisions: _d, ...noDecisions }, ...rest } = LENIENT_PROFILE;
  const repo = tmpRepo({ 'src/keep.txt': 'x\n' }, { ...rest, limits: noDecisions });
  const { runDir } = startedRun(repo, { tasks: tasksFile([task('T-001')]) });
  const run = loadRun(runDir);
  assert.equal(run.build_mode, 'lenient');
  assert.equal(loadRunProfile(runDir, run).limits.decisions, null);
  // The same run as one that started before the mode existed.
  const { build_mode: _m, ...old } = run;
  assert.equal(buildMode(old), 'strict');
  const p = loadRunProfile(runDir, old);
  assert.equal(p.build.mode, 'strict');
  assert.equal(p.limits.decisions, 3);
});

test('factory start stamps build_mode once from the frozen profile; a second start never changes it', () => {
  for (const mode of ['lenient', 'strict']) {
    const repo = tmpRepo({}, { ...BASE_PROFILE, build: { mode } });
    const runDir = seedRun(repo, LOCKED);
    assert.equal(loadRun(runDir).build_mode, undefined);
    assert.equal(factory(['start', '--run', runDir]).code, 0);
    assert.equal(loadRun(runDir).build_mode, mode);
    // A resume after the field was changed by hand leaves it alone.
    const other = mode === 'lenient' ? 'strict' : 'lenient';
    saveRun(runDir, { ...loadRun(runDir), build_mode: other });
    startRun(runDir);
    assert.equal(loadRun(runDir).build_mode, other);
  }
});

test('a run that started before the field existed is not given a mode by a later start', () => {
  const repo = tmpRepo({}, { ...BASE_PROFILE, build: { mode: 'lenient' } });
  const { runDir } = startedRun(repo);
  const { build_mode: _m, ...old } = loadRun(runDir);
  saveRun(runDir, old);
  startRun(runDir);
  assert.equal(loadRun(runDir).build_mode, undefined);
  assert.equal(buildMode(loadRun(runDir)), 'strict');
});

// ---- 2. touches is a guide ----

const planWithTests = () => [
  task('T-001', { role: 'check', touches: ['test/'], checks: [] }),
  task('T-002', { touches: ['src/t-002/'], checks: [], after: ['T-001'] }),
];

test('audit: a file outside touches is listed and, in a lenient run, does not fail it', () => {
  const { runDir, worktree } = started(LENIENT_PROFILE, planWithTests());
  put(join(worktree, 'src/t-002/a.js'), 'a\n');
  put(join(worktree, 'src/other/b.js'), 'b\n');
  const a = auditTask(runDir, 'T-002');
  assert.equal(a.ok, true);
  assert.equal(a.outside_ok, true);
  assert.deepEqual(a.outside, ['src/other/b.js']);
  assert.deepEqual(a.owned_tests, []);
});

test('audit: a strict run still fails on a file outside touches', () => {
  const { runDir, worktree } = started(BASE_PROFILE, planWithTests());
  put(join(worktree, 'src/other/b.js'), 'b\n');
  const a = auditTask(runDir, 'T-002');
  assert.equal(a.ok, false);
  assert.deepEqual(a.outside, ['src/other/b.js']);
  assert.equal(a.outside_ok, undefined);
  assert.equal(a.owned_tests, undefined);
});

test('audit: a file in the touches of an approved check task fails a lenient audit as owned_tests', () => {
  const { runDir, worktree } = started(LENIENT_PROFILE, planWithTests());
  put(join(worktree, 'test/new.js'), 'weaker\n');
  // Until the check task is approved the test is just a file outside touches.
  assert.equal(auditTask(runDir, 'T-002').ok, true);
  approvedDone(runDir, 'T-001');
  const a = auditTask(runDir, 'T-002');
  assert.equal(a.ok, false);
  assert.deepEqual(a.owned_tests, ['test/new.js']);
  assert.deepEqual(a.outside, ['test/new.js']);
  // The task that owns the test may change it.
  assert.equal(auditTask(runDir, 'T-001').ok, true);
});

const planWithReconcile = () => [
  ...planWithTests(),
  task('T-003', { role: 'reconcile', touches: ['test/a.js', 'test/all.js'], after: ['T-002'] }),
];

test('audit: a reconcile task may change a check task\'s test under its touches, and a build task may not', () => {
  for (const profile of [BASE_PROFILE, LENIENT_PROFILE]) {
    const { runDir, worktree } = started(profile, planWithReconcile());
    put(join(worktree, 'test/a.js'), 'moved\n');
    approvedDone(runDir, 'T-001');
    assert.equal(auditTask(runDir, 'T-003').ok, true);
    assert.equal(auditTask(runDir, 'T-002').ok, false);
  }
});

test('audit: the tests a finished reconcile task moved are its own, so a build may not change them', () => {
  const { runDir, worktree } = started(LENIENT_PROFILE, planWithReconcile());
  put(join(worktree, 'test/all.js'), 'weaker\n');
  approvedDone(runDir, 'T-003');
  assert.deepEqual(auditTask(runDir, 'T-002').owned_tests, ['test/all.js']);
});

test('audit: code a finished reconcile task regrouped, with no test moved, stays open to later tasks', () => {
  const plan = [...planWithTests(), task('T-003', { role: 'reconcile', touches: ['src/all.js'], after: ['T-002'] })];
  const { runDir, worktree } = started(LENIENT_PROFILE, plan);
  put(join(worktree, 'src/all.js'), 'fixed\n');
  approvedDone(runDir, 'T-003');
  assert.equal(auditTask(runDir, 'T-002').ok, true);
});

test('audit: protected paths, hidden entries and a moved head still fail a lenient audit', () => {
  const { runDir, worktree } = started(LENIENT_PROFILE, planWithTests());
  put(join(worktree, '.github/ci.yml'), 'x\n');
  const a = auditTask(runDir, 'T-002');
  assert.equal(a.ok, false);
  assert.deepEqual(a.protected, ['.github/ci.yml']);
});

test('summarize and the commit refusal name owned_tests in plain words', () => {
  const { runDir, worktree } = started(LENIENT_PROFILE, planWithTests());
  approvedDone(runDir, 'T-001');
  put(join(worktree, 'test/new.js'), 'weaker\n');
  fakeAttempt(runDir, 'T-002', 1, { report: true, checks: { build_mode: 'lenient', audit: auditTask(runDir, 'T-002'), verdict: 'fail' }, review: 'approve' });
  const entry = summarize(readJ(join(runDir, 'tasks', 'T-002', 'checks-1.json'))).find((e) => e.id === 'audit');
  assert.match(entry.reason, /^owned_tests: .*tests that an approved check task owns/);
  assert.match(entry.output, /"owned_tests":\["test\/new\.js"\]/);
  assert.throws(() => approveTask(runDir, 'T-002'), /owned_tests: .*tests that an approved check task owns.*test\/new\.js/);
});

// ---- Commit: outside, findings, land ----

test('commit: a lenient commit includes the out-of-plan files and records them in done.json', () => {
  const { runDir, worktree } = started(LENIENT_PROFILE, [task('T-001', { checks: [] })]);
  put(join(worktree, 'src/t-001/a.js'), 'a\n');
  put(join(worktree, 'src/other/b.js'), 'b\n');
  fakeAttempt(runDir, 'T-001', 1, { report: true, checks: true, review: 'approve' });
  const { commit } = approveTask(runDir, 'T-001');
  const done = readJ(join(runDir, 'tasks', 'T-001', 'done.json'));
  assert.deepEqual(done.outside, ['src/other/b.js']);
  assert.equal(done.commit, commit);
  assert.equal(head(worktree), commit);
  assert.ok(existsSync(join(worktree, 'src/other/b.js')));
});

test('commit: a strict commit writes no outside field', () => {
  const { runDir, worktree } = started(BASE_PROFILE, [task('T-001', { checks: [] })]);
  put(join(worktree, 'src/t-001/a.js'), 'a\n');
  fakeAttempt(runDir, 'T-001', 1, { report: true, checks: true, review: 'approve' });
  approveTask(runDir, 'T-001');
  assert.deepEqual(Object.keys(readJ(join(runDir, 'tasks', 'T-001', 'done.json'))).sort(), ['commit', 'state']);
});

test('commit --with-findings needs passing checks, a clean audit and a request-changes review of the same tree', () => {
  const findings = [{ cites: 'R-1', change: 'Rename the helper.', repeats: false }];
  const { runDir, worktree } = started(LENIENT_PROFILE, [task('T-001', { checks: [] })]);
  put(join(worktree, 'src/t-001/a.js'), 'a\n');
  // No review, an approving review and a failing check each refuse.
  fakeAttempt(runDir, 'T-001', 1, { report: true, checks: true });
  assert.throws(() => approveTask(runDir, 'T-001', { withFindings: true }), /no review-1\.json/);
  fakeAttempt(runDir, 'T-001', 1, { report: true, checks: true, review: 'approve' });
  assert.throws(() => approveTask(runDir, 'T-001', { withFindings: true }), /not "request-changes"/);
  fakeAttempt(runDir, 'T-001', 1, { report: true, checks: { verdict: 'fail' }, review: { verdict: 'request-changes', findings } });
  assert.throws(() => approveTask(runDir, 'T-001', { withFindings: true }), /not "pass"/);
  fakeAttempt(runDir, 'T-001', 1, { report: true, checks: true, review: { verdict: 'request-changes', findings, tree: 'a'.repeat(40) } });
  assert.throws(() => approveTask(runDir, 'T-001', { withFindings: true }), /reviewed a different tree/);
  // An ordinary commit still refuses a change request.
  fakeAttempt(runDir, 'T-001', 1, { report: true, checks: true, review: { verdict: 'request-changes', findings } });
  assert.throws(() => approveTask(runDir, 'T-001'), /not "approve"/);
  approveTask(runDir, 'T-001', { withFindings: true });
  assert.deepEqual(readJ(join(runDir, 'tasks', 'T-001', 'done.json')).findings, findings);
});

test('commit --with-findings and --land are refused in a strict run', () => {
  const { runDir, worktree } = started(BASE_PROFILE, [task('T-001', { checks: [] })]);
  put(join(worktree, 'src/t-001/a.js'), 'a\n');
  fakeAttempt(runDir, 'T-001', 1, { report: true, checks: true, review: { verdict: 'request-changes', findings: [] } });
  assert.throws(() => approveTask(runDir, 'T-001', { withFindings: true }), /only for lenient runs/);
  assert.throws(() => landTask(runDir, 'T-001', 'why'), /only for lenient runs/);
  const r = factory(['commit', 'T-001', '--land', '--reason', 'why', '--run', runDir]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /only for lenient runs/);
});

test('commit --land writes landed with the failing checks, a clean audit is required, and --reason too', () => {
  const { runDir, worktree } = started(LENIENT_PROFILE, planWithTests());
  approvedDone(runDir, 'T-001');
  put(join(worktree, 'src/t-002/a.js'), 'a\n');
  fakeAttempt(runDir, 'T-002', 1, { report: true, checks: { verdict: 'fail', results: [{ id: 'S-1', result: 'fail', reason: null }, { id: 'C-9', result: 'pass', reason: null }], standing: [{ id: 'tests', result: 'fail', reason: null }] } });
  assert.throws(() => landTask(runDir, 'T-002', '  '), /needs a reason/);
  assert.equal(factory(['commit', 'T-002', '--land', '--run', runDir]).code, 1);
  // An unclean audit refuses the landing.
  put(join(worktree, 'test/new.js'), 'weaker\n');
  assert.throws(() => landTask(runDir, 'T-002', 'close enough'), /owned_tests/);
  rmFile(join(worktree, 'test/new.js'));
  const r = factory(['commit', 'T-002', '--land', '--reason', 'close enough', '--run', runDir]);
  assert.equal(r.code, 0, r.stderr);
  const done = readJ(join(runDir, 'tasks', 'T-002', 'done.json'));
  assert.equal(done.state, 'approved');
  assert.deepEqual(done.landed, { reason: 'close enough', failing: ['S-1', 'tests'] });
  assert.equal(done.commit, head(worktree));
  // No evidence was written for the failing scenario by landing.
  assert.equal(existsSync(join(runDir, 'evidence', 'S-1.json')), false);
});

import { rmSync } from 'node:fs';
const rmFile = (p) => rmSync(p, { force: true });

// ---- 4 and 5. next ----

const next = (runDir) => nextAction(runDir, { log: false });

test('next: checks pass and the review asks for changes at the top rung: strict asks the decider, lenient keeps the work', () => {
  for (const [profile, expected] of [[BASE_PROFILE, 'dispatch'], [LENIENT_PROFILE, 'exec']]) {
    const { runDir, worktree } = started(profile, [task('T-001', { checks: [] })]);
    put(join(worktree, 'src/t-001/a.js'), 'a\n');
    fakeAttempt(runDir, 'T-001', 3, { rung: 3, report: true, checks: true, review: { verdict: 'request-changes', findings: [{ cites: 'R-1', change: 'x', repeats: false }] } });
    const a = next(runDir);
    assert.equal(a.action, expected);
    if (expected === 'exec') assert.match(a.command, /^factory commit T-001 --with-findings --run /);
    else assert.equal(a.agent, 'decider');
  }
});

test('next: a change request below the top rung climbs the ladder first, and an open question still goes to the decider', () => {
  const { runDir, worktree } = started(LENIENT_PROFILE, [task('T-001', { checks: [] })]);
  put(join(worktree, 'src/t-001/a.js'), 'a\n');
  fakeAttempt(runDir, 'T-001', 1, { rung: 1, report: true, checks: true, review: { verdict: 'request-changes', findings: [] } });
  assert.equal(next(runDir).agent, 'worker');
  const other = started(LENIENT_PROFILE, [task('T-001', { checks: [] })]);
  put(join(other.worktree, 'src/t-001/a.js'), 'a\n');
  fakeAttempt(other.runDir, 'T-001', 1, { rung: 3, report: true, checks: true, review: { verdict: 'open-question', question: 'which?' } });
  assert.equal(next(other.runDir).agent, 'decider');
});

test('next: the retry of a revived task whose checks pass and whose review asks for changes keeps the work', () => {
  const { runDir, worktree } = started(LENIENT_PROFILE, [task('T-001', { checks: [] })]);
  put(join(worktree, 'src/t-001/a.js'), 'a\n');
  fakeAttempt(runDir, 'T-001', 1, { rung: 3, report: true });
  putJson(join(runDir, 'tasks', 'T-001', 'revived-1.json'), { at: 'now', head: head(worktree), attempt: 1, applied: true, reason: 'was stuck' });
  fakeAttempt(runDir, 'T-001', 2, { rung: 3, report: true, checks: true, review: { verdict: 'request-changes', findings: [] } });
  assert.match(next(runDir).command, /commit T-001 --with-findings/);
});

test('next: decisions limit null means no limit; a number is enforced; spent allowance lands passing work in lenient and parks in strict', () => {
  const tasks = [task('T-001', { checks: [] }), task('T-002', { checks: [] })];
  const setup = (profile) => {
    const r = started(profile, tasks);
    put(join(r.worktree, 'src/t-002/a.js'), 'a\n');
    fakeAttempt(r.runDir, 'T-001', 1, { report: true, checks: true });
    fakeDecision(r.runDir, 'T-001', { action: 'decide' });
    approvedDone(r.runDir, 'T-001');
    fakeAttempt(r.runDir, 'T-002', 1, { report: true, checks: true });
    fakeDecision(r.runDir, 'T-002', { action: 'decide' });
    return r;
  };
  assert.equal(next(setup(LENIENT_PROFILE).runDir).agent, 'worker');
  const capped = withLimits(LENIENT_PROFILE, { decisions: 1 });
  const a = next(setup(capped).runDir);
  assert.equal(a.action, 'exec');
  assert.match(a.command, /^factory commit T-002 --land --reason 'decision allowance spent: /);
  const b = next(setup(withLimits(BASE_PROFILE, { decisions: 1 })).runDir);
  assert.match(b.command, /^factory commit T-002 --park --reason 'decision allowance spent: /);
});

test('next: path corrections spent and a planner that made no correction land passing work in lenient', () => {
  const spent = started(withLimits(LENIENT_PROFILE, { replans: 0 }), [task('T-001', { checks: [] })]);
  put(join(spent.worktree, 'src/t-001/a.js'), 'a\n');
  fakeAttempt(spent.runDir, 'T-001', 1, { report: true, checks: true });
  fakeDecision(spent.runDir, 'T-001', { cause: 'plan', action: 'replan', text: 'needs b' });
  fakeDecision(spent.runDir, 'T-001', { cause: 'plan', action: 'replan', text: 'needs b again' });
  assert.match(next(spent.runDir).command, /commit T-001 --land --reason 'path corrections spent/);

  const none = started(LENIENT_PROFILE, [task('T-001', { checks: [] })]);
  put(join(none.worktree, 'src/t-001/a.js'), 'a\n');
  fakeAttempt(none.runDir, 'T-001', 1, { report: true, checks: true });
  fakeDecision(none.runDir, 'T-001', { cause: 'plan', action: 'replan', text: 'needs b' });
  putJson(join(none.runDir, 'tasks', 'T-001', 'amend-1.json'), { changed: false });
  assert.match(next(none.runDir).command, /commit T-001 --land --reason 'the planner made no path correction/);

  // With failing checks the task is still set aside.
  const failing = started(LENIENT_PROFILE, [task('T-001', { checks: [] })]);
  put(join(failing.worktree, 'src/t-001/a.js'), 'a\n');
  fakeAttempt(failing.runDir, 'T-001', 1, { report: true, checks: 'fail' });
  fakeDecision(failing.runDir, 'T-001', { cause: 'plan', action: 'replan', text: 'needs b' });
  putJson(join(failing.runDir, 'tasks', 'T-001', 'amend-1.json'), { changed: false });
  assert.match(next(failing.runDir).command, /commit T-001 --park --reason 'the planner made no path correction/);
});

test('next: a land decision commits with --land, and falls back to park when the audit is not clean', () => {
  const { runDir, worktree } = started(LENIENT_PROFILE, planWithTests());
  approvedDone(runDir, 'T-001');
  put(join(worktree, 'src/t-002/a.js'), 'a\n');
  fakeAttempt(runDir, 'T-002', 1, { report: true, checks: 'fail' });
  fakeDecision(runDir, 'T-002', { cause: 'code', action: 'land', text: 'mostly right' });
  assert.match(next(runDir).command, /^factory commit T-002 --land --reason 'mostly right' --run /);
  put(join(worktree, 'test/new.js'), 'weaker\n');
  assert.match(next(runDir).command, /^factory commit T-002 --park --reason 'mostly right' --run /);
});

test('next: after a parked task a lenient run attempts the next one; a strict run parks it', () => {
  const tasks = [task('T-001', { checks: [] }), task('T-002', { checks: [], after: ['T-001'] })];
  for (const [profile, lenient] of [[LENIENT_PROFILE, true], [BASE_PROFILE, false]]) {
    const { runDir } = started(profile, tasks);
    putJson(join(runDir, 'tasks', 'T-001', 'done.json'), { state: 'parked', reason: 'broken', head: 'x' });
    const a = next(runDir);
    if (lenient) { assert.equal(a.agent, 'worker'); assert.equal(a.task, 'T-002'); } else assert.match(a.command, /commit T-002 --park --reason 'depends on parked task'/);
  }
});

test('next: a lenient task after a task waiting for a fix that has not landed waits; the fix goes first', () => {
  const tasks = [task('T-001', { checks: [] }), task('T-002', { checks: [], after: ['T-001'] }), task('T-003', { checks: [] })];
  const { runDir } = started(LENIENT_PROFILE, tasks);
  putJson(join(runDir, 'tasks', 'T-001', 'done.json'), { state: 'parked', reason: 'waiting for T-003: x', head: 'x', waits_for: 'T-003' });
  assert.equal(next(runDir).task, 'T-003');
});

test('park in a lenient run sets only that task aside; strict parks the tasks after it too', async () => {
  const { parkTask } = await import('../lib/commit.mjs');
  const tasks = [task('T-001', { checks: [] }), task('T-002', { checks: [], after: ['T-001'] })];
  const len = started(LENIENT_PROFILE, tasks);
  assert.deepEqual(parkTask(len.runDir, 'T-001', 'broken').parked, ['T-001']);
  assert.equal(existsSync(join(len.runDir, 'tasks', 'T-002', 'done.json')), false);
  const str = started(BASE_PROFILE, tasks);
  assert.deepEqual(parkTask(str.runDir, 'T-001', 'broken').parked, ['T-001', 'T-002']);
});

test('record: land is refused in a strict run and accepted in a lenient one', () => {
  const body = JSON.stringify({ cause: 'code', action: 'land', text: 'keep it', rejected: [] });
  const str = started(BASE_PROFILE, [task('T-001')]);
  assert.throws(() => recordResult(str.runDir, 'decision', { task: 'T-001' }, body), /only for lenient runs/);
  assert.deepEqual(readdirSync(join(str.runDir, 'tasks')).includes('T-001') ? readdirSync(join(str.runDir, 'tasks', 'T-001')).filter((f) => /^decision-/.test(f)) : [], []);
  const len = started(LENIENT_PROFILE, [task('T-001')]);
  recordResult(len.runDir, 'decision', { task: 'T-001' }, body);
  assert.equal(readJ(join(len.runDir, 'tasks', 'T-001', 'decision-1.json')).action, 'land');
  assert.throws(() => recordResult(len.runDir, 'decision', { task: 'T-001' }, JSON.stringify({ cause: 'plan', action: 'land', text: 'x', rejected: [] })), /does not go with cause plan/);
});

// ---- Packets ----

test('worker packet: touches is a guide in lenient wording and a fence in strict wording', () => {
  const tasks = [task('T-001', { checks: [] })];
  const len = readFileSync(buildWorkerPacket(started(LENIENT_PROFILE, tasks).runDir, 'T-001', 1), 'utf8');
  assert.match(len, /`touches` lists where the planner expects the change; other files may be edited when the task needs it/);
  assert.match(len, /Name each file outside `touches` in the report, with one line on why/);
  assert.match(len, /Tests written by another task may not be edited/);
  assert.match(len, /"outside": \[\{"path": path, "why": string\}\]/);
  const strict = readFileSync(buildWorkerPacket(started(BASE_PROFILE, tasks).runDir, 'T-001', 1), 'utf8');
  assert.match(strict, /Write only under the paths in touches\./);
  assert.doesNotMatch(strict, /guide|outside/);
});

test('worker packet: a task after a set-aside one is told which task and why', () => {
  const tasks = [task('T-001', { checks: [] }), task('T-002', { checks: [], after: ['T-001'] })];
  const { runDir } = started(LENIENT_PROFILE, tasks);
  putJson(join(runDir, 'tasks', 'T-001', 'done.json'), { state: 'parked', reason: 'the schema never migrated', head: 'x' });
  const text = readFileSync(buildWorkerPacket(runDir, 'T-002', 1), 'utf8');
  assert.match(text, /## Tasks set aside before this one\n\n- T-001 "Task T-001" was set aside: the schema never migrated\./);
  assert.match(text, /may be missing/);
});

test('decider packet: a lenient run is told the build keeps moving and gets every action; strict keeps its wording', () => {
  const tasks = [task('T-001', { checks: [] })];
  const len = readFileSync(buildDeciderPacket(started(LENIENT_PROFILE, tasks).runDir, { kind: 'stuck', taskId: 'T-001' }), 'utf8');
  assert.match(len, /the build must keep moving/);
  for (const a of ['decide', 'replan', 'fix-first', 'land', 'park', 'halt']) assert.match(len, new RegExp(`- \`${a}\``));
  assert.match(len, /"action": "decide"\|"replan"\|"fix-first"\|"land"\|"park"\|"halt"/);
  const strict = readFileSync(buildDeciderPacket(started(BASE_PROFILE, tasks).runDir, { kind: 'stuck', taskId: 'T-001' }), 'utf8');
  assert.doesNotMatch(strict, /`land`|keep moving/);
});

test('review packet: a lenient reviewer is told a file outside touches is not a finding on its own', () => {
  const { runDir, worktree } = started(LENIENT_PROFILE, [task('T-001', { checks: [] })]);
  put(join(worktree, 'src/other/b.js'), 'b\n');
  fakeAttempt(runDir, 'T-001', 1, { report: true, checks: true });
  assert.match(readFileSync(buildReviewPacket(runDir, 'T-001', 1), 'utf8'), /`touches` is a guide: a file outside it is not a finding on its own/);
});

// ---- 3. A test that passes early ----

test('a red-first check that passes before the build: strict verdict fail, lenient verdict pass with its reason', async () => {
  const { checkTask } = await import('../lib/check.mjs');
  for (const [profile, verdict] of [[BASE_PROFILE, 'fail'], [LENIENT_PROFILE, 'pass']]) {
    const { runDir } = started(profile, [task('T-001', { role: 'check', checks: ['S-1'], touches: ['test/'] })], { scenarios: [scenario('S-1', { red_first: true })] });
    const out = checkTask(runDir, 'T-001', 1);
    assert.equal(out.results[0].reason, 'passes-before-build');
    assert.equal(out.verdict, verdict);
    assert.equal(summarize(out).some((e) => e.reason === 'passes-before-build'), verdict === 'fail');
  }
});

// ---- 6. The end ----

function gateRun(profile, { count = 10, passing = count, outsideTask = false } = {}) {
  const scenarios = Array.from({ length: count }, (_, i) => scenario(`S-${i + 1}`));
  const repo = tmpRepo({ 'src/keep.txt': 'keep\n' }, profile);
  const design = LOCKED.design.replace('Serves: S-1, S-2', `Serves: ${scenarios.map((s) => s.id).join(', ')}`);
  const r = startedRun(repo, { scenarios, design, tasks: tasksFile([task('T-001', { touches: ['src/'], checks: [] })]) });
  const sha = head(r.worktree);
  fakeAttempt(r.runDir, 'T-001', 1, { report: true, checks: true, review: 'approve' });
  approvedDone(r.runDir, 'T-001', { commit: sha, ...(outsideTask ? { outside: ['src/x.js'] } : {}) });
  scenarios.forEach((s, i) => putJson(join(r.runDir, 'evidence', `${s.id}.json`), { scenario: s.id, result: i < passing ? 'pass' : 'fail', commit: sha, dirty: false, final: true, time: 'now', exit: 0, log: null }));
  putJson(join(r.runDir, 'final', 'round-1.json'), { round: 1, commit: sha, results: [], standing: [], verdict: passing === count ? 'pass' : 'fail' });
  return { ...r, sha, scenarios };
}

test('score: 9 of 10 meets a 0.9 mark and 8 of 10 does not, and the sentence is in outstanding.md and the body', () => {
  const nine = gateRun(LENIENT_PROFILE, { passing: 9 });
  assert.deepEqual(computeGate(nine.runDir).score, { passed: 9, total: 10, pass_mark: 0.9, met: true });
  writeGate(nine.runDir);
  assert.match(readFileSync(join(nine.runDir, 'outstanding.md'), 'utf8'), /\n9 of 10 scenarios pass \(90%\), at the 90% pass mark\.\n/);
  assert.match(readFileSync(join(nine.runDir, 'pr-body.md'), 'utf8'), /^9 of 10 scenarios pass \(90%\), at the 90% pass mark\.\n/);
  const eight = gateRun(LENIENT_PROFILE, { passing: 8 });
  assert.deepEqual(computeGate(eight.runDir).score, { passed: 8, total: 10, pass_mark: 0.9, met: false });
  writeGate(eight.runDir);
  assert.match(readFileSync(join(eight.runDir, 'outstanding.md'), 'utf8'), /8 of 10 scenarios pass \(80%\), below the 90% pass mark: this needs a person before review\./);
  assert.match(readFileSync(join(eight.runDir, 'pr-body.md'), 'utf8'), /^8 of 10 scenarios pass \(80%\), below the 90% pass mark: this needs a person before review\./);
});

test('score: the sentence says above, at or below; no scenarios is met; the mark is the profile\'s', () => {
  assert.equal(scoreSentence({ passed: 151, total: 159, pass_mark: 0.9, met: true }), '151 of 159 scenarios pass (95%), above the 90% pass mark.');
  assert.equal(scoreSentence({ passed: 7, total: 10, pass_mark: 0.9, met: false }), '7 of 10 scenarios pass (70%), below the 90% pass mark: this needs a person before review.');
  assert.equal(scoreSentence({ passed: 0, total: 0, pass_mark: 0.9, met: true }), 'The spec has no scenarios to score.');
  const g = gateRun({ ...LENIENT_PROFILE, verify: { pass_mark: 0.5 } }, { passing: 5 });
  assert.equal(computeGate(g.runDir).score.met, true);
  const strict = gateRun(BASE_PROFILE, { passing: 10 });
  assert.equal(computeGate(strict.runDir).score.met, true);
  // A strict run's files are as they were: no score line.
  writeGate(strict.runDir);
  assert.doesNotMatch(readFileSync(join(strict.runDir, 'outstanding.md'), 'utf8'), /scenarios pass/);
});

test('a lenient run with a ruling, a landed task, findings, outside files and an early test is verified with those as notes', () => {
  const g = gateRun(LENIENT_PROFILE, { count: 2, outsideTask: true });
  appendDecisionFile(g.runDir, 'D-1 T-001', 'The greeting says hello.');
  const done = join(g.runDir, 'tasks', 'T-001', 'done.json');
  putJson(done, { ...readJ(done), landed: { reason: 'close enough', failing: [] }, findings: [{ cites: 'R-1', change: 'Rename it.' }] });
  const checks = join(g.runDir, 'tasks', 'T-001', 'checks-1.json');
  putJson(checks, { ...readJ(checks), results: [{ id: 'S-1', result: 'pass', reason: 'passes-before-build' }] });
  const out = computeGate(g.runDir);
  assert.equal(out.state, 'verified');
  assert.deepEqual(out.notes.map((n) => n.kind), ['decision', 'landed', 'findings', 'outside', 'early']);
  writeGate(g.runDir);
  const body = readFileSync(join(g.runDir, 'pr-body.md'), 'utf8');
  const section = body.slice(body.indexOf('## Notes from the run'));
  assert.ok(section.indexOf('### Rulings') < section.indexOf('### Tasks kept') && section.indexOf('### Tasks kept') < section.indexOf('### Review findings') && section.indexOf('### Review findings') < section.indexOf('### Files changed') && section.indexOf('### Files changed') < section.indexOf('### Tests that passed'));
  assert.match(section, /- D-1 T-001: The greeting says hello\./);
  assert.match(section, /- T-001 Task T-001: close enough/);
  assert.match(section, /- T-001 Task T-001: Rename it\. \(R-1\)/);
  assert.match(section, /- T-001 Task T-001: src\/x\.js/);
  assert.match(section, /- S-1 passed before its build existed/);
  // A strict run with the same ruling is not verified.
  const s = gateRun(BASE_PROFILE, { count: 2 });
  appendDecisionFile(s.runDir, 'D-1 T-001', 'The greeting says hello.');
  assert.equal(computeGate(s.runDir).state, 'needs-human');
  assert.deepEqual(computeGate(s.runDir).notes, []);
});

function appendDecisionFile(runDir, subject, text) {
  const path = join(runDir, 'decisions.md');
  writeFileSync(path, `${existsSync(path) ? readFileSync(path, 'utf8') : ''}## ${subject}\n\n${text}\n`);
}

test('a landed task whose failing checks are not scenarios stays outstanding; a parked task still blocks verified', () => {
  const g = gateRun(LENIENT_PROFILE, { count: 1 });
  const done = join(g.runDir, 'tasks', 'T-001', 'done.json');
  putJson(done, { ...readJ(done), landed: { reason: 'close enough', failing: ['C-4'] } });
  const out = computeGate(g.runDir);
  assert.equal(out.state, 'needs-human');
  assert.ok(out.outstanding.some((o) => o.kind === 'landed' && o.id === 'T-001' && /C-4/.test(o.text)));
});

// ---- 7. A check command that cannot start ----

function specRun(profile, refs, standingRef = null) {
  const repo = tmpRepo({}, { ...profile, standing: standingRef ? [{ id: 'suite', checker: 'cmd', ref: standingRef, paths: ['src/'] }] : [] });
  const runDir = seedRun(repo, { spec: LOCKED.spec, design: LOCKED.design, scenarios: refs.map((ref, i) => scenario(`S-${i + 1}`, { check: { checker: 'cmd', ref } })) });
  return { runDir, profile: loadProfile(repo) };
}
const syntaxFindings = ({ runDir, profile }) => validateSpec(runDir, profile).filter((f) => f.code === 'check-command-syntax');

test('check-command-syntax: an unquoted (a|b) is found, a quoted one is not, and the shell message is shown', () => {
  const bad = syntaxFindings(specRun(LENIENT_PROFILE, ['grep -q (a|b) out.txt', "grep -q '(a|b)' out.txt"]));
  assert.equal(bad.length, 1);
  assert.equal(bad[0].id, 'S-1');
  assert.match(bad[0].message, /^scenario S-1: the check command does not parse/);
  assert.match(bad[0].message, /syntax error|unexpected/i);
});

test('check-command-syntax: a standing check is parsed too, and a strict profile is checked as well', () => {
  const found = syntaxFindings(specRun(LENIENT_PROFILE, ['true'], 'npm test --grep (x|y)'));
  assert.deepEqual(found.map((f) => f.id), ['suite']);
  assert.match(found[0].message, /^standing check suite:/);
  assert.equal(syntaxFindings(specRun(BASE_PROFILE, ['grep -q (a|b) out.txt'])).length, 1);
});

test('check-command-syntax: the command is parsed and never run', () => {
  const marker = join(tmpRepo({}, BASE_PROFILE), 'ran.txt');
  const sentinel = `touch ${marker}`;
  const r = specRun(LENIENT_PROFILE, [`${sentinel}; echo ok`, `${sentinel} (broken`]);
  const found = syntaxFindings(r);
  assert.deepEqual(found.map((f) => f.id), ['S-2']);
  assert.equal(existsSync(marker), false);
});

test('check-command-syntax: lock refuses a spec with such a command', () => {
  const { runDir } = specRun(LENIENT_PROFILE, ['grep -q (a|b) out.txt']);
  const r = factory(['lock', '--run', runDir]);
  assert.equal(r.code, 1);
  assert.ok(r.json.findings.some((f) => f.code === 'check-command-syntax'));
});

// ---- 8. The hand-back ----

function finishedRun(profile, { count = 14, passing = 0 } = {}) {
  const g = gateRun(profile, { count, passing });
  writeGate(g.runDir);
  return g;
}

test('summary: a verified run is told in words, with the score and no question', () => {
  const g = finishedRun(LENIENT_PROFILE, { count: 3, passing: 3 });
  const a = nextAction(g.runDir, { log: false });
  assert.equal(a.action, 'open_pr');
  assert.deepEqual(a.summary, [
    'The run finished and is verified: every scenario passes and nothing is outstanding.',
    '3 of 3 scenarios pass (100%), above the 90% pass mark.',
    'There are no notes from the run.',
  ]);
  assert.equal(a.ask, null);
  assert.deepEqual(statusInfo(g.runDir).summary, a.summary);
  assert.equal(statusInfo(g.runDir).ask, null);
});

test('summary: a needs-human run with 14 outstanding items shows 12, then "and 2 more", then asks one question', () => {
  const g = finishedRun(LENIENT_PROFILE);
  const a = nextAction(g.runDir, { log: false });
  assert.equal(a.draft, true);
  assert.equal(a.summary.length, 3 + 12 + 1);
  assert.match(a.summary[0], /needs a person/);
  assert.equal(a.summary[1], '0 of 14 scenarios pass (0%), below the 90% pass mark: this needs a person before review.');
  assert.equal(a.summary[2], 'There are no notes from the run.');
  assert.equal(a.summary[3], 'S-1 "Scenario S-1" - result is fail');
  assert.equal(a.summary.at(-1), 'and 2 more');
  assert.match(a.ask, /^Shall I fix the 14 outstanding items in a new run before you review the draft pull request\? I recommend yes: /);
  assert.equal(a.ask.split('?').length, 2);
  assert.deepEqual(statusInfo(g.runDir).summary, a.summary);
  assert.equal(statusInfo(g.runDir).ask, a.ask);
});

test('summary: a halted run says it was stopped and asks about resuming; a blocked run says so', () => {
  const g = gateRun(LENIENT_PROFILE, { count: 2, passing: 2 });
  saveRun(g.runDir, { ...loadRun(g.runDir), halt: { reason: 'environment', detail: 'the database is down' } });
  const before = statusInfo(g.runDir);
  assert.match(before.summary[0], /needs a person: it was stopped early \(environment: the database is down\)/);
  assert.match(before.ask, /^Shall I resume the run once the cause is fixed\?/);
  writeGate(g.runDir);
  const a = nextAction(g.runDir, { log: false });
  assert.match(a.summary[0], /stopped early/);
  assert.ok(a.summary.some((l) => /^environment - the run was stopped|environment/.test(l)));
  assert.match(a.ask, /resume/);
  const blocked = gateRun(LENIENT_PROFILE, { count: 1, passing: 1 });
  rmSync(join(blocked.runDir, 'tasks', 'T-001', 'done.json'));
  saveRun(blocked.runDir, { ...loadRun(blocked.runDir), halt: { reason: 'blocked', detail: 'T-001' } });
  writeGate(blocked.runDir);
  const done = nextAction(blocked.runDir, { log: false });
  assert.equal(done.action, 'done');
  assert.match(done.summary[0], /^The run is blocked/);
});

test('summary: a strict run has none, and status prints the score and the note counts only for a lenient run', () => {
  const s = finishedRun(BASE_PROFILE, { count: 2, passing: 2 });
  const a = nextAction(s.runDir, { log: false });
  assert.equal(a.summary, undefined);
  assert.equal(statusInfo(s.runDir).summary, undefined);
  assert.doesNotMatch(statusText(s.runDir), /score:/);
  const g = gateRun(LENIENT_PROFILE, { count: 10, passing: 9, outsideTask: true });
  const text = statusText(g.runDir);
  assert.match(text, /^score: 9 of 10 scenarios pass \(90%\), at the 90% pass mark\.$/m);
  assert.match(text, /^notes: 1 file outside the plan$/m);
  assert.deepEqual(statusInfo(g.runDir).notes, [{ kind: 'outside', count: 1 }]);
});

test('buildSummary is the one source: next and status return the same lines', () => {
  const g = finishedRun(LENIENT_PROFILE, { count: 2, passing: 1 });
  const direct = buildSummary(g.runDir);
  const a = nextAction(g.runDir, { log: false });
  assert.deepEqual({ summary: a.summary, ask: a.ask }, direct);
  assert.equal(buildSummary(seedRun(tmpRepo({}, BASE_PROFILE), LOCKED)), null);
});

// ---- A kept task keeps its review's findings ----

test('next: a kept task commits with its findings when a review of the same tree asked for changes, and with --land otherwise', () => {
  const findings = [{ cites: 'R-1', change: 'Rename it.', repeats: false }];
  const build = (review) => {
    const r = started(withLimits(LENIENT_PROFILE, { replans: 0 }), [task('T-001', { checks: [] })]);
    put(join(r.worktree, 'src/t-001/a.js'), 'a\n');
    fakeAttempt(r.runDir, 'T-001', 1, { report: true, checks: true, ...(review ? { review } : {}) });
    fakeDecision(r.runDir, 'T-001', { cause: 'plan', action: 'replan', text: 'needs b' });
    putJson(join(r.runDir, 'tasks', 'T-001', 'amend-1.json'), { changed: false });
    return r;
  };
  const kept = build({ verdict: 'request-changes', findings });
  const a = next(kept.runDir);
  assert.match(a.command, /^factory commit T-001 --with-findings --reason 'the planner made no path correction/);
  const r = factory(['commit', 'T-001', '--with-findings', '--reason', 'kept for later tasks', '--run', kept.runDir]);
  assert.equal(r.code, 0, r.stderr);
  const done = readJ(join(kept.runDir, 'tasks', 'T-001', 'done.json'));
  assert.deepEqual(done.findings, findings);
  assert.deepEqual(done.kept, { reason: 'kept for later tasks' });
  // No review, an approving review, or a review of another tree: --land as before.
  for (const review of [null, 'approve']) assert.match(next(build(review).runDir).command, /^factory commit T-001 --land --reason /);
  const other = build({ verdict: 'request-changes', findings });
  const rv = join(other.runDir, 'tasks', 'T-001', 'review-1.json');
  putJson(rv, { ...readJ(rv), tree: 'a'.repeat(40) });
  assert.match(next(other.runDir).command, /^factory commit T-001 --land --reason /);
  // Without --reason, no kept field.
  const plain = build({ verdict: 'request-changes', findings });
  factory(['commit', 'T-001', '--with-findings', '--run', plain.runDir]);
  assert.equal(readJ(join(plain.runDir, 'tasks', 'T-001', 'done.json')).kept, undefined);
});

test('gate: a failed audit names the protected-tests rule in plain words, and a strict audit line is unchanged', () => {
  const g = gateRun(LENIENT_PROFILE, { count: 1 });
  const checks = join(g.runDir, 'tasks', 'T-001', 'checks-1.json');
  putJson(checks, { ...readJ(checks), audit: { ok: false, outside: ['test/a.js'], outside_ok: true, owned_tests: ['test/a.js'], protected: [], lock_ok: true, head_moved: false, hidden: [], tampered: [] } });
  const line = computeGate(g.runDir).outstanding.find((o) => o.kind === 'audit');
  assert.match(line.text, /^the audit failed on checks-1\.json: owned_tests: .*tests that an approved check task owns.*: test\/a\.js$/);
  const s = gateRun(BASE_PROFILE, { count: 1 });
  const sc = join(s.runDir, 'tasks', 'T-001', 'checks-1.json');
  putJson(sc, { ...readJ(sc), audit: { ok: false, outside: ['x'], protected: [], lock_ok: true, head_moved: false, hidden: [], tampered: [] } });
  assert.equal(computeGate(s.runDir).outstanding.find((o) => o.kind === 'audit').text, 'the audit failed on checks-1.json');
});

test('review packet: the reviewer is told to judge each outside file and to report weakened tests', () => {
  const { runDir, worktree } = started(LENIENT_PROFILE, [task('T-001', { checks: [] })]);
  put(join(worktree, 'src/other/b.js'), 'b\n');
  fakeAttempt(runDir, 'T-001', 1, { report: true, checks: true });
  assert.match(readFileSync(buildReviewPacket(runDir, 'T-001', 1), 'utf8'), /For each file listed, judge whether the task needed it, and report as a finding any existing test that was deleted, skipped or made weaker\./);
});

test('worker packet: a reconcile task is told it may move tests under touches', () => {
  const tasks = [task('T-001', { checks: [], role: 'reconcile' })];
  const text = readFileSync(buildWorkerPacket(started(LENIENT_PROFILE, tasks).runDir, 'T-001', 1), 'utf8');
  assert.doesNotMatch(text, /Tests written by another task may not be edited/);
  assert.match(text, /Tests under `touches` may be moved or regrouped, with every test and assertion kept\. A change to another task's tests outside `touches` fails the attempt\./);
});
