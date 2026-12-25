import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, statSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpRepo, factory, startedRun, seedRun, task, tasksFile, BASE_PROFILE, LOCKED, S1, S2, fakeAttempt } from './helpers.mjs';
import { computeGate, writeGate } from '../lib/gate.mjs';
import { statusText } from '../lib/status.mjs';
import { nextAction } from '../lib/next.mjs';
import { loadRun, saveRun, approvedHead } from '../lib/runs.mjs';
import { head } from '../lib/git.mjs';
import { appendDecision } from '../lib/record.mjs';

const putJson = (p, v) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(v, null, 2) + '\n'); };
const read = (p) => readFileSync(p, 'utf8');
const readJ = (p) => JSON.parse(read(p));

// A started run with the given tasks, all approved, every scenario's evidence final and clean,
// and a passing final round. Parts are then spoiled by each test.
function setup({ scenarios = [S1], tasks = [task('T-001', { touches: ['src/'] })], profile = BASE_PROFILE, approve = true } = {}) {
  const repo = tmpRepo({ 'src/keep.txt': 'keep\n' }, profile);
  const r = startedRun(repo, { scenarios, tasks: tasksFile(tasks) });
  const { runDir, worktree } = r;
  const run = loadRun(runDir);
  const sha = head(worktree);
  if (approve) for (const t of tasks) {
    fakeAttempt(runDir, t.id, 1, { report: true, checks: true, review: 'approve' });
    putJson(join(runDir, 'tasks', t.id, 'done.json'), { state: 'approved', commit: sha });
  }
  for (const s of scenarios) evidence(runDir, s.id, { commit: sha });
  putJson(join(runDir, 'final', 'round-1.json'), { round: 1, commit: sha, results: [], standing: [{ id: 'tests', result: 'pass' }], verdict: 'pass' });
  return { ...r, run, sha, repo };
}
const evidence = (runDir, id, o = {}) => putJson(join(runDir, 'evidence', `${id}.json`), { scenario: id, result: 'pass', commit: null, dirty: false, final: true, time: 'now', exit: 0, log: null, ...o });

test('S-9: evidence recorded before a later commit is not counted', () => {
  const { runDir, sha } = setup();
  evidence(runDir, 'S-1', { commit: 'a'.repeat(40) });
  const g = computeGate(runDir);
  assert.equal(g.evidence[0].counted, false);
  assert.notEqual(g.state, 'verified');
  assert.ok(g.outstanding.some((o) => o.kind === 'scenario' && o.id === 'S-1'));
  evidence(runDir, 'S-1', { commit: sha });
  assert.equal(computeGate(runDir).state, 'verified');
});

test('evidence that is not final, or dirty, or failing is not counted', () => {
  for (const o of [{ final: false }, { dirty: true }, { result: 'fail' }, { result: 'blocked' }]) {
    const { runDir, sha } = setup();
    evidence(runDir, 'S-1', { commit: sha, ...o });
    const g = computeGate(runDir);
    assert.equal(g.evidence[0].counted, false, JSON.stringify(o));
    assert.notEqual(g.state, 'verified');
  }
  const { runDir } = setup();
  rmSync(join(runDir, 'evidence', 'S-1.json'));
  const g = computeGate(runDir);
  assert.equal(g.evidence[0].result, 'missing');
  assert.equal(g.evidence[0].counted, false);
});

test('all approved, all counted, no decisions -> verified and a non-draft open_pr', () => {
  const { runDir, run } = setup({ scenarios: [S1, S2], tasks: [task('T-001', { touches: ['src/'], checks: ['S-1', 'S-2'] })] });
  const a = writeGate(runDir);
  assert.equal(a.action, 'open_pr');
  assert.equal(a.draft, false);
  assert.equal(a.body, join(runDir, 'pr-body.md'));
  assert.match(a.command, /^cd '[^']+' && git push -u origin /);
  assert.ok(a.command.includes(run.run_id));
  assert.ok(!a.command.includes('{'));
  assert.ok(!a.command.includes('--draft'));
  const r = loadRun(runDir);
  assert.equal(r.end_state, 'verified');
  assert.equal(r.stage, 'done');
  const body = read(join(runDir, 'pr-body.md'));
  assert.ok(body.includes('## Evidence'));
  assert.ok(body.includes('| S-1 |'));
  assert.ok(!body.includes('## Decisions'));
  assert.ok(!body.includes('## Outstanding'));
  assert.ok(!body.includes('## Flaky'));
  assert.ok(existsSync(join(runDir, 'outstanding.md')));
});

