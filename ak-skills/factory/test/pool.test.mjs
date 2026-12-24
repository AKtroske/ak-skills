import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { drive, cleanup } from './drive.mjs';
import { factory, tmpRepo, BASE_PROFILE } from './helpers.mjs';
import { poolFixture, doTask, plan } from './fixtures/pool.mjs';
import { put, report, approve, writeTasks } from './fixtures/common.mjs';
import { git } from '../lib/git.mjs';
import { loadProfile, loadRunProfile, ProfileError, POOL_MAX } from '../lib/profile.mjs';
import { loadRun } from '../lib/runs.mjs';
import { loadTasks } from '../lib/tasks.mjs';
import { nextAction, plainFailure, plainNext, poolPlan, taskState } from '../lib/next.mjs';
import { rungOf } from '../lib/commit.mjs';
import { isFactoryOwned } from '../lib/owned.mjs';

after(() => cleanup());

// ---- Helpers ----

const label = (a) => {
  if (a.action === 'exec') return a.command.replace(/ --run .*$/, '');
  if (a.action === 'dispatch_all') return `dispatch_all ${a.dispatches.map((d) => `${d.task}/${d.attempt}`).join(',')}`;
  if (a.action === 'dispatch') return `dispatch ${a.agent}${a.task ? ` ${a.task}/${a.attempt}` : ''}`;
  return a.action;
};
const labels = (r) => r.actions.map(label);
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const taskFile = (r, id, name) => join(r.runDir, 'tasks', id, name);
const poolFile = (r, name) => join(r.runDir, 'pool', name);
const run = (r) => json(join(r.runDir, 'run.json'));
const cli = (r, args) => factory([...args, '--run', r.runDir], { cwd: r.repo, env: { FACTORY_HOME: r.home } });
const status = (r) => git(r.worktree, 'status', '--porcelain');
const packetText = (d) => readFileSync(d.packet, 'utf8');

// The files each commit of the run's branch holds, by task id.
function commits(r) {
  const out = {};
  for (const line of git(r.worktree, 'log', '--format=%H%x09%s', `${run(r).base_commit}..HEAD`).split('\n').filter(Boolean)) {
    const [hash, subject] = line.split('\t');
    out[subject.slice(0, 5)] = git(r.worktree, 'show', '--name-only', '--format=', hash).split('\n').filter(Boolean);
  }
  return out;
}

// One drive per fixture shape, shared by the tests that only read it.
const shared = {};
const once = (name, make) => (shared[name] ??= make());

// A failed shared attempt is held for a later round only when its rung already had its one more
// try. This stands for that: an earlier attempt of T-003 on rung 1. It reaches the hold mechanics
// directly; the one way a real run gets there is tested below (a report that was missing).
const hadItsTry = (runDir) => put(runDir, 'tasks/T-003/packet-0.md', '<!-- rung: 1 -->\n');

// A worker whose first attempt at T-003 writes the wrong text, so its check fails.
const failsOnce = (seen = []) => (ctx) => {
  const { task, attempt, worktree, runDir } = ctx;
  if (task === 'T-003') seen.push({ attempt, before: existsSync(join(worktree, 'a.txt')) ? readFileSync(join(worktree, 'a.txt'), 'utf8') : null });
  if (task !== 'T-003' || attempt > 1) return false;
  hadItsTry(runDir);
  put(worktree, 'a.txt', 'nope\n');
  report(runDir, task, attempt, { changed: ['a.txt'] });
  return true;
};

// The test walks a run folder as test/guard.test.mjs does: every file is owned by the CLI or
// written by an agent.
const AGENT_WRITTEN = [/^request\.md$/, /^spec\.md$/, /^scenarios\.json$/, /^design\.md$/, /^tasks\.json$/, /^tasks\/T-\d+\/report-\d+\.json$/, /^tasks\/T-\d+\/(worker|reviewer)[^/]*$/, /^replies\/[\w.-]+\.json$/];
function unowned(r) {
  const files = readdirSync(r.runDir, { recursive: true }).filter((f) => !lstatSync(join(r.runDir, f)).isDirectory());
  return { files, stray: files.filter((f) => !isFactoryOwned(f) && !AGENT_WRITTEN.some((re) => re.test(f))) };
}

// ---- The happy path ----

test('tasks_at_once 2: pairs are written together, settled, then checked and committed one by one', () => {
  const r = once('happy', () => drive(poolFixture()));
  assert.deepEqual(labels(r).filter((l) => /pool|dispatch_all/.test(l)), [
    'factory pool open', 'dispatch_all T-001/1,T-002/1', 'factory pool settle', 'factory pool take T-001', 'factory pool take T-002',
    'factory pool open', 'dispatch_all T-003/1,T-004/1', 'factory pool settle', 'factory pool take T-003', 'factory pool take T-004',
  ]);
  const l = labels(r);
  const at = (s) => l.indexOf(s);
  for (const id of ['T-001', 'T-002', 'T-003', 'T-004']) {
    const order = [`factory pool take ${id}`, `factory check ${id} --attempt 1`, `dispatch reviewer ${id}/1`, `factory commit ${id}`].map(at);
    assert.ok(order.every((n) => n >= 0) && order.every((n, i) => i === 0 || n > order[i - 1]), `${id}: ${order}`);
  }
  assert.equal(r.actions.at(-1).action, 'open_pr');
  assert.equal(run(r).end_state, 'verified');
  const held = commits(r);
  assert.deepEqual(held['T-001'], ['test/a/check.sh']);
  assert.deepEqual(held['T-002'], ['test/b/check.sh']);
  assert.deepEqual(held['T-003'], ['a.txt']);
  assert.deepEqual(held['T-004'], ['b.txt']);
  assert.equal(status(r), '');
});

test('the pool ends the run in the tree one task at a time does', () => {
  const pooled = once('happy', () => drive(poolFixture()));
  const serial = once('serial', () => drive(poolFixture({ atOnce: 1 })));
  assert.equal(run(serial).end_state, run(pooled).end_state);
  // The same files with the same content; only the profile, which holds the setting, differs.
  const files = (r) => git(r.worktree, 'ls-tree', '-r', 'HEAD').split('\n').filter((l) => !l.endsWith('.factory/profile.json'));
  assert.deepEqual(files(pooled), files(serial));
});

test('tasks_at_once 1 takes no pool step: no pool command, no dispatch_all, no pool folder', () => {
  const r = once('serial', () => drive(poolFixture({ atOnce: 1 })));
  assert.deepEqual(labels(r).filter((l) => /pool|dispatch_all/.test(l)), []);
  assert.equal(existsSync(join(r.runDir, 'pool')), false);
  assert.equal(readdirSync(join(r.runDir, 'tasks', 'T-001')).some((f) => /^(returned|held|solo|unapplied)/.test(f)), false);
  assert.ok(!readFileSync(join(r.runDir, 'log.jsonl'), 'utf8').includes('pool_attempts'));
});

