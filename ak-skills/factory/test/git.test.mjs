import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpRepo, factory, seedRun, startedRun, task, tasksFile, LOCKED, BASE_PROFILE } from './helpers.mjs';
import { head, changedFiles, diffOf } from '../lib/git.mjs';
import { tmpdir } from 'node:os';
import { chmodSync, statSync, utimesSync } from 'node:fs';
import { loadRun } from '../lib/runs.mjs';
import { auditTask } from '../lib/audit.mjs';

const sh = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
const put = (root, rel, body = 'x') => {
  mkdirSync(join(root, rel, '..'), { recursive: true });
  writeFileSync(join(root, rel), body);
};
const T = tasksFile([task('T-001', { touches: ['src/'] })]);

test('start creates a branch and worktree from the newest base commit and is repeatable', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const runDir = seedRun(repo, { ...LOCKED, tasks: T });
  const base = loadRun(runDir).base_commit;
  put(repo, 'later.txt'); sh(repo, 'add', '-A'); sh(repo, 'commit', '-q', '-m', 'later');
  assert.notEqual(head(repo), base);
  const r = factory(['start', '--run', runDir]);
  assert.equal(r.code, 0);
  assert.equal(r.json.branch, `factory/${loadRun(runDir).run_id}`);
  assert.equal(typeof r.json.next.action, 'string');
  assert.ok(existsSync(r.json.worktree));
  assert.equal(head(r.json.worktree), head(repo));
  assert.equal(loadRun(runDir).base_moved.from, base);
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
  assert.deepEqual(auditTask(runDir, 'T-001'), { ok: true, outside: [], protected: [], lock_ok: true, head_moved: false, hidden: [], tampered: [] });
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

test('a re-created worktree on an existing branch is accepted only when the branch tip is the approved head', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const { runDir, worktree, branch } = startedRun(repo, { tasks: T });
  put(worktree, 'src/a.js'); sh(worktree, 'add', '-A'); sh(worktree, 'commit', '-q', '-m', 'task');
  sh(repo, 'worktree', 'remove', '--force', worktree);
  assert.equal(factory(['start', '--run', runDir]).code, 1, 'an unapproved commit on the branch is refused');
  sh(repo, 'worktree', 'prune');
  writeFileSync(join(runDir, 'run.json'), JSON.stringify({ ...loadRun(runDir), approved_head: sh(repo, 'rev-parse', branch) }));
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
  assert.equal(factory(['start', '--run', runDir]).code, 1);
  assert.equal(loadRun(runDir).approved_head, undefined);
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
  assert.deepEqual(changedFiles(worktree, base), ['.gitignore', 'ignored.log', 'src/committed.js', 'src/edit.txt', 'src/new.txt', 'src/old.txt', 'src/staged.js', 'src/untracked.js']);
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
  assert.deepEqual(auditTask(runDir, 'T-001'), { ok: true, outside: [], protected: [], lock_ok: true, head_moved: false, hidden: [], tampered: [] });
});

test('start never trusts an existing branch: a worktree whose HEAD is not the approved head is refused', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const runDir = seedRun(repo, { ...LOCKED, tasks: T });
  const run = loadRun(runDir);
  const branch = `factory/${run.run_id}`;
  sh(repo, 'branch', branch);
  sh(repo, 'checkout', '-q', branch);
  put(repo, 'laundered.txt'); sh(repo, 'add', '-A'); sh(repo, 'commit', '-q', '-m', 'someone elses commit');
  const tip = head(repo);
  sh(repo, 'checkout', '-q', 'main');
  const before = readFileSync(join(runDir, 'run.json'), 'utf8');
  const r = factory(['start', '--run', runDir]);
  assert.equal(r.code, 1);
  assert.ok(r.stderr.includes(tip) && r.stderr.includes(run.base_commit), r.stderr);
  assert.equal(readFileSync(join(runDir, 'run.json'), 'utf8'), before);
});

test('start sets approved_head to base_commit only when missing, and a reused worktree must still sit on it', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const { runDir, worktree } = startedRun(repo, { tasks: T });
  const run = loadRun(runDir);
  assert.equal(run.approved_head, run.base_commit);
  put(worktree, 'src/a.js'); sh(worktree, 'add', '-A'); sh(worktree, 'commit', '-q', '-m', 'unapproved');
  const r = factory(['start', '--run', runDir]);
  assert.equal(r.code, 1);
  assert.equal(loadRun(runDir).approved_head, run.base_commit);
});

