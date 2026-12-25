import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drive, cleanup } from './drive.mjs';
import { factory, startedRun, fakeAttempt, tmpRepo, task, tasksFile, BASE_PROFILE } from './helpers.mjs';
import * as happy from './fixtures/happy.mjs';
import { USAGE_FILE, usageFromFlags, recordUsage, taskTokens, usageTotals } from '../lib/usage.mjs';
import { isFactoryOwned } from '../lib/owned.mjs';

after(() => cleanup());

const lines = (path) => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const usageOf = (r) => lines(join(r.runDir, USAGE_FILE));
const logOf = (r) => lines(join(r.runDir, 'log.jsonl'));
const statusOf = (r) => factory(['status', '--run', r.runDir]);

// A stand-in for a harness: each agent kind reports its own number, plus one for each earlier
// report, so no two reports are alike. `calls` keeps what it reported.
function reporter(base) {
  const calls = [];
  const usage = (a) => {
    const tokens = base[a.agent];
    if (tokens === undefined) return null;
    const u = { tokens: tokens + calls.length, tool_uses: 3, duration_ms: 1000 + calls.length };
    calls.push({ agent: a.agent, task: a.task ?? null, attempt: a.attempt ?? null, ...u });
    return u;
  };
  return { calls, usage };
}

test('a run whose agents report usage ends as it would without, and the numbers are carried', () => {
  const plain = drive(happy);
  const { calls, usage } = reporter({ worker: 1000, reviewer: 200, planner: 5000 });
  const r = drive({ ...happy, usage });
  assert.equal(r.actions.at(-1).action, plain.actions.at(-1).action);
  assert.equal(JSON.parse(readFileSync(join(r.runDir, 'run.json'), 'utf8')).end_state, 'verified');
  const used = usageOf(r);
  assert.equal(used.length, calls.length);
  const roleOf = { worker: 'worker', reviewer: 'reviewer', planner: 'planner' };
  used.forEach((u, i) => {
    assert.equal(u.role, roleOf[calls[i].agent]);
    assert.equal(u.tokens, calls[i].tokens);
    assert.equal(u.tool_uses, 3);
    assert.equal(u.duration_ms, calls[i].duration_ms);
    if (u.role === 'worker') {
      assert.equal(u.task, calls[i].task);
      assert.equal(u.attempt, calls[i].attempt);
      const rung = Number(/^<!-- rung: (\d+) -->/.exec(readFileSync(join(r.runDir, 'tasks', u.task, `packet-${u.attempt}.md`), 'utf8'))[1]);
      assert.equal(u.model, BASE_PROFILE.ladder[rung - 1]);
    }
    if (u.role === 'planner') assert.equal(u.model, 'opus');
    if (u.role === 'reviewer') assert.equal(u.model, r.actions.find((a) => a.agent === 'reviewer' && a.task === u.task && a.attempt === u.attempt).model);
  });
  assert.ok(used.some((u) => u.role === 'worker') && used.some((u) => u.role === 'reviewer') && used.some((u) => u.role === 'planner'));
  // Each approved line carries the sum for its task.
  const approved = logOf(r).filter((l) => l.state === 'approved');
  assert.ok(approved.length >= 2);
  for (const l of approved) {
    const sum = used.filter((u) => u.task === l.task).reduce((n, u) => n + u.tokens, 0);
    assert.ok(sum > 0);
    assert.equal(l.tokens, sum);
  }
  // The body ends with the totals.
  const total = used.reduce((n, u) => n + u.tokens, 0);
  const body = readFileSync(join(r.runDir, 'pr-body.md'), 'utf8');
  const at = body.indexOf('## Tokens');
  assert.ok(at > 0);
  const section = body.slice(at);
  assert.ok(section.includes(`${total.toLocaleString('en-US')} tokens reported by ${used.length} agent returns.`));
  assert.match(section, /\n- By role: .*planner/);
  assert.match(section, /\n- By model: .*opus/);
  assert.ok(section.trimEnd().endsWith('An agent return that reported no usage is not counted, and nothing is estimated.'));
  // Status shows the same.
  const st = statusOf(r);
  assert.equal(st.json.usage.tokens, total);
  assert.equal(st.json.usage.reports, used.length);
  assert.match(st.stdout, new RegExp(`\\ntokens: ${total.toLocaleString('en-US')} tokens reported by`));
});

