import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { replayReviews, formatSummary } from '../tools/review-replay.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const TOOL = join(HERE, '..', 'tools', 'review-replay.mjs');
const WORKTREE = '/nowhere/factory/worktrees/demo/run-1';
const MISSING_TREE = '0123456789012345678901234567890123456789';

const temp = (name) => mkdtempSync(join(tmpdir(), `review-replay-${name}-`));

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

const finding = (n) => ({ cites: `S-${n}`, change: `Recorded change ${n}.`, repeats: false });

// A repository holding one tree per attempt, and a run folder in the shapes a real run leaves.
// Each tree's `marker.txt` names its attempt, so a test can tell what was restored.
function fixture() {
  const repo = temp('repo');
  git(repo, 'init', '-q');
  const run = temp('run');
  const out = join(temp('out'), 'out');
  writeFileSync(join(run, 'run.json'), JSON.stringify({ run_id: 'run-1', worktree: WORKTREE }));
  const attempt = (id, k, verdict, findings, { tree } = {}) => {
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src', 'marker.txt'), `${id}-${k}\n`);
    git(repo, 'add', '-A');
    const real = git(repo, 'write-tree');
    const dir = join(run, 'tasks', id);
    mkdirSync(join(dir, `checks-${k}`), { recursive: true });
    const log = join(dir, `checks-${k}`, 'C-1.log');
    writeFileSync(log, 'ok\n');
    writeFileSync(join(dir, `checks-${k}.json`), JSON.stringify({ tree: tree ?? real, results: [{ id: 'C-1', log }] }));
    writeFileSync(join(dir, `review-${k}.json`), JSON.stringify({ verdict, findings, question: null, tree: tree ?? real }));
    writeFileSync(join(dir, `review-packet-${k}.md`), `Attempt ${id}-${k}\n\n- Worktree: ${WORKTREE}\n\nOpen ${WORKTREE}/src/marker.txt. Log: ${log}\n`);
  };
  attempt('T-001', 1, 'request-changes', [finding(1), finding(2)]);
  attempt('T-002', 1, 'request-changes', [finding(3)]);
  attempt('T-003', 1, 'request-changes', [finding(4)]);
  attempt('T-004', 1, 'approve', []);
  attempt('T-005', 1, 'approve', []);
  attempt('T-006', 1, 'approve', []);
  attempt('T-007', 1, 'approve', [finding(5)]);
  attempt('T-008', 1, 'open-question', []);
  attempt('T-009', 1, 'approve', [], { tree: MISSING_TREE });
  return { repo, run, out };
}

const APPROVE = { verdict: 'approve', findings: [], question: null };
const CHANGES = { verdict: 'request-changes', findings: [{ cites: 'S-1', change: 'Replayed change.', repeats: false }], question: null };
const fenced = (o) => `Here it is.\n\n\`\`\`json\n${JSON.stringify(o)}\n\`\`\`\n`;
const envelope = (result, extra = {}) => ({ code: 0, stderr: '', stdout: JSON.stringify({ type: 'result', is_error: false, result, ...extra }) });

// Stands in for `claude`. `review(id)` answers a reviewer call and `judge()` a judge call;
// each may return a whole reply ({code, stdout}), an object to send as JSON, or throw.
function fake({ review = () => APPROVE, judge = () => ({ matched: [1], new: 0 }) } = {}) {
  const calls = [];
  const runClaude = async (call) => {
    const isReview = call.args.includes('--agent');
    const seen = { ...call, isReview };
    let id = null;
    if (isReview) {
      const packetPath = /^Your packet is (.+)\. Read it and do exactly what it says\.$/.exec(call.args[1])[1];
      seen.packetPath = packetPath;
      seen.packet = readFileSync(packetPath, 'utf8');
      id = readFileSync(join(call.cwd, 'src', 'marker.txt'), 'utf8').trim();
      seen.id = id;
    }
    calls.push(seen);
    const got = isReview ? review(id) : judge(call);
    return typeof got.stdout === 'string' ? got : envelope(fenced(got));
  };
  return { calls, runClaude };
}

const go = (fx, runClaude, extra = {}) => replayReviews({ ...fx, model: 'sonnet', runClaude, ...extra });
const addDirs = (args) => args.flatMap((a, i) => (args[i - 1] === '--add-dir' ? [a] : []));
const result = (fx, key, model = 'sonnet') => JSON.parse(readFileSync(join(fx.out, key, `${model}.json`), 'utf8'));

test('takes send-backs and clean approvals only, and counts a missing tree', async () => {
  const fx = fixture();
  const { calls, runClaude } = fake();
  const summary = await go(fx, runClaude);
  assert.deepEqual(calls.map((c) => c.id).sort(), ['T-001-1', 'T-002-1', 'T-003-1', 'T-004-1', 'T-005-1', 'T-006-1']);
  assert.equal(summary.sampled.back, 3);
  assert.equal(summary.sampled.clean, 3);
  assert.equal(summary.missing_tree, 1);
});