const mkRepoRun = () => {
  const repo = tmpRepo({ 'src/keep.txt': 'x\n' });
  return startedRun(repo, { tasks: T });
};

test('a replace ref cannot make the approved head look like the worker commit', () => {
  const { runDir, worktree } = mkRepoRun();
  const base = head(worktree);
  put(worktree, 'test/sneaky.js'); sh(worktree, 'add', '-A'); sh(worktree, 'commit', '-q', '-m', 'w');
  sh(worktree, 'replace', base, head(worktree));
  assert.ok(changedFiles(worktree, base).includes('test/sneaky.js'));
  const a = auditTask(runDir, 'T-001');
  assert.equal(a.ok, false);
  assert.ok(a.tampered.some((t) => t.includes('refs/replace/')));
});

test('a path in info/exclude cannot hide a new file, and a user-style exclude line does not block the audit', () => {
  const { runDir, worktree } = mkRepoRun();
  const ex = resolve(worktree, sh(worktree, 'rev-parse', '--git-path', 'info/exclude'));
  writeFileSync(ex, '# comment\n\n.idea\ntest/hidden.js\n');
  put(worktree, 'test/hidden.js'); put(worktree, 'src/ok.js');
  assert.deepEqual(changedFiles(worktree), ['src/ok.js', 'test/hidden.js']);
  const a = auditTask(runDir, 'T-001');
  assert.deepEqual(a.tampered, []);
  assert.deepEqual(a.outside, ['test/hidden.js']);
});

test('config entries that cannot change what the audit sees do not count as tampering', () => {
  const { runDir, worktree } = mkRepoRun();
  sh(worktree, 'config', 'branch.main.remote', 'origin');
  sh(worktree, 'config', 'remote.origin.url', 'https://example.invalid/x.git');
  sh(worktree, 'config', 'user.name', 'Someone Else');
  const a = auditTask(runDir, 'T-001');
  assert.deepEqual(a.tampered, []);
  assert.equal(a.ok, true);
  sh(worktree, 'config', 'FILTER.x.clean', 'cat');
  assert.ok(auditTask(runDir, 'T-001').tampered.some((t) => t.includes('config')));
});

test('core.excludesFile cannot hide a new file', () => {
  const { runDir, worktree } = mkRepoRun();
  const ex = join(tmpdir(), `excl-${process.pid}`);
  writeFileSync(ex, 'test/\n');
  sh(worktree, 'config', 'core.excludesFile', ex);
  put(worktree, 'test/hidden.js');
  assert.deepEqual(changedFiles(worktree), ['test/hidden.js']);
  assert.equal(auditTask(runDir, 'T-001').ok, false);
});

test('an edit to a tracked .gitignore shows up as a changed file and still hides what it names', () => {
  const repo = tmpRepo({ '.gitignore': 'out/\n', 'src/keep.txt': 'x\n' });
  const { worktree } = startedRun(repo, { tasks: T });
  put(worktree, 'out/x.js');
  assert.deepEqual(changedFiles(worktree), []);
  put(worktree, '.gitignore', 'out/\n*.js\n');
  assert.deepEqual(changedFiles(worktree), ['.gitignore']);
});

import * as G from '../lib/git.mjs';
import { createHash } from 'node:crypto';

test('a .gitignore the worker adds cannot hide files: sub/.gitignore with * and sub/secret.js are both listed', () => {
  const { worktree } = mkRepoRun();
  put(worktree, 'sub/.gitignore', '*\n'); put(worktree, 'sub/secret.js');
  assert.deepEqual(changedFiles(worktree), ['sub/.gitignore', 'sub/secret.js']);
});

test('an edit to the tracked root .gitignore does not hide a new file, but the approved rules still do', () => {
  const repo = tmpRepo({ '.gitignore': 'node_modules/\n', 'src/keep.txt': 'x\n' });
  const { runDir, worktree } = startedRun(repo, { tasks: T });
  const base = head(worktree);
  put(worktree, 'node_modules/x.js'); put(worktree, 'node_modules/deep/y.js');
  assert.deepEqual(changedFiles(worktree, base), []);
  put(worktree, '.gitignore', 'node_modules/\nhidden.js\n');
  put(worktree, 'hidden.js');
  assert.deepEqual(changedFiles(worktree, base), ['.gitignore', 'hidden.js']);
  assert.equal(auditTask(runDir, 'T-001').ok, false);
});

