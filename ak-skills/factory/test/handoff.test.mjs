import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpRepo, factory, seedRun, LOCKED } from './helpers.mjs';
import { loadRun, saveRun } from '../lib/runs.mjs';

const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

function ended(runDir, end_state) {
  saveRun(runDir, { ...loadRun(runDir), end_state });
}

test('handoff is ready for a locked run and prints what a new session needs', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const runDir = seedRun(repo, LOCKED);
  const run = loadRun(runDir);
  const r = factory(['handoff', '--run', runDir]);
  assert.equal(r.code, 0);
  assert.equal(r.json.ready, true);
  assert.equal(r.json.run_id, run.run_id);
  assert.equal(r.json.cwd, run.repo_root);
  assert.equal(r.json.title, 'Factory run: seeded run');
  assert.equal(r.json.prompt, `/factory-run ${run.run_id} --here`);
  assert.equal(r.json.command, `claude '/factory-run ${run.run_id} --here'`);
  assert.ok(r.json.background.length >= 80);
  assert.ok(r.json.background.includes(runDir));
  assert.match(r.json.background, /ask nobody/);
});

test('handoff refuses a run whose spec is not locked', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const runDir = seedRun(repo, { spec: LOCKED.spec });
  const r = factory(['handoff', '--run', runDir]);
  assert.equal(r.code, 1);
  assert.equal(r.json.ready, false);
  assert.match(r.json.reason, /not locked yet/);
  assert.match(r.json.reason, /\/factory-spec/);
  assert.equal(r.stderr.trim(), r.json.reason);
});

test('handoff refuses a run with a locked file changed and names the file', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const runDir = seedRun(repo, LOCKED);
  writeFileSync(join(runDir, 'spec.md'), LOCKED.spec + '\nmore\n');
  const r = factory(['handoff', '--run', runDir]);
  assert.equal(r.code, 1);
  assert.equal(r.json.ready, false);
  assert.match(r.json.reason, /changed since the lock/);
  assert.match(r.json.reason, /spec\.md/);
  assert.equal(r.stderr.trim(), r.json.reason);
});

test('handoff refuses an ended run and offers resume only for a blocked one', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const blocked = seedRun(repo, LOCKED);
  ended(blocked, 'blocked');
  const a = factory(['handoff', '--run', blocked]);
  assert.equal(a.code, 1);
  assert.equal(a.json.ready, false);
  assert.match(a.json.reason, /blocked/);
  const id = loadRun(blocked).run_id;
  assert.ok(a.json.reason.includes(`/factory-run ${id} --here --resume`));
  assert.equal(a.json.resume_prompt, `/factory-run ${id} --here --resume`);
  for (const state of ['verified', 'needs-human']) {
    const dir = seedRun(repo, LOCKED);
    ended(dir, state);
    const b = factory(['handoff', '--run', dir]);
    assert.equal(b.code, 1);
    assert.equal(b.json.ready, false);
    assert.ok(b.json.reason.includes(state));
    assert.ok(!b.json.reason.includes('--resume'));
    assert.equal('resume_prompt' in b.json, false);
  }
});

test('handoff quotes the run id in the command', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const runDir = seedRun(repo, LOCKED);
  saveRun(runDir, { ...loadRun(runDir), run_id: "odd'id" });
  const r = factory(['handoff', '--run', runDir]);
  assert.equal(r.json.command, `claude '/factory-run odd'\\''id --here'`);
});

test('handoff changes nothing on disk', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const runDir = seedRun(repo, LOCKED);
  const before = [sha(join(runDir, 'run.json')), readdirSync(runDir).sort().join(',')];
  factory(['handoff', '--run', runDir]);
  ended(runDir, 'blocked');
  const mid = [sha(join(runDir, 'run.json')), readdirSync(runDir).sort().join(',')];
  factory(['handoff', '--run', runDir]);
  assert.deepEqual([sha(join(runDir, 'run.json')), readdirSync(runDir).sort().join(',')], mid);
  assert.equal(before[1], mid[1]);
});