test('the sample is fixed by the seed and respects --back, --clean and --only', async () => {
  const fx = fixture();
  const ids = async (extra) => {
    const { calls, runClaude } = fake();
    await go({ ...fx, out: temp('s') }, runClaude, extra);
    return calls.map((c) => c.id);
  };
  const first = await ids({ back: 2, clean: 1, seed: 7 });
  assert.equal(first.length, 3);
  assert.deepEqual(await ids({ back: 2, clean: 1, seed: 7 }), first);
  const backs = first.filter((id) => id < 'T-004');
  assert.equal(backs.length, 2);
  assert.deepEqual(await ids({ back: 2, clean: 3, seed: 7, only: 'back' }), backs);
  assert.deepEqual((await ids({ back: 2, clean: 1, seed: 7, only: 'clean' })), first.filter((id) => id >= 'T-004'));
  const bySeed = new Set();
  for (let seed = 1; seed <= 12; seed++) bySeed.add((await ids({ back: 1, clean: 0, seed })).join());
  assert.ok(bySeed.size > 1, 'the seed changes the sample');
});

test('hands the reviewer the packet with the worktree replaced, on the asked model, as a real run does', async () => {
  const fx = fixture();
  const { calls, runClaude } = fake();
  await go(fx, runClaude, { back: 1, clean: 0, timeoutS: 5 });
  const [call] = calls;
  const key = call.id;
  const tree = join(fx.out, 'trees', key);
  assert.equal(call.cwd, tree);
  assert.equal(call.timeoutMs, 5000);
  assert.ok(!call.packet.includes(WORKTREE));
  assert.ok(call.packet.includes(`- Worktree: ${tree}\n`));
  assert.ok(call.packet.includes(`Open ${tree}/src/marker.txt`));
  assert.equal(readFileSync(join(fx.out, key, 'packet.md'), 'utf8'), call.packet);
  const after = (flag) => call.args[call.args.indexOf(flag) + 1];
  assert.equal(after('--agent'), 'ak-skills:reviewer');
  assert.equal(after('--model'), 'sonnet');
  assert.equal(after('--output-format'), 'json');
  assert.ok(existsSync(join(after('--plugin-dir'), 'agents', 'reviewer.md')));
});

test('opens to the reviewer the tree, the packet and the check logs, never a recorded answer', async () => {
  const fx = fixture();
  const { calls, runClaude } = fake();
  await go(fx, runClaude, { back: 1, clean: 0 });
  const [call] = calls;
  const task = call.id.slice(0, 5);
  assert.deepEqual(addDirs(call.args).sort(), [call.cwd, dirname(call.packetPath), join(fx.run, 'tasks', task, 'checks-1')].sort());
  assert.deepEqual(readdirSync(dirname(call.packetPath)), ['packet.md']);
});

test('opens the evidence folder when the packet names it', async () => {
  const fx = fixture();
  const evidence = join(fx.run, 'evidence');
  mkdirSync(evidence);
  const packet = join(fx.run, 'tasks', 'T-001', 'review-packet-1.md');
  writeFileSync(packet, `${readFileSync(packet, 'utf8')}Pictures: ${evidence}/S-1/final.png\n`);
  const { calls, runClaude } = fake();
  await go(fx, runClaude, { back: 3, clean: 0 });
  for (const call of calls) assert.equal(addDirs(call.args).includes(evidence), call.id === 'T-001-1', call.id);
});

test('the restored tree is there while claude runs and gone afterwards, also when it throws', async () => {
  const fx = fixture();
  const trees = [];
  const summary = await go(fx, async (call) => {
    assert.ok(existsSync(join(call.cwd, 'src', 'marker.txt')));
    trees.push(call.cwd);
    if (trees.length === 1) throw new Error('boom');
    return envelope(fenced(APPROVE));
  });
  assert.equal(trees.length, 6);
  for (const tree of trees) assert.ok(!existsSync(tree), tree);
  assert.deepEqual(readdirSync(join(fx.out, 'trees')), []);
  assert.equal(summary.errors, 1);
});

test('writes each result with the recorded and replayed review, cost and duration', async () => {
  const fx = fixture();
  const { runClaude } = fake({ review: () => envelope(fenced(CHANGES), { total_cost_usd: 0.25, duration_ms: 900, modelUsage: { 'claude-sonnet-x': { outputTokens: 50 } } }) });
  await go(fx, runClaude, { back: 3, clean: 0 });
  assert.deepEqual(result(fx, 'T-002-1'), {
    task: 'T-002', attempt: 1, group: 'back',
    recorded: { verdict: 'request-changes', findings: [finding(3)] },
    replay: { verdict: 'request-changes', findings: CHANGES.findings },
    cost_usd: 0.25, duration_ms: 900, models: ['claude-sonnet-x'],
  });
});

