import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpRepo, factory, seedRun, startedRun, task, tasksFile, LOCKED, BASE_PROFILE } from './helpers.mjs';
import { head, changedFiles, diffOf } from '../lib/git.mjs';
import { loadRun } from '../lib/runs.mjs';
import { auditTask } from '../lib/audit.mjs';

const sh = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
const put = (root, rel, body = 'x') => {
  mkdirSync(join(root, rel, '..'), { recursive: true });
  writeFileSync(join(root, rel), body);
};
const T = tasksFile([task('T-001', { touches: ['src/'] })]);

test('start creates a branch and worktree from the base commit and is repeatable', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const runDir = seedRun(repo, { ...LOCKED, tasks: T });
  const base = loadRun(runDir).base_commit;
  put(repo, 'later.txt'); sh(repo, 'add', '-A'); sh(repo, 'commit', '-q', '-m', 'later');
  assert.notEqual(head(repo), base);
  const r = factory(['start', '--run', runDir]);
  assert.equal(r.code, 0);
  assert.equal(r.json.branch, `factory/${loadRun(runDir).run_id}`);
  assert.equal(r.json.next, null);
  assert.ok(existsSync(r.json.worktree));
  assert.equal(head(r.json.worktree), base);
  assert.equal(sh(r.json.worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), r.json.branch);
  assert.equal(loadRun(runDir).stage, 'run');
  const again = factory(['start', '--run', runDir]);
  assert.equal(again.code, 0);
  assert.deepEqual(again.json, r.json);
});

test('start refuses before the lock', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const runDir = seedRun(repo, { spec: LOCKED.spec });
  const r = factory(['start', '--run', runDir]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /lock/);
  assert.equal(loadRun(runDir).worktree, null);
});

test('start refuses a branch in never_commit', () => {
  const repo = tmpRepo({ 'a.txt': 'x' }, { ...BASE_PROFILE, branch: { pattern: 'main', never_commit: ['main'] } });
  const runDir = seedRun(repo, LOCKED);
  const r = factory(['start', '--run', runDir]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /never_commit/);
});

test('audit passes when every changed file is inside touches', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const { runDir, worktree } = startedRun(repo, { tasks: T });
  put(worktree, 'src/a.js');
  assert.deepEqual(auditTask(runDir, 'T-001'), { ok: true, outside: [], protected: [], lock_ok: true, head_moved: false, hidden: [] });
});

test('audit lists a file outside touches', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const { runDir, worktree } = startedRun(repo, { tasks: T });
  put(worktree, 'src/a.js'); put(worktree, 'test/a.test.js');
  const a = auditTask(runDir, 'T-001');
  assert.equal(a.ok, false);
  assert.deepEqual(a.outside, ['test/a.test.js']);
  assert.deepEqual(a.protected, []);
});

test('audit lists a protected path even when touches allows it', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const { runDir, worktree } = startedRun(repo, { tasks: tasksFile([task('T-001', { touches: ['src/', '.github/'] })]) });
  put(worktree, '.github/workflows/ci.yml');
  const a = auditTask(runDir, 'T-001');
  assert.equal(a.ok, false);
  assert.deepEqual(a.outside, []);
  assert.deepEqual(a.protected, ['.github/workflows/ci.yml']);
});

test('Review Focus 2: a file with a space and a rename are both reported exactly', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const { worktree } = startedRun(repo, { tasks: T });
  put(worktree, 'src/my file.js');
  sh(worktree, 'mv', 'a.txt', 'b.txt');
  assert.deepEqual(changedFiles(worktree), ['a.txt', 'b.txt', 'src/my file.js']);
});

test('changedFiles counts untracked files and skips ignored ones', () => {
  const repo = tmpRepo({ '.gitignore': 'out/\n', 'a.txt': 'x' });
  const { worktree } = startedRun(repo, { tasks: T });
  put(worktree, 'out/junk.txt'); put(worktree, 'new/deep/f.txt'); put(worktree, 'a.txt', 'changed');
  assert.deepEqual(changedFiles(worktree), ['a.txt', 'new/deep/f.txt']);
});

test('diffOf covers modified and untracked files', () => {
  const repo = tmpRepo({ 'a.txt': 'x\n' });
  const { worktree } = startedRun(repo, { tasks: T });
  put(worktree, 'a.txt', 'y\n'); put(worktree, 'src/n.js', 'hello\n');
  const d = diffOf(worktree, ['a.txt', 'src/n.js']);
  assert.match(d, /-x\n\+y/);
  assert.match(d, /\+hello/);
  assert.equal(diffOf(worktree, []), '');
});

test('audit reports lock_ok false when scenarios.json changed after the lock', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const { runDir } = startedRun(repo, { tasks: T });
  const p = join(runDir, 'scenarios.json');
  writeFileSync(p, readFileSync(p, 'utf8') + '\n ');
  const a = auditTask(runDir, 'T-001');
  assert.equal(a.lock_ok, false);
  assert.equal(a.ok, false);
});

test('createWorktree reuses an existing branch that holds task commits on top of the base', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const { runDir, worktree, branch } = startedRun(repo, { tasks: T });
  put(worktree, 'src/a.js'); sh(worktree, 'add', '-A'); sh(worktree, 'commit', '-q', '-m', 'task');
  sh(repo, 'worktree', 'remove', '--force', worktree);
  const again = factory(['start', '--run', runDir]);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(sh(again.json.worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), branch);
  assert.ok(existsSync(join(again.json.worktree, 'src/a.js')));
});

