import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, readdirSync, symlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpRepo, factory, startedRun, task, tasksFile, S1, S2, BASE_PROFILE } from './helpers.mjs';
import { cleanOutput, runChecker, fingerprint, checkTask, checkFinal, taskChecks, taskCheckCommands } from '../lib/check.mjs';
import { readJson } from '../lib/fsx.mjs';

const put = (root, rel, body = 'x') => {
  mkdirSync(join(root, rel, '..'), { recursive: true });
  writeFileSync(join(root, rel), body);
};
const scratch = () => mkdtempSync(join(tmpdir(), 'factory-check-'));

const PROFILE = {
  checkers: { cmd: { cmd: '{ref}', env: null, timeout_s: 30, alone: false } },
  environments: { local: { start: '', stop: '', health: '', recover: '' } },
};
const direct = (cmd, { profile = PROFILE, expect = 'pass', dir = scratch(), id = 'S-1' } = {}) =>
  runChecker(profile, { id, checker: 'cmd', ref: cmd }, { worktree: dir, artifactsDir: join(dir, '.art'), logPath: join(dir, '.logs', `${id}.log`), expect });

const sc = (s, ref, extra = {}) => ({ ...s, check: { checker: 'cmd', ref }, ...extra });

// A started run whose one task checks the given scenarios.
function setup({ scenarios = [S1], t = {}, profile = BASE_PROFILE, checks = [] } = {}) {
  const repo = tmpRepo({ 'a.txt': 'x' }, profile);
  const tasks = tasksFile([task('T-001', { touches: ['src/', '.once'], checks: scenarios.map((s) => s.id), ...t })], { checks });
  return startedRun(repo, { scenarios, tasks });
}

test('exit 0, 1 and 75 map to pass, fail and blocked', () => {
  assert.equal(direct('exit 0').result, 'pass');
  const f = direct('exit 1');
  assert.equal(f.result, 'fail');
  assert.equal(f.exit, 1);
  assert.equal(f.reran, true);
  const b = direct('exit 75');
  assert.equal(b.result, 'blocked');
  assert.equal(b.exit, 75);
});

test('a failure that passes on the immediate rerun is flaky and counts as pass', () => {
  const r = direct('test -f .once || { touch .once; exit 1; }');
  assert.equal(r.result, 'flaky');
  assert.equal(r.reran, true);
  const { runDir } = setup({ scenarios: [sc(S1, 'test -f .once || { touch .once; exit 1; }')] });
  const out = checkTask(runDir, 'T-001', 1);
  assert.equal(out.results[0].result, 'flaky');
  assert.equal(out.results[0].reran, true);
  assert.equal(out.verdict, 'pass');
});

test('S-10: a red-first check that passes before the build fails the check task', () => {
  const { runDir } = setup({ scenarios: [sc(S1, 'true', { red_first: true })], t: { role: 'check' } });
  const out = checkTask(runDir, 'T-001', 1);
  assert.equal(out.verdict, 'fail');
  assert.equal(out.results[0].reason, 'passes-before-build');
  assert.match(out.fingerprint, /^[0-9a-f]{40}$/);
});

test('a red-first check that fails is the wanted result for a check task', () => {
  const { runDir } = setup({ scenarios: [sc(S1, 'false', { red_first: true })], t: { role: 'check' } });
  const out = checkTask(runDir, 'T-001', 1);
  assert.equal(out.verdict, 'pass');
  assert.equal(out.results[0].result, 'fail');
  assert.equal(out.results[0].reason, 'red');
  assert.equal(out.results[0].reran, false);
  assert.equal(readJson(join(runDir, 'evidence', 'S-1.json')).result, 'fail');
});

test('a build task runs a red-first scenario expecting pass, and a check task runs C-n and plain scenarios expecting pass', () => {
  const build = setup({ scenarios: [sc(S1, 'false', { red_first: true })] });
  assert.equal(checkTask(build.runDir, 'T-001', 1).verdict, 'fail');
  const chk = setup({ scenarios: [sc(S1, 'true')], t: { role: 'check', checks: ['S-1', 'C-1'] }, checks: [{ id: 'C-1', checker: 'cmd', ref: 'false' }] });
  const out = checkTask(chk.runDir, 'T-001', 1);
  assert.deepEqual(out.results.map((r) => [r.id, r.result]), [['S-1', 'pass'], ['C-1', 'fail']]);
  assert.equal(out.verdict, 'fail');
});

