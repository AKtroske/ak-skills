import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpHome } from './helpers.mjs';
import { runArms } from '../tools/plan-arms.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, 'fixtures', 'plan-ref');
const PLUGIN = join(HERE, '..', '..');
const TOOL = join(HERE, '..', 'tools', 'plan-arms.mjs');

const task = (id, role, touches, after = []) => ({
  id, title: `Task ${id}`, cites: ['R-1', 'R-2', 'R-3'], touches, checks: ['S-1', 'S-2', 'S-3'],
  after, start: 1, role, repairs: null, round: null,
});

// A plan the validator accepts: the tests first, then the store and routes after them.
const VALID = {
  checks: [],
  tasks: [
    task('T-001', 'check', ['test/notes.test.js']),
    task('T-002', 'build', ['src/notes/store.js'], ['T-001']),
  ],
  not_built: [],
};

// A plan the validator refuses: a build task cites a requirement the spec does not have.
const INVALID = {
  checks: [],
  tasks: [{ ...task('T-001', 'build', ['src/notes/']), cites: ['R-9'] }],
  not_built: [],
};

// Stands in for `claude -p`: writes a canned tasks.json where the packet says to,
// valid on even calls and invalid on odd ones, and records what it was given.
function stubClaude(calls) {
  return async (req) => {
    calls.push(req);
    const plan = calls.length % 2 === 1 ? VALID : INVALID;
    writeFileSync(join(req.runDir, 'tasks.json'), JSON.stringify(plan, null, 2));
    return { code: 0, stdout: JSON.stringify({ type: 'result', result: '{"questions":[],"needs":[],"status":"done"}' }) };
  };
}

test('each arm runs N times through the injected claude, and each run is validated and graded', async () => {
  tmpHome();
  const calls = [];
  const rows = await runArms({ fixture: FIXTURE, runs: 2, runClaude: stubClaude(calls) });

  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map((r) => r.arm), ['design', 'design', 'no-design', 'no-design']);
  assert.equal(calls.length, 4);

  // Odd calls wrote the valid plan; even calls the invalid one.
  assert.deepEqual(rows.map((r) => r.validated), [true, false, true, false]);
  assert.deepEqual(rows.map((r) => r.tasks), [2, 1, 2, 1]);
  // The valid plan reaches store.js and the test, not routes.js; the invalid one reaches store.js and routes.js.
  assert.deepEqual(rows.map((r) => r.coverage.toFixed(3)), ['0.667', '0.667', '0.667', '0.667']);
  assert.deepEqual(rows[0].missed, ['src/notes/routes.js']);

  for (const c of calls) {
    assert.match(c.prompt, /^Your packet is \/.+planner-tasks\.md\. Read it and do exactly what it says\.$/);
    assert.ok(existsSync(c.packet), 'the packet the planner is pointed at exists');
    assert.ok(c.args.includes('-p') && c.args.includes('--plugin-dir') && c.args.includes('--output-format'));
    assert.equal(c.args[c.args.indexOf('--model') + 1], 'opus');
    assert.equal(c.args[c.args.indexOf('--output-format') + 1], 'json');
  }

  // The design arm hands the planner a design; the no-design arm does not. (The tasks packet
  // still lists design.md in both arms: the CLI names it whatever `plan.design` says.)
  assert.ok(existsSync(join(calls[0].runDir, 'design.md')));
  assert.ok(!existsSync(join(calls[2].runDir, 'design.md')));
  assert.match(readFileSync(calls[0].packet, 'utf8'), /design\.md/);
  const profile = JSON.parse(readFileSync(join(calls[2].repo, '.factory', 'profile.json'), 'utf8'));
  assert.equal(profile.plan.design, false);
});

test('a claude call that fails is a row that did not validate, not a crash', async () => {
  tmpHome();
  const rows = await runArms({
    fixture: FIXTURE, runs: 1, arms: ['design'],
    runClaude: async () => ({ code: 1, stdout: '', stderr: 'boom' }),
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].validated, false);
  assert.equal(rows[0].tasks, 0);
  assert.equal(rows[0].coverage, 0);
  assert.match(rows[0].error, /claude exited 1/);
});

// ---- Shape mode ----

const plan = (tasks) => ({ checks: [], tasks, not_built: [] });

// Stands in for the planner: writes the next of `drafts` each time it is called.
function planner(calls, drafts) {
  return async (req) => {
    calls.push({ ...req, text: readFileSync(req.packet, 'utf8') });
    const draft = drafts[Math.min(calls.length, drafts.length) - 1];
    writeFileSync(join(req.runDir, 'tasks.json'), JSON.stringify(draft, null, 2));
    return { code: 0, stdout: '{}' };
  };
}

test('--baseline needs --shape and a checkout with a cli, and fails before any claude call', () => {
  const run = (...args) => spawnSync('node', [TOOL, ...args], { encoding: 'utf8' });
  const alone = run('--baseline', PLUGIN);
  assert.equal(alone.status, 2);
  assert.match(alone.stderr, /--baseline goes with --shape/);
  const empty = run('--shape', '--baseline', HERE);
  assert.equal(empty.status, 2);
  assert.match(empty.stderr, /no factory\/cli\.mjs/);
  const bare = run('--shape', '--baseline');
  assert.equal(bare.status, 2);
  assert.match(bare.stderr, /--baseline needs a folder/);
});
