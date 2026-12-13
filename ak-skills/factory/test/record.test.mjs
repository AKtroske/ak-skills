import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdtempSync, symlinkSync, mkdirSync, rmSync, unlinkSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { tmpRepo, factory, startedRun, seedRun, task, tasksFile, BASE_PROFILE, LOCKED } from './helpers.mjs';
import { extractJson, recordResult } from '../lib/record.mjs';
import { approveTask, parkTask, unparkTask } from '../lib/commit.mjs';
import { changedFiles, head, treeOf } from '../lib/git.mjs';
import { loadRun, approvedHead } from '../lib/runs.mjs';
import { readJson } from '../lib/fsx.mjs';

const sh = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
const put = (root, rel, body = 'x\n') => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), body);
};
const putJson = (root, rel, v) => put(root, rel, JSON.stringify(v, null, 2) + '\n');
const readJ = (p) => JSON.parse(readFileSync(p, 'utf8'));
const lines = (p) => readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const commitCount = (wt) => Number(sh(wt, 'rev-list', '--count', 'HEAD'));

const REPORT = { changed: ['src/a.js'], could_not_do: [], context_missing: [], facts: ['exports foo'], question: null, status: 'done' };

// The checks file a real `check` would have written for the content now in the tree.
function checksBody(runDir, id, verdict = 'pass') {
  return { task: id, attempt: 1, verdict, audit: { ok: true }, approved_head: loadRun(runDir).approved_head, tree: treeOf(loadRun(runDir)) };
}
function passing(runDir, id = 'T-001') {
  const f = join(runDir, 'tasks', id, 'checks-1.json');
  if (!existsSync(f)) putJson(runDir, `tasks/${id}/checks-1.json`, checksBody(runDir, id));
  const r = join(runDir, 'tasks', id, 'review-1.json');
  if (!existsSync(r)) putJson(runDir, `tasks/${id}/review-1.json`, { verdict: 'approve', findings: [], question: null, tree: readJ(f).tree });
}
const approve = (runDir, id) => { passing(runDir, id); return approveTask(runDir, id); };

function setup(tasks = tasksFile([task('T-001', { touches: ['src/'] })])) {
  const repo = tmpRepo({ 'src/keep.txt': 'keep\n', '.gitignore': '*.log\n' });
  return startedRun(repo, { tasks });
}

test('extractJson takes the text itself, a single fenced json block, or the single outermost object, and refuses ambiguity', () => {
  assert.deepEqual(extractJson('{"a":1}'), { a: 1 });
  assert.deepEqual(extractJson('Here:\n```json\n{"a":2}\n```\nthanks'), { a: 2 });
  assert.deepEqual(extractJson('I think {"a": {"b": 3}} is right'), { a: { b: 3 } });
  assert.throws(() => extractJson('no object here'), /JSON/);
  assert.throws(() => extractJson('```json\n{"a":1}\n```\n```json\n{"a":2}\n```'), /more than one/);
  assert.throws(() => extractJson('```json\n{"a":\n```'), /JSON/);
});

test('Review Focus 4: record accepts JSON wrapped in prose, and rejects a bad verdict without writing', () => {
  const { runDir } = setup();
  const ok = factory(['record', 'review', '--task', 'T-001', '--attempt', '1', '--run', runDir], { input: 'Here it is:\n```json\n{"verdict":"approve","findings":[]}\n```' });
  assert.equal(ok.code, 0);
  assert.equal(typeof ok.json.next.action, 'string');
  assert.deepEqual(readJ(join(runDir, 'tasks/T-001/review-1.json')), { verdict: 'approve', findings: [], tree: null });
  const bad = factory(['record', 'review', '--task', 'T-001', '--attempt', '2', '--run', runDir], { input: '{"verdict":"lgtm","findings":[]}' });
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /verdict/);
  assert.equal(existsSync(join(runDir, 'tasks/T-001/review-2.json')), false);
});

test('record reads --from <file> and rejects malformed findings and unknown tasks', () => {
  const { runDir } = setup();
  put(runDir, 'in.json', '{"verdict":"request-changes","findings":[{"cites":"R-1","change":"fix it","repeats":true}]}');
  assert.equal(factory(['record', 'review', '--task', 'T-001', '--attempt', '1', '--from', join(runDir, 'in.json'), '--run', runDir]).code, 0);
  const noChange = factory(['record', 'review', '--task', 'T-001', '--attempt', '2', '--run', runDir], { input: '{"verdict":"request-changes","findings":[{"cites":"R-1"}]}' });
  assert.equal(noChange.code, 1);
  assert.match(noChange.stderr, /change/);
  const noTask = factory(['record', 'review', '--task', 'T-099', '--attempt', '1', '--run', runDir], { input: '{"verdict":"approve","findings":[]}' });
  assert.equal(noTask.code, 1);
  assert.match(noTask.stderr, /T-099/);
  const noKind = factory(['record', 'bogus', '--run', runDir], { input: '{}' });
  assert.equal(noKind.code, 1);
});

