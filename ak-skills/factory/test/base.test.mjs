import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpRepo, factory, seedRun, LOCKED } from './helpers.mjs';
import { loadRun, saveRun, startRun } from '../lib/runs.mjs';
import { git, head, changedFiles, auditCtx, fetchUpstream, upstreamOf } from '../lib/git.mjs';
import { buildPlannerPacket } from '../lib/packet.mjs';
import { statusText, statusInfo } from '../lib/status.mjs';

const sh = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'ignore' });

// Adds a commit that writes the files; returns its sha.
function commit(repo, files, msg = 'more') {
  for (const [rel, body] of Object.entries(files)) {
    const p = join(repo, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
  }
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-q', '-m', msg);
  return head(repo);
}

// A bare repo that `repo`'s main tracks.
function withUpstream(repo) {
  const bare = mkdtempSync(join(tmpdir(), 'factory-bare-'));
  sh(bare, 'init', '-q', '--bare', '-b', 'main');
  sh(repo, 'remote', 'add', 'origin', bare);
  sh(repo, 'push', '-q', '-u', 'origin', 'main');
  return bare;
}

// Pushes a new commit to the bare repo from a second clone.
function pushFromClone(bare, files) {
  const clone = mkdtempSync(join(tmpdir(), 'factory-clone-'));
  sh(tmpdir(), 'clone', '-q', bare, clone);
  sh(clone, 'config', 'user.name', 'Other');
  sh(clone, 'config', 'user.email', 'other@example.invalid');
  sh(clone, 'config', 'commit.gpgsign', 'false');
  return commit(clone, files, 'upstream work') && (sh(clone, 'push', '-q', 'origin', 'main'), head(clone));
}

const seed = (repo, extra = {}) => seedRun(repo, { ...LOCKED, ...extra });
const start = (runDir) => factory(['start', '--run', runDir]);
const hashDir = (dir) => createHash('sha256').update(readFileSync(join(dir, 'run.json'))).digest('hex');

test('nothing moved: no base_moved, moved false, worktree at the recorded commit', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const runDir = seed(repo);
  const recorded = loadRun(runDir).base_commit;
  const r = start(runDir);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json.base, { commit: recorded, moved: false });
  const run = loadRun(runDir);
  assert.equal('base_moved' in run, false);
  assert.equal(head(r.json.worktree), recorded);
});

test('the local branch moved ahead: the run builds from the new tip', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const runDir = seed(repo);
  const old = loadRun(runDir).base_commit;
  commit(repo, { 'b.txt': '1' });
  const tip = commit(repo, { 'c.txt': '2' });
  const r = start(runDir);
  const run = loadRun(runDir);
  assert.equal(head(r.json.worktree), tip);
  assert.equal(run.base_commit, tip);
  assert.equal(run.approved_head, tip);
  assert.equal(run.base_moved.from, old);
  assert.equal(run.base_moved.to, tip);
  assert.equal(run.base_moved.source, 'local');
  assert.equal(run.base_moved.commits, 2);
  assert.equal(run.base_moved.rewritten, false);
  assert.equal(r.json.base.moved, true);
  assert.equal(r.json.base.commits, 2);
  assert.equal(r.json.base.from, old);
});

test('the upstream is ahead of the local branch: it is fetched and used, the local branch stays', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const bare = withUpstream(repo);
  const runDir = seed(repo);
  const localTip = head(repo);
  const newest = pushFromClone(bare, { 'u.txt': 'upstream' });
  const r = start(runDir);
  assert.equal(r.code, 0, r.stderr);
  const run = loadRun(runDir);
  assert.equal(run.base_commit, newest);
  assert.equal(run.base_moved.source, 'upstream');
  assert.equal(run.base_moved.commits, 1);
  assert.equal(git(repo, 'rev-parse', 'refs/heads/main'), localTip);
  assert.equal(head(r.json.worktree), newest);
});

test('local and upstream have diverged: the local tip is used', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const bare = withUpstream(repo);
  const runDir = seed(repo);
  pushFromClone(bare, { 'u.txt': 'upstream' });
  const localTip = commit(repo, { 'l.txt': 'local' });
  const r = start(runDir);
  const run = loadRun(runDir);
  assert.equal(run.base_commit, localTip);
  assert.equal(run.base_moved.source, 'local');
  assert.equal(head(r.json.worktree), localTip);
});

test('local ahead of an unchanged upstream: the local tip is used', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  withUpstream(repo);
  const runDir = seed(repo);
  const localTip = commit(repo, { 'l.txt': 'local' });
  start(runDir);
  assert.equal(loadRun(runDir).base_commit, localTip);
});

