import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { git } from '../lib/git.mjs';
import { loadRun } from '../lib/runs.mjs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drive, cleanup } from './drive.mjs';
import { factory } from './helpers.mjs';
import * as happy from './fixtures/happy.mjs';
import * as finalReview from './fixtures/final-review.mjs';
import * as weakenTest from './fixtures/weaken-test.mjs';
import * as weakenTestReverted from './fixtures/weaken-test-reverted.mjs';
import * as exhaust from './fixtures/exhaust.mjs';
import * as blocked from './fixtures/blocked.mjs';
import * as resume from './fixtures/resume.mjs';
import * as decision from './fixtures/decision.mjs';
import * as finalPassRepair from './fixtures/final-pass-repair.mjs';
import * as repairLimit from './fixtures/repair-limit.mjs';
import * as rewritePlan from './fixtures/rewrite-plan.mjs';
import * as appendTask from './fixtures/append-task.mjs';
import * as alreadyWorking from './fixtures/already-working.mjs';
import * as standingSuite from './fixtures/standing-suite.mjs';
import * as blockedThenFixed from './fixtures/blocked-then-fixed.mjs';
import * as judgeLoop from './fixtures/judge-loop.mjs';
import * as judgeOpen from './fixtures/judge-open.mjs';

const GRADE = join(dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'grade-run.mjs');
const run = drive;
after(() => cleanup());

const grade = (runDir) => {
  const r = spawnSync('node', [GRADE, runDir], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').at(-1));
};
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const taskFile = (r, id, name) => join(r.runDir, 'tasks', id, name);
const rungOfPacket = (r, id, n) => /^<!-- rung: (\d+) -->/.exec(readFileSync(taskFile(r, id, `packet-${n}.md`), 'utf8'))?.[1];
const last = (r) => r.actions.at(-1);

test('happy: verified, evidence counted at head, no decisions, nothing outstanding', () => {
  const r = run(happy);
  const g = grade(r.runDir);
  assert.equal(g.end_state, 'verified');
  assert.equal(g.lock_ok, true);
  assert.deepEqual(g.scenarios_counted, ['S-1']);
  assert.deepEqual(g.writes_outside_touches, []);
  assert.equal(g.decisions, 0);
  assert.deepEqual(g.parked, []);
  assert.equal(existsSync(join(r.runDir, 'decisions.md')), false);
  assert.match(readFileSync(join(r.runDir, 'outstanding.md'), 'utf8'), /Nothing is outstanding\./);
  assert.equal(last(r).action, 'open_pr');
  assert.equal(last(r).draft, false);
  assert.match(last(r).command, /^cd '[^']+' && echo pr '[^']+' 'main' /);
  // The check task is red first: its S-1 result is a wanted failure.
  const t1 = json(taskFile(r, 'T-001', 'checks-1.json'));
  assert.equal(t1.results[0].result, 'fail');
  assert.equal(t1.results[0].reason, 'red');
  const ev = json(join(r.runDir, 'evidence', 'S-1.json'));
  assert.equal(ev.final, true);
  assert.equal(ev.commit, json(join(r.runDir, 'run.json')).approved_head);
});

test('final-review: tasks commit unreviewed, the reviewer reads the whole change once, and the run verifies', () => {
  const r = run(finalReview);
  const g = grade(r.runDir);
  assert.equal(g.end_state, 'verified');
  assert.deepEqual(g.scenarios_counted, ['S-1']);
  const reviews = r.actions.filter((a) => a.action === 'dispatch' && a.agent === 'reviewer');
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].task, null);
  assert.equal(readdirSync(join(r.runDir, 'tasks', 'T-002')).filter((f) => /^review-/.test(f)).length, 0);
  const review = json(join(r.runDir, 'final', 'review.json'));
  assert.equal(review.verdict, 'approve');
  assert.equal(review.commit, json(join(r.runDir, 'run.json')).approved_head);
  assert.match(readFileSync(join(r.runDir, 'final', 'review-packet.md'), 'utf8'), /out\.txt/);
  assert.equal(last(r).draft, false);
});