test('a decide decision is appended to decisions.md as D-1 with its rejected options, and numbered files follow', () => {
  const { runDir } = setup();
  const d = { cause: 'spec-gap', action: 'decide', text: 'Use soft delete.', rejected: ['Hard delete', 'Archive table'] };
  const r = factory(['record', 'decision', '--task', 'T-001', '--run', runDir], { input: JSON.stringify(d) });
  assert.equal(r.code, 0);
  assert.deepEqual(readJ(join(runDir, 'tasks/T-001/decision-1.json')), { ...d, attempt: 1 });
  const md = readFileSync(join(runDir, 'decisions.md'), 'utf8');
  assert.match(md, /^## D-1 T-001$/m);
  assert.ok(md.includes('Use soft delete.') && md.includes('Hard delete') && md.includes('Archive table'));
  factory(['record', 'decision', '--task', 'T-001', '--run', runDir], { input: JSON.stringify({ ...d, text: 'Second.' }) });
  assert.ok(existsSync(join(runDir, 'tasks/T-001/decision-2.json')));
  assert.match(readFileSync(join(runDir, 'decisions.md'), 'utf8'), /^## D-2 T-001$/m);
  factory(['record', 'decision', '--task', 'T-001', '--run', runDir], { input: JSON.stringify({ ...d, action: 'park', text: 'Park.' }) });
  assert.ok(existsSync(join(runDir, 'tasks/T-001/decision-3.json')));
  assert.doesNotMatch(readFileSync(join(runDir, 'decisions.md'), 'utf8'), /D-3/);
  const bad = factory(['record', 'decision', '--task', 'T-001', '--run', runDir], { input: JSON.stringify({ ...d, cause: 'weather' }) });
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /cause/);
});

test('a replan decision is recorded, takes none of the decision allowance and is not in decisions.md', () => {
  const { runDir } = setup();
  const d = { cause: 'plan', action: 'replan', text: 'The task also needs src/shared.js.', rejected: [] };
  const r = factory(['record', 'decision', '--task', 'T-001', '--run', runDir], { input: JSON.stringify(d) });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(readJ(join(runDir, 'tasks/T-001/decision-1.json')), { ...d, attempt: 1 });
  assert.equal(existsSync(join(runDir, 'decisions.md')), false);
  // `replan` is the action for the cause `plan`, and for no other.
  for (const bad of [{ ...d, cause: 'code' }, { ...d, action: 'decide' }]) {
    const b = factory(['record', 'decision', '--task', 'T-001', '--run', runDir], { input: JSON.stringify(bad) });
    assert.equal(b.code, 1, JSON.stringify(bad));
    assert.match(b.stderr, /replan/);
  }
  // Triage has no replan: a repair task already carries its own paths.
  const t = factory(['record', 'triage', '--round', '1', '--run', runDir], { input: JSON.stringify({ items: [{ scenario: 'S-1', cause: 'plan', action: 'repair', where: [], text: 'x' }] }) });
  assert.equal(t.code, 1);
});

test('triage, gaps and planner results are written where the brief says', () => {
  const { runDir } = setup();
  const triage = { items: [
    { scenario: 'S-1', cause: 'code', action: 'repair', where: ['src/a.js'], text: 'off by one' },
    { scenario: 'S-2', cause: 'spec-gap', action: 'decide', where: [], text: 'Pick newest.' },
  ] };
  assert.equal(factory(['record', 'triage', '--round', '1', '--run', runDir], { input: JSON.stringify(triage) }).code, 0);
  assert.deepEqual(readJ(join(runDir, 'final/triage-1.json')), triage);
  assert.match(readFileSync(join(runDir, 'decisions.md'), 'utf8'), /^## D-1 S-2$/m);
  const g = factory(['record', 'gaps', '--perspective', 'experience', '--run', runDir], { input: JSON.stringify({ gaps: [{ about: 'R-1', missing: 'empty case', default: 'show nothing', blocks: true }] }) });
  assert.equal(g.code, 0);
  assert.equal(readJ(join(runDir, 'gaps.json'))[0].perspective, 'experience');
  const p = { questions: ['q?'], needs: [], status: 'needs-input' };
  assert.equal(factory(['record', 'planner', '--mode', 'tasks', '--run', runDir], { input: JSON.stringify(p) }).code, 0);
  assert.deepEqual(readJ(join(runDir, 'planner-tasks-result.json')), p);
  assert.equal(factory(['record', 'planner', '--mode', 'tasks', '--run', runDir], { input: JSON.stringify({ ...p, status: 'maybe' }) }).code, 1);
});

test('approve commits the files inside touches with both trailers, and records facts, done.json and a log line', () => {
  const { runDir, worktree } = setup(tasksFile([task('T-001', { touches: ['src/a.js'] })]));
  put(worktree, 'src/a.js', 'export const foo = 1;\n');
  putJson(runDir, 'tasks/T-001/report-1.json', REPORT);
  // A log write cut short by an earlier crash neither blocks the approval nor stays in the file.
  writeFileSync(join(runDir, 'log.jsonl'), '{"task":"T-0');
  const { commit } = approve(runDir, 'T-001');
  assert.equal(commit, head(worktree));
  assert.equal(sh(worktree, 'show', '--name-only', '--format=', commit), 'src/a.js');
  const msg = sh(worktree, 'log', '-1', '--format=%B');
  assert.match(msg, /^T-001: Task T-001/);
  assert.match(msg, /Factory-Task: T-001/);
  assert.match(msg, new RegExp(`Factory-Run: ${loadRun(runDir).run_id}`));
  assert.deepEqual(readJ(join(runDir, 'facts.json'))['T-001'], ['exports foo']);
  assert.deepEqual(readJ(join(runDir, 'tasks/T-001/done.json')), { state: 'approved', commit });
  assert.equal(loadRun(runDir).approved_head, commit);
  assert.equal(lines(join(runDir, 'log.jsonl')).length, 1);
  assert.deepEqual(changedFiles(worktree, commit), []);
  assert.deepEqual(approve(runDir, 'T-001'), { commit });
  assert.equal(lines(join(runDir, 'log.jsonl')).length, 1);
});

test('approve with nothing changed, checked and reviewed on the approved head\'s tree, approves there without a commit', () => {
  const { runDir, worktree } = setup(tasksFile([task('T-001', { touches: ['src/a.js'] })]));
  const before = commitCount(worktree);
  const headBefore = loadRun(runDir).approved_head;
  assert.deepEqual(approve(runDir, 'T-001'), { commit: headBefore, no_change: true });
  assert.equal(commitCount(worktree), before);
  assert.deepEqual(readJson(join(runDir, 'tasks/T-001/done.json')), { state: 'approved', commit: headBefore, no_change: true });
  assert.equal(loadRun(runDir).approved_head, headBefore);
});

test('approve refuses when a file outside touches changed, and commits nothing', () => {
  const { runDir, worktree } = setup(tasksFile([task('T-001', { touches: ['src/a.js'] })]));
  const before = commitCount(worktree);
  put(worktree, 'src/a.js'); put(worktree, 'notes.txt');
  assert.throws(() => approve(runDir, 'T-001'), /notes\.txt/);
  assert.equal(commitCount(worktree), before);
  assert.equal(existsSync(join(runDir, 'tasks/T-001/done.json')), false);
  rmSync(join(worktree, 'notes.txt'));
  sh(worktree, 'add', 'src/a.js'); sh(worktree, 'commit', '-q', '-m', 'worker did it');
  assert.throws(() => approve(runDir, 'T-001'), /moved|HEAD/);
});

test('the log line counts attempts, rungs, context gaps and failed audits from the task folder', () => {
  const { runDir, worktree } = setup(tasksFile([task('T-001', { touches: ['src/'] })]));
  put(runDir, 'tasks/T-001/packet-1.md', '<!-- rung: 1 -->\n\nbody\n');
  put(runDir, 'tasks/T-001/packet-2.md', '<!-- rung: 2 -->\n\nbody\n');
  putJson(runDir, 'tasks/T-001/report-1.json', { ...REPORT, context_missing: ['the schema'] });
  putJson(runDir, 'tasks/T-001/report-2.json', REPORT);
  putJson(runDir, 'tasks/T-001/checks-1.json', { audit: { ok: false }, verdict: 'fail', approved_head: loadRun(runDir).approved_head, tree: 'x' });
  put(worktree, 'src/a.js'); put(worktree, 'src/b.js');
  putJson(runDir, 'tasks/T-001/checks-2.json', checksBody(runDir, 'T-001'));
  putJson(runDir, 'tasks/T-001/review-2.json', { verdict: 'approve', findings: [], question: null, tree: treeOf(loadRun(runDir)) });
  approve(runDir, 'T-001');
  assert.deepEqual(lines(join(runDir, 'log.jsonl'))[0], {
    task: 'T-001', role: 'build', state: 'approved', start_rung: 1, final_rung: 2, attempts: 2, files: 2,
    context_missing_empty: false, audit_failed: true, tokens: null,
  });
  // the last report decides the facts
  assert.deepEqual(readJ(join(runDir, 'facts.json'))['T-001'], ['exports foo']);
});

test('Review Focus 5: commit after a crash recovers the commit it made and does not commit twice', () => {
  const { runDir, worktree } = setup(tasksFile([task('T-001', { touches: ['src/a.js'] })]));
  put(worktree, 'src/a.js');
  putJson(runDir, 'tasks/T-001/report-1.json', REPORT);
  const base = loadRun(runDir).approved_head;
  const first = approve(runDir, 'T-001');
  assert.equal(loadRun(runDir).pending_commit, undefined);
  const count = commitCount(worktree);
  // crash after the commit: done.json gone, approved_head not moved, pending entry still there
  execFileSync('rm', [join(runDir, 'tasks/T-001/done.json')]);
  const tree = sh(worktree, 'rev-parse', `${first.commit}^{tree}`);
  writeFileSync(join(runDir, 'run.json'), JSON.stringify({ ...loadRun(runDir), approved_head: base, pending_commit: { task: 'T-001', parent: base, tree } }));
  const second = approveTask(runDir, 'T-001');
  assert.equal(second.commit, first.commit);
  assert.equal(commitCount(worktree), count);
  assert.equal(readJ(join(runDir, 'tasks/T-001/done.json')).commit, first.commit);
  assert.equal(loadRun(runDir).approved_head, first.commit);
  assert.equal(loadRun(runDir).pending_commit, undefined);
  assert.equal(lines(join(runDir, 'log.jsonl')).length, 1);
});

test('a pending entry whose commit never happened is cleared and the normal path runs', () => {
  const { runDir, worktree } = setup(tasksFile([task('T-001', { touches: ['src/a.js'] })]));
  put(worktree, 'src/a.js');
  const base = loadRun(runDir).approved_head;
  writeFileSync(join(runDir, 'run.json'), JSON.stringify({ ...loadRun(runDir), pending_commit: { task: 'T-001', parent: base, tree: 'deadbeef' } }));
  const r = approve(runDir, 'T-001');
  assert.equal(r.commit, head(worktree));
  assert.equal(loadRun(runDir).pending_commit, undefined);
});

test('a commit the worker made itself, trailers and all, is not adopted', () => {
  const { runDir, worktree } = setup(tasksFile([task('T-001', { touches: ['src/a.js'] })]));
  put(worktree, 'src/a.js');
  sh(worktree, 'add', '-A');
  sh(worktree, 'commit', '-q', '-m', 'T-001: forged', '-m', `Factory-Run: ${loadRun(runDir).run_id}\nFactory-Task: T-001`);
  assert.throws(() => approve(runDir, 'T-001'), /HEAD|pending|moved/);
  assert.equal(existsSync(join(runDir, 'tasks/T-001/done.json')), false);
  assert.notEqual(loadRun(runDir).approved_head, head(worktree));
});

test('recovery refuses a HEAD that is not the commit that was prepared', () => {
  const { runDir, worktree } = setup(tasksFile([task('T-001', { touches: ['src/a.js'] })]));
  const base = loadRun(runDir).approved_head;
  put(worktree, 'src/a.js', 'different\n');
  sh(worktree, 'add', '-A'); sh(worktree, 'commit', '-q', '-m', 'worker');
  writeFileSync(join(runDir, 'run.json'), JSON.stringify({ ...loadRun(runDir), pending_commit: { task: 'T-001', parent: base, tree: sh(worktree, 'rev-parse', `${base}^{tree}`) } }));
  assert.throws(() => approveTask(runDir, 'T-001'), /pending/);
  assert.equal(existsSync(join(runDir, 'tasks/T-001/done.json')), false);
  assert.equal(loadRun(runDir).approved_head, base);
});

test('approve runs the whole audit: protected paths, hidden files and tampering stop it', () => {
  const { runDir, worktree } = setup(tasksFile([task('T-001', { touches: ['src/', '.github/'] })]));
  const before = commitCount(worktree);
  put(worktree, '.github/ci.yml');
  assert.throws(() => approve(runDir, 'T-001'), /protected/);
  rmSync(join(worktree, '.github'), { recursive: true });
  sh(worktree, 'update-index', '--skip-worktree', 'src/keep.txt');
  put(worktree, 'src/keep.txt', 'hidden edit\n');
  put(worktree, 'src/new.js');
  assert.throws(() => approve(runDir, 'T-001'), /hidden/);
  sh(worktree, 'update-index', '--no-skip-worktree', 'src/keep.txt');
  sh(worktree, 'checkout', '--', 'src/keep.txt');
  sh(worktree, 'config', 'filter.x.clean', 'cat');
  assert.throws(() => approve(runDir, 'T-001'), /tampered/);
  assert.equal(commitCount(worktree), before);
  assert.equal(existsSync(join(runDir, 'tasks/T-001/done.json')), false);
});

test('approve needs the latest checks file to pass', () => {
  const { runDir, worktree } = setup(tasksFile([task('T-001', { touches: ['src/a.js'] })]));
  put(worktree, 'src/a.js');
  assert.throws(() => approveTask(runDir, 'T-001'), /checks/);
  putJson(runDir, 'tasks/T-001/checks-1.json', checksBody(runDir, 'T-001'));
  putJson(runDir, 'tasks/T-001/checks-2.json', checksBody(runDir, 'T-001', 'fail'));
  assert.throws(() => approveTask(runDir, 'T-001'), /checks-2/);
  putJson(runDir, 'tasks/T-001/checks-3.json', checksBody(runDir, 'T-001'));
  putJson(runDir, 'tasks/T-001/review-3.json', { verdict: 'approve', findings: [], question: null, tree: treeOf(loadRun(runDir)) });
  assert.ok(approveTask(runDir, 'T-001').commit);
});

test('task ids and numbers that could leave the run folder are refused by every verb, and nothing is written outside', () => {
  const { runDir } = setup();
  const outside = join(runDir, '..', 'x');
  const body = '{"verdict":"approve","findings":[]}';
  const cases = [
    ['record', 'review', '--task', '../../x', '--attempt', '1'],
    ['record', 'review', '--task', 'T-001', '--attempt', '../1'],
    ['record', 'decision', '--task', '../../x'],
    ['record', 'triage', '--round', '../1'],
    ['commit', '../../x'],
    ['commit', '../../x', '--park', '--reason', 'r'],
    ['check', '../../x', '--attempt', '1'],
    ['check', 'T-001', '--attempt', '../1'],
    ['packet', '../../x', '--attempt', '1'],
    ['packet', 'T-001', '--attempt', '../1'],
    ['packet', 'T-001', '--attempt', '1', '--review', '--rung', 'x'],
    ['packet', '--planner', 'repair', '--round', '../1'],
  ];
  for (const c of cases) {
    const r = factory([...c, '--run', runDir], { input: body });
    assert.equal(r.code, 1, c.join(' '));
  }
  assert.equal(existsSync(outside), false);
  assert.equal(existsSync(join(runDir, '..', 'x', 'review-1.json')), false);
  assert.equal(existsSync(join(runDir, 'tasks/T-001/review-../1.json')), false);
  assert.throws(() => recordResult(runDir, 'review', { task: '../../x', attempt: 1 }, body), /task/);
});

test('the next task is measured from the commit the last approval made', () => {
  const { runDir, worktree } = setup(tasksFile([task('T-001', { touches: ['src/a.js'] }), task('T-002', { touches: ['src/b.js'] })]));
  put(worktree, 'src/a.js'); approve(runDir, 'T-001');
  put(worktree, 'src/b.js');
  const a = factory(['check', 'T-002', '--attempt', '1', '--run', runDir]);
  assert.equal(a.code, 0);
  const second = approve(runDir, 'T-002');
  assert.equal(sh(worktree, 'show', '--name-only', '--format=', second.commit), 'src/b.js');
});

test('park saves a patch, cleans the tree and parks dependents', () => {
  const tasks = tasksFile([
    task('T-001', { touches: ['src/a/'] }),
    task('T-002', { touches: ['src/b/'], after: ['T-001'] }),
    task('T-003', { touches: ['src/c/'] }),
    task('T-004', { touches: ['src/d/'], after: ['T-002'] }),
  ]);
  const { runDir, worktree } = setup(tasks);
  put(worktree, 'src/keep.txt', 'edited\n');
  put(worktree, 'src/a/new.js', 'export const PARKED = 1;\n');
  put(worktree, 'build.log');
  const r = factory(['commit', 'T-001', '--park', '--reason', 'cannot be done', '--run', runDir]);
  assert.equal(r.code, 0);
  assert.deepEqual(r.json.parked, ['T-001', 'T-002', 'T-004']);
  assert.equal(typeof r.json.next.action, 'string');
  assert.deepEqual(changedFiles(worktree), []);
  assert.equal(readFileSync(join(worktree, 'src/keep.txt'), 'utf8'), 'keep\n');
  assert.ok(existsSync(join(worktree, 'build.log')), 'ignored files are left alone');
  const patch = readFileSync(join(runDir, 'tasks/T-001/parked.patch'), 'utf8');
  assert.ok(patch.includes('PARKED = 1') && patch.includes('edited'));
  const at = approvedHead(loadRun(runDir));
  assert.deepEqual(readJ(join(runDir, 'tasks/T-001/done.json')), { state: 'parked', reason: 'cannot be done', head: at });
  assert.deepEqual(readJ(join(runDir, 'tasks/T-002/done.json')), { state: 'parked', reason: 'depends on T-001', head: at });
  assert.deepEqual(readJ(join(runDir, 'tasks/T-004/done.json')), { state: 'parked', reason: 'depends on T-001', head: at });
  assert.equal(existsSync(join(runDir, 'tasks/T-003/done.json')), false);
  const log = lines(join(runDir, 'log.jsonl'));
  assert.deepEqual(log.map((l) => [l.task, l.state]), [['T-001', 'parked'], ['T-002', 'parked'], ['T-004', 'parked']]);
  assert.equal(log[0].files, 0);
});

test('park also saves and removes commits the worker made, going back to approved_head', () => {
  const { runDir, worktree } = setup(tasksFile([task('T-001', { touches: ['src/'] })]));
  const approved = loadRun(runDir).approved_head;
  put(worktree, 'src/sneaky.js', 'export const SNEAKY = 1;\n');
  sh(worktree, 'add', '-A'); sh(worktree, 'commit', '-q', '-m', 'worker commit');
  put(worktree, 'src/more.js');
  const { parked } = parkTask(runDir, 'T-001', 'stuck');
  assert.deepEqual(parked, ['T-001']);
  assert.equal(head(worktree), approved);
  assert.deepEqual(changedFiles(worktree), []);
  const patch = readFileSync(join(runDir, 'tasks/T-001/parked.patch'), 'utf8');
  assert.ok(patch.includes('SNEAKY = 1') && patch.includes('src/more.js'));
});

test('park needs a reason, and an approved task cannot be parked', () => {
  const { runDir, worktree } = setup(tasksFile([task('T-001', { touches: ['src/a.js'] })]));
  assert.equal(factory(['commit', 'T-001', '--park', '--run', runDir]).code, 1);
  put(worktree, 'src/a.js');
  passing(runDir);
  assert.equal(factory(['commit', 'T-001', '--run', runDir]).code, 0);
  assert.throws(() => parkTask(runDir, 'T-001', 'late'), /approved/);
});

test('CLI commit prints the commit and next', () => {
  const { runDir, worktree } = setup(tasksFile([task('T-001', { touches: ['src/a.js'] })]));
  put(worktree, 'src/a.js');
  passing(runDir);
  const r = factory(['commit', 'T-001', '--run', runDir]);
  assert.equal(r.code, 0);
  assert.equal(r.json.commit, head(worktree));
  assert.equal(typeof r.json.next.action, 'string');
  assert.equal(readdirSync(join(runDir, 'tasks/T-001')).includes('done.json'), true);
});

test('an edit inside touches made after the passing check is not committed', () => {
  const { runDir, worktree } = setup(tasksFile([task('T-001', { touches: ['src/'] })]));
  put(worktree, 'src/a.js', 'tested\n');
  passing(runDir);
  put(worktree, 'src/a.js', 'edited after the check\n');
  const before = commitCount(worktree);
  assert.throws(() => approveTask(runDir, 'T-001'), /different tree/);
  assert.equal(commitCount(worktree), before);
  assert.equal(existsSync(join(runDir, 'tasks/T-001/done.json')), false);
});

test('approve runs no commit hooks and commits exactly the checked tree, leaving a clean status', () => {
  const { runDir, worktree } = setup(tasksFile([task('T-001', { touches: ['src/'] })]));
  const hooks = resolve(worktree, sh(worktree, 'rev-parse', '--git-path', 'hooks'));
  mkdirSync(hooks, { recursive: true });
  for (const name of ['pre-commit', 'commit-msg', 'prepare-commit-msg', 'post-commit']) {
    writeFileSync(join(hooks, name), '#!/bin/sh\necho hooked > src/hooked.txt\nexit 1\n', { mode: 0o755 });
  }
  put(worktree, 'src/a.js', 'tested\n');
  passing(runDir);
  const recorded = readJ(join(runDir, 'tasks/T-001/checks-1.json')).tree;
  const { commit } = approveTask(runDir, 'T-001');
  assert.equal(sh(worktree, 'rev-parse', `${commit}^{tree}`), recorded);
  assert.equal(sh(worktree, 'rev-parse', 'HEAD^{tree}'), recorded);
  assert.equal(existsSync(join(worktree, 'src/hooked.txt')), false);
  assert.equal(sh(worktree, 'status', '--porcelain'), '');
  assert.equal(sh(worktree, 'rev-parse', 'HEAD'), commit);
});

test('checkTask records the tree and approved head it checked', () => {
  const { runDir, worktree } = setup(tasksFile([task('T-001', { touches: ['src/'] })]));
  put(worktree, 'src/a.js');
  const r = factory(['check', 'T-001', '--attempt', '1', '--run', runDir]);
  assert.equal(r.code, 0);
  const file = readJ(join(runDir, 'tasks/T-001/checks-1.json'));
  assert.equal(file.tree, treeOf(loadRun(runDir)));
  assert.equal(file.approved_head, loadRun(runDir).approved_head);
});

const markerHooks = (worktree, names) => {
  const hooks = resolve(worktree, sh(worktree, 'rev-parse', '--git-path', 'hooks'));
  mkdirSync(hooks, { recursive: true });
  const marker = join(hooks, '..', 'hook-ran');
  for (const name of names) writeFileSync(join(hooks, name), `#!/bin/sh\necho ${name} >> ${marker}\n`, { mode: 0o755 });
  return marker;
};

test('approve moves the run branch by name, and no hook of any kind runs in approve or park', () => {
  const { runDir, worktree } = setup(tasksFile([task('T-001', { touches: ['src/'] }), task('T-002', { touches: ['lib/'] })]));
  const marker = markerHooks(worktree, ['reference-transaction', 'post-index-change', 'post-checkout', 'post-commit', 'pre-commit']);
  const branch = loadRun(runDir).branch;
  put(worktree, 'src/a.js');
  const { commit } = approve(runDir, 'T-001');
  assert.equal(sh(worktree, 'rev-parse', `refs/heads/${branch}`), commit);
  assert.equal(sh(worktree, 'symbolic-ref', 'HEAD'), `refs/heads/${branch}`);
  put(worktree, 'lib/b.js');
  parkTask(runDir, 'T-002', 'r');
  assert.equal(existsSync(marker), false, existsSync(marker) ? readFileSync(marker, 'utf8') : '');
});

test('park keeps worker-hidden files in the patch, removes exactly them, and leaves approved-ignored files', () => {
  const repo = tmpRepo({ 'src/keep.txt': 'keep\n', '.gitignore': '*.log\n' });
  const { runDir, worktree } = startedRun(repo, { tasks: tasksFile([task('T-001', { touches: ['src/'] })]) });
  put(worktree, 'sub/.gitignore', '*\n'); put(worktree, 'sub/secret.js', 'SECRET\n');
  put(worktree, '.gitignore', '*.log\nlost.js\n'); put(worktree, 'lost.js', 'LOST\n');
  put(worktree, 'build.log', 'approved-ignored\n');
  parkTask(runDir, 'T-001', 'r');
  const patch = readFileSync(join(runDir, 'tasks/T-001/parked.patch'), 'utf8');
  for (const needle of ['sub/secret.js', 'SECRET', 'lost.js', 'LOST', 'sub/.gitignore']) assert.ok(patch.includes(needle), needle);
  assert.ok(!patch.includes('approved-ignored'));
  assert.deepEqual(changedFiles(worktree, loadRun(runDir).approved_head), []);
  assert.equal(existsSync(join(worktree, 'sub')), false, 'emptied directory removed');
  assert.equal(existsSync(join(worktree, 'lost.js')), false);
  assert.ok(existsSync(join(worktree, 'build.log')));
});

test('park puts HEAD back on the run branch at the approved head', () => {
  const { runDir, worktree } = setup(tasksFile([task('T-001', { touches: ['src/'] })]));
  const run = loadRun(runDir);
  sh(worktree, 'checkout', '-q', '-b', 'other');
  put(worktree, 'src/a.js'); sh(worktree, 'add', '-A'); sh(worktree, 'commit', '-q', '-m', 'w');
  parkTask(runDir, 'T-001', 'r');
  assert.equal(sh(worktree, 'symbolic-ref', 'HEAD'), `refs/heads/${run.branch}`);
  assert.equal(sh(worktree, 'rev-parse', 'HEAD'), run.approved_head);
  assert.equal(sh(worktree, 'rev-parse', `refs/heads/${run.branch}`), run.approved_head);
});

test('a crash between done.json and clearing pending_commit does not block the next task', () => {
  const { runDir, worktree } = setup(tasksFile([task('T-001', { touches: ['src/a.js'] }), task('T-002', { touches: ['src/b.js'] })]));
  const base = loadRun(runDir).approved_head;
  put(worktree, 'src/a.js');
  const { commit } = approve(runDir, 'T-001');
  writeFileSync(join(runDir, 'run.json'), JSON.stringify({ ...loadRun(runDir), pending_commit: { task: 'T-001', parent: base, tree: sh(worktree, 'rev-parse', `${commit}^{tree}`) } }));
  put(worktree, 'src/b.js');
  const second = approve(runDir, 'T-002');
  assert.equal(sh(worktree, 'rev-parse', `${second.commit}^`), commit);
  assert.equal(loadRun(runDir).pending_commit, undefined);
  // and retrying the finished task itself settles it too
  writeFileSync(join(runDir, 'run.json'), JSON.stringify({ ...loadRun(runDir), pending_commit: { task: 'T-001', parent: base, tree: sh(worktree, 'rev-parse', `${commit}^{tree}`) } }));
  assert.deepEqual(approveTask(runDir, 'T-001'), { commit });
  assert.equal(loadRun(runDir).pending_commit, undefined);
});

test('park leaves an approved file that was only removed from the index', () => {
  const { runDir, worktree } = setup(tasksFile([task('T-001', { touches: ['src/'] })]));
  sh(worktree, 'rm', '-q', '--cached', 'src/keep.txt');
  put(worktree, 'src/new.js');
  parkTask(runDir, 'T-001', 'r');
  assert.equal(readFileSync(join(worktree, 'src/keep.txt'), 'utf8'), 'keep\n');
  assert.deepEqual(changedFiles(worktree, loadRun(runDir).approved_head), []);
  assert.equal(existsSync(join(worktree, 'src/new.js')), false);
});

test('park never deletes through a symlink the reset restores', () => {
  const outside = mkdtempSync(join(tmpdir(), 'factory-outside-'));
  writeFileSync(join(outside, 'new.txt'), 'OUTSIDE\n');
  const repo = tmpRepo({ 'src/keep.txt': 'keep\n' });
  symlinkSync(outside, join(repo, 'link'));
  sh(repo, 'add', '-A'); sh(repo, 'commit', '-q', '-m', 'link');
  const { runDir, worktree } = startedRun(repo, { tasks: tasksFile([task('T-001', { touches: ['src/', 'link/'] })]) });
  unlinkSync(join(worktree, 'link'));
  put(worktree, 'link/new.txt', 'worker\n');
  const r = parkTask(runDir, 'T-001', 'r');
  assert.equal(readFileSync(join(outside, 'new.txt'), 'utf8'), 'OUTSIDE\n');
  assert.ok(lstatSync(join(worktree, 'link')).isSymbolicLink());
  assert.ok(Array.isArray(r.skipped));
});

test('approve survives a local commit-signing config', () => {
  const { runDir, worktree } = setup(tasksFile([task('T-001', { touches: ['src/a.js'] })]));
  sh(worktree, 'config', 'commit.gpgsign', 'true');
  sh(worktree, 'config', 'gpg.program', '/nonexistent/gpg');
  put(worktree, 'src/a.js');
  assert.ok(approve(runDir, 'T-001').commit);
});

test('record stamps a review with the tree of its checks file, over any tree the agent supplied', () => {
  const { runDir } = setup();
  putJson(runDir, 'tasks/T-001/checks-1.json', { verdict: 'pass', tree: 'TREE-A' });
  const r = factory(['record', 'review', '--task', 'T-001', '--attempt', '1', '--run', runDir], { input: '{"verdict":"approve","findings":[],"tree":"FORGED"}' });
  assert.equal(r.code, 0);
  assert.equal(readJ(join(runDir, 'tasks/T-001/review-1.json')).tree, 'TREE-A');
});

test('record stamps a decision with the attempt the task is on', () => {
  const { runDir } = setup();
  put(runDir, 'tasks/T-001/packet-1.md', 'p');
  put(runDir, 'tasks/T-001/packet-2.md', 'p');
  const d = { cause: 'code', action: 'park', text: 'Park.', rejected: [] };
  factory(['record', 'decision', '--task', 'T-001', '--run', runDir], { input: JSON.stringify(d) });
  assert.equal(readJ(join(runDir, 'tasks/T-001/decision-1.json')).attempt, 2);
});

test('approve needs a review of the checked tree: missing, not approving, or of another tree', () => {
  const { runDir, worktree } = setup(tasksFile([task('T-001', { touches: ['src/'] })]));
  put(worktree, 'src/a.js');
  putJson(runDir, 'tasks/T-001/checks-1.json', checksBody(runDir, 'T-001'));
  assert.throws(() => approveTask(runDir, 'T-001'), /review-1\.json/);
  const tree = readJ(join(runDir, 'tasks/T-001/checks-1.json')).tree;
  putJson(runDir, 'tasks/T-001/review-1.json', { verdict: 'request-changes', findings: [], question: null, tree });
  assert.throws(() => approveTask(runDir, 'T-001'), /review-1\.json.*request-changes/);
  putJson(runDir, 'tasks/T-001/review-1.json', { verdict: 'approve', findings: [], question: null, tree: 'f'.repeat(40) });
  assert.throws(() => approveTask(runDir, 'T-001'), /review-1\.json.*different tree/);
  putJson(runDir, 'tasks/T-001/review-1.json', { verdict: 'approve', findings: [], question: null, tree });
  assert.ok(approveTask(runDir, 'T-001').commit);
});

test('the review must be for the attempt of the latest checks file', () => {
  const { runDir, worktree } = setup(tasksFile([task('T-001', { touches: ['src/'] })]));
  put(worktree, 'src/a.js');
  putJson(runDir, 'tasks/T-001/checks-1.json', { ...checksBody(runDir, 'T-001'), verdict: 'fail' });
  putJson(runDir, 'tasks/T-001/review-1.json', { verdict: 'approve', findings: [], question: null, tree: treeOf(loadRun(runDir)) });
  putJson(runDir, 'tasks/T-001/checks-2.json', { ...checksBody(runDir, 'T-001'), attempt: 2 });
  assert.throws(() => approveTask(runDir, 'T-001'), /review-2\.json/);
});

// ---- review.tasks: "final" ----

const FINAL_PROFILE = { ...BASE_PROFILE, review: { perspectives: [], tasks: 'final' } };

function finalSetup(profile = FINAL_PROFILE) {
  const repo = tmpRepo({ 'src/keep.txt': 'keep\n' }, profile);
  return startedRun(repo, { tasks: tasksFile([task('T-001', { touches: ['src/'] })]) });
}

test('final mode: approve needs passing checks of the same tree but no review file', () => {
  const { runDir, worktree } = finalSetup();
  put(worktree, 'src/a.js');
  putJson(runDir, 'tasks/T-001/checks-1.json', { ...checksBody(runDir, 'T-001'), verdict: 'fail' });
  assert.throws(() => approveTask(runDir, 'T-001'), /not "pass"/);
  putJson(runDir, 'tasks/T-001/checks-1.json', { ...checksBody(runDir, 'T-001'), tree: 'f'.repeat(40) });
  assert.throws(() => approveTask(runDir, 'T-001'), /different tree/);
  putJson(runDir, 'tasks/T-001/checks-1.json', checksBody(runDir, 'T-001'));
  assert.equal(existsSync(join(runDir, 'tasks/T-001/review-1.json')), false);
  assert.ok(approveTask(runDir, 'T-001').commit);
});

test('every mode, default or named, still refuses a task with no review file', () => {
  for (const profile of [BASE_PROFILE, { ...BASE_PROFILE, review: { perspectives: [], tasks: 'every' } }]) {
    const { runDir, worktree } = finalSetup(profile);
    put(worktree, 'src/a.js');
    putJson(runDir, 'tasks/T-001/checks-1.json', checksBody(runDir, 'T-001'));
    assert.throws(() => approveTask(runDir, 'T-001'), /review-1\.json/);
  }
});

test('record review --final writes final/review.json with the approved head, and validates the reply', () => {
  const { runDir } = finalSetup();
  const reply = { verdict: 'request-changes', findings: [{ cites: 'S-1', change: 'Call it from the route.', repeats: false }], question: null };
  const r = factory(['record', 'review', '--final', '--run', runDir], { input: JSON.stringify(reply) });
  assert.equal(r.code, 0, r.stderr);
  const file = join(runDir, 'final', 'review.json');
  assert.equal(r.json.file, file);
  assert.deepEqual(readJ(file), { ...reply, commit: loadRun(runDir).base_commit });
  const bad = factory(['record', 'review', '--final', '--run', runDir], { input: '{"verdict":"maybe","findings":[]}' });
  assert.notEqual(bad.code, 0);
  assert.equal(readJ(file).verdict, 'request-changes');
});

test('record review --final refuses --task, and writes nothing', () => {
  const { runDir } = finalSetup();
  const r = factory(['record', 'review', '--final', '--task', 'T-001', '--run', runDir], { input: '{"verdict":"approve","findings":[]}' });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /cannot go with --task/);
  assert.equal(existsSync(join(runDir, 'final', 'review.json')), false);
});

// ---- Bringing a parked task back ----

const THREE = () => tasksFile([
  task('T-001', { touches: ['src/a/'] }),
  task('T-002', { touches: ['src/b/'], after: ['T-001'] }),
  task('T-003', { touches: ['src/c/', 'src/keep.txt'] }),
  task('T-004', { touches: ['src/d/'], after: ['T-002'] }),
]);

// Parks T-001 (and so T-002 and T-004) after two attempts that left work in the tree, then
// lands T-003, so the approved head has moved since.
function parkedThenLanded({ landing = ['src/c/x.js', 'x\n'] } = {}) {
  const s = setup(THREE());
  writeFileSync(join(s.runDir, 'tasks/T-001/packet-1.md'), '<!-- rung: 1 -->\n');
  writeFileSync(join(s.runDir, 'tasks/T-001/packet-2.md'), '<!-- rung: 2 -->\n');
  put(s.worktree, 'src/a/new.js', 'export const PARKED = 1;\n');
  put(s.worktree, 'src/keep.txt', 'edited by the parked task\n');
  parkTask(s.runDir, 'T-001', 'cannot be done');
  put(s.worktree, landing[0], landing[1]);
  approve(s.runDir, 'T-003');
  return s;
}

test('unpark puts the saved work back, records the revival and makes the task and its dependents pending', () => {
  const { runDir, worktree } = parkedThenLanded();
  const at = approvedHead(loadRun(runDir));
  const r = factory(['commit', 'T-001', '--unpark', '--run', runDir]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual([r.json.revived, r.json.applied], [['T-001', 'T-002', 'T-004'], true]);
  assert.equal(typeof r.json.next.action, 'string');
  assert.equal(readFileSync(join(worktree, 'src/a/new.js'), 'utf8'), 'export const PARKED = 1;\n');
  assert.equal(readFileSync(join(worktree, 'src/keep.txt'), 'utf8'), 'edited by the parked task\n');
  for (const id of ['T-001', 'T-002', 'T-004']) assert.equal(existsSync(join(runDir, 'tasks', id, 'done.json')), false, id);
  const own = readJ(join(runDir, 'tasks/T-001/revived-1.json'));
  assert.deepEqual({ ...own, at: typeof own.at }, { at: 'string', head: at, attempt: 2, applied: true, reason: 'cannot be done' });
  const dep = readJ(join(runDir, 'tasks/T-002/revived-1.json'));
  assert.equal(dep.applied, false);
  assert.equal(dep.attempt, 0);
  assert.equal(dep.reason, 'depends on T-001');
  assert.equal(dep.via, 'T-001');
  assert.deepEqual(dep.previous, { state: 'parked', reason: 'depends on T-001', head: dep.previous.head });
  assert.ok(dep.previous.head);
  const log = lines(join(runDir, 'log.jsonl')).filter((l) => l.state === 'revived');
  assert.deepEqual(log.map((l) => l.task), ['T-002', 'T-004', 'T-001']);
  assert.ok(existsSync(join(runDir, 'tasks/T-001/parked.patch')));
});

test('a second revival is numbered revived-2, and a task parked again records the head it was parked at', () => {
  const { runDir } = parkedThenLanded();
  unparkTask(runDir, 'T-001');
  parkTask(runDir, 'T-001', 'still failing after it was retried: cannot be done');
  assert.equal(readJ(join(runDir, 'tasks/T-001/done.json')).head, approvedHead(loadRun(runDir)));
  assert.deepEqual(changedFiles(loadRun(runDir).worktree), []);
  unparkTask(runDir, 'T-001');
  assert.deepEqual(readdirSync(join(runDir, 'tasks/T-001')).filter((f) => /^revived-/.test(f)).sort(), ['revived-1.json', 'revived-2.json']);
  assert.equal(readJ(join(runDir, 'tasks/T-001/revived-2.json')).reason, 'still failing after it was retried: cannot be done');
});

test('unpark leaves the tree clean and says so when the saved work no longer applies', () => {
  const { runDir, worktree } = parkedThenLanded({ landing: ['src/keep.txt', 'landed by another task\n'] });
  const before = approvedHead(loadRun(runDir));
  const r = factory(['commit', 'T-001', '--unpark', '--run', runDir]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.applied, false);
  assert.deepEqual(changedFiles(worktree), []);
  assert.equal(existsSync(join(worktree, 'src/a/new.js')), false, 'a patch that does not apply is not applied in part');
  assert.equal(readFileSync(join(worktree, 'src/keep.txt'), 'utf8'), 'landed by another task\n');
  assert.equal(head(worktree), before);
  const rec = readJ(join(runDir, 'tasks/T-001/revived-1.json'));
  assert.equal(rec.applied, false);
  assert.equal(existsSync(join(runDir, 'tasks/T-001/done.json')), false);
  assert.ok(readFileSync(join(runDir, 'tasks/T-001/parked.patch'), 'utf8').includes('PARKED = 1'), 'the saved work stays where it was');
});

test('a task parked with nothing in the tree is brought back with applied false', () => {
  const s = setup(THREE());
  parkTask(s.runDir, 'T-003', 'stuck');
  assert.equal(unparkTask(s.runDir, 'T-003').applied, false);
  assert.equal(readJ(join(s.runDir, 'tasks/T-003/revived-1.json')).attempt, 0);
});

test('unpark refuses a task that is not parked, a dirty tree, a missing worktree, and a task parked for another that is still parked', () => {
  const { runDir, worktree } = parkedThenLanded();
  assert.throws(() => unparkTask(runDir, 'T-003'), /not parked/);
  assert.throws(() => unparkTask(runDir, 'T-009'), /no task T-009/);
  const dep = factory(['commit', 'T-002', '--unpark', '--run', runDir]);
  assert.equal(dep.code, 1);
  assert.match(dep.stderr, /still parked/);
  assert.equal(existsSync(join(runDir, 'tasks/T-002/done.json')), true);
  put(worktree, 'src/a/stray.js');
  assert.throws(() => unparkTask(runDir, 'T-001'), /not clean/);
  assert.equal(existsSync(join(runDir, 'tasks/T-001/done.json')), true, 'a refusal changes nothing');
  assert.equal(existsSync(join(runDir, 'tasks/T-001/revived-1.json')), false);
  rmSync(join(worktree, 'src/a/stray.js'));
  // Once the task it depended on is no longer parked, a dependent can be brought back by itself.
  rmSync(join(runDir, 'tasks/T-001/done.json'));
  assert.deepEqual(unparkTask(runDir, 'T-002').revived, ['T-002']);
  const bare = seedRunWithoutWorktree();
  assert.throws(() => unparkTask(bare, 'T-001'), /no worktree/);
  assert.equal(factory(['commit', 'T-001', '--park', '--unpark', '--run', runDir]).code, 1);
});

test('unpark refuses while the worktree is at a head other than the approved head', () => {
  const { runDir, worktree } = parkedThenLanded();
  put(worktree, 'src/a/sneaky.js');
  sh(worktree, 'add', '-A'); sh(worktree, 'commit', '-q', '-m', 'a commit nobody approved');
  assert.throws(() => unparkTask(runDir, 'T-001'), /not clean/);
});

function seedRunWithoutWorktree() {
  const repo = tmpRepo({ 'src/keep.txt': 'keep\n' });
  const runDir = seedRun(repo, { ...LOCKED, tasks: THREE() });
  putJson(runDir, 'tasks/T-001/done.json', { state: 'parked', reason: 'r' });
  return runDir;
}

// ---- A bringing-back cut short ----

for (const step of ['marker', 'patch', 'dependents', 'record', 'dependent-done', 'done']) {
  test(`unpark stopped after ${step} is finished by a rerun, once`, () => {
    const { runDir, worktree } = parkedThenLanded();
    assert.throws(() => unparkTask(runDir, 'T-001', { stopAfter: step }), /stopped after/);
    assert.deepEqual(loadRun(runDir).pending_unpark.task, 'T-001');
    // Anything else that needs a clean tree refuses while the marker is set.
    assert.throws(() => parkTask(runDir, 'T-004', 'x'), /half way/);
    assert.throws(() => unparkTask(runDir, 'T-002'), /half way/);
    const out = unparkTask(runDir, 'T-001');
    assert.deepEqual([out.revived, out.applied], [['T-001', 'T-002', 'T-004'], true]);
    assert.equal(loadRun(runDir).pending_unpark, undefined);
    for (const id of ['T-001', 'T-002', 'T-004']) {
      assert.equal(existsSync(join(runDir, 'tasks', id, 'done.json')), false, id);
      assert.deepEqual(readdirSync(join(runDir, 'tasks', id)).filter((f) => /^revived-/.test(f)), ['revived-1.json'], id);
    }
    assert.equal(readFileSync(join(worktree, 'src/a/new.js'), 'utf8'), 'export const PARKED = 1;\n');
    assert.equal(readFileSync(join(worktree, 'src/keep.txt'), 'utf8'), 'edited by the parked task\n');
    assert.equal(readJ(join(runDir, 'tasks/T-001/revived-1.json')).applied, true);
    assert.equal(lines(join(runDir, 'log.jsonl')).filter((l) => l.state === 'revived').length, 3);
  });
}

test('a commit is refused while a bringing-back is half done', () => {
  const s = setup(THREE());
  put(s.worktree, 'src/c/y.js');
  passing(s.runDir, 'T-003');
  writeFileSync(join(s.runDir, 'run.json'), JSON.stringify({ ...loadRun(s.runDir), pending_unpark: { task: 'T-001', at: 'x' } }));
  assert.throws(() => approveTask(s.runDir, 'T-003'), /half way/);
});

test('the CLI finishes a bringing-back that was cut short', () => {
  const { runDir } = parkedThenLanded();
  assert.throws(() => unparkTask(runDir, 'T-001', { stopAfter: 'patch' }), /stopped after/);
  const r = factory(['commit', 'T-001', '--unpark', '--run', runDir]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.applied, true);
});

// ---- Waiting for a fix ----

test('park --waits-for writes waits_for, refuses itself and an unknown task, and saves the work as any park does', () => {
  const s = setup(THREE());
  put(s.worktree, 'src/a/new.js', 'x\n');
  const r = factory(['commit', 'T-001', '--park', '--reason', 'waiting for T-003: fix the test', '--waits-for', 'T-003', '--run', s.runDir]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json.parked, ['T-001', 'T-002', 'T-004']);
  const done = readJ(join(s.runDir, 'tasks/T-001/done.json'));
  assert.equal(done.waits_for, 'T-003');
  assert.equal(done.reason, 'waiting for T-003: fix the test');
  assert.equal(readJ(join(s.runDir, 'tasks/T-002/done.json')).waits_for, undefined);
  assert.ok(readFileSync(join(s.runDir, 'tasks/T-001/parked.patch'), 'utf8').includes('src/a/new.js'));
  assert.throws(() => parkTask(s.runDir, 'T-003', 'x', { waitsFor: 'T-003' }), /cannot wait for itself/);
  assert.throws(() => parkTask(s.runDir, 'T-003', 'x', { waitsFor: 'T-009' }), /no task T-009/);
  assert.equal(factory(['commit', 'T-003', '--park', '--reason', 'x', '--waits-for', '--run', s.runDir]).code, 1);
});

test('unpark of a task that waited for a fix records for: fix and the awaited task', () => {
  const s = setup(THREE());
  parkTask(s.runDir, 'T-001', 'waiting for T-003: fix the test', { waitsFor: 'T-003' });
  put(s.worktree, 'src/c/x.js');
  approve(s.runDir, 'T-003');
  unparkTask(s.runDir, 'T-001');
  const rec = readJ(join(s.runDir, 'tasks/T-001/revived-1.json'));
  assert.deepEqual([rec.for, rec.awaited, rec.reason], ['fix', 'T-003', 'waiting for T-003: fix the test']);
});

// ---- The decider's fix-first ----

const decisionOf = (runDir, body) => factory(['record', 'decision', '--task', 'T-001', '--run', runDir], { input: JSON.stringify({ cause: 'check', action: 'fix-first', text: 'the test asserts the wrong value', rejected: [], where: ['test/check.sh'], ...body }) });

test('fix-first needs where: non-empty, repository-relative, outside the stuck task\'s touches, and not cause plan or spec-gap', () => {
  const { runDir } = setup(tasksFile([task('T-001', { touches: ['src/a/'] })]));
  const ok = decisionOf(runDir, {});
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(readJ(join(runDir, 'tasks/T-001/decision-1.json')).action, 'fix-first');
  for (const [body, re] of [
    [{ where: undefined }, /where/], [{ where: [] }, /where/], [{ where: 'test/x' }, /where/], [{ where: [''] }, /where/],
    [{ where: ['src/a/x.js'] }, /inside the touches of T-001/], [{ where: ['test/x.js', 'src/a/'] }, /inside the touches/],
    [{ where: ['/etc/x'] }, /absolute/], [{ where: ['../x'] }, /escapes/],
    [{ cause: 'plan' }, /does not go with cause plan/], [{ cause: 'spec-gap' }, /does not go with cause spec-gap/],
  ]) {
    const r = decisionOf(runDir, body);
    assert.equal(r.code, 1, JSON.stringify(body));
    assert.match(r.stderr, re, JSON.stringify(body));
  }
  assert.equal(readdirSync(join(runDir, 'tasks/T-001')).filter((f) => /^decision-/.test(f)).length, 1, 'refused decisions write nothing');
  const triage = factory(['record', 'triage', '--round', '1', '--run', runDir], { input: JSON.stringify({ items: [{ scenario: 'S-1', cause: 'code', action: 'fix-first', where: [], text: 'x' }] }) });
  assert.equal(triage.code, 1);
});