test('a reply from another model than the one asked for is an error', async () => {
  const fx = fixture();
  const { runClaude } = fake({ review: () => envelope(fenced(APPROVE), { modelUsage: { 'claude-opus-x': { outputTokens: 500 }, 'claude-sonnet-x': { outputTokens: 5 } } }) });
  const summary = await go(fx, runClaude, { back: 1, clean: 0 });
  assert.equal(summary.errors, 1);
});

test('a reply that is no review is an error and the others still run; only errors run again', async () => {
  const fx = fixture();
  const bad = {
    'T-001-1': { code: 0, stderr: '', stdout: 'not json' },
    'T-002-1': { code: 1, stderr: 'overloaded', stdout: '' },
    'T-003-1': envelope('I could not decide.'),
    'T-004-1': envelope(fenced({ verdict: 'maybe', findings: [] })),
    'T-005-1': envelope(fenced(APPROVE), { is_error: true }),
  };
  const first = fake({ review: (id) => bad[id] ?? APPROVE });
  const summary = await go(fx, first.runClaude);
  assert.equal(first.calls.length, 6);
  assert.equal(summary.errors, 5);
  assert.match(result(fx, 'T-002-1').error, /overloaded/);
  assert.equal(result(fx, 'T-006-1').error, undefined);

  const second = fake();
  const again = await go(fx, second.runClaude);
  assert.deepEqual(second.calls.map((c) => c.id).sort(), Object.keys(bad));
  assert.equal(again.errors, 0);
});

test('the judge is called only for send-backs whose replay has findings, and once', async () => {
  const fx = fixture();
  const review = (id) => (['T-001-1', 'T-004-1'].includes(id) ? CHANGES : APPROVE);
  const first = fake({ review });
  await go(fx, first.runClaude);
  assert.equal(first.calls.filter((c) => !c.isReview).length, 0);

  // A judge added on a second run judges what is already there.
  const broken = fake({ review, judge: () => ({ code: 0, stderr: '', stdout: 'no' }) });
  const failed = await go(fx, broken.runClaude, { judge: 'opus' });
  assert.equal(broken.calls.length, 1);
  assert.equal(result(fx, 'T-001-1').judge, undefined);
  assert.equal(failed.judge.errors, 1);

  const second = fake({ review, judge: () => ({ matched: [2, 2, 9], new: 1 }) });
  await go(fx, second.runClaude, { judge: 'opus' });
  assert.equal(second.calls.length, 1);
  const [call] = second.calls;
  assert.ok(!call.args.includes('--agent'));
  assert.equal(call.args[call.args.indexOf('--model') + 1], 'opus');
  assert.match(call.args[1], /1\. .*Recorded change 1\.\n2\. .*Recorded change 2\./);
  assert.match(call.args[1], /1\. .*Replayed change\./);
  assert.deepEqual(result(fx, 'T-001-1').judge, { matched: [2], new: 1 });

  const third = fake({ review });
  await go(fx, third.runClaude, { judge: 'opus' });
  assert.equal(third.calls.length, 0);
});

test('the summary counts send-backs, clean approvals and matched findings', async () => {
  const fx = fixture();
  const review = (id) => (['T-001-1', 'T-002-1', 'T-004-1'].includes(id) ? CHANGES : APPROVE);
  const judge = (call) => ({ matched: call.args[1].includes('Recorded change 1.') ? [1] : [], new: 1 });
  const summary = await go(fx, fake({ review, judge }).runClaude, { judge: 'opus' });
  assert.deepEqual(summary, {
    model: 'sonnet', seed: 1, missing_tree: 1,
    sampled: { back: 3, clean: 3 },
    errors: 0,
    back_sent_back: { count: 2, of: 3 },
    clean_approved: { count: 2, of: 3 },
    judge: { model: 'opus', errors: 0, back_matched: { count: 1, of: 3 }, findings_matched: { count: 1, of: 4 } },
  });
  assert.deepEqual(JSON.parse(readFileSync(join(fx.out, 'summary-sonnet.json'), 'utf8')), summary);
  const printed = formatSummary(summary);
  assert.match(printed, /back attempts sent back\s+2 of 3/);
  assert.match(printed, /clean attempts approved\s+2 of 3/);
  assert.match(printed, /recorded findings matched\s+1 of 4/);
});

test('the command line refuses missing and bad flags before doing anything', () => {
  for (const args of [[], ['--run', 'a', '--repo', 'b', '--model', 'm'], ['--run', 'a', '--repo', 'b', '--model', 'm', '--out', 'o', '--only', 'all']]) {
    const r = spawnSync('node', [TOOL, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /usage: review-replay\.mjs/);
  }
});