test('a pool attempt\'s packet has the note, and a serial packet does not', () => {
  const pooled = once('happy', () => drive(poolFixture()));
  const serial = once('serial', () => drive(poolFixture({ atOnce: 1 })));
  const batch = pooled.actions.find((a) => a.action === 'dispatch_all');
  assert.equal(batch.dispatches.length, 2);
  for (const d of batch.dispatches) {
    assert.equal(d.action, 'dispatch');
    assert.equal(d.agent, 'worker');
    assert.match(d.after, new RegExp(`^factory pool returned ${d.task} --attempt 1 --run `));
    const text = packetText(d);
    assert.match(text, /at the same time as other tasks in this worktree/);
    assert.match(text, /do not run a test, a linter, a type check, a build or the check commands/);
    assert.match(text, /Change files only under `touches`/);
    assert.match(text, /The rule about `question` and `blocked` stands\./);
  }
  const serialPacket = readFileSync(join(serial.runDir, 'tasks', 'T-001', 'packet-1.md'), 'utf8');
  assert.ok(!serialPacket.includes('at the same time'));
  assert.ok(!serialPacket.includes('Factory runs your checks alone'));
});

test('a lenient pool packet lets a needed outside file be changed and named, and lists the other members\' paths', () => {
  const r = drive(poolFixture({ lenient: true }), { killAfter: 3 });
  const batch = JSON.parse(cli(r, ['next']).stdout.trim().split('\n').at(-1));
  assert.equal(batch.action, 'dispatch_all');
  const [first, second] = batch.dispatches.map(packetText);
  for (const text of [first, second]) {
    assert.match(text, /When the task needs a file outside `touches`, you may change it\. Name each such file in `outside`/);
    assert.match(text, /Keep such changes small: a file this task did not plan for is a sign to check you are still doing only this task\./);
    assert.ok(!text.includes('Change files only under `touches`'));
    assert.match(text, /at the same time as other tasks in this worktree/);
  }
  assert.ok(first.includes('Never change a file under another task\'s paths, listed here: "test/b/".'));
  assert.ok(second.includes('Never change a file under another task\'s paths, listed here: "test/a/".'));
});

// ---- A member that fails ----

