import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpHome } from './helpers.mjs';
import { runArms, formatTable } from '../tools/plan-arms.mjs';

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'plan-ref');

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

test('the table has one row per run and a mean per arm', () => {
  const rows = [
    { arm: 'design', run: 1, validated: true, coverage: 1, tasks: 3 },
    { arm: 'design', run: 2, validated: false, coverage: 0.5, tasks: 2 },
    { arm: 'no-design', run: 1, validated: true, coverage: 2 / 3, tasks: 4 },
  ];
  const lines = formatTable(rows).trim().split('\n');
  assert.match(lines[0], /arm\s+run\s+validated first time\s+coverage\s+tasks/);
  assert.match(lines.find((l) => /^design\s+1\s/.test(l)), /yes\s+1\.00\s+3$/);
  assert.match(lines.find((l) => /^design\s+2\s/.test(l)), /no\s+0\.50\s+2$/);
  assert.match(lines.find((l) => /^design\s+mean\s/.test(l)), /1\/2\s+0\.75\s+2\.5$/);
  assert.match(lines.find((l) => /^no-design\s+mean\s/.test(l)), /1\/1\s+0\.67\s+4\.0$/);
});