test('blocked runs the recovery command once and tries again', () => {
  const dir = scratch();
  const withRecover = (recover) => ({
    checkers: { cmd: { cmd: '{ref}', env: 'local', timeout_s: 30 } },
    environments: { local: { start: '', stop: '', health: '', recover } },
  });
  const ok = direct('test -f .up || exit 75', { profile: withRecover('touch .up'), dir });
  assert.equal(ok.result, 'pass');
  const none = direct('test -f .never || exit 75', { profile: withRecover(''), dir: scratch() });
  assert.equal(none.result, 'blocked');
});

test('Review Focus 1: a hanging command is killed at timeout_s and its children die', () => {
  const profile = { ...PROFILE, checkers: { cmd: { cmd: '{ref}', env: null, timeout_s: 1 } } };
  const r = direct('sleep 31337 & sleep 31337', { profile });
  assert.equal(r.result, 'fail');
  assert.equal(r.reason, 'timeout');
  assert.ok(r.ms < 5000, `took ${r.ms}ms`);
  // A killed process can linger as a zombie for a few ms until init reaps it.
  let left = '';
  for (let i = 0; i < 20; i++) {
    left = spawnSync('pgrep', ['-fl', 'sleep 31337'], { encoding: 'utf8' }).stdout;
    if (!left) break;
    spawnSync('sleep', ['0.1']);
  }
  assert.equal(left, '', `left behind: ${left}`);
});

test('the same failure twice gives the same fingerprint despite different timings', () => {
  assert.equal(fingerprint('S-1', 1, 'took 12ms\nat /wt/a.js:10'), fingerprint('S-1', 1, 'took 931ms\nat /wt/a.js:27'));
  assert.notEqual(fingerprint('S-1', 1, 'x'), fingerprint('S-2', 1, 'x'));
  assert.notEqual(fingerprint('S-1', 1, 'x'), fingerprint('S-1', 2, 'x'));
  assert.equal(fingerprint('S-1', 1, 'at /w/a-1/f.js', '/w/a-1'), fingerprint('S-1', 1, 'at /w/b-2/f.js', '/w/b-2'));
});

test('the same failing task gives the same file fingerprint on a second attempt', () => {
  const { runDir } = setup({ scenarios: [sc(S1, 'echo failed in 12ms; exit 1')] });
  const a = checkTask(runDir, 'T-001', 1);
  const b = checkTask(runDir, 'T-001', 2);
  assert.equal(a.verdict, 'fail');
  assert.equal(a.fingerprint, b.fingerprint);
  assert.ok(existsSync(join(runDir, 'tasks', 'T-001', 'checks-2.json')));
  assert.ok(existsSync(a.results[0].log));
  assert.match(a.results[0].log, /checks-1[\\/]S-1\.log$/);
});

test('a standing check runs only when a changed file is under its paths', () => {
  const profile = { ...BASE_PROFILE, standing: [{ id: 'lint', checker: 'cmd', ref: 'true', paths: ['src/'] }, { id: 'docs', checker: 'cmd', ref: 'true', paths: ['docs/'] }] };
  const quiet = setup({ scenarios: [sc(S1, 'true')], profile });
  assert.deepEqual(checkTask(quiet.runDir, 'T-001', 1).standing, []);
  const busy = setup({ scenarios: [sc(S1, 'true')], profile, t: { touches: ['src/', 'docs/'] } });
  put(busy.worktree, 'src/t-001/x.js');
  const out = checkTask(busy.runDir, 'T-001', 1);
  assert.deepEqual(out.standing.map((s) => s.id), ['lint']);
  assert.equal(out.dirty, true);
  put(busy.worktree, 'docs/readme.md');
  assert.deepEqual(checkTask(busy.runDir, 'T-001', 2).standing.map((s) => s.id), ['lint', 'docs']);
});