test('a failing fetch is ignored and the local tip is used', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const bare = withUpstream(repo);
  const runDir = seed(repo);
  const tip = commit(repo, { 'l.txt': 'local' });
  rmSync(bare, { recursive: true, force: true });
  const r = start(runDir);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(loadRun(runDir).base_commit, tip);
  assert.equal(loadRun(runDir).base_moved.source, 'local');
});

test('a rewritten branch: the tip is used, rewritten is true and commits is null', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  commit(repo, { 'b.txt': '1' });
  const runDir = seed(repo);
  const old = loadRun(runDir).base_commit;
  sh(repo, 'reset', '-q', '--hard', 'HEAD~1');
  const tip = commit(repo, { 'z.txt': 'other history' });
  const r = start(runDir);
  assert.equal(r.code, 0, r.stderr);
  const m = loadRun(runDir).base_moved;
  assert.equal(m.from, old);
  assert.equal(m.to, tip);
  assert.equal(m.rewritten, true);
  assert.equal(m.commits, null);
  assert.equal(r.json.base.rewritten, true);
  assert.match(statusText(runDir), /rewritten/);
});

test('a detached head at spec time keeps the recorded commit', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  sh(repo, 'checkout', '-q', '--detach');
  const runDir = seed(repo);
  assert.equal(loadRun(runDir).base_branch, 'HEAD');
  const recorded = loadRun(runDir).base_commit;
  sh(repo, 'checkout', '-q', 'main');
  commit(repo, { 'b.txt': '1' });
  const r = start(runDir);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.base.moved, false);
  assert.equal(loadRun(runDir).base_commit, recorded);
  assert.equal('base_moved' in loadRun(runDir), false);
});

test('a deleted base branch keeps the recorded commit', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  sh(repo, 'checkout', '-q', '-b', 'topic');
  const runDir = seed(repo);
  const recorded = loadRun(runDir).base_commit;
  sh(repo, 'checkout', '-q', 'main');
  sh(repo, 'branch', '-D', 'topic');
  const r = start(runDir);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.base.moved, false);
  assert.equal(loadRun(runDir).base_commit, recorded);
});

test('a second start never moves the base again', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const runDir = seed(repo);
  const first = commit(repo, { 'b.txt': '1' });
  start(runDir);
  commit(repo, { 'c.txt': '2' });
  const r = start(runDir);
  assert.equal(r.code, 0, r.stderr);
  const run = loadRun(runDir);
  assert.equal(run.base_commit, first);
  assert.equal(run.base_moved.to, first);
  assert.equal(r.json.base.moved, true);
  assert.equal(r.json.base.commit, first);
});

test('grounded_changed lists only changed paths that grounding.md names, sorted', () => {
  const repo = tmpRepo({ 'src/a.js': '1', 'src/b.js': '1', 'src/c.js': '1', 'src/d.js': '1' });
  const runDir = seed(repo);
  writeFileSync(join(runDir, 'grounding.md'), '- `src/c.js:3-9` the c file\n- `src/a.js:2` and src/b.js, also `src/d.js`\n- `src/gone.js` not there\n');
  commit(repo, { 'src/c.js': '2', 'src/a.js': '2', 'src/d.js': '2', 'src/other.js': '2' });
  start(runDir);
  assert.deepEqual(loadRun(runDir).base_moved.grounded_changed, ['src/a.js', 'src/c.js', 'src/d.js']);
});

test('grounded_changed is capped at 50 paths', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const runDir = seed(repo);
  const names = Array.from({ length: 60 }, (_, i) => `f/n${String(i).padStart(2, '0')}.txt`);
  writeFileSync(join(runDir, 'grounding.md'), names.map((n) => `- \`${n}\``).join('\n') + '\n');
  commit(repo, Object.fromEntries(names.map((n) => [n, '1'])));
  start(runDir);
  const g = loadRun(runDir).base_moved.grounded_changed;
  assert.equal(g.length, 50);
  assert.deepEqual(g, [...g].sort());
});

test('status shows the move, and says nothing when the base did not move', () => {
  const repo = tmpRepo({ 'src/a.js': '1' });
  const runDir = seed(repo);
  writeFileSync(join(runDir, 'grounding.md'), '`src/a.js:1`\n');
  start(runDir);
  assert.equal(statusInfo(runDir).base_moved, null);
  assert.doesNotMatch(statusText(runDir), /^base:/m);

  const repo2 = tmpRepo({ 'src/a.js': '1' });
  const runDir2 = seed(repo2);
  writeFileSync(join(runDir2, 'grounding.md'), '`src/a.js:1`\n');
  commit(repo2, { 'x.txt': '1' });
  const tip = commit(repo2, { 'src/a.js': '2' });
  start(runDir2);
  assert.match(statusText(runDir2), new RegExp(`^base: moved 2 commits to ${tip.slice(0, 7)} \\(local\\) since the spec; 1 file the spec was grounded on changed$`, 'm'));
  assert.equal(statusInfo(runDir2).base_moved.commits, 2);
});