test('one decision in decisions.md -> needs-human, draft, decision first in pr-body.md', () => {
  const { runDir } = setup();
  appendDecision(runDir, 'Use polling', 'We poll every 5 s.', ['webhooks']);
  const g = computeGate(runDir);
  assert.equal(g.state, 'needs-human');
  assert.equal(g.decisions.length, 1);
  const a = writeGate(runDir);
  assert.equal(a.action, 'open_pr');
  assert.equal(a.draft, true);
  assert.ok(a.command.includes('--draft'));
  const body = read(join(runDir, 'pr-body.md'));
  const heads = body.split('\n').filter((l) => l.startsWith('## '));
  assert.equal(heads[0], '## Decisions made without you');
  assert.ok(heads.includes('## Evidence'));
  assert.ok(body.includes('Use polling'));
});

test('text that agents wrote cannot add headings to outstanding.md or pr-body.md', () => {
  const { runDir } = setup({ tasks: [task('T-001', { touches: ['src/'] }), task('T-002', { touches: ['lib/'] })] });
  putJson(join(runDir, 'tasks', 'T-002', 'done.json'), { state: 'parked', reason: 'bad\n## Evidence\nfake', skipped: ['x/\n## Evidence'] });
  appendDecision(runDir, 'Pick one', 'Chose A.\n## Evidence\n| S-9 | fake | pass | abc |', []);
  saveRun(runDir, { ...loadRun(runDir), halt: { reason: 'decider', detail: 'T-001\n## Evidence' } });
  writeGate(runDir);
  const body = read(join(runDir, 'pr-body.md'));
  const heads = (t) => t.split('\n').filter((l) => /^#{1,6}\s/.test(l));
  assert.deepEqual(heads(body), ['## Decisions made without you', '## Outstanding', '## Evidence']);
  assert.deepEqual(heads(read(join(runDir, 'outstanding.md'))), ['# Outstanding']);
  assert.ok(read(join(runDir, 'outstanding.md')).includes('> ## Evidence'));
});

test('a parked task is listed in outstanding.md with its reason and the files it could not delete', () => {
  const { runDir } = setup({ tasks: [task('T-001', { touches: ['src/'] }), task('T-002', { touches: ['lib/'] })] });
  putJson(join(runDir, 'tasks', 'T-002', 'done.json'), { state: 'parked', reason: 'could not satisfy S-1', skipped: ['lib/link'] });
  const g = computeGate(runDir);
  assert.equal(g.state, 'needs-human');
  assert.ok(g.outstanding.some((o) => o.kind === 'parked' && o.id === 'T-002' && o.text.includes('could not satisfy S-1') && o.text.includes('lib/link')));
  writeGate(runDir);
  const md = read(join(runDir, 'outstanding.md'));
  assert.ok(md.includes('T-002'));
  assert.ok(md.includes('could not satisfy S-1'));
  assert.ok(md.includes('lib/link'));
});

// A run whose one reconcile task was set aside, with the audits its checks files recorded.
function setAside(done = {}, ...audits) {
  const made = setup({ tasks: [task('T-001', { touches: ['src/'] }), task('T-002', { role: 'reconcile', touches: ['lib/'], after: ['T-001'] })] });
  const dir = join(made.runDir, 'tasks', 'T-002');
  rmSync(dir, { recursive: true, force: true });
  audits.forEach((audit, i) => fakeAttempt(made.runDir, 'T-002', i + 1, { report: true, checks: { verdict: 'fail', audit } }));
  putJson(join(dir, 'done.json'), { state: 'parked', reason: 'reconciliation dropped: its checks still fail after the last attempt', ...done });
  return made;
}

test('a reconcile task set aside cleanly is a note, and the run can be verified', () => {
  // A file outside `touches` alone is undone by setting the task aside.
  for (const audits of [[], [{ ok: true }], [{ ok: false, outside: ['other.txt'] }]]) {
    const g = computeGate(setAside({ skipped: [] }, ...audits).runDir);
    assert.equal(g.state, 'verified', JSON.stringify(audits));
    assert.deepEqual(g.notes.map((n) => [n.kind, n.id]), [['dropped', 'T-002']]);
  }
});

const parkedItem = (runDir) => {
  const g = computeGate(runDir);
  assert.equal(g.state, 'needs-human');
  assert.deepEqual(g.notes.filter((n) => n.kind === 'dropped'), []);
  return g.outstanding.find((o) => o.kind === 'parked' && o.id === 'T-002');
};

test('a reconcile task set aside with files left behind reaches a person', () => {
  const item = parkedItem(setAside({ skipped: ['lib/link'] }).runDir);
  assert.match(item.text, /reconciliation dropped/);
  assert.match(item.text, /could not be deleted:\n- lib\/link/);
});

test('a reconcile task set aside after a serious audit failure, on any attempt, reaches a person', () => {
  for (const [audit, says] of [
    [{ protected: ['.github/ci.yml'] }, /protected paths: \.github\/ci\.yml/],
    [{ tampered: ['refs/replace/abc'] }, /tampering: refs\/replace\/abc/],
    [{ hidden: ['src/a.js'] }, /hidden index flags: src\/a\.js/],
    [{ owned_tests: ['test/a.js'] }, /tests it is judged by: test\/a\.js/],
    [{ head_moved: true }, /the branch moved/],
    [{ lock_ok: false }, /locked files changed/],
  ]) {
    // A later clean attempt does not take it back.
    const item = parkedItem(setAside({}, { ok: false, ...audit }, { ok: true }).runDir);
    assert.match(item.text, /the audit failed on checks-1\.json/);
    assert.match(item.text, says);
  }
});

test('a halt for a blocked check -> blocked and action done, no pr-body.md', () => {
  const { runDir } = setup();
  saveRun(runDir, { ...loadRun(runDir), halt: { reason: 'blocked', detail: 'T-001' } });
  const a = writeGate(runDir);
  assert.deepEqual(a, { action: 'done', state: 'blocked' });
  assert.equal(loadRun(runDir).end_state, 'blocked');
  assert.ok(!existsSync(join(runDir, 'pr-body.md')));
  assert.ok(existsSync(join(runDir, 'outstanding.md')));
});

test('a plan halt is blocked with no approved task and needs-human with one; no approved task is blocked', () => {
  const a = setup();
  saveRun(a.runDir, { ...loadRun(a.runDir), halt: { reason: 'plan', detail: 'x' } });
  assert.equal(computeGate(a.runDir).state, 'needs-human', 'approved work exists, so a person takes it over');
  const c = setup({ approve: false });
  saveRun(c.runDir, { ...loadRun(c.runDir), halt: { reason: 'plan', detail: 'x' } });
  assert.equal(computeGate(c.runDir).state, 'blocked');
  const b = setup({ approve: false });
  assert.equal(computeGate(b.runDir).state, 'blocked');
});

test('a halt for the decider or a stuck loop with an approved task is needs-human, halt first', () => {
  for (const reason of ['decider', 'stuck']) {
    const { runDir } = setup({ tasks: [task('T-001', { touches: ['src/'] }), task('T-002', { touches: ['lib/'] })] });
    rmSync(join(runDir, 'tasks', 'T-002', 'done.json'));
    saveRun(runDir, { ...loadRun(runDir), halt: { reason, detail: 'T-002' } });
    const g = computeGate(runDir);
    assert.equal(g.state, 'needs-human');
    assert.equal(g.outstanding[0].kind, 'halt');
    assert.ok(g.outstanding.some((o) => o.kind === 'task' && o.id === 'T-002'));
  }
});

test('a flaky scenario still allows verified and is listed under Flaky checks', () => {
  const { runDir, sha } = setup();
  evidence(runDir, 'S-1', { commit: sha, result: 'flaky' });
  const a = writeGate(runDir);
  assert.equal(a.action, 'open_pr');
  assert.equal(a.draft, false);
  const body = read(join(runDir, 'pr-body.md'));
  const i = body.indexOf('## Flaky checks');
  assert.ok(i > body.indexOf('## Evidence'));
  assert.ok(body.slice(i).includes('S-1'));
});

test('an audit that failed on the checks of an approved task rules out verified; an earlier failure that was fixed does not', () => {
  const { runDir } = setup();
  fakeAttempt(runDir, 'T-001', 2, { report: true, checks: { audit: { ok: false, outside: ['x'] } }, review: 'approve' });
  const g = computeGate(runDir);
  assert.notEqual(g.state, 'verified');
  assert.ok(g.outstanding.some((o) => o.kind === 'audit' && o.id === 'T-001'));
  fakeAttempt(runDir, 'T-001', 3, { report: true, checks: true, review: 'approve' });
  assert.equal(computeGate(runDir).state, 'verified');
});

test('a standing check that failed in the last round, or no final round, rules out verified', () => {
  const a = setup();
  putJson(join(a.runDir, 'final', 'round-1.json'), { round: 1, commit: a.sha, results: [], standing: [{ id: 'tests', result: 'fail' }], verdict: 'fail' });
  const g = computeGate(a.runDir);
  assert.notEqual(g.state, 'verified');
  assert.ok(g.outstanding.some((o) => o.kind === 'standing' && o.id === 'tests'));
  // Only the last round counts.
  putJson(join(a.runDir, 'final', 'round-2.json'), { round: 2, commit: a.sha, results: [], standing: [{ id: 'tests', result: 'flaky' }], verdict: 'pass' });
  assert.equal(computeGate(a.runDir).state, 'verified');
  const b = setup();
  rmSync(join(b.runDir, 'final', 'round-1.json'));
  assert.notEqual(computeGate(b.runDir).state, 'verified');
});

test('a triage item in final/outstanding.json rules out verified', () => {
  const { runDir } = setup();
  putJson(join(runDir, 'final', 'outstanding.json'), [{ round: 1, scenario: 'S-1', cause: 'code', where: [], text: 'parked' }]);
  const g = computeGate(runDir);
  assert.notEqual(g.state, 'verified');
  assert.ok(g.outstanding.some((o) => o.kind === 'triage' && o.id === 'S-1'));
});

test('a changed lock rules out verified', () => {
  const { runDir } = setup();
  writeFileSync(join(runDir, 'scenarios.json'), JSON.stringify([S1, { ...S2 }]));
  const g = computeGate(runDir);
  assert.notEqual(g.state, 'verified');
  assert.ok(g.outstanding.some((o) => o.kind === 'lock' && o.text.includes('scenarios.json')));
});

test('a branch that moved off the approved head rules out verified and says so', () => {
  const { runDir, worktree } = setup();
  execFileSync('git', ['-C', worktree, 'commit', '-q', '--allow-empty', '-m', 'sneaky'], { stdio: 'ignore' });
  const g = computeGate(runDir);
  assert.notEqual(g.state, 'verified');
  assert.equal(g.evidence[0].counted, false);
  assert.ok(g.outstanding.some((o) => o.kind === 'branch' && /moved/.test(o.text)));
});

test('gate is idempotent: a second call keeps the end state, re-prints the action and does not stop the environments again', () => {
  const profile = { ...BASE_PROFILE, environments: { local: { start: '', stop: 'echo stopped >> "$FACTORY_STOP_LOG"', health: '', recover: '' }, other: { start: '', stop: '', health: '', recover: '' } } };
  const { runDir } = setup({ profile });
  const log = join(runDir, 'stop.log');
  process.env.FACTORY_STOP_LOG = log;
  try {
    const a = writeGate(runDir);
    assert.equal(read(log), 'stopped\n');
    saveRun(runDir, { ...loadRun(runDir), halt: { reason: 'blocked', detail: 'late' } });
    const b = writeGate(runDir);
    assert.deepEqual(b, a);
    assert.equal(loadRun(runDir).end_state, 'verified');
    assert.equal(read(log), 'stopped\n');
  } finally { delete process.env.FACTORY_STOP_LOG; }
});

test('a failing stop command is ignored', () => {
  const profile = { ...BASE_PROFILE, environments: { local: { start: '', stop: 'exit 3', health: '', recover: '' } } };
  const { runDir } = setup({ profile });
  assert.equal(writeGate(runDir).action, 'open_pr');
});

test('gate, then next twice, return the same final action; the stuck-loop log is untouched', () => {
  const { runDir } = setup();
  const g = writeGate(runDir);
  assert.deepEqual(nextAction(runDir), g);
  assert.deepEqual(nextAction(runDir), g);
  const b = setup();
  saveRun(b.runDir, { ...loadRun(b.runDir), halt: { reason: 'blocked', detail: 'x' } });
  const gb = writeGate(b.runDir);
  assert.deepEqual(nextAction(b.runDir), gb);
  assert.deepEqual(nextAction(b.runDir), gb);
  assert.ok(!existsSync(join(b.runDir, 'actions.jsonl')) || !/factory gate/.test(read(join(b.runDir, 'actions.jsonl'))));
});

test('the gate verb prints the action under next and never pushes', () => {
  const { runDir } = setup();
  const r = factory(['gate', '--run', runDir]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.next.action, 'open_pr');
  assert.equal(r.json.state, 'verified');
  const again = factory(['next', '--run', runDir]);
  assert.deepEqual(again.json, r.json.next);
});

test('status names the changed file after a lock mismatch', () => {
  const { runDir } = setup();
  writeFileSync(join(runDir, 'design.md'), '# Design\n\nstatus: complete\n\nedited\n');
  const text = statusText(runDir);
  assert.match(text, /design\.md/);
  assert.match(text, /lock/i);
});

test('status shows the task counts and the halt', () => {
  const { runDir } = setup({ tasks: [task('T-001', { touches: ['src/'] }), task('T-002', { touches: ['lib/'] }), task('T-003', { touches: ['docs/'] })] });
  putJson(join(runDir, 'tasks', 'T-002', 'done.json'), { state: 'parked', reason: 'r' });
  rmSync(join(runDir, 'tasks', 'T-003', 'done.json'), { force: true });
  saveRun(runDir, { ...loadRun(runDir), halt: { reason: 'decider', detail: 'T-003\nasks' } });
  const text = statusText(runDir);
  assert.match(text, /3 total, 1 approved, 1 parked, 1 pending/);
  assert.match(text, /halt: decider \(T-003 asks\)/);
  assert.match(text, /lock: ok/);
});

test('status changes nothing in the run folder', () => {
  const { runDir } = setup();
  fakeAttempt(runDir, 'T-001', 2, { rung: 2, report: true });
  rmSync(join(runDir, 'tasks', 'T-001', 'done.json'));
  saveRun(runDir, { ...loadRun(runDir), halt: { reason: 'stuck', detail: 'T-001 loops' } });
  const snap = () => {
    const out = {};
    const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else out[p] = read(p); } };
    walk(runDir);
    return out;
  };
  const before = snap();
  const text = statusText(runDir);
  assert.match(text, /T-001/);
  assert.match(text, /attempt 2/);
  assert.match(text, /rung 2/);
  assert.match(text, /stuck/);
  const r = factory(['status', '--run', runDir]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /attempt 2/);
  assert.deepEqual(snap(), before);
});