test('an unhealthy environment is started once; if health still fails its checks are blocked unrun', () => {
  const dir = scratch();
  const starts = join(dir, 'starts');
  const profile = {
    checkers: { cmd: { cmd: '{ref}', env: 'local', timeout_s: 30 } },
    environments: { local: { start: `echo s >> ${starts}`, stop: '', health: 'false', recover: '' } },
  };
  const envs = new Map();
  const run = (id) => runChecker(profile, { id, checker: 'cmd', ref: `touch ran-${id}` }, { worktree: dir, artifactsDir: join(dir, '.a'), logPath: join(dir, '.l', id), expect: 'pass', envs });
  const [a, b] = [run('S-1'), run('S-2')];
  assert.equal(a.result, 'blocked');
  assert.equal(b.result, 'blocked');
  assert.equal(readFileSync(starts, 'utf8').trim().split('\n').length, 1);
  assert.equal(existsSync(join(dir, 'ran-S-1')) || existsSync(join(dir, 'ran-S-2')), false);

  const up = join(dir, 'up');
  const healed = { ...profile, environments: { local: { start: `touch ${up}`, stop: '', health: `test -f ${up}`, recover: '' } } };
  const r = runChecker(healed, { id: 'S-3', checker: 'cmd', ref: 'touch ran-S-3' }, { worktree: dir, artifactsDir: join(dir, '.a'), logPath: join(dir, '.l', 'S-3'), expect: 'pass', envs: new Map() });
  assert.equal(r.result, 'pass');
  assert.ok(existsSync(join(dir, 'ran-S-3')));
});

test('check --final writes evidence at head for every scenario with final true and dirty false', () => {
  const { runDir } = setup({ scenarios: [sc(S1, 'true'), sc(S2, 'true')] });
  const r = factory(['check', '--final', '--run', runDir]);
  assert.equal(r.code, 0, r.stderr);
  const { next, ...rest } = r.json;
  assert.deepEqual(rest, { verdict: 'pass', summary: [] });
  assert.equal(typeof next.action, 'string');
  const round = readJson(join(runDir, 'final', 'round-1.json'));
  assert.equal(round.round, 1);
  assert.equal(round.results.length, 2);
  for (const id of ['S-1', 'S-2']) {
    const ev = readJson(join(runDir, 'evidence', `${id}.json`));
    assert.equal(ev.scenario, id);
    assert.equal(ev.result, 'pass');
    assert.equal(ev.final, true);
    assert.equal(ev.dirty, false);
    assert.equal(ev.commit, round.commit);
    assert.match(ev.log, /final[\\/]round-1[\\/]/);
    assert.ok(existsSync(join(runDir, 'evidence', id)));
  }
  mkdirSync(join(runDir, 'final'), { recursive: true });
  writeFileSync(join(runDir, 'final', 'triage-1.json'), '{}');
  assert.equal(factory(['check', '--final', '--run', runDir]).code, 0);
  assert.ok(existsSync(join(runDir, 'final', 'round-2.json')));
});

test('check --final runs every scenario expecting pass and every standing check', () => {
  const profile = { ...BASE_PROFILE, standing: [{ id: 'tests', checker: 'cmd', ref: 'true', paths: ['src/'] }] };
  const { runDir } = setup({ scenarios: [sc(S1, 'false', { red_first: true })], profile });
  const r = factory(['check', '--final', '--run', runDir]);
  assert.equal(r.json.verdict, 'fail');
  assert.deepEqual(r.json.summary.map((s) => s.id), ['S-1']);
  const round = readJson(join(runDir, 'final', 'round-1.json'));
  assert.deepEqual(round.standing.map((s) => s.id), ['tests']);
});

test('an audit failure makes the task verdict fail even when every check passes', () => {
  const { runDir, worktree } = setup({ scenarios: [sc(S1, 'true')] });
  put(worktree, 'stray/file.txt');
  const r = factory(['check', 'T-001', '--attempt', '1', '--run', runDir]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.verdict, 'fail');
  assert.equal(typeof r.json.next.action, 'string');
  assert.equal(r.json.summary.at(-1).id, 'audit');
  const file = readJson(join(runDir, 'tasks', 'T-001', 'checks-1.json'));
  assert.deepEqual(file.audit.outside, ['stray/file.txt']);
  assert.equal(file.results[0].result, 'pass');
  assert.deepEqual(Object.keys(file).sort(), ['approved_head', 'attempt', 'audit', 'commit', 'dirty', 'fingerprint', 'questions', 'results', 'standing', 'task', 'tree', 'verdict']);
});

test('a task check summary carries the last 20 lines of a failing check', () => {
  const { runDir } = setup({ scenarios: [sc(S1, 'seq 1 50; exit 1')] });
  const r = factory(['check', 'T-001', '--run', runDir]);
  assert.equal(r.json.verdict, 'fail');
  assert.equal(r.json.summary[0].id, 'S-1');
  assert.equal(r.json.summary[0].output.split('\n').length, 20);
  assert.ok(r.json.summary[0].output.endsWith('50'));
  assert.deepEqual(readdirSync(join(runDir, 'tasks', 'T-001', 'checks-1')), ['S-1.log']);
});

