import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { tmpRepo, factory, BASE_PROFILE } from './helpers.mjs';
import { readJson, writeJsonAtomic, proseComplete } from '../lib/fsx.mjs';
import { git, head } from '../lib/git.mjs';
import { loadProfile } from '../lib/profile.mjs';

test('init refuses a repository with no profile and names every required section', () => {
  const repo = tmpRepo({ 'a.txt': 'x' }, null);
  const r = factory(['init', '--request', 'add a thing'], { cwd: repo });
  assert.equal(r.code, 1);
  for (const s of ['branch', 'ladder', 'limits', 'checkers', 'standing', 'environments', 'protected', 'pull_request'])
    assert.match(r.stderr, new RegExp(s));
});

test('init creates the run folder outside the repository and records the base', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const r = factory(['init', '--request', 'Add a withdraw button'], { cwd: repo });
  assert.equal(r.code, 0);
  const run = readJson(join(r.json.run_dir, 'run.json'));
  assert.equal(run.stage, 'spec');
  assert.equal(run.base_commit, head(repo));
  assert.equal(run.end_state, null);
  assert.ok(r.json.run_dir.startsWith(process.env.FACTORY_HOME));
  assert.match(readFileSync(join(r.json.run_dir, 'request.md'), 'utf8'), /Add a withdraw button/);
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.match(r.json.run_id, /^\d{8}-\d{6}-add-a-withdraw-button$/);
});

test('two inits in the same second get different run ids', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const a = factory(['init', '--request', 'same request here'], { cwd: repo });
  const b = factory(['init', '--request', 'same request here'], { cwd: repo });
  assert.equal(a.code, 0);
  assert.equal(b.code, 0);
  assert.notEqual(a.json.run_id, b.json.run_id);
  assert.notEqual(a.json.run_dir, b.json.run_dir);
});

test('writeJsonAtomic leaves no temp file; proseComplete needs a final status line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fsx-'));
  const target = join(dir, 'x.json');
  writeJsonAtomic(target, { a: 1 });
  assert.deepEqual(readdirSync(dir), ['x.json']);
  assert.deepEqual(readJson(target), { a: 1 });
  const p = join(dir, 'design.md');
  writeFileSync(p, 'a\nstatus: done\n');
  assert.equal(proseComplete(p), true);
  writeFileSync(p, 'a\n');
  assert.equal(proseComplete(p), false);
  assert.equal(proseComplete(join(dir, 'missing.md')), false);
});

test('loadProfile fills default limits', () => {
  const repo = tmpRepo({}, { ...BASE_PROFILE, limits: {}, plan: undefined });
  const p = loadProfile(repo);
  assert.deepEqual(p.limits, { decisions: 3, repeats: 2, repair_rounds: 2, files_per_task: 8, tasks_at_once: 1 });
  assert.equal(p.plan.design, true);
});