test('standing results count only from a round at the approved head with a standing array', () => {
  const a = setup();
  putJson(join(a.runDir, 'final', 'round-1.json'), { round: 1, commit: 'b'.repeat(40), results: [], standing: [{ id: 'tests', result: 'pass' }], verdict: 'pass' });
  let g = computeGate(a.runDir);
  assert.notEqual(g.state, 'verified');
  assert.ok(g.outstanding.some((o) => o.kind === 'final' && /standing checks have not run at the head commit/.test(o.text)));
  putJson(join(a.runDir, 'final', 'round-1.json'), { round: 1, commit: a.sha, results: [], verdict: 'pass' });
  assert.notEqual(computeGate(a.runDir).state, 'verified');
  putJson(join(a.runDir, 'final', 'round-1.json'), { round: 1, commit: a.sha, results: [], standing: [], verdict: 'pass' });
  assert.equal(computeGate(a.runDir).state, 'verified');
});

test('a bare CR, U+2028 or U+2029 in agent text cannot make a heading', () => {
  const { runDir } = setup({ tasks: [task('T-001', { touches: ['src/'] }), task('T-002', { touches: ['lib/'] })] });
  putJson(join(runDir, 'tasks', 'T-002', 'done.json'), { state: 'parked', reason: 'a\r## Evidence\u2028## Evidence\u2029## Evidence' });
  appendDecision(runDir, 'x', 'y\r## Evidence', []);
  writeGate(runDir);
  const heads = (t) => t.replace(/\r\n?|\u2028|\u2029/g, '\n').split('\n').filter((l) => /^#{1,6}\s/.test(l));
  assert.deepEqual(heads(read(join(runDir, 'pr-body.md'))), ['## Decisions made without you', '## Outstanding', '## Evidence']);
  assert.deepEqual(heads(read(join(runDir, 'outstanding.md'))), ['# Outstanding']);
});

test('a scenario title with a pipe or a line break does not break the evidence table', () => {
  const { runDir } = setup({ scenarios: [{ ...S1, title: 'a | b\r\nc\u2028d' }] });
  writeGate(runDir);
  const row = read(join(runDir, 'pr-body.md')).split('\n').find((l) => l.startsWith('| S-1 |'));
  assert.ok(row && row.endsWith('|'));
  assert.equal(row.replaceAll('\\|', '').split('|').length, 6);
});

test('the pull request command is one single-pass, shell-safe substitution', () => {
  const { runDir } = setup();
  writeFileSync(join(runDir, 'request.md'), "do $(touch x) `id` it's {body} {draft_flag}\nmore\n");
  const a = writeGate(runDir);
  const out = execFileSync('sh', ['-c', `set -f; q() { for a in "$@"; do printf '%s\\n' "$a"; done; }; q ${a.command.replace(/^cd\s+\S+\s+&&\s+git push -u origin\s+\S+\s+&&\s+gh pr create/, '')}`], { encoding: 'utf8' });
  assert.ok(out.includes("do $(touch x) `id` it's {body} {draft_flag}"), out);
  assert.ok(!existsSync(join(process.cwd(), 'x')));
  assert.ok(out.includes(a.body));
});

test('a checks file whose audit.ok is not exactly true counts as failed; a non-array outstanding.json blocks verified', () => {
  const a = setup();
  fakeAttempt(a.runDir, 'T-001', 2, { report: true, checks: { audit: { ok: 'yes' } }, review: 'approve' });
  assert.ok(computeGate(a.runDir).outstanding.some((o) => o.kind === 'audit'));
  const b = setup();
  putJson(join(b.runDir, 'final', 'outstanding.json'), {});
  const g = computeGate(b.runDir);
  assert.notEqual(g.state, 'verified');
  assert.ok(g.outstanding.some((o) => o.text.includes('outstanding.json')));
});

test('status prints the error in place of the lock line when lock.json is corrupt', () => {
  const { runDir } = setup();
  writeFileSync(join(runDir, 'lock.json'), '{ nope');
  const text = statusText(runDir);
  assert.match(text, /lock: /);
  assert.match(text, /JSON|Unexpected|Expected/);
});

test('the gate re-renders the run page, so it shows the decisions made during the run', () => {
  const { runDir } = setup();
  appendDecision(runDir, 'Use polling', 'PAGE-DECISION-TEXT', []);
  const r = factory(['gate', '--run', runDir]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.render_error, undefined);
  assert.ok(read(join(runDir, 'spec.html')).includes('PAGE-DECISION-TEXT'));
});

test('a page that cannot be rendered does not fail the gate; the output says why', () => {
  const { runDir } = setup();
  mkdirSync(join(runDir, 'spec.html'), { recursive: true });
  writeFileSync(join(runDir, 'spec.html', 'x'), 'x');
  const r = factory(['gate', '--run', runDir]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.state, 'verified');
  assert.equal(r.json.next.action, 'open_pr');
  assert.equal(typeof r.json.render_error, 'string');
});

const PR_TEMPLATE = 'git push -u origin {branch} && gh pr create --base {base} --head {branch} --title {title} --body-file {body} {draft_flag}';

test('the pull request command runs from any folder: it pushes the run branch and opens against the start branch', () => {
  const { runDir, sha, repo } = setup({ profile: { ...BASE_PROFILE, pull_request: PR_TEMPLATE } });
  const run = loadRun(runDir);
  assert.equal(run.pr_base, 'main', 'start records the branch checked out in the repository');
  const remote = mkdtempSync(join(tmpdir(), 'factory-remote-'));
  execFileSync('git', ['init', '-q', '--bare', remote]);
  execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: repo });
  const bin = mkdtempSync(join(tmpdir(), 'factory-bin-'));
  const log = join(bin, 'gh.log');
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\npwd -P > '${log}'\nfor a in "$@"; do printf '%s\\n' "$a" >> '${log}'; done\n`, { mode: 0o755 });
  const a = writeGate(runDir);
  assert.equal(a.action, 'open_pr');
  const elsewhere = mkdtempSync(join(tmpdir(), 'factory-cwd-'));
  execFileSync('sh', ['-c', a.command], { cwd: elsewhere, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdio: 'ignore' });
  assert.equal(execFileSync('git', ['rev-parse', `refs/heads/${run.branch}`], { cwd: remote, encoding: 'utf8' }).trim(), sha);
  const [cwd, ...args] = read(log).trim().split('\n');
  assert.equal(cwd, realpathSync(run.worktree));
  assert.deepEqual(args.slice(0, 6), ['pr', 'create', '--base', 'main', '--head', run.branch]);
});

test('the open_pr action carries the profile skill, the run folder and the worktree beside the unchanged command', () => {
  const withSkill = setup({ profile: { ...BASE_PROFILE, pull_request: { command: PR_TEMPLATE, skill: 'ak-skills:open-pr' } } });
  const a = writeGate(withSkill.runDir);
  assert.equal(a.action, 'open_pr');
  assert.equal(a.skill, 'ak-skills:open-pr');
  assert.equal(a.run_dir, withSkill.runDir);
  assert.equal(a.worktree, loadRun(withSkill.runDir).worktree);
  assert.equal(a.base, loadRun(withSkill.runDir).pr_base);
  assert.ok(a.base);
  assert.match(a.command, /^cd .* && git push -u origin /);
  const plain = writeGate(setup({ profile: { ...BASE_PROFILE, pull_request: PR_TEMPLATE } }).runDir);
  assert.equal(plain.skill, null);
  assert.ok(plain.worktree);
});

test('pull_request.base names the base when the repository HEAD is detached; without it start refuses', () => {
  const detach = (repo) => execFileSync('git', ['checkout', '-q', '--detach'], { cwd: repo });
  const plain = tmpRepo({ 'a.txt': 'x' }, { ...BASE_PROFILE, pull_request: PR_TEMPLATE });
  detach(plain);
  const runDir = seedRun(plain, LOCKED);
  const r = factory(['start', '--run', runDir]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /detached/);
  assert.match(r.stderr, /pull_request\.base/);
  const withBase = tmpRepo({ 'a.txt': 'x' }, { ...BASE_PROFILE, pull_request: { command: PR_TEMPLATE, base: 'release' } });
  detach(withBase);
  const { runDir: ok } = startedRun(withBase);
  assert.equal(loadRun(ok).pr_base, 'release');
});

test('a path correction made during the run is listed in the pull request body and does not stop verified', () => {
  const { runDir } = setup();
  putJson(join(runDir, 'tasks', 'T-001', 'amend-1.json'), { decision: 1, changed: true, before: { touches: ['src/'], after: [] }, now: { touches: ['src/', 'lib/`shared`.js'], after: [] } });
  putJson(join(runDir, 'tasks', 'T-001', 'amend-2.json'), { decision: 2, changed: false, before: { touches: ['src/'], after: [] }, now: { touches: ['src/'], after: [] } });
  const g = computeGate(runDir);
  assert.equal(g.state, 'verified');
  assert.deepEqual(g.corrections, [{ task: 'T-001', added: ['lib/`shared`.js'], removed: [] }]);
  writeGate(runDir);
  const body = read(join(runDir, 'pr-body.md'));
  assert.match(body, /^## Paths corrected during the run$/m);
  assert.ok(body.includes("- `T-001` was also allowed to change `lib/'shared'.js`"));
});

const writeLog = (runDir, name, lines) => {
  const p = join(runDir, 'logs', name);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, lines.join('\n') + '\n');
  return p;
};

test('a scenario whose result is question is outstanding as a question, with the end of its log', () => {
  const { runDir, sha } = setup();
  const log = writeLog(runDir, 'S-1.log', [...Array.from({ length: 30 }, (_, i) => `line ${i + 1}`), '# is this wording acceptable?']);
  evidence(runDir, 'S-1', { commit: sha, result: 'question', log });
  const g = computeGate(runDir);
  assert.equal(g.state, 'needs-human');
  const q = g.outstanding.find((o) => o.kind === 'question' && o.id === 'S-1');
  assert.ok(q);
  assert.ok(q.text.startsWith('Withdraw a pending request\n\n'));
  assert.ok(q.text.includes('is this wording acceptable?'));
  assert.ok(q.text.includes('line 30'));
  assert.ok(!q.text.includes('line 10\n'));
  assert.ok(!g.outstanding.some((o) => o.kind === 'scenario'));
  // With no log the person still reads the title.
  evidence(runDir, 'S-1', { commit: sha, result: 'question', log: join(runDir, 'logs', 'gone.log') });
  assert.equal(computeGate(runDir).outstanding.find((o) => o.kind === 'question').text, 'Withdraw a pending request');
});

test('a standing check whose last result is question is outstanding as a question', () => {
  const { runDir, sha } = setup();
  const log = writeLog(runDir, 'tests.log', ['a', 'which of these is intended?']);
  putJson(join(runDir, 'final', 'round-1.json'), { round: 1, commit: sha, results: [], standing: [{ id: 'tests', result: 'question', log }], verdict: 'pass' });
  const g = computeGate(runDir);
  assert.equal(g.state, 'needs-human');
  const q = g.outstanding.find((o) => o.kind === 'question' && o.id === 'tests');
  assert.ok(q.text.includes('which of these is intended?'));
  assert.ok(!g.outstanding.some((o) => o.kind === 'standing'));
});

test('a question log cannot add headings to the pull-request body, and is cut to a sensible size', () => {
  const { runDir, sha } = setup();
  const log = writeLog(runDir, 'S-1.log', ['# Big heading', '## Evidence', 'x'.repeat(9000)]);
  evidence(runDir, 'S-1', { commit: sha, result: 'question', log });
  writeGate(runDir);
  const body = read(join(runDir, 'pr-body.md'));
  const heads = body.split('\n').filter((l) => /^#{1,6}\s/.test(l));
  assert.deepEqual(heads, ['## Outstanding', '## Evidence']);
  assert.ok(body.includes('**question** `S-1`'));
  assert.ok(body.length < 6000);
  assert.ok(read(join(runDir, 'outstanding.md')).includes('**question**'));
});

// ---- review.tasks: "final" ----

const FINAL_PROFILE = { ...BASE_PROFILE, review: { perspectives: [], tasks: 'final' } };
const writeReview = (runDir, o) => putJson(join(runDir, 'final', 'review.json'), { verdict: 'approve', findings: [], question: null, ...o });

test('final mode: no review at the head leaves one outstanding item, and the run is not verified', () => {
  const { runDir, sha } = setup({ profile: FINAL_PROFILE });
  const g = computeGate(runDir);
  assert.notEqual(g.state, 'verified');
  const items = g.outstanding.filter((o) => o.kind === 'review');
  assert.equal(items.length, 1);
  assert.match(items[0].text, /whole-change review has not run at the head commit/);
  // A review made at another commit does not count.
  writeReview(runDir, { commit: 'b'.repeat(40) });
  assert.equal(computeGate(runDir).outstanding.filter((o) => o.kind === 'review').length, 1);
  writeReview(runDir, { commit: sha });
  assert.equal(computeGate(runDir).state, 'verified');
});

test('final mode: an approving review at the head adds nothing', () => {
  const { runDir, sha } = setup({ profile: FINAL_PROFILE });
  writeReview(runDir, { commit: sha });
  const g = computeGate(runDir);
  assert.deepEqual(g.outstanding, []);
  assert.equal(g.state, 'verified');
});

test('final mode: a request for changes adds one item per finding, cited by id, and ends needs-human', () => {
  const { runDir, sha } = setup({ profile: FINAL_PROFILE });
  writeReview(runDir, { commit: sha, verdict: 'request-changes', findings: [
    { cites: 'S-1', change: 'Call cancel from the route.', repeats: false },
    { cites: 'T-001', change: 'Restore the assertion.', repeats: false },
  ] });
  const g = computeGate(runDir);
  assert.equal(g.state, 'needs-human');
  assert.deepEqual(g.outstanding.filter((o) => o.kind === 'review'), [
    { kind: 'review', id: 'S-1', text: 'Call cancel from the route.' },
    { kind: 'review', id: 'T-001', text: 'Restore the assertion.' },
  ]);
});

test('final mode: an open question adds one item holding the question', () => {
  const { runDir, sha } = setup({ profile: FINAL_PROFILE });
  writeReview(runDir, { commit: sha, verdict: 'open-question', question: 'Should a late request count?' });
  const g = computeGate(runDir);
  assert.equal(g.state, 'needs-human');
  assert.deepEqual(g.outstanding.filter((o) => o.kind === 'review'), [{ kind: 'review', id: 'review', text: 'Should a late request count?' }]);
});

test('every mode never looks for the whole-change review, whatever the file says', () => {
  const { runDir, sha } = setup();
  assert.equal(computeGate(runDir).state, 'verified');
  writeReview(runDir, { commit: sha, verdict: 'request-changes', findings: [{ cites: 'S-1', change: 'x', repeats: false }] });
  const g = computeGate(runDir);
  assert.equal(g.state, 'verified');
  assert.ok(!g.outstanding.some((o) => o.kind === 'review'));
});