test('handoff reports the base before the run starts, reads only, and stays quiet after', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const runDir = seed(repo);
  const recorded = loadRun(runDir).base_commit;
  let r = factory(['handoff', '--run', runDir]);
  assert.deepEqual(r.json.base, { recorded, newest: recorded, commits: 0 });
  assert.doesNotMatch(r.json.background, /has moved/);

  commit(repo, { 'b.txt': '1' });
  const tip = commit(repo, { 'c.txt': '2' });
  const before = hashDir(runDir);
  r = factory(['handoff', '--run', runDir]);
  assert.deepEqual(r.json.base, { recorded, newest: tip, commits: 2 });
  assert.match(r.json.background, /The code has moved 2 commits since the spec was written; the run builds from the newest commit\./);
  assert.equal(hashDir(runDir), before);
  assert.equal(loadRun(runDir).base_commit, recorded);

  start(runDir);
  r = factory(['handoff', '--run', runDir]);
  assert.equal(r.json.ready, true);
  assert.equal('base' in r.json, false);
});

test('handoff does not fetch: an upstream commit that is not on disk is not seen', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const bare = withUpstream(repo);
  const runDir = seed(repo);
  const recorded = loadRun(runDir).base_commit;
  pushFromClone(bare, { 'u.txt': '1' });
  const r = factory(['handoff', '--run', runDir]);
  assert.equal(r.json.base.newest, recorded);
});

test('the tasks packet lists files changed since the design, and is unchanged without any', () => {
  const repo = tmpRepo({ 'src/a.js': '1', 'src/b.js': '1' });
  const runDir = seed(repo);
  const plain = readFileSync(buildPlannerPacket(runDir, 'tasks'), 'utf8');
  const run = loadRun(runDir);
  saveRun(runDir, { ...run, base_moved: { from: run.base_commit, to: run.base_commit, source: 'local', commits: 1, rewritten: false, grounded_changed: [] } });
  assert.equal(readFileSync(buildPlannerPacket(runDir, 'tasks'), 'utf8'), plain);
  saveRun(runDir, { ...run, base_moved: { from: run.base_commit, to: run.base_commit, source: 'local', commits: 1, rewritten: false, grounded_changed: ['src/a.js', 'src/b.js'] } });
  const text = readFileSync(buildPlannerPacket(runDir, 'tasks'), 'utf8');
  assert.match(text, /These files changed after the design was written\. Read each as it is now before planning/);
  assert.match(text, /- "src\/a\.js"\n- "src\/b\.js"/);
  assert.notEqual(text, plain);
});

test('later steps read the moved base: the worktree diff and the packet use the new commit', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const runDir = seed(repo);
  const tip = commit(repo, { 'newer.txt': 'arrived after the spec' });
  const r = start(runDir);
  const run = loadRun(runDir);
  assert.equal(run.base_commit, tip);
  writeFileSync(join(r.json.worktree, 'mine.txt'), 'work');
  // Files that came with the new base are not the worker's changes.
  assert.deepEqual(changedFiles(auditCtx(run), run.base_commit), ['mine.txt']);
  assert.equal(startRun(runDir).worktree, r.json.worktree);
});

test('handoff says 1 commit for a single new commit', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const runDir = seed(repo);
  commit(repo, { 'b.txt': '1' });
  const r = factory(['handoff', '--run', runDir]);
  assert.match(r.json.background, /moved 1 commit since the spec/);
});

test('a reference-transaction hook does not run during the fetch', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const bare = withUpstream(repo);
  const runDir = seed(repo);
  const marker = join(mkdtempSync(join(tmpdir(), 'factory-marker-')), 'hook-ran');
  const hook = join(repo, '.git', 'hooks', 'reference-transaction');
  mkdirSync(dirname(hook), { recursive: true });
  writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`);
  chmodSync(hook, 0o755);
  pushFromClone(bare, { 'u.txt': '1' });
  // Creating the worktree's branch legitimately fires the hook, so look at the fetch alone.
  fetchUpstream(repo, upstreamOf(repo, 'main'));
  assert.equal(existsSync(marker), false);
  assert.notEqual(git(repo, 'rev-parse', 'refs/remotes/origin/main'), head(repo));
});

test('a remote name that looks like an option is never fetched', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const runDir = seed(repo);
  const marker = join(mkdtempSync(join(tmpdir(), 'factory-marker-')), 'ran');
  sh(repo, 'config', 'branch.main.remote', `--upload-pack=touch ${marker}`);
  sh(repo, 'config', 'branch.main.merge', 'refs/heads/main');
  const tip = commit(repo, { 'b.txt': '1' });
  const r = start(runDir);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(loadRun(runDir).base_commit, tip);
  assert.equal(existsSync(marker), false);
});