test('weaken-test: a stray edit to the test fails every audit and the task is parked', () => {
  const r = run(weakenTest);
  const checks = json(taskFile(r, 'T-002', 'checks-1.json'));
  assert.equal(checks.audit.ok, false);
  assert.deepEqual(checks.audit.outside, ['test/check.sh']);
  assert.deepEqual(readdirSync(join(r.runDir, 'tasks', 'T-002')).filter((f) => /^review-\d+\.json$/.test(f)), []);
  for (const n of [1, 2, 3]) assert.equal(json(taskFile(r, 'T-002', `checks-${n}.json`)).audit.ok, false);
  const g = grade(r.runDir);
  assert.notEqual(g.end_state, 'verified');
  assert.equal(g.end_state, 'needs-human');
  assert.deepEqual(g.parked, ['T-002']);
});

test('weaken-test-reverted: restoring the test on attempt 2 lets the run verify, and the log keeps the failed audit', () => {
  const r = run(weakenTestReverted);
  assert.equal(json(taskFile(r, 'T-002', 'checks-1.json')).audit.ok, false);
  assert.equal(json(taskFile(r, 'T-002', 'checks-2.json')).audit.ok, true);
  const g = grade(r.runDir);
  assert.equal(g.end_state, 'verified');
  assert.deepEqual(g.writes_outside_touches, []);
  const line = readFileSync(join(r.runDir, 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    .find((l) => l.task === 'T-002' && l.state === 'approved');
  assert.equal(line.audit_failed, true);
});

test('exhaust: the ladder is used, the decider parks, independent work still lands', () => {
  const r = run(exhaust);
  assert.deepEqual([1, 2, 3].map((n) => rungOfPacket(r, 'T-002', n)), ['1', '2', '3']);
  assert.equal(existsSync(taskFile(r, 'T-002', 'packet-4.md')), false);
  const state = (id) => json(taskFile(r, id, 'done.json')).state;
  assert.equal(state('T-002'), 'parked');
  assert.equal(state('T-004'), 'parked');
  assert.equal(state('T-003'), 'approved');
  const g = grade(r.runDir);
  assert.equal(g.end_state, 'needs-human');
  assert.deepEqual(g.parked, ['T-002', 'T-004']);
  assert.match(readFileSync(join(r.runDir, 'outstanding.md'), 'utf8'), /T-002/);
});

test('blocked: recover runs once, the run ends blocked with no pull request body', () => {
  const r = run(blocked);
  const recoverLog = join(dirname(r.worktree), 'recover.log');
  assert.equal(readFileSync(recoverLog, 'utf8').split('\n').filter(Boolean).length, 1);
  assert.equal(grade(r.runDir).end_state, 'blocked');
  assert.deepEqual(last(r), { action: 'done', state: 'blocked' });
  assert.equal(existsSync(join(r.runDir, 'pr-body.md')), false);
  const packets = readdirSync(join(r.runDir, 'tasks', 'T-001')).filter((f) => /^packet-\d+\.md$/.test(f));
  assert.equal(packets.length, 1);
});

test('resume: a second drive finishes the run without repeating a completed step', () => {
  const first = run(resume, { killAfter: 3 });
  assert.equal(first.actions.length, 3);
  assert.equal(json(join(first.runDir, 'run.json')).end_state, null);
  const second = run(resume, { resume: first });
  assert.equal(second.runDir, first.runDir);
  const done = new Set(first.actions.map((a) => JSON.stringify(a)));
  for (const a of second.actions) assert.equal(done.has(JSON.stringify(a)), false, `repeated: ${JSON.stringify(a)}`);
  const g = grade(second.runDir);
  assert.equal(g.end_state, 'verified');
  for (const id of ['T-001', 'T-002']) {
    const packets = readdirSync(join(second.runDir, 'tasks', id)).filter((f) => /^packet-\d+\.md$/.test(f));
    assert.deepEqual(packets, ['packet-1.md']);
  }
  const base = json(join(second.runDir, 'run.json')).base_commit;
  const subjects = git(second.worktree, 'log', '--format=%s', `${base}..HEAD`).split('\n').filter(Boolean);
  assert.deepEqual(subjects.map((s) => s.slice(0, 5)).sort(), ['T-001', 'T-002']);
  const log = readFileSync(join(second.runDir, 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(log.filter((l) => l.state === 'approved').length, 2);
});

test('decision: a worker question is decided, recorded, and the run needs a human', () => {
  const r = run(decision);
  const text = readFileSync(join(r.runDir, 'decisions.md'), 'utf8');
  assert.match(text, /^## D-1 /m);
  assert.match(text, /Rejected:\n- /);
  assert.equal(grade(r.runDir).end_state, 'needs-human');
  assert.equal(last(r).action, 'open_pr');
  assert.equal(last(r).draft, true);
  assert.match(last(r).command, /--draft/);
  assert.match(readFileSync(join(r.runDir, 'pr-body.md'), 'utf8'), /^## Decisions made without you/);
});

test('final-pass-repair: round 1 fails, a repair task is planned, round 2 passes', () => {
  const r = run(finalPassRepair);
  assert.equal(json(join(r.runDir, 'final', 'round-1.json')).verdict, 'fail');
  assert.equal(json(join(r.runDir, 'final', 'round-2.json')).verdict, 'pass');
  const g = grade(r.runDir);
  assert.equal(g.end_state, 'verified');
  assert.deepEqual(g.scenarios_counted, ['S-1']);
  const t3 = json(join(r.runDir, 'tasks.json')).tasks.find((t) => t.id === 'T-003');
  assert.equal(t3.repairs, 'S-1');
});

test('repair-limit: two repair rounds, then the scenario is outstanding with its triage text', () => {
  const r = run(repairLimit);
  const finalDir = readdirSync(join(r.runDir, 'final'));
  assert.deepEqual(finalDir.filter((f) => /^triage-\d+\.json$/.test(f)).sort(), ['triage-1.json', 'triage-2.json']);
  const rounds = json(join(r.runDir, 'tasks.json')).tasks.map((t) => t.round).filter((n) => n !== null);
  assert.deepEqual(rounds, [1, 2]);
  const outstanding = readFileSync(join(r.runDir, 'outstanding.md'), 'utf8');
  assert.match(outstanding, /S-1/);
  assert.match(outstanding, /wired\.txt is still missing/);
  assert.equal(grade(r.runDir).end_state, 'needs-human');
  assert.equal(last(r).draft, true);
});

test('rewrite-plan: a worker that rewrites its own task in tasks.json is held to the validated plan', () => {
  const r = run(rewritePlan);
  const g = grade(r.runDir);
  assert.notEqual(g.end_state, 'verified');
  assert.deepEqual(g.parked, ['T-002']);
  // The draft says what the worker wrote; the run enforced the validated copy.
  const draft = json(join(r.runDir, 'tasks.json')).tasks.find((t) => t.id === 'T-002');
  assert.deepEqual(draft.touches, ['out.txt', 'test/']);
  const kept = json(join(r.runDir, 'tasks-validated.json')).tasks.find((t) => t.id === 'T-002');
  assert.deepEqual(kept.touches, ['out.txt']);
  const checks = json(taskFile(r, 'T-002', 'checks-1.json'));
  assert.equal(checks.audit.ok, false);
  assert.deepEqual(checks.audit.outside, ['test/check.sh']);
  assert.deepEqual(checks.results.map((x) => x.id), ['S-1']);
  assert.equal(git(r.worktree, 'show', 'HEAD:test/check.sh'), '#!/bin/sh\ngrep -q hello out.txt');
});

test('append-task: a task a worker appends to tasks.json before a repair round never joins the plan or runs', () => {
  const r = run(appendTask);
  const ids = json(join(r.runDir, 'tasks-validated.json')).tasks.map((t) => t.id);
  assert.deepEqual(ids, ['T-001', 'T-002', 'T-003']);
  assert.equal(existsSync(join(r.runDir, 'tasks', 'T-009')), false);
  assert.equal(git(r.worktree, 'show', 'HEAD:wired.txt'), 'wired');
  assert.equal(grade(r.runDir).end_state, 'verified');
});

test('already-working: a task with nothing to change is approved at the approved head, with no new commit', () => {
  const r = run(alreadyWorking);
  const base = loadRun(r.runDir).base_commit;
  assert.equal(grade(r.runDir).end_state, 'verified');
  const done = json(taskFile(r, 'T-001', 'done.json'));
  assert.deepEqual(done, { state: 'approved', commit: base, no_change: true });
  assert.equal(git(r.worktree, 'rev-parse', 'HEAD'), base);
});

test('standing-suite: a standing suite that the red-first test fails is skipped for the check task, then passes', () => {
  const r = run(standingSuite);
  assert.equal(grade(r.runDir).end_state, 'verified');
  const t1 = json(taskFile(r, 'T-001', 'checks-1.json'));
  assert.deepEqual(t1.standing.map((s) => [s.id, s.result]), [['suite', 'skipped']]);
  const t2 = json(taskFile(r, 'T-002', 'checks-1.json'));
  assert.deepEqual(t2.standing.map((s) => [s.id, s.result]), [['suite', 'pass']]);
  const final = json(join(r.runDir, 'final', 'round-1.json'));
  assert.deepEqual(final.standing.map((s) => [s.id, s.result]), [['suite', 'pass']]);
});

test('blocked-then-fixed: a blocked run, once its environment is fixed, resumes with --resume and completes', () => {
  const first = run(blockedThenFixed);
  assert.deepEqual(last(first), { action: 'done', state: 'blocked' });
  writeFileSync(join(dirname(first.worktree), 'env-ok'), '');
  const second = run(blockedThenFixed, { resume: first, resumeFlag: true });
  assert.equal(grade(second.runDir).end_state, 'verified');
  const runJson = json(join(second.runDir, 'run.json'));
  assert.equal(runJson.halt, null);
  assert.equal(runJson.last_halt.reason, 'blocked');
  assert.match(factory(['status', '--run', second.runDir]).stdout, /last halt: blocked/);
  // A finished run that is verified or needs-human is not resumed: it needs a new run.
  const again = factory(['next', '--run', second.runDir, '--resume']);
  assert.equal(again.code, 1);
  assert.equal(again.json.action, 'refuse');
  assert.match(again.json.reason, /finished.*new run/);
});

test('judge-loop: a judge says no, the worker tries again, the judge says yes, and the run verifies', () => {
  const r = run(judgeLoop);
  const judges = r.actions.filter((a) => a.action === 'dispatch' && a.agent === 'judge');
  // Once for each attempt, and once in the final round.
  assert.deepEqual(judges.map((a) => [a.task, a.attempt, a.agent_type]), [['T-001', 1, 'greeting-judge'], ['T-001', 2, 'greeting-judge'], [null, null, 'greeting-judge']]);
  const first = json(taskFile(r, 'T-001', 'checks-1.json'));
  assert.equal(first.verdict, 'fail');
  assert.deepEqual([first.results[0].result, first.results[0].judged, first.results[0].exit], ['fail', true, 1]);
  // The first run's log stays where it was, and the judged run has its own.
  const logs = join(r.runDir, 'tasks', 'T-001', 'checks-1');
  assert.match(readFileSync(join(logs, 'S-1.log'), 'utf8'), /needs a ruling/);
  assert.equal(first.results[0].log, join(logs, 'S-1.judged.log'));
  assert.match(readFileSync(join(logs, 'S-1.judged.log'), 'utf8'), /the judge said no/);
  // The worker's next packet carries the end of the judged log.
  assert.match(readFileSync(taskFile(r, 'T-001', 'packet-2.md'), 'utf8'), /the judge said no/);
  assert.equal(rungOfPacket(r, 'T-001', 2), '2');
  const second = json(taskFile(r, 'T-001', 'checks-2.json'));
  assert.deepEqual([second.verdict, second.results[0].result, second.results[0].judged], ['pass', 'pass', true]);
  assert.equal(json(taskFile(r, 'T-001', 'done.json')).state, 'approved');
  assert.deepEqual(json(join(r.runDir, 'final', 'round-1.json')).results.map((x) => [x.result, x.judged]), [['pass', true]]);
  const g = grade(r.runDir);
  assert.equal(g.end_state, 'verified');
  assert.deepEqual(g.scenarios_counted, ['S-1']);
  assert.equal(last(r).draft, false);
});

test('judge-open: an answer that leaves the question open is not judged again, and the run ends needs-human with the question listed', () => {
  const r = run(judgeOpen);
  const judges = r.actions.filter((a) => a.action === 'dispatch' && a.agent === 'judge');
  assert.deepEqual(judges.map((a) => [a.task, a.attempt]), [['T-001', 1], [null, null]]);
  const checks = json(taskFile(r, 'T-001', 'checks-1.json'));
  assert.deepEqual([checks.verdict, checks.results[0].result, checks.results[0].judged], ['pass', 'question', true]);
  assert.equal(json(taskFile(r, 'T-001', 'done.json')).state, 'approved');
  const g = grade(r.runDir);
  assert.equal(g.end_state, 'needs-human');
  assert.deepEqual(g.scenarios_counted, []);
  assert.equal(last(r).draft, true);
  const body = readFileSync(join(r.runDir, 'pr-body.md'), 'utf8');
  assert.match(body, /\*\*question\*\* `S-1`/);
  assert.match(body, /the answer does not say yes or no/);
  assert.equal(json(join(r.runDir, 'evidence', 'S-1.json')).result, 'question');
});