test('an environment start that backgrounds a server leaves it running until health passes', () => {
  const dir = scratch();
  const marker = join(dir, 'server-up');
  const profile = {
    checkers: { cmd: { cmd: '{ref}', env: 'local', timeout_s: 30 } },
    environments: { local: { start: `(sleep 1; touch ${marker}) >/dev/null 2>&1 &`, stop: '', recover: '', health: `for i in 1 2 3 4 5 6 7 8 9 10; do test -f ${marker} && exit 0; sleep 0.5; done; exit 1` } },
  };
  const first = join(dir, 'first');
  // health fails at first call? the marker is absent, so start runs, then health waits for the backgrounded job.
  const r = runChecker(profile, { id: 'S-1', checker: 'cmd', ref: `touch ${first}` }, { worktree: dir, artifactsDir: join(dir, '.a'), logPath: join(dir, '.l', 'S-1'), expect: 'pass', envs: new Map() });
  assert.equal(r.result, 'pass');
  assert.ok(existsSync(first));
  assert.ok(existsSync(marker));
});

test('a timed-out checker is never rerun', () => {
  const dir = scratch();
  const profile = { ...PROFILE, checkers: { cmd: { cmd: '{ref}', env: null, timeout_s: 1 } } };
  const r = direct(`echo run >> ${join(dir, 'count')}; sleep 20`, { profile, dir });
  assert.equal(r.result, 'fail');
  assert.equal(r.reason, 'timeout');
  assert.equal(r.reran, false);
  assert.equal(readFileSync(join(dir, 'count'), 'utf8').trim().split('\n').length, 1);
});

test('checkTask and checkFinal refuse a changed lock, run nothing and write nothing', () => {
  const { runDir, worktree } = setup({ scenarios: [sc(S1, 'touch ran-marker')] });
  const p = join(runDir, 'scenarios.json');
  writeFileSync(p, readFileSync(p, 'utf8') + '\n ');
  assert.throws(() => checkTask(runDir, 'T-001', 1), /scenarios\.json/);
  assert.throws(() => checkFinal(runDir, 1), /scenarios\.json/);
  assert.equal(existsSync(join(worktree, 'ran-marker')), false);
  assert.equal(existsSync(join(runDir, 'tasks', 'T-001', 'checks-1.json')), false);
  assert.equal(existsSync(join(runDir, 'final', 'round-1.json')), false);
  assert.equal(existsSync(join(runDir, 'evidence', 'S-1.json')), false);
  const a = factory(['check', 'T-001', '--run', runDir]);
  const b = factory(['check', '--final', '--run', runDir]);
  assert.equal(a.code, 1);
  assert.equal(b.code, 1);
  assert.match(a.stderr, /scenarios\.json/);
});

test('an unhealthy environment writes its reason into the log', () => {
  const dir = scratch();
  const profile = { checkers: { cmd: { cmd: '{ref}', env: 'local', timeout_s: 30 } }, environments: { local: { start: '', stop: '', health: 'false', recover: '' } } };
  const r = runChecker(profile, { id: 'S-1', checker: 'cmd', ref: 'true' }, { worktree: dir, artifactsDir: join(dir, '.a'), logPath: join(dir, '.l', 'S-1.log'), expect: 'pass', envs: new Map() });
  assert.equal(r.result, 'blocked');
  assert.match(readFileSync(r.log, 'utf8'), /unhealthy/);
});

test('only scenarios get evidence/<id>/ directories; other checks keep artifacts beside their logs', () => {
  const profile = { ...BASE_PROFILE, standing: [{ id: 'lint', checker: 'cmd', ref: 'true', paths: ['src/'] }] };
  const { runDir, worktree } = setup({ scenarios: [sc(S1, 'true')], profile, t: { checks: ['S-1', 'C-1'] }, checks: [{ id: 'C-1', checker: 'cmd', ref: 'true' }] });
  put(worktree, 'src/t-001/x.js');
  checkTask(runDir, 'T-001', 1);
  assert.deepEqual(readdirSync(join(runDir, 'evidence')).sort(), ['S-1', 'S-1.json']);
});