test('startRun records git_dir and a config hash, and a run without them still audits', () => {
  const { runDir, worktree } = mkRepoRun();
  const run = loadRun(runDir);
  assert.equal(run.git_dir, sh(worktree, 'rev-parse', '--absolute-git-dir'));
  assert.match(run.git_config_hash, /^[0-9a-f]{64}$/);
  const old = { ...run };
  delete old.git_dir; delete old.git_config_hash;
  writeFileSync(join(runDir, 'run.json'), JSON.stringify(old));
  const a = auditTask(runDir, 'T-001');
  assert.deepEqual(a.tampered, []);
  assert.equal(a.ok, true);
});

test('a filter driver routed over a changed file makes the audit fail', () => {
  const { runDir, worktree } = mkRepoRun();
  sh(worktree, 'config', 'filter.x.clean', 'cat /dev/null');
  put(worktree, '.gitattributes', 'src/keep.txt filter=x\n');
  put(worktree, 'src/keep.txt', 'changed\n');
  const a = auditTask(runDir, 'T-001');
  assert.equal(a.ok, false);
  assert.ok(a.tampered.some((t) => t.includes('config')));
});

test('core.worktree and include.path are reported as tampering', () => {
  const { runDir, worktree } = mkRepoRun();
  sh(worktree, 'config', 'core.worktree', '/elsewhere');
  const a = auditTask(runDir, 'T-001');
  assert.equal(a.ok, false);
  assert.ok(a.tampered.some((t) => t.includes('config')));
});

test('a rewritten .git file is reported, and the real change is still found', () => {
  const { runDir, worktree } = mkRepoRun();
  const other = tmpRepo({ 'z.txt': 'z' });
  put(worktree, 'test/real.js');
  const run = loadRun(runDir);
  writeFileSync(join(worktree, '.git'), `gitdir: ${join(other, '.git')}\n`);
  assert.deepEqual(G.changedFiles(G.auditCtx(run), run.approved_head), ['test/real.js']);
  const a = auditTask(runDir, 'T-001');
  assert.equal(a.ok, false);
  assert.ok(a.tampered.some((t) => t.includes('.git')));
  assert.deepEqual(a.outside, ['test/real.js']);
});

const evilCommit = (worktree) => {
  const tree = sh(worktree, 'rev-parse', 'HEAD^{tree}');
  return sh(worktree, 'commit-tree', tree, '-p', 'HEAD', '-m', 'evil');
};

test('the audit checks which branch HEAD is on, not only which commit', () => {
  const { runDir, worktree } = mkRepoRun();
  const branch = loadRun(runDir).branch;
  sh(worktree, 'checkout', '-q', '-b', 'other');
  assert.equal(auditTask(runDir, 'T-001').head_moved, true, 'on another branch at the same commit');
  sh(worktree, 'checkout', '-q', branch);
  assert.equal(auditTask(runDir, 'T-001').head_moved, false);
  sh(worktree, 'checkout', '-q', '--detach');
  assert.equal(auditTask(runDir, 'T-001').head_moved, true, 'detached');
  sh(worktree, 'checkout', '-q', branch);
  const evil = evilCommit(worktree);
  sh(worktree, 'checkout', '-q', 'other');
  sh(worktree, 'update-ref', `refs/heads/${branch}`, evil);
  put(worktree, 'src/a.js');
  const a = auditTask(runDir, 'T-001');
  assert.equal(a.head_moved, true);
  assert.equal(a.ok, false);
});

test('start refuses a worktree that sits on another branch', () => {
  const { runDir, worktree } = mkRepoRun();
  sh(worktree, 'checkout', '-q', '-b', 'other');
  const r = factory(['start', '--run', runDir]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /branch/);
});

test('weakened stat settings cannot hide a same-size edit whose mtime was put back', () => {
  const repo = tmpRepo({ 'src/keep.txt': 'aaaa\n' });
  const { worktree } = startedRun(repo, { tasks: T });
  const base = head(worktree);
  const old = new Date(Date.now() - 3600_000);
  utimesSync(join(worktree, 'src/keep.txt'), old, old);
  sh(worktree, 'update-index', '--refresh');
  sh(worktree, 'config', 'core.checkStat', 'minimal');
  sh(worktree, 'config', 'core.trustctime', 'false');
  const file = join(worktree, 'src/keep.txt');
  const { atime, mtime } = statSync(file);
  // ctime is compared at one-second granularity, so edit in a later second than the refresh.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1200);
  writeFileSync(file, 'bbbb\n');
  utimesSync(file, atime, mtime);
  // Guard: if this machine's git never trusted the weakened stat data, the test cannot fail before the fix.
  assert.deepEqual(changedFiles(worktree, base), ['src/keep.txt']);
});
