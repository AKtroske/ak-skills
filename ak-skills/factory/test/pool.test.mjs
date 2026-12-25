import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { drive, cleanup } from './drive.mjs';
import { factory } from './helpers.mjs';
import { poolFixture, doTask } from './fixtures/pool.mjs';
import { put, report } from './fixtures/common.mjs';
import { git } from '../lib/git.mjs';
import { nextAction, poolPlan } from '../lib/next.mjs';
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

// A failed shared attempt is held for a later round only when its rung already had its one more
// try. This stands for that: an earlier attempt of T-003 on rung 1. It reaches the hold mechanics
// directly.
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
  const r = drive(poolFixture());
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
// The words a pool attempt's packet starts its rule with.
const POOLED = 'This attempt runs at the same time as other tasks in this worktree.';
const NO_CHECKS_NOTE = 'The attempt before this one ran at the same time as other tasks and could not run its checks. This attempt runs alone, on the same model: run the check commands before you report, and deal with every failing check and finding listed under the earlier attempts.';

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