test('fingerprint drops a trailing empty line first and replaces the worktree realpath too', () => {
  const lines = Array.from({ length: 25 }, (_, i) => `line ${i}x`).join('\n');
  assert.equal(fingerprint('S-1', 1, lines + '\n'), fingerprint('S-1', 1, lines));
  const real = scratch();
  const link = real + '-link';
  symlinkSync(real, link);
  assert.equal(fingerprint('S-1', 1, `at ${realpathSync(link)}/a.js`, link), fingerprint('S-1', 1, 'at <wt>/a.js'));
  assert.equal(fingerprint('S-1', 1, `at ${link}/a.js`, link), fingerprint('S-1', 1, 'at <wt>/a.js'));
});

test('checkTask and taskCheckCommands share one list of the checks of a task', () => {
  const c1 = { id: 'C-1', checker: 'cmd', ref: 'echo c1' };
  const { runDir } = setup({
    scenarios: [S1, S2], checks: [c1],
    t: { role: 'check', checks: ['S-1', 'C-1', 'S-2'] },
  });
  const items = taskChecks(runDir, 'T-001');
  assert.deepEqual(items.map((i) => i.check.id), ['S-1', 'C-1', 'S-2']);
  assert.deepEqual(items.map((i) => i.check.scenario === true), [true, false, true]);
  const cmds = taskCheckCommands(runDir, 'T-001', 1);
  assert.deepEqual(cmds.map((c) => c.id), ['S-1', 'C-1', 'S-2']);
  assert.equal(cmds[1].command, 'echo c1');
  const ran = checkTask(runDir, 'T-001', 1);
  assert.deepEqual(ran.results.map((r) => r.id), cmds.map((c) => c.id));
});

test('dirty and standing checks are measured against approved_head, so a worker commit still counts', () => {
  const { runDir, worktree } = setup();
  put(worktree, 'src/t-001/a.js');
  spawnSync('git', ['add', '-A'], { cwd: worktree });
  spawnSync('git', ['commit', '-q', '-m', 'worker'], { cwd: worktree });
  const r = checkTask(runDir, 'T-001', 1);
  assert.equal(r.dirty, true);
  assert.equal(r.audit.head_moved, true);
  assert.equal(r.verdict, 'fail');
  assert.equal(r.standing.length, 1);
});

// Two tasks on one red-first scenario: T-001 writes its test, T-002 builds it. The standing
// suite fails until the feature is built, as a project's real test suite would.
function redFirstPair({ approveCheck = false, reconcilePending = false } = {}) {
  const profile = { ...BASE_PROFILE, standing: [{ id: 'suite', checker: 'cmd', ref: 'exit 1', paths: ['test/', 'src/', 'lib/'] }] };
  const repo = tmpRepo({ 'a.txt': 'x' }, profile);
  const s1 = sc(S1, 'exit 1', { red_first: true });
  const s2 = sc(S2, 'true');
  const tasks = tasksFile([
    task('T-001', { role: 'check', touches: ['test/'], checks: ['S-1'] }),
    task('T-002', { touches: ['src/'], checks: ['S-1'], after: ['T-001'] }),
    task('T-003', { touches: ['lib/'], checks: ['S-2'] }),
    ...(reconcilePending ? [task('T-004', { role: 'reconcile', touches: ['test/'], checks: ['S-1'], after: ['T-002'] })] : []),
  ]);
  const r = startedRun(repo, { scenarios: [s1, s2], tasks });
  if (approveCheck) {
    mkdirSync(join(r.runDir, 'tasks', 'T-001'), { recursive: true });
    writeFileSync(join(r.runDir, 'tasks', 'T-001', 'done.json'), JSON.stringify({ state: 'approved', commit: 'abc' }));
  }
  return r;
}

test('a red-first check task skips the standing checks and says why; the skip does not fail it', () => {
  const { runDir, worktree } = redFirstPair();
  put(worktree, 'test/s1.sh');
  const out = checkTask(runDir, 'T-001', 1);
  assert.deepEqual(out.standing.map((s) => [s.id, s.result]), [['suite', 'skipped']]);
  assert.match(out.standing[0].reason, /red-first check task/);
  assert.notEqual(out.verdict, 'fail');
});

test('while a red-first scenario has its test approved but its build pending, other tasks skip the standing checks', () => {
  const { runDir, worktree } = redFirstPair({ approveCheck: true });
  put(worktree, 'lib/x.js');
  const out = checkTask(runDir, 'T-003', 1);
  assert.deepEqual(out.standing.map((s) => [s.id, s.result]), [['suite', 'skipped']]);
  assert.match(out.standing[0].reason, /S-1/);
  assert.equal(out.verdict, 'pass');
});