test('a failed member is held, the other commits, and the retry joins a later round with its work back in the tree', () => {
  const seen = [];
  const r = drive(poolFixture({ extra: true, worker: failsOnce(seen) }));
  const l = labels(r);
  const second = l.indexOf('dispatch_all T-003/1,T-004/1');
  assert.ok(second > 0);
  const hold = l.indexOf('factory pool hold T-003');
  const commit4 = l.indexOf('factory commit T-004');
  const retry = l.indexOf('dispatch_all T-003/2,T-005/1');
  assert.ok(second < hold && hold < commit4 && commit4 < retry, l.join('\n'));
  // The retry runs on the next rung and its worker finds the earlier work in the tree.
  const batch = r.actions[retry];
  assert.equal(batch.dispatches[0].model, 'sonnet');
  assert.match(readFileSync(batch.dispatches[0].packet, 'utf8'), /^<!-- rung: 2 -->/);
  assert.deepEqual(seen.find((s) => s.attempt === 2), { attempt: 2, before: 'nope\n' });
  assert.equal(run(r).end_state, 'verified');
  assert.equal(readFileSync(join(r.worktree, 'a.txt'), 'utf8'), 'hello\n');
  assert.deepEqual(commits(r)['T-003'], ['a.txt']);
  assert.equal(existsSync(taskFile(r, 'T-003', 'held.patch')), false);
  const line = readFileSync(join(r.runDir, 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map((x) => JSON.parse(x)).find((x) => x.task === 'T-003' && x.state === 'approved');
  assert.equal(line.pool_attempts, 2);
  assert.deepEqual(unowned(r).stray, []);
});

test('a review that asks for changes lifts the member out too, and the retry is the next rung', () => {
  const reviewer = ({ task, attempt }) => (task === 'T-003' && attempt === 1
    ? { verdict: 'request-changes', findings: [{ cites: 'S-1', change: 'Say hello twice.', repeats: false }], question: null } : approve());
  const worker = ({ task, attempt, runDir }) => { if (task === 'T-003' && attempt === 1) hadItsTry(runDir); return false; };
  const r = drive(poolFixture({ extra: true, worker, reviewer }));
  const l = labels(r);
  assert.ok(l.indexOf('dispatch reviewer T-003/1') < l.indexOf('factory pool hold T-003'));
  assert.ok(l.includes('dispatch_all T-003/2,T-005/1'));
  assert.equal(run(r).end_state, 'verified');
});

test('a failed member that is the only ready task is taken back first and retried with an ordinary dispatch', () => {
  const seen = [];
  const r = drive(poolFixture({ worker: failsOnce(seen) }));
  const l = labels(r);
  const hold = l.indexOf('factory pool hold T-003');
  assert.ok(hold > 0);
  const take = l.indexOf('factory pool take T-003', hold);
  assert.ok(take > hold, l.join('\n'));
  assert.equal(l[take + 1], 'dispatch worker T-003/2');
  assert.equal(r.actions[take + 1].action, 'dispatch');
  assert.equal(r.actions[take + 1].model, 'sonnet');
  assert.deepEqual(seen.find((s) => s.attempt === 2), { attempt: 2, before: 'nope\n' });
  assert.equal(run(r).end_state, 'verified');
  assert.equal(existsSync(taskFile(r, 'T-003', 'held.patch')), false);
});

// ---- A pool attempt with no rung left ----

// What the run does for T-003 once the pool has put its work back: from the take to the first
// step that belongs to another task.
const afterTake = (r) => {
  const l = labels(r);
  const from = l.indexOf('factory pool take T-003');
  assert.ok(from > 0, l.join('\n'));
  const to = l.indexOf('factory pool take T-004', from);
  return l.slice(from + 1, to < 0 ? undefined : to);
};
const retryOf = (r) => r.actions.find((a) => a.action === 'dispatch' && a.task === 'T-003' && a.attempt === 2);
// Sets a stuck task aside, and sends nothing to repair when the final round fails for it.
const park = ({ mode }) => (mode === 'triage' ? { items: [] } : { cause: 'code', action: 'park', text: 'it cannot be built', rejected: [], where: [] });
// The words a pool attempt's packet starts its rule with.
const POOLED = 'This attempt runs at the same time as other tasks in this worktree.';
const NO_CHECKS_NOTE = 'The attempt before this one ran at the same time as other tasks and could not run its checks. This attempt runs alone, on the same model: run the check commands before you report, and deal with every failing check and finding listed under the earlier attempts.';

// A pool fixture whose T-003 starts on the top rung, so its first failure has no rung left.
function topRung(opts) {
  const fx = poolFixture(opts);
  fx.profile = { ...fx.profile, start: { plan: true } };
  fx.agents.planner = ({ runDir, mode }) => { if (mode === 'tasks') writeTasks(runDir, plan(false).map((t) => (t.id === 'T-003' ? { ...t, start: 3 } : t)), []); };
  fx.agents.decider = park;
  return fx;
}

const writesWrong = ({ task, attempt, worktree, runDir }) => {
  if (task !== 'T-003') return false;
  put(worktree, 'a.txt', 'nope\n');
  report(runDir, task, attempt, { changed: ['a.txt'] });
  return true;
};
const asks = ({ task, attempt, runDir }) => {
  if (task !== 'T-003' || attempt > 1) return false;
  report(runDir, task, attempt, { question: 'which file?' });
  return true;
};
const askForChanges = ({ task }) => (task === 'T-003'
  ? { verdict: 'request-changes', findings: [{ cites: 'S-1', change: 'Say it twice.', repeats: false }], question: null } : approve());

test('a pool attempt on the top rung that fails its check gets one attempt alone, then the decider', () => {
  const r = drive(topRung({ worker: writesWrong }));
  // Attempt 2's check is the dispatch's `after`, so it is not an action of its own.
  assert.deepEqual(afterTake(r).slice(0, 3), ['factory check T-003 --attempt 1', 'dispatch worker T-003/2', 'dispatch decider T-003/2']);
  const retry = retryOf(r);
  assert.equal(retry.model, 'opus');
  const text = packetText(retry);
  assert.match(text, /^<!-- rung: 3 -->/);
  assert.ok(text.includes(NO_CHECKS_NOTE));
  assert.ok(!text.includes(POOLED));
});

test('a lenient pool attempt on the top rung with a change request gets one attempt alone before the findings are kept', () => {
  const r = drive(topRung({ lenient: true, reviewer: askForChanges }));
  assert.deepEqual(afterTake(r).slice(0, 5), [
    'factory check T-003 --attempt 1', 'dispatch reviewer T-003/1', 'dispatch worker T-003/2',
    'dispatch reviewer T-003/2', 'factory commit T-003 --with-findings',
  ]);
  assert.equal(retryOf(r).model, 'opus');
  assert.ok(packetText(retryOf(r)).includes(NO_CHECKS_NOTE));
  assert.ok(!labels(r).some((l) => l.startsWith('dispatch decider')));
});

test('a strict pool attempt with a question goes to the decider', () => {
  const fx = poolFixture({ worker: asks });
  fx.agents.decider = park;
  const r = drive(fx);
  assert.equal(afterTake(r)[0], 'dispatch decider T-003/1');
  assert.equal(retryOf(r), undefined);
});

test('a failed pool attempt on the top rung is not exhausted until the attempt alone has failed too', () => {
  const fx = () => topRung({ worker: writesWrong });
  const whole = labels(drive(fx()));
  const retryAt = whole.indexOf('dispatch worker T-003/2');
  const deciderAt = whole.indexOf('dispatch decider T-003/2');
  assert.ok(retryAt > 0 && deciderAt > retryAt, whole.join('\n'));
  const exhausted = (r) => taskState(r.runDir, { id: 'T-003' }).exhausted;
  const first = drive(fx(), { killAfter: retryAt });
  // The retry's packet is built with the next action: take it away to look at attempt 1.
  rmSync(taskFile(first, 'T-003', 'packet-2.md'));
  assert.equal(exhausted(first), false);
  // Held work that could not be put back is still named to the attempt alone.
  writeFileSync(taskFile(first, 'T-003', 'unapplied-1.patch'), 'saved work\n');
  const again = nextAction(first.runDir, { log: false });
  assert.ok(packetText(again).includes(NO_CHECKS_NOTE));
  assert.ok(packetText(again).includes(taskFile(first, 'T-003', 'unapplied-1.patch')));
  // A pool packet that was since sent again alone is not a pool attempt any more.
  rmSync(taskFile(first, 'T-003', 'packet-2.md'));
  const packet1 = taskFile(first, 'T-003', 'packet-1.md');
  writeFileSync(packet1, `${readFileSync(packet1, 'utf8')}\nThis attempt now runs alone. The rule above about running at the same time as other tasks no longer applies: run the check commands before you report.\n`);
  assert.equal(exhausted(first), true);
  assert.equal(nextAction(first.runDir, { log: false }).agent, 'decider');
  const second = drive(fx(), { killAfter: deciderAt });
  assert.equal(exhausted(second), true);
});

// ---- Files nobody owns ----

test('an unreported file outside every touches is kept in a stray patch, left out of the tree and of every commit', () => {
  const worker = ({ task, attempt, worktree, runDir }) => {
    if (task !== 'T-001') return false;
    put(worktree, 'test/a/check.sh', '#!/bin/sh\ngrep -q hello a.txt\n');
    put(worktree, 'stray.txt', 'left behind\n');
    report(runDir, task, attempt, { changed: ['test/a/check.sh'] });
    return true;
  };
  const fx = poolFixture({ worker });
  const first = drive(fx, { killAfter: 5 });
  assert.equal(label(JSON.parse(cli(first, ['next']).stdout.trim().split('\n').at(-1))), 'factory pool take T-001');
  const state = json(poolFile(first, 'state.json'));
  assert.equal(state.phase, 'verify');
  assert.deepEqual(state.strays, ['stray.txt']);
  assert.match(readFileSync(poolFile(first, 'stray-1.patch'), 'utf8'), /stray\.txt/);
  assert.equal(status(first), '');
  assert.equal(existsSync(join(first.worktree, 'stray.txt')), false);
  const r = drive(fx, { resume: first });
  assert.equal(run(r).end_state, 'verified');
  for (const files of Object.values(commits(r))) assert.ok(!files.includes('stray.txt'));
  assert.equal(existsSync(join(r.worktree, 'stray.txt')), false);
  assert.ok(existsSync(poolFile(r, 'stray-1.patch')));
});

test('a lenient member that names a needed file in outside is never pooled again and retries alone', () => {
  const worker = ({ task, attempt, worktree, runDir }) => {
    if (task !== 'T-003' || attempt > 1) return false;
    put(worktree, 'a.txt', 'nope\n');
    report(runDir, task, attempt, { changed: ['a.txt'], outside: [{ path: 'x.txt', why: 'needs a helper there' }] });
    return true;
  };
  const r = drive(poolFixture({ lenient: true, worker }));
  const solo = json(taskFile(r, 'T-003', 'solo.json'));
  assert.equal(solo.round, 2);
  assert.match(solo.reason, /needs a file outside touches/);
  const l = labels(r);
  assert.deepEqual(l.filter((x) => /^dispatch(_all)? (worker )?.*T-003\/2/.test(x) && !/reviewer/.test(x)), ['dispatch worker T-003/2']);
  assert.equal(run(r).end_state, 'verified');
  assert.deepEqual(unowned(r).stray, []);
});

test('a lenient member whose report names a changed outside file takes that file with it and is never pooled again', () => {
  const worker = ({ task, attempt, worktree, runDir }) => {
    if (task !== 'T-003') return false;
    put(worktree, 'a.txt', 'hello\n');
    put(worktree, 'x.txt', 'helper\n');
    report(runDir, task, attempt, { changed: ['a.txt', 'x.txt'], outside: [{ path: 'x.txt', why: 'the helper' }] });
    return true;
  };
  // Stops once the second round has settled: 16 actions have run.
  const fx = poolFixture({ lenient: true, worker });
  const r = drive(fx, { killAfter: 16 });
  assert.equal(json(poolFile(r, 'state.json')).round, 2);
  assert.equal(json(poolFile(r, 'state.json')).phase, 'verify');
  assert.match(json(taskFile(r, 'T-003', 'solo.json')).reason, /^changed a file outside touches$/);
  assert.match(readFileSync(taskFile(r, 'T-003', 'held.patch'), 'utf8'), /x\.txt/);
  assert.equal(existsSync(poolFile(r, 'stray-2.patch')), false);
  // The member goes on through its check and commit with the outside file.
  const done = drive(fx, { resume: r });
  assert.equal(run(done).end_state, 'verified');
  assert.deepEqual(commits(done)['T-003'], ['a.txt', 'x.txt']);
});

test('an outside file that two lenient members both change and name is credited to neither', () => {
  const worker = (ctx) => {
    if (!['T-001', 'T-002'].includes(ctx.task) || ctx.attempt > 1) return false;
    put(ctx.worktree, 'x.txt', `${ctx.task}\n`);
    doTask(ctx, { outside: [{ path: 'x.txt', why: 'the helper' }] });
    return true;
  };
  const r = drive(poolFixture({ lenient: true, worker }), { killAfter: 5 });
  assert.equal(label(r.actions.at(-1)), 'factory pool settle');
  assert.deepEqual(json(poolFile(r, 'state.json')).strays, ['x.txt']);
  assert.match(readFileSync(poolFile(r, 'stray-1.patch'), 'utf8'), /x\.txt/);
  for (const id of ['T-001', 'T-002']) assert.ok(!readFileSync(taskFile(r, id, 'held.patch'), 'utf8').includes('x.txt'), id);
  assert.equal(status(r), '');
});

// ---- Interruptions and repeats ----

test('an interrupted write phase dispatches only the workers that have not returned, and skips no attempt', () => {
  const fx = poolFixture();
  const first = drive(fx, { killAfter: 3 });
  assert.equal(label(first.actions.at(-1)), 'factory pool open');
  const batch = JSON.parse(cli(first, ['next']).stdout.trim().split('\n').at(-1));
  assert.equal(batch.dispatches.length, 2);
  doTask({ task: 'T-001', attempt: 1, worktree: first.worktree, runDir: first.runDir });
  assert.equal(cli(first, ['pool', 'returned', 'T-001', '--attempt', '1']).code, 0);
  const again = JSON.parse(cli(first, ['next']).stdout.trim().split('\n').at(-1));
  assert.equal(again.action, 'dispatch_all');
  assert.deepEqual(again.dispatches.map((d) => [d.task, d.attempt]), [['T-002', 1]]);
  assert.equal(again.dispatches[0].packet, batch.dispatches[1].packet);
  const r = drive(fx, { resume: first });
  assert.equal(run(r).end_state, 'verified');
  for (const id of ['T-001', 'T-002', 'T-003', 'T-004']) {
    assert.deepEqual(readdirSync(join(r.runDir, 'tasks', id)).filter((f) => /^packet-\d+\.md$/.test(f)), ['packet-1.md']);
  }
});

test('settle, take and hold are safe to run again after a crash between their steps', () => {
  const fx = poolFixture();
  const r = drive(fx, { killAfter: 4 });
  assert.equal(label(JSON.parse(cli(r, ['next']).stdout.trim().split('\n').at(-1))), 'factory pool settle');
  const statePath = poolFile(r, 'state.json');
  const heldA = taskFile(r, 'T-001', 'held.patch');
  // settle: a repeat finds the tree clean and must not blank the saved patch.
  assert.equal(cli(r, ['pool', 'settle']).code, 0);
  const saved = readFileSync(heldA, 'utf8');
  assert.match(saved, /test\/a\/check\.sh/);
  const state = json(statePath);
  assert.equal(state.phase, 'verify');
  writeFileSync(statePath, JSON.stringify({ ...state, phase: 'write', members: state.members.map((m) => ({ ...m, state: 'writing' })) }));
  assert.equal(cli(r, ['pool', 'settle']).code, 0);
  assert.equal(readFileSync(heldA, 'utf8'), saved);
  assert.equal(json(statePath).phase, 'verify');
  // take: a repeat that finds the patch already in does not apply it twice.
  assert.equal(cli(r, ['pool', 'take', 'T-001']).code, 0);
  const after = status(r);
  assert.match(after, /test\//);
  assert.equal(existsSync(heldA), false);
  const live = json(statePath);
  assert.equal(live.members.find((m) => m.task === 'T-001').state, 'live');
  writeFileSync(heldA, saved);
  writeFileSync(statePath, JSON.stringify({ ...live, taking: { task: 'T-001' }, members: live.members.map((m) => (m.task === 'T-001' ? { ...m, state: 'held' } : m)) }));
  assert.equal(cli(r, ['pool', 'take', 'T-001']).code, 0);
  assert.equal(status(r), after);
  assert.equal(readdirSync(join(r.runDir, 'tasks', 'T-001')).some((f) => /^unapplied/.test(f)), false);
  assert.equal(existsSync(heldA), false);
  assert.equal(json(statePath).taking, null);
  assert.equal(json(statePath).members.find((m) => m.task === 'T-001').state, 'live');
  // hold: a repeat finds the tree clean and keeps the patch.
  assert.equal(cli(r, ['pool', 'hold', 'T-001']).code, 0);
  const kept = readFileSync(heldA, 'utf8');
  assert.match(kept, /test\/a\/check\.sh/);
  assert.equal(status(r), '');
  const failed = json(statePath);
  assert.equal(failed.members.find((m) => m.task === 'T-001').state, 'failed');
  writeFileSync(statePath, JSON.stringify({ ...failed, members: failed.members.map((m) => (m.task === 'T-001' ? { ...m, state: 'live' } : m)) }));
  assert.equal(cli(r, ['pool', 'hold', 'T-001']).code, 0);
  assert.equal(readFileSync(heldA, 'utf8'), kept);
});

test('a patch that does not apply is kept as unapplied, the tree stays clean and the member is live', () => {
  const r = drive(poolFixture(), { killAfter: 4 });
  assert.equal(cli(r, ['pool', 'settle']).code, 0);
  // Gives the member a patch that cannot apply: it creates a file that already exists.
  const heldA = taskFile(r, 'T-001', 'held.patch');
  const patch = readFileSync(heldA, 'utf8');
  put(r.worktree, 'test/a/check.sh', 'in the way\n');
  git(r.worktree, 'add', '-A');
  git(r.worktree, 'commit', '-q', '-m', 'in the way');
  // The approved head moved by hand, so reset the run to it for this check of the verb alone.
  const head = git(r.worktree, 'rev-parse', 'HEAD');
  writeFileSync(join(r.runDir, 'run.json'), JSON.stringify({ ...run(r), approved_head: head }));
  assert.equal(readFileSync(heldA, 'utf8'), patch);
  const out = cli(r, ['pool', 'take', 'T-001']);
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.json.applied, false);
  assert.equal(existsSync(heldA), false);
  assert.equal(readFileSync(taskFile(r, 'T-001', 'unapplied-1.patch'), 'utf8'), patch);
  assert.equal(status(r), '');
  assert.equal(json(poolFile(r, 'state.json')).members.find((m) => m.task === 'T-001').state, 'live');
});

test('pool verbs refuse what they cannot do', () => {
  const r = drive(poolFixture(), { killAfter: 3 });
  assert.notEqual(cli(r, ['pool', 'open']).code, 0);
  assert.notEqual(cli(r, ['pool', 'settle']).code, 0);
  assert.notEqual(cli(r, ['pool', 'take', 'T-001']).code, 0);
  assert.notEqual(cli(r, ['pool', 'hold', 'T-001']).code, 0);
  assert.notEqual(cli(r, ['pool', 'returned', 'T-003', '--attempt', '1']).code, 0);
  assert.notEqual(cli(r, ['pool', 'returned', 'T-001', '--attempt', '2']).code, 0);
  assert.notEqual(cli(r, ['pool', 'frobnicate']).code, 0);
  const ok = cli(r, ['pool', 'returned', 'T-001', '--attempt', '1']);
  assert.equal(ok.code, 0);
  assert.deepEqual(ok.json, { returned: 'T-001' });
  assert.equal(existsSync(taskFile(r, 'T-001', 'returned-1.json')), true);
});

test('a pool is not opened over a cut-short commit or over files nobody owns', () => {
  const r = drive(poolFixture(), { killAfter: 2 });
  assert.equal(label(JSON.parse(cli(r, ['next']).stdout.trim().split('\n').at(-1))), 'factory pool open');
  assert.deepEqual(poolPlan(r.runDir).map((m) => [m.task, m.attempt, m.rung]), [['T-001', 1, 1], ['T-002', 1, 1]]);
  put(r.worktree, 'loose.txt', 'x\n');
  assert.equal(poolPlan(r.runDir), null);
  const refused = cli(r, ['pool', 'open']);
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr, /files that are under no member's touches: loose\.txt/);
  assert.equal(existsSync(join(r.runDir, 'pool')), false);
  assert.notEqual(label(nextAction(r.runDir, { log: false })), 'factory pool open');
  rmSync(join(r.worktree, 'loose.txt'));
  const pending = { task: 'T-001', parent: 'a', tree: 'b' };
  writeFileSync(join(r.runDir, 'run.json'), JSON.stringify({ ...run(r), pending_commit: pending }));
  assert.equal(poolPlan(r.runDir), null);
  assert.match(cli(r, ['pool', 'open']).stderr, /unfinished commit/);
});

// ---- Profile ----

test('tasks_at_once is a whole number from 1 to POOL_MAX', () => {
  assert.equal(POOL_MAX, 2);
  const load = (v) => loadProfile(tmpRepo({}, { ...BASE_PROFILE, limits: { ...BASE_PROFILE.limits, tasks_at_once: v } }));
  for (const bad of [0, 3, 1.5, '2', null, -1]) {
    assert.throws(() => load(bad), (e) => e instanceof ProfileError && /tasks_at_once must be a whole number from 1 to 2/.test(e.message) && /same time/.test(e.message), `value ${JSON.stringify(bad)}`);
  }
  assert.equal(load(1).limits.tasks_at_once, 1);
  assert.equal(load(2).limits.tasks_at_once, 2);
  const none = loadProfile(tmpRepo({}, { ...BASE_PROFILE, limits: { decisions: 3 } }));
  assert.equal(none.limits.tasks_at_once, 1);
});

// ---- Usage ----

test('usage flags on pool returned are recorded once, and the later check adds nothing', () => {
  const usage = (a) => (a.agent === 'worker' ? { tokens: 700, tool_uses: 3 } : null);
  const r = drive(poolFixture({ usage }));
  const lines = readFileSync(join(r.runDir, 'usage.jsonl'), 'utf8').split('\n').filter(Boolean).map((x) => JSON.parse(x));
  const pooled = lines.filter((x) => x.kind === 'pool');
  assert.deepEqual(pooled.map((x) => x.task).sort(), ['T-001', 'T-002', 'T-003', 'T-004']);
  assert.ok(pooled.every((x) => x.role === 'worker' && x.model === 'haiku' && x.tokens === 700));
  assert.equal(lines.filter((x) => x.kind === 'check').length, 0);
  // The same report again is not counted twice.
  const first = drive(poolFixture(), { killAfter: 3 });
  const flags = ['--tokens', '500'];
  for (let i = 0; i < 2; i++) assert.equal(cli(first, ['pool', 'returned', 'T-001', '--attempt', '1', ...flags]).code, 0);
  const seen = readFileSync(join(first.runDir, 'usage.jsonl'), 'utf8').split('\n').filter(Boolean).map((x) => JSON.parse(x));
  assert.equal(seen.filter((x) => x.task === 'T-001').length, 1);
});

// ---- The run folder ----

test('every file a pool run leaves in the run folder is factory-owned or agent-written', () => {
  const worker = ({ task, attempt, worktree, runDir }) => {
    if (task === 'T-001') { put(worktree, 'stray.txt', 'x\n'); doTask({ task, attempt, worktree, runDir }); return true; }
    return failsOnce()({ task, attempt, worktree, runDir });
  };
  const r = drive(poolFixture({ lenient: true, extra: true, worker }));
  const { files, stray } = unowned(r);
  assert.deepEqual(stray, []);
  for (const want of ['pool/state.json', 'pool/stray-1.patch', 'tasks/T-003/returned-1.json', 'tasks/T-003/returned-2.json']) assert.ok(files.includes(want), `${want} in ${files.join(', ')}`);
  for (const rel of ['pool/state.json', 'pool/stray-3.patch', 'tasks/T-001/held.patch', 'tasks/T-001/unapplied-1.patch', 'tasks/T-001/returned-1.json', 'tasks/T-001/solo.json']) assert.ok(isFactoryOwned(rel), rel);
  assert.ok(!isFactoryOwned('pool'));
  assert.ok(!isFactoryOwned('tasks/T-001/held.json'));
});

// ---- plainFailure agrees with the ordinary path ----

// Stops a serial run where the failed attempt's retry is the next action.
function stoppedAtRetry(fixture) {
  const full = drive(fixture);
  const at = full.actions.findIndex((a) => a.action === 'dispatch' && a.task === 'T-003' && a.attempt === 2);
  cleanup(full);
  assert.ok(at > 0);
  return drive(fixture, { killAfter: at });
}

for (const [name, make] of [
  ['its check fails', () => poolFixture({ atOnce: 1, worker: failsOnce() })],
  ['its review asks for changes', () => poolFixture({ atOnce: 1, reviewer: ({ task, attempt }) => (task === 'T-003' && attempt === 1 ? { verdict: 'request-changes', findings: [{ cites: 'S-1', change: 'Say it twice.', repeats: false }], question: null } : approve()) })],
]) {
  test(`plainFailure agrees with the serial path when ${name}`, () => {
    const r = stoppedAtRetry(make());
    const run1 = loadRun(r.runDir);
    const c = { profile: loadRunProfile(r.runDir, run1), tasks: loadTasks(r.runDir).tasks };
    const task = c.tasks.find((t) => t.id === 'T-003');
    // The stop came after the retry's packet was built: take it away, and ask again.
    const packet2 = taskFile(r, 'T-003', 'packet-2.md');
    rmSync(packet2);
    assert.equal(plainFailure(r.runDir, c, task, 1), true);
    const plain = plainNext(r.runDir, c, task);
    const serial = nextAction(r.runDir, { log: false });
    assert.equal(serial.action, 'dispatch');
    assert.deepEqual(plain, { attempt: serial.attempt, rung: rungOf(serial.packet) });
    // A task never plainly failed, or one with a question, is not.
    assert.equal(plainFailure(r.runDir, c, c.tasks.find((t) => t.id === 'T-001'), 1), false);
    rmSync(packet2);
    const reportPath = taskFile(r, 'T-003', 'report-1.json');
    const original = json(reportPath);
    writeFileSync(reportPath, JSON.stringify({ ...original, question: 'which file?' }));
    assert.equal(plainFailure(r.runDir, c, task, 1), false);
    assert.equal(plainNext(r.runDir, c, task), null);
    assert.equal(nextAction(r.runDir, { log: false }).agent, 'decider');
    writeFileSync(reportPath, JSON.stringify(original));
    writeFileSync(taskFile(r, 'T-003', 'solo.json'), JSON.stringify({ round: 1, reason: 'test' }));
    assert.equal(plainNext(r.runDir, c, task), null);
  });
}

// ---- Status, skill, stuck ----

test('factory status shows the pool while one is open and nothing when none is', () => {
  const open = drive(poolFixture(), { killAfter: 3 });
  const s = cli(open, ['status']);
  assert.match(s.stdout, /^pool: round 1, writing; T-001 attempt 1 writing, T-002 attempt 1 writing$/m);
  assert.deepEqual(s.json.pool, { round: 1, phase: 'write', members: [{ task: 'T-001', attempt: 1, state: 'writing' }, { task: 'T-002', attempt: 1, state: 'writing' }] });
  cli(open, ['pool', 'returned', 'T-001', '--attempt', '1']);
  cli(open, ['pool', 'returned', 'T-002', '--attempt', '1']);
  assert.equal(cli(open, ['pool', 'settle']).code, 0);
  assert.match(cli(open, ['status']).stdout, /^pool: round 1, checking; T-001 attempt 1 held, T-002 attempt 1 held$/m);
  const done = once('happy', () => drive(poolFixture()));
  const t = cli(done, ['status']);
  assert.equal(t.json.pool, null);
  assert.ok(!/^pool:/m.test(t.stdout));
});

test('the run skill names dispatch_all and its dispatches', () => {
  const text = readFileSync(new URL('../../skills/factory-run/SKILL.md', import.meta.url), 'utf8');
  assert.match(text, /`dispatch_all`/);
  assert.match(text, /`dispatches`/);
  assert.match(text, /all of them in one message/);
  assert.ok(text.trimEnd().split('\n').length <= 45);
});

test('a dispatch_all returned again and again with nothing new halts the run as stuck', () => {
  const r = drive(poolFixture(), { killAfter: 3 });
  const seen = [];
  for (let i = 0; i < 6 && !/^factory gate /.test(seen.at(-1)?.command ?? ''); i++) seen.push(nextAction(r.runDir));
  assert.equal(seen.filter((a) => a.action === 'dispatch_all').length, 2);
  assert.match(seen.at(-1).command, /^factory gate /);
  const halt = run(r).halt;
  assert.equal(halt.reason, 'stuck');
  assert.match(halt.detail, /^workers for T-001, T-002 was returned 3 times with nothing new$/);
});

// ---- Crash windows and held work ----

test('a settle cut short during the restore is finished without lifting the half-restored tree', () => {
  const r = drive(poolFixture(), { killAfter: 4 });
  assert.equal(cli(r, ['pool', 'settle']).code, 0);
  const statePath = poolFile(r, 'state.json');
  const heldA = taskFile(r, 'T-001', 'held.patch');
  const saved = readFileSync(heldA, 'utf8');
  const state = json(statePath);
  // As a crash half way through the restore leaves it: patches saved, part of the tree still there.
  put(r.worktree, 'test/a/check.sh', 'half restored\n');
  writeFileSync(statePath, JSON.stringify({ ...state, phase: 'write', lifted: true, members: state.members.map((m) => ({ ...m, state: 'writing' })) }));
  assert.equal(cli(r, ['pool', 'settle']).code, 0);
  assert.equal(readFileSync(heldA, 'utf8'), saved);
  assert.equal(status(r), '');
  assert.equal(json(statePath).phase, 'verify');
  assert.equal(json(statePath).lifted, false);
});

test('a hold cut short during the restore keeps the patch it saved', () => {
  const r = drive(poolFixture(), { killAfter: 4 });
  assert.equal(cli(r, ['pool', 'settle']).code, 0);
  assert.equal(cli(r, ['pool', 'take', 'T-001']).code, 0);
  assert.equal(cli(r, ['pool', 'hold', 'T-001']).code, 0);
  const statePath = poolFile(r, 'state.json');
  const heldA = taskFile(r, 'T-001', 'held.patch');
  const kept = readFileSync(heldA, 'utf8');
  const state = json(statePath);
  put(r.worktree, 'test/a/check.sh', 'half restored\n');
  writeFileSync(statePath, JSON.stringify({ ...state, holding: { task: 'T-001' }, members: state.members.map((m) => (m.task === 'T-001' ? { ...m, state: 'live' } : m)) }));
  assert.equal(cli(r, ['pool', 'hold', 'T-001']).code, 0);
  assert.equal(readFileSync(heldA, 'utf8'), kept);
  assert.equal(status(r), '');
  assert.equal(json(statePath).holding, null);
  assert.equal(json(statePath).members.find((m) => m.task === 'T-001').state, 'failed');
});

// Drives the fixture whose T-003 fails once up to, and not including, the `pool open` of the round
// that retries it. T-003's first attempt is held out of the tree at that point.
function beforeRetryRound() {
  const fx = () => poolFixture({ extra: true, worker: failsOnce() });
  const at = once('retry-round-at', () => {
    const whole = labels(drive(fx()));
    const i = whole.findIndex((l) => l.startsWith('dispatch_all') && l.includes('T-003/2'));
    assert.ok(i > 0 && whole[i - 1] === 'factory pool open', whole.join('\n'));
    return i;
  });
  return drive(fx(), { killAfter: at - 1 });
}

test('opening a round never deletes held work that is not in the tree', () => {
  const r = beforeRetryRound();
  const held = taskFile(r, 'T-003', 'held.patch');
  const saved = readFileSync(held, 'utf8');
  assert.match(saved, /a\.txt/);
  // Something else is in the way under the member's own path: the patch is neither applied nor in.
  put(r.worktree, 'a.txt', 'something else\n');
  const out = cli(r, ['pool', 'open']);
  assert.equal(out.code, 0, out.stderr);
  assert.equal(existsSync(held), false);
  assert.equal(readFileSync(taskFile(r, 'T-003', 'unapplied-1.patch'), 'utf8'), saved);
  assert.equal(readFileSync(join(r.worktree, 'a.txt'), 'utf8'), 'something else\n');
  // The retry's packet says where the earlier work is.
  const batch = JSON.parse(cli(r, ['next']).stdout.trim().split('\n').at(-1));
  const mine = batch.dispatches.find((d) => d.task === 'T-003');
  assert.ok(packetText(mine).includes(taskFile(r, 'T-003', 'unapplied-1.patch')));
});

test('opening a round again after a crash finds held work already in the tree and does not call it lost', () => {
  const r = beforeRetryRound();
  const held = taskFile(r, 'T-003', 'held.patch');
  // As a crash leaves it: the patch was put back, and its file was not yet removed.
  put(r.worktree, 'a.txt', 'nope\n');
  const out = cli(r, ['pool', 'open']);
  assert.equal(out.code, 0, out.stderr);
  assert.equal(existsSync(held), false);
  assert.equal(readdirSync(join(r.runDir, 'tasks', 'T-003')).some((f) => /^unapplied/.test(f)), false);
  assert.equal(readFileSync(join(r.worktree, 'a.txt'), 'utf8'), 'nope\n');
});

test('a pool worker that returns without a report is sent the same packet alone, with the checks allowed again', () => {
  let calls = 0;
  const worker = (ctx) => {
    if (ctx.task !== 'T-001') return false;
    calls++;
    // First return: the file is written and the report is missing.
    if (calls === 1) { put(ctx.worktree, 'test/a/check.sh', '#!/bin/sh\ngrep -q hello a.txt\n'); return true; }
    return false;
  };
  const r = drive(poolFixture({ worker }));
  assert.equal(run(r).end_state, 'verified');
  assert.ok(labels(r).includes('dispatch worker T-001/1'), labels(r).join('\n'));
  const text = readFileSync(taskFile(r, 'T-001', 'packet-1.md'), 'utf8');
  assert.match(text, /runs at the same time as other tasks/);
  assert.equal(text.split('This attempt now runs alone.').length, 2);
  assert.ok(text.indexOf('This attempt now runs alone.') > text.indexOf('runs at the same time as other tasks'));
  // The other member's packet is untouched.
  assert.equal(readFileSync(taskFile(r, 'T-002', 'packet-1.md'), 'utf8').includes('This attempt now runs alone.'), false);
});

test('a file under one member\'s touches that another member reports changing is credited to neither', () => {
  // T-002's worker also rewrites T-001's check and says so in its report.
  const worker = (ctx) => {
    if (ctx.task !== 'T-002' || ctx.attempt > 1) return false;
    put(ctx.worktree, 'test/a/check.sh', '#!/bin/sh\nexit 0\n');
    doTask(ctx, { changed: ['test/b/check.sh', 'test/a/check.sh'] });
    return true;
  };
  const r = drive(poolFixture({ worker }), { killAfter: 5 });
  assert.equal(label(r.actions.at(-1)), 'factory pool settle');
  const state = json(poolFile(r, 'state.json'));
  assert.deepEqual(state.strays, ['test/a/check.sh']);
  assert.match(readFileSync(poolFile(r, 'stray-1.patch'), 'utf8'), /test\/a\/check\.sh/);
  assert.equal(readFileSync(taskFile(r, 'T-001', 'held.patch'), 'utf8'), '');
  assert.match(readFileSync(taskFile(r, 'T-002', 'held.patch'), 'utf8'), /test\/b\/check\.sh/);
  assert.equal(readFileSync(taskFile(r, 'T-002', 'held.patch'), 'utf8').includes('test/a/check.sh'), false);
  assert.match(json(taskFile(r, 'T-002', 'solo.json')).reason, /another task/);
  assert.equal(existsSync(taskFile(r, 'T-001', 'solo.json')), false);
  assert.equal(status(r), '');
});

// ---- Two real processes at the same time ----

const CLI_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'cli.mjs');
const PARALLEL_FILES = 40;

// A worker as its own process. It writes its files one by one under its own folder and, before
// each next file, waits for the other worker's file of the same number, so the two processes are
// forced to write in the same window. It prints how many times it found the other's file while
// it still had files to write, then writes its report.
const PARALLEL_WORKER = `
const { existsSync, mkdirSync, writeFileSync } = require('node:fs');
const { join, dirname } = require('node:path');
const [worktree, mine, other, count, reportPath] = process.argv.slice(1);
const n = Number(count);
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
(async () => {
  const changed = [];
  let met = 0;
  mkdirSync(join(worktree, mine), { recursive: true });
  for (let i = 0; i < n; i++) {
    const rel = mine + '/f-' + i + '.txt';
    writeFileSync(join(worktree, rel), mine + ' ' + i + '\\n');
    changed.push(rel);
    const theirs = join(worktree, other, 'f-' + i + '.txt');
    for (let tries = 0; tries < 2000 && !existsSync(theirs); tries++) await wait(5);
    if (existsSync(theirs) && i < n - 1) met++;
  }
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, JSON.stringify({ changed, could_not_do: [], context_missing: [], facts: [], question: null, status: 'done' }));
  process.stdout.write(String(met));
})();
`;

// Starts a process and resolves with its exit code and output when it ends.
function start(args, opts) {
  return new Promise((done, fail) => {
    const child = spawn('node', args, opts);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', fail);
    child.on('close', (code) => done({ code, stdout, stderr }));
  });
}

test('two worker processes writing at the same moment are lifted apart file for file', async () => {
  const fx = poolFixture();
  const first = drive(fx, { killAfter: 3 });
  assert.equal(label(first.actions.at(-1)), 'factory pool open');
  const batch = JSON.parse(cli(first, ['next']).stdout.trim().split('\n').at(-1));
  assert.deepEqual(batch.dispatches.map((d) => d.task), ['T-001', 'T-002']);
  const folder = { 'T-001': 'test/a', 'T-002': 'test/b' };
  const reportOf = (id) => taskFile(first, id, 'report-1.json');
  // Both workers at once, as two agents started in one message are.
  const [a, b] = await Promise.all([
    start(['-e', PARALLEL_WORKER, first.worktree, folder['T-001'], folder['T-002'], String(PARALLEL_FILES), reportOf('T-001')], {}),
    start(['-e', PARALLEL_WORKER, first.worktree, folder['T-002'], folder['T-001'], String(PARALLEL_FILES), reportOf('T-002')], {}),
  ]);
  assert.equal(a.code, 0, a.stderr);
  assert.equal(b.code, 0, b.stderr);
  // Each found the other's files while it was still writing its own: the writes overlapped.
  assert.equal(Number(a.stdout), PARALLEL_FILES - 1);
  assert.equal(Number(b.stdout), PARALLEL_FILES - 1);
  // Both `after` commands at once too: two marker files, and two lines in the one usage file.
  const env = { ...process.env, FACTORY_HOME: first.home };
  const returned = await Promise.all(['T-001', 'T-002'].map((id, i) => start(
    [CLI_PATH, 'pool', 'returned', id, '--attempt', '1', '--tokens', String(1000 + i), '--run', first.runDir], { cwd: first.repo, env },
  )));
  for (const r of returned) assert.equal(r.code, 0, r.stderr);
  for (const id of ['T-001', 'T-002']) assert.ok(existsSync(taskFile(first, id, 'returned-1.json')), id);
  const usage = readFileSync(join(first.runDir, 'usage.jsonl'), 'utf8').split('\n').filter(Boolean).map((x) => JSON.parse(x));
  assert.deepEqual(usage.map((u) => [u.task, u.tokens]).sort(), [['T-001', 1000], ['T-002', 1001]]);
  // The barrier: each task's patch holds its own files, all of them, and none of the other's.
  const settle = cli(first, ['pool', 'settle']);
  assert.equal(settle.code, 0, settle.stderr);
  assert.deepEqual(settle.json.strays, []);
  assert.equal(status(first), '');
  const filesIn = (id) => [...readFileSync(taskFile(first, id, 'held.patch'), 'utf8').matchAll(/^diff --git a\/(\S+) /gm)].map((m) => m[1]).sort();
  const expected = (id) => Array.from({ length: PARALLEL_FILES }, (_, i) => `${folder[id]}/f-${i}.txt`).sort();
  assert.deepEqual(filesIn('T-001'), expected('T-001'));
  assert.deepEqual(filesIn('T-002'), expected('T-002'));
  // The rest of the run: each task is checked and committed alone, with exactly its own files.
  const r = drive(fx, { resume: first });
  assert.equal(run(r).end_state, 'verified');
  const by = commits(r);
  assert.deepEqual([...by['T-001']].sort(), expected('T-001'));
  assert.deepEqual([...by['T-002']].sort(), expected('T-002'));
  assert.deepEqual(by['T-003'], ['a.txt']);
  assert.deepEqual(by['T-004'], ['b.txt']);
});

test('a failed pool attempt below the top rung is tried again alone on the same rung, then stays alone', () => {
  const wrongTwice = ({ task, attempt, worktree, runDir }) => {
    if (task !== 'T-003' || attempt > 2) return false;
    put(worktree, 'a.txt', 'nope\n');
    report(runDir, task, attempt, { changed: ['a.txt'] });
    return true;
  };
  const r = drive(poolFixture({ worker: wrongTwice }));
  assert.equal(afterTake(r)[1], 'dispatch worker T-003/2', labels(r).join('\n'));
  assert.ok(!labels(r).includes('factory pool hold T-003'));
  assert.equal(retryOf(r).model, 'haiku');
  assert.match(packetText(retryOf(r)), /^<!-- rung: 1 -->/);
  assert.ok(packetText(retryOf(r)).includes(NO_CHECKS_NOTE));
  assert.ok(!packetText(retryOf(r)).includes(POOLED));
  // It failed the same way again, on the same rung: up one rung, not to the top.
  assert.equal(r.actions.find((a) => a.task === 'T-003' && a.attempt === 3).model, 'sonnet');
  // The task stays in the tree and takes its later attempts alone.
  assert.ok(!labels(r).some((l) => /^dispatch_all .*T-003\/[23]/.test(l)), labels(r).join('\n'));
});

test('a shared attempt sent again alone for its missing report, then failing, is held for a later round', () => {
  let calls = 0;
  const worker = ({ task, attempt, worktree, runDir }) => {
    if (task !== 'T-003' || attempt > 1) return false;
    put(worktree, 'a.txt', 'nope\n');
    if (++calls > 1) report(runDir, task, attempt, { changed: ['a.txt'] });
    return true;
  };
  const r = drive(poolFixture({ worker }));
  const l = labels(r);
  assert.ok(l.includes('factory pool hold T-003'), l.join('\n'));
  assert.equal(r.actions.find((a) => a.task === 'T-003' && a.attempt === 2).model, 'sonnet');
  assert.equal(run(r).end_state, 'verified');
});
