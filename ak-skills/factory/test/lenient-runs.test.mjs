import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { drive, cleanup } from './drive.mjs';
import * as outside from './fixtures/lenient-outside.mjs';
import * as early from './fixtures/lenient-early.mjs';
import * as findings from './fixtures/lenient-findings.mjs';
import * as park from './fixtures/lenient-park.mjs';
import * as land from './fixtures/lenient-land.mjs';
import * as ownedTests from './fixtures/lenient-owned-tests.mjs';
import * as replay from './fixtures/lenient-audit-replay.mjs';
import * as decision from './fixtures/decision.mjs';
import { lenientProfile } from './fixtures/common.mjs';
import { git } from '../lib/git.mjs';

// Whole runs through the CLI with scripted agents, in lenient and strict mode.

after(() => cleanup());

const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const taskFile = (r, id, name) => join(r.runDir, 'tasks', id, name);
const run = (fixture, profile) => drive(profile ? { ...fixture, profile } : fixture);
const last = (r) => r.actions.at(-1);
const endState = (r) => json(join(r.runDir, 'run.json')).end_state;
const stateOf = (r, id) => json(taskFile(r, id, 'done.json')).state;
const text = (r, name) => readFileSync(join(r.runDir, name), 'utf8');

test('outside: strict fails the audit on a file outside touches, lenient commits it and records it', () => {
  const strict = run(outside, outside.strict);
  const a = json(taskFile(strict, 'T-002', 'checks-1.json')).audit;
  assert.equal(a.ok, false);
  assert.deepEqual(a.outside, ['lib/helper.txt']);
  assert.equal(a.outside_ok, undefined);
  assert.equal(stateOf(strict, 'T-002'), 'parked');

  const lenient = run(outside);
  const audit = json(taskFile(lenient, 'T-002', 'checks-1.json')).audit;
  assert.equal(audit.ok, true);
  assert.equal(audit.outside_ok, true);
  assert.deepEqual(audit.outside, ['lib/helper.txt']);
  const done = json(taskFile(lenient, 'T-002', 'done.json'));
  assert.equal(done.state, 'approved');
  assert.deepEqual(done.outside, ['lib/helper.txt']);
  assert.match(git(lenient.worktree, 'show', '--name-only', '--format=', done.commit), /lib\/helper\.txt/);
  assert.equal(endState(lenient), 'verified');
  const body = text(lenient, 'pr-body.md');
  assert.match(body, /^1 of 1 scenarios pass \(100%\), above the 90% pass mark\./);
  assert.match(body, /## Notes from the run[\s\S]*### Files changed outside the plan\n\n- T-002 Write the greeting: lib\/helper\.txt/);
  assert.equal(last(lenient).draft, false);
});

test('early: a red-first test that passes before the build fails strict and is a note in lenient', () => {
  const strict = run(early, early.strict);
  const sc = json(taskFile(strict, 'T-001', 'checks-1.json'));
  assert.equal(sc.verdict, 'fail');
  assert.equal(sc.results[0].reason, 'passes-before-build');

  const lenient = run(early);
  const lc = json(taskFile(lenient, 'T-001', 'checks-1.json'));
  assert.equal(lc.verdict, 'pass');
  assert.equal(lc.results[0].reason, 'passes-before-build');
  assert.equal(stateOf(lenient, 'T-001'), 'approved');
  assert.equal(endState(lenient), 'verified');
  assert.match(text(lenient, 'pr-body.md'), /### Tests that passed before the build\n\n- S-1 passed before its build existed/);
});

test('findings: strict sends a change request at every rung to the decider, lenient keeps the work with the findings', () => {
  const strict = run(findings, findings.strict);
  assert.equal(strict.actions.filter((a) => a.action === 'dispatch' && a.agent === 'decider' && a.task === 'T-002').length, 1);
  assert.equal(stateOf(strict, 'T-002'), 'parked');

  const lenient = run(findings);
  assert.equal(lenient.actions.filter((a) => a.action === 'dispatch' && a.agent === 'decider' && a.task === 'T-002').length, 0);
  assert.equal(readdirSync(join(lenient.runDir, 'tasks', 'T-002')).filter((f) => /^packet-\d+\.md$/.test(f)).length, 3);
  assert.ok(lenient.actions.some((a) => a.action === 'exec' && /commit T-002 --with-findings/.test(a.command)));
  const done = json(taskFile(lenient, 'T-002', 'done.json'));
  assert.equal(done.state, 'approved');
  assert.equal(done.findings[0].cites, 'R-1');
  assert.equal(endState(lenient), 'verified');
  assert.match(text(lenient, 'pr-body.md'), /### Review findings kept as notes\n\n- T-002 Write the greeting: Name the greeting constant in out\.txt\. \(R-1\)/);
});

test('park: strict parks the task after a parked one, lenient attempts it and reaches the final round', () => {
  const strict = run(park, park.strict);
  assert.equal(stateOf(strict, 'T-002'), 'parked');
  assert.equal(json(taskFile(strict, 'T-003', 'done.json')).reason, 'depends on T-002');
  assert.equal(existsSync(join(strict.runDir, 'tasks', 'T-003', 'packet-1.md')), false);

  const lenient = run(park);
  assert.equal(stateOf(lenient, 'T-002'), 'parked');
  assert.equal(stateOf(lenient, 'T-003'), 'approved');
  assert.match(park.seen.packet, /## Tasks set aside before this one\n\n- T-002 "Write the greeting" was set aside: T-002 never writes the greeting\./);
  assert.ok(existsSync(join(lenient.runDir, 'final', 'round-1.json')));
  assert.equal(endState(lenient), 'needs-human');
  const out = text(lenient, 'outstanding.md');
  assert.match(out, /1 of 2 scenarios pass \(50%\), below the 90% pass mark: this needs a person before review\./);
  assert.match(out, /\*\*parked\*\* `T-002`/);
});

test('land: the decider keeps failing work, no passing evidence is written, and the gate lists it', () => {
  const r = run(land);
  const done = json(taskFile(r, 'T-002', 'done.json'));
  assert.equal(done.state, 'approved');
  assert.equal(done.landed.reason, 'The greeting is nearly right and T-003 needs the file.');
  assert.deepEqual(done.landed.failing, ['S-1']);
  assert.equal(stateOf(r, 'T-003'), 'approved');
  // S-1's evidence is the final round's failure, never a pass.
  const ev = json(join(r.runDir, 'evidence', 'S-1.json'));
  assert.equal(ev.result, 'fail');
  assert.equal(ev.final, true);
  assert.equal(endState(r), 'needs-human');
  const body = text(r, 'pr-body.md');
  assert.match(body, /### Tasks kept as they were, with failing checks\n\n- T-002 Write the greeting: The greeting is nearly right and T-003 needs the file\.; failing: S-1/);
  assert.match(text(r, 'outstanding.md'), /\*\*triage\*\* `S-1`|\*\*scenario\*\* `S-1`/);
});

test('decide: a lenient run with one ruling and everything passing is verified, the same run strict needs a person', () => {
  const lenient = run(decision, lenientProfile());
  assert.equal(endState(lenient), 'verified');
  assert.equal(last(lenient).draft, false);
  const body = text(lenient, 'pr-body.md');
  assert.match(body, /### Rulings made without you\n\n- D-1 T-002: The greeting says hello/);
  assert.doesNotMatch(body, /## Decisions made without you/);
  const strict = run(decision);
  assert.equal(endState(strict), 'needs-human');
});

test('replay of an audit: every task is attempted, the final round runs, and the score is reported', () => {
  const r = run(replay);
  const steps = r.actions.map((a) => {
    if (a.action === 'dispatch') return `${a.agent}${a.task ? ` ${a.task}#${a.attempt}` : ''}`;
    if (a.action === 'exec') return a.command.replace(/ --run .*$/, '').replace(/^factory /, '');
    return a.action;
  });
  assert.deepEqual(steps, [
    'start',
    'planner',
    // T-001: a red-first test that passes early is a pass.
    'worker T-001#1', 'reviewer T-001#1', 'commit T-001',
    // T-002: the helper file outside touches does not fail the audit.
    'worker T-002#1', 'reviewer T-002#1', 'commit T-002',
    // T-003: a change request at every rung, then the work is kept with the findings.
    'worker T-003#1', 'reviewer T-003#1', 'worker T-003#2', 'reviewer T-003#2', 'worker T-003#3', 'reviewer T-003#3', 'commit T-003 --with-findings',
    // T-004: the ladder is used up and the decider parks it.
    'worker T-004#1', 'worker T-004#2', 'worker T-004#3', 'decider T-004#3', 'commit T-004 --park --reason \'T-004 never writes ok.\'',
    // T-005 comes after the parked T-004 and is still attempted.
    'worker T-005#1', 'reviewer T-005#1', 'commit T-005',
    // The pass over the finished build, which appends nothing here; the final round, its triage and the gate.
    'planner', 'check --final', 'decider', 'gate',
    'open_pr',
  ]);
  for (const id of ['T-001', 'T-002', 'T-003', 'T-005']) assert.equal(stateOf(r, id), 'approved', id);
  assert.equal(stateOf(r, 'T-004'), 'parked');
  assert.equal(json(taskFile(r, 'T-001', 'checks-1.json')).results[0].reason, 'passes-before-build');
  assert.deepEqual(json(taskFile(r, 'T-002', 'done.json')).outside, ['b.helper.txt']);
  assert.equal(json(taskFile(r, 'T-003', 'done.json')).findings.length, 1);
  const g = json(join(r.runDir, 'final', 'round-1.json'));
  assert.equal(g.verdict, 'fail');
  assert.equal(endState(r), 'needs-human');
  const a = last(r);
  assert.equal(a.action, 'open_pr');
  assert.equal(a.draft, true);
  assert.match(a.summary[0], /needs a person/);
  assert.equal(a.summary[1], '3 of 4 scenarios pass (75%), below the 90% pass mark: this needs a person before review.');
  assert.match(a.summary[2], /^Notes from the run: /);
  assert.ok(a.summary.some((l) => /^T-004 "Write d" - /.test(l)));
  assert.match(a.ask, /outstanding item/);
});

test('owned tests: a build that changes an approved check task\'s test fails the audit, fix-first corrects the test, and the run goes on', () => {
  const r = run(ownedTests);
  const audit = json(taskFile(r, 'T-002', 'checks-1.json')).audit;
  assert.equal(audit.ok, false);
  assert.deepEqual(audit.owned_tests, ['test/b1.sh']);
  const steps = r.actions.map((a) => {
    if (a.action === 'dispatch') return `${a.agent}${a.task ? ` ${a.task}#${a.attempt}` : ''}`;
    if (a.action === 'exec') return a.command.replace(/ --run .*$/, '').replace(/^factory /, '');
    return a.action;
  });
  assert.deepEqual(steps, [
    'start', 'planner',
    'worker T-001#1', 'reviewer T-001#1', 'commit T-001',
    // The ladder is used up on an audit that never passes, then the decider names the test.
    'worker T-002#1', 'worker T-002#2', 'worker T-002#3', 'decider T-002#3',
    'planner',
    "commit T-002 --park --reason 'waiting for T-003: test/b1.sh asks for \"hello\" but the spec says \"ok\".' --waits-for T-003",
    'worker T-003#1', 'reviewer T-003#1', 'commit T-003',
    'commit T-002 --unpark',
    'worker T-002#4', 'reviewer T-002#4', 'commit T-002',
    'planner', 'check --final', 'gate', 'open_pr',
  ]);
  assert.equal(stateOf(r, 'T-003'), 'approved');
  assert.equal(stateOf(r, 'T-002'), 'approved');
  assert.equal(endState(r), 'verified');
  assert.equal(last(r).draft, false);
});