test('usageFromFlags reads whole numbers and says what it drops', () => {
  assert.deepEqual(usageFromFlags({}), { usage: null, notes: [] });
  assert.deepEqual(usageFromFlags({ tokens: '1200' }), { usage: { tokens: 1200, tool_uses: null, duration_ms: null }, notes: [] });
  assert.deepEqual(usageFromFlags({ tokens: '1200', 'tool-uses': '7', 'duration-ms': '3400' }).usage, { tokens: 1200, tool_uses: 7, duration_ms: 3400 });
  for (const bad of ['abc', '-5', '1.5', '', '1e3', ' 7']) {
    assert.deepEqual(usageFromFlags({ tokens: bad }), { usage: null, notes: ['usage not recorded: --tokens must be a whole number'] });
  }
  assert.deepEqual(usageFromFlags({ tokens: true }), { usage: null, notes: ['usage not recorded: --tokens must be a whole number'] });
  assert.deepEqual(usageFromFlags({ tokens: '99999999999999999999' }).usage, null);
  assert.deepEqual(usageFromFlags({ 'tool-uses': '3' }), { usage: null, notes: ['usage not recorded: --tokens is missing'] });
  assert.deepEqual(usageFromFlags({ 'duration-ms': '3' }), { usage: null, notes: ['usage not recorded: --tokens is missing'] });
  assert.deepEqual(usageFromFlags({ tokens: '5', 'tool-uses': 'x', 'duration-ms': '9' }), {
    usage: { tokens: 5, tool_uses: null, duration_ms: 9 }, notes: ['--tool-uses dropped: it must be a whole number'],
  });
  assert.deepEqual(usageFromFlags({ tokens: '5', 'duration-ms': true }).notes, ['--duration-ms dropped: it must be a whole number']);
});

function scratch() { return mkdtempSync(join(tmpdir(), 'factory-usage-')); }
const who = (over = {}) => ({ kind: 'check', role: 'worker', model: 'haiku', task: 'T-001', attempt: 1, ...over });
const rep = (tokens, over = {}) => ({ tokens, tool_uses: 2, duration_ms: 10, ...over });

// A started run with one task at attempt 1, whose packet is at rung 2.
function attempted() {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const tasks = tasksFile([task('T-001', { touches: ['src/'], checks: ['S-1'] })]);
  const run = startedRun(repo, { tasks });
  fakeAttempt(run.runDir, 'T-001', 1, { rung: 2 });
  return run;
}

test('factory check records the usage it is given, and never lets a bad flag change its outcome', () => {
  const { runDir } = attempted();
  const base = ['check', 'T-001', '--attempt', '1', '--run', runDir];
  const plain = factory(base);
  assert.equal(existsSync(join(runDir, USAGE_FILE)), false);
  const bad = factory([...base, '--tokens', 'abc']);
  assert.equal(bad.code, plain.code);
  assert.equal(bad.json.verdict, plain.json.verdict);
  assert.equal(existsSync(join(runDir, USAGE_FILE)), false);
  assert.match(bad.stderr, /usage: usage not recorded: --tokens must be a whole number/);
  const good = factory([...base, '--tokens', '1200', '--tool-uses', '7', '--duration-ms', '3400']);
  assert.equal(good.code, plain.code);
  const used = lines(join(runDir, USAGE_FILE));
  assert.equal(used.length, 1);
  assert.deepEqual({ ...used[0], at: null }, { at: null, kind: 'check', role: 'worker', model: BASE_PROFILE.ladder[1], task: 'T-001', attempt: 1, tokens: 1200, tool_uses: 7, duration_ms: 3400 });
  factory([...base, '--tokens', '1200', '--tool-uses', '7', '--duration-ms', '3400']);
  assert.equal(lines(join(runDir, USAGE_FILE)).length, 1);
});

test('usage.jsonl is a file only the CLI writes', () => {
  assert.equal(isFactoryOwned('usage.jsonl'), true);
});

test('a damaged usage file is read past: bad lines are left out, nothing throws and the file is not rewritten', () => {
  const dir = scratch();
  try {
    recordUsage(dir, who(), rep(100));
    const path = join(dir, USAGE_FILE);
    const damaged = `${readFileSync(path, 'utf8')}not json\n{"task":"T-001","tokens":"many"}\n[1]\n{"task":"T-001","role":"worker","tokens":25}\n{"task":"T-001","tok`;
    writeFileSync(path, damaged);
    assert.equal(taskTokens(dir, 'T-001'), 125);
    assert.equal(usageTotals(dir).tokens, 125);
    assert.equal(usageTotals(dir).reports, 2);
    assert.equal(readFileSync(path, 'utf8'), damaged);
    // A new report still lands after the damage.
    assert.equal(recordUsage(dir, who({ attempt: 2 }), rep(5)), true);
    assert.equal(taskTokens(dir, 'T-001'), 130);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