test('createWorktree refuses an existing branch that does not contain the base commit', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const runDir = seedRun(repo, { ...LOCKED, tasks: T });
  sh(repo, 'checkout', '-q', '--orphan', 'other');
  put(repo, 'z.txt'); sh(repo, 'add', '-A'); sh(repo, 'commit', '-q', '-m', 'unrelated');
  const branch = `factory/${loadRun(runDir).run_id}`;
  sh(repo, 'branch', '-f', branch, 'other');
  sh(repo, 'checkout', '-q', 'main');
  const r = factory(['start', '--run', runDir]);
  assert.equal(r.code, 1);
  assert.ok(r.stderr.includes(branch), r.stderr);
});

test('diffOf treats paths literally, so [id].js matches only itself', () => {
  const repo = tmpRepo({ 'src/[id].js': 'a\n', 'src/i.js': 'a\n' });
  const { worktree } = startedRun(repo, { tasks: T });
  put(worktree, 'src/[id].js', 'b\n'); put(worktree, 'src/i.js', 'b\n');
  const d = diffOf(worktree, ['src/[id].js']);
  assert.match(d, /\[id\]\.js/);
  assert.doesNotMatch(d, /src\/i\.js/);
});

test('start records approved_head as the worktree HEAD, and an old run without it falls back to base_commit', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const { runDir, worktree } = startedRun(repo, { tasks: T });
  const run = loadRun(runDir);
  assert.equal(run.approved_head, head(worktree));
  assert.equal(run.approved_head, run.base_commit);
  const old = { ...run };
  delete old.approved_head;
  writeFileSync(join(runDir, 'run.json'), JSON.stringify(old));
  put(worktree, 'src/a.js'); sh(worktree, 'add', '-A'); sh(worktree, 'commit', '-q', '-m', 'sneaky');
  const a = auditTask(runDir, 'T-001');
  assert.equal(a.head_moved, true);
  assert.equal(a.ok, false);
  assert.equal(factory(['start', '--run', runDir]).code, 0);
  assert.equal(loadRun(runDir).approved_head ?? old.base_commit, old.base_commit);
});

test('changedFiles(worktree, since) lists committed, staged, unstaged and untracked paths, and both sides of a rename', () => {
  const repo = tmpRepo({ 'src/old.txt': 'one\ntwo\nthree\nfour\n', 'src/edit.txt': 'a\n' });
  const { worktree } = startedRun(repo, { tasks: T });
  const base = head(worktree);
  put(worktree, 'src/committed.js'); sh(worktree, 'add', '-A'); sh(worktree, 'commit', '-q', '-m', 'c');
  assert.deepEqual(changedFiles(worktree), []);
  assert.deepEqual(changedFiles(worktree, base), ['src/committed.js']);
  sh(worktree, 'mv', 'src/old.txt', 'src/new.txt');
  put(worktree, 'src/edit.txt', 'b\n');
  put(worktree, 'src/untracked.js');
  put(worktree, 'src/staged.js'); sh(worktree, 'add', 'src/staged.js');
  put(worktree, 'ignored.log'); put(worktree, '.gitignore', '*.log\n');
  assert.deepEqual(changedFiles(worktree, base), ['.gitignore', 'src/committed.js', 'src/edit.txt', 'src/new.txt', 'src/old.txt', 'src/staged.js', 'src/untracked.js']);
});

test('audit: a change the worker committed itself is not clean', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const { runDir, worktree } = startedRun(repo, { tasks: T });
  put(worktree, 'src/a.js'); put(worktree, 'test/sneaky.js');
  sh(worktree, 'add', '-A'); sh(worktree, 'commit', '-q', '-m', 'worker commit');
  const a = auditTask(runDir, 'T-001');
  assert.equal(a.head_moved, true);
  assert.equal(a.ok, false);
  assert.deepEqual(a.outside, ['test/sneaky.js']);
});

test('audit: files hidden with skip-worktree or assume-unchanged are reported and fail the audit', () => {
  const repo = tmpRepo({ 'src/skip.txt': 'x\n', 'src/assume.txt': 'x\n', 'src/plain.txt': 'x\n' });
  const { runDir, worktree } = startedRun(repo, { tasks: T });
  assert.deepEqual(auditTask(runDir, 'T-001').hidden, []);
  sh(worktree, 'update-index', '--skip-worktree', 'src/skip.txt');
  sh(worktree, 'update-index', '--assume-unchanged', 'src/assume.txt');
  put(worktree, 'src/skip.txt', 'changed\n'); put(worktree, 'src/assume.txt', 'changed\n');
  const a = auditTask(runDir, 'T-001');
  assert.deepEqual(a.hidden, ['src/assume.txt', 'src/skip.txt']);
  assert.equal(a.ok, false);
});

test('audit leaves git-ignored files out by design', () => {
  const repo = tmpRepo({ '.gitignore': 'build/\n' });
  const { runDir, worktree } = startedRun(repo, { tasks: T });
  put(worktree, 'build/out.js');
  assert.deepEqual(auditTask(runDir, 'T-001'), { ok: true, outside: [], protected: [], lock_ok: true, head_moved: false, hidden: [] });
});