test('the build task that makes the red-first test pass runs the standing checks', () => {
  const { runDir, worktree } = redFirstPair({ approveCheck: true });
  put(worktree, 'src/x.js');
  const out = checkTask(runDir, 'T-002', 1);
  assert.deepEqual(out.standing.map((s) => [s.id, s.result]), [['suite', 'fail']]);
  assert.equal(out.verdict, 'fail');
});

test('with no red-first test waiting on its build, every task runs the standing checks', () => {
  const { runDir, worktree } = redFirstPair();
  put(worktree, 'lib/x.js');
  assert.deepEqual(checkTask(runDir, 'T-003', 1).standing.map((s) => [s.id, s.result]), [['suite', 'fail']]);
});

test('a reconcile task expects its checks to pass, a red-first one too', () => {
  const { runDir } = setup({ scenarios: [sc(S1, 'true', { red_first: true })], t: { role: 'reconcile' } });
  assert.deepEqual(taskChecks(runDir, 'T-001').map((c) => c.expect), ['pass']);
  assert.equal(checkTask(runDir, 'T-001', 1).verdict, 'pass');
});

test('a reconcile task still to run is not a build that a red-first test waits for', () => {
  const { runDir, worktree } = redFirstPair({ approveCheck: true, reconcilePending: true });
  mkdirSync(join(runDir, 'tasks', 'T-002'), { recursive: true });
  writeFileSync(join(runDir, 'tasks', 'T-002', 'done.json'), JSON.stringify({ state: 'approved', commit: 'abc' }));
  put(worktree, 'lib/x.js');
  assert.deepEqual(checkTask(runDir, 'T-003', 1).standing.map((s) => [s.id, s.result]), [['suite', 'fail']]);
});

test('exit 76 is a question: not rerun, not recovered', () => {
  const q = direct('echo "which wording is right?"; exit 76');
  assert.equal(q.result, 'question');
  assert.equal(q.exit, 76);
  assert.equal(q.reran, false);
  assert.equal(q.reason, null);
});

test('a question before the build is not a red test: it fails with question-before-build', () => {
  const r = direct('exit 76', { expect: 'fail' });
  assert.equal(r.result, 'fail');
  assert.equal(r.reason, 'question-before-build');
  const { runDir } = setup({ scenarios: [sc(S1, 'exit 76', { red_first: true })], t: { role: 'check' } });
  const out = checkTask(runDir, 'T-001', 1);
  assert.equal(out.verdict, 'fail');
  assert.deepEqual(out.questions, []);
});

test('a task with one pass and one question still has verdict pass, and lists the question', () => {
  const { runDir } = setup({ scenarios: [sc(S1, 'true'), sc(S2, 'echo need a ruling; exit 76')] });
  const out = checkTask(runDir, 'T-001', 1);
  assert.deepEqual(out.results.map((r) => r.result), ['pass', 'question']);
  assert.equal(out.verdict, 'pass');
  assert.equal(out.questions.length, 1);
  assert.equal(out.questions[0].id, 'S-2');
  assert.match(out.questions[0].output, /need a ruling/);
});

test('a final round with a question has verdict pass and writes evidence result question', () => {
  const { runDir } = setup({ scenarios: [sc(S1, 'echo hmm; exit 76')] });
  const out = checkFinal(runDir, 1);
  assert.equal(out.verdict, 'pass');
  assert.equal(readJson(join(runDir, 'evidence', 'S-1.json')).result, 'question');
});

test('cleanOutput keeps text, newlines and tabs and drops escapes, control and bidi characters', () => {
  assert.equal(cleanOutput('line one\n\tcafé naïve 日本\nend'), 'line one\n\tcafé naïve 日本\nend');
  assert.equal(cleanOutput('\u001b[31;1mred\u001b[0m'), 'red');
  assert.equal(cleanOutput('a\u001b]0;title\u0007b\u001b]8;;x\u001b\\c'), 'abc');
  assert.equal(cleanOutput('a\u0000b\u0007c\u0008d\u000be\u001ff\u007fg\u0085h\u009fi'), 'abcdefghi');
  assert.equal(cleanOutput('a\u202ab\u202ec\u2066d\u2069e'), 'abcde');
});
