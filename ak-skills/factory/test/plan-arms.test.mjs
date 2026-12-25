import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpHome } from './helpers.mjs';
import { runArms, formatTable, runShapeArms, formatShapeTable } from '../tools/plan-arms.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, 'fixtures', 'plan-ref');
const SHAPE_FIXTURE = join(HERE, 'fixtures', 'plan-shape');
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

// ---- Shape mode ----

const step = (id, role, touches, checks, after = [], more = {}) => ({
  id, title: `Task ${id}`, cites: ['R-1'], touches, checks, after, start: 1, role, repairs: null, round: null, ...more,
});
const plan = (tasks) => ({ checks: [], tasks, not_built: [] });
const SERVER = 'src/server.js';
const TESTS = 'test/orders.test.js';

// Every test in the one test file, and every feature adding its own line to the server.
const QUEUED = plan([
  step('T-001', 'check', [TESTS], ['S-1', 'S-2']),
  step('T-002', 'check', [TESTS], ['S-3', 'S-4'], ['T-001']),
  step('T-003', 'check', [TESTS], ['S-5', 'S-6'], ['T-002']),
  step('T-004', 'build', ['src/orders/cancel.js', SERVER], ['S-1', 'S-2'], ['T-001']),
  step('T-005', 'build', ['src/orders/notes.js', SERVER], ['S-3', 'S-4'], ['T-004', 'T-002']),
  step('T-006', 'build', ['src/orders/search.js', SERVER], ['S-5', 'S-6'], ['T-005', 'T-003']),
]);
// A test file and a module per feature, and one task that wires them.
const SPLIT = plan([
  step('T-001', 'check', ['test/cancel.test.js'], ['S-1', 'S-2']),
  step('T-002', 'check', ['test/notes.test.js'], ['S-3', 'S-4']),
  step('T-003', 'check', ['test/search.test.js'], ['S-5', 'S-6']),
  step('T-004', 'build', ['src/orders/cancel.js'], [], ['T-001'], { why_after: { 'T-001': 'its test' } }),
  step('T-005', 'build', ['src/orders/notes.js'], [], ['T-002'], { why_after: { 'T-002': 'its test' } }),
  step('T-006', 'build', ['src/orders/search.js'], [], ['T-003'], { why_after: { 'T-003': 'its test' } }),
  step('T-007', 'build', [SERVER], ['S-1', 'S-2', 'S-3', 'S-4', 'S-5', 'S-6'], ['T-001', 'T-002', 'T-003', 'T-004', 'T-005', 'T-006'],
    { why_after: { 'T-004': 'wires it', 'T-005': 'wires it', 'T-006': 'wires it' } }),
]);
const REFUSED = plan([step('T-001', 'build', ['src/'], ['S-1'])]);

// Stands in for the planner: writes the next of `drafts` each time it is called.
function planner(calls, drafts) {
  return async (req) => {
    calls.push({ ...req, text: readFileSync(req.packet, 'utf8') });
    const draft = drafts[Math.min(calls.length, drafts.length) - 1];
    writeFileSync(join(req.runDir, 'tasks.json'), JSON.stringify(draft, null, 2));
    return { code: 0, stdout: '{}' };
  };
}
const shapeOf = (r) => [r.arm, r.stage, r.validated, r.tasks, r.longest_chain, r.widest_level, r.queues, r.unexplained];

test('the plan-shape fixture names reference files that exist in its repository, and its checks name tests in a folder', () => {
  for (const f of ['spec.md', 'scenarios.json', 'design.md', 'reference-files.txt', 'repo/.factory/profile.json', 'repo/test/orders.test.js', 'repo/src/server.js']) {
    assert.ok(existsSync(join(SHAPE_FIXTURE, f)), f);
  }
  const refs = readFileSync(join(SHAPE_FIXTURE, 'reference-files.txt'), 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  for (const f of refs) assert.ok(existsSync(join(SHAPE_FIXTURE, 'repo', f)), `reference file ${f} is not in plan-shape/repo`);
  const scenarios = JSON.parse(readFileSync(join(SHAPE_FIXTURE, 'scenarios.json'), 'utf8'));
  assert.equal(scenarios.length, 6);
  for (const s of scenarios) assert.ok(s.check.ref.includes('test/*.test.js') && !s.check.ref.includes('orders.test.js'), s.id);
});

test('shape: a queued first draft is held for one round, and both drafts get a row', async () => {
  tmpHome();
  const calls = [];
  const rows = await runShapeArms({ fixture: SHAPE_FIXTURE, runs: 1, runClaude: planner(calls, [QUEUED, SPLIT]) });
  assert.equal(calls.length, 2);
  assert.match(calls[1].text, /## Shape of the current tasks\.json/);
  assert.deepEqual(rows.map(shapeOf), [
    ['current', 'first draft', true, 6, 4, 2, 2, 0],
    ['current', 'after shape round', true, 7, 3, 3, 0, 0],
  ]);
  assert.deepEqual(rows.map((r) => r.calls), [1, 2]);
  assert.deepEqual(rows.map((r) => r.coverage), [1, 1]);
});

test('shape: with no shape round due the second row repeats the first and says so', async () => {
  tmpHome();
  const calls = [];
  const rows = await runShapeArms({ fixture: SHAPE_FIXTURE, runs: 1, runClaude: planner(calls, [SPLIT]) });
  assert.equal(calls.length, 1);
  assert.deepEqual(rows.map(shapeOf), [
    ['current', 'first draft', true, 7, 3, 3, 0, 0],
    ['current', 'after shape round', true, 7, 3, 3, 0, 0],
  ]);
  assert.match(rows[1].note, /no shape round/);
});

test('shape: a refused draft is sent back, and the first draft is the first valid one', async () => {
  tmpHome();
  const calls = [];
  const rows = await runShapeArms({ fixture: SHAPE_FIXTURE, runs: 1, runClaude: planner(calls, [REFUSED, SPLIT]) });
  assert.equal(calls.length, 2);
  assert.deepEqual(rows.map((r) => [r.validated, r.tasks, r.calls]), [[false, 7, 2], [false, 7, 2]]);
});

test('shape: a planner that never writes a valid plan stops after its three tries', async () => {
  tmpHome();
  const calls = [];
  const rows = await runShapeArms({ fixture: SHAPE_FIXTURE, runs: 1, runClaude: planner(calls, [REFUSED]) });
  assert.equal(calls.length, 3);
  assert.deepEqual(rows.map((r) => [r.validated, r.tasks]), [[false, 1], [false, 1]]);
  assert.match(rows[0].error, /never validated/);
});

test('shape: a baseline with a shape round of its own gets both rows too', async () => {
  tmpHome();
  const calls = [];
  const rows = await runShapeArms({ fixture: SHAPE_FIXTURE, runs: 1, baseline: PLUGIN, runClaude: planner(calls, [QUEUED, SPLIT, QUEUED, SPLIT]) });
  assert.deepEqual(rows.map((r) => [r.arm, r.stage, r.tasks]), [
    ['baseline', 'first draft', 6], ['baseline', 'after shape round', 7],
    ['current', 'first draft', 6], ['current', 'after shape round', 7],
  ]);
});

test('with no --fixture the design arms run on plan-ref', async () => {
  tmpHome();
  const seen = [];
  await runArms({ runs: 1, arms: ['design'], runClaude: async (req) => { seen.push(existsSync(join(req.repo, 'src', 'notes', 'store.js'))); return { code: 1, stderr: 'stub' }; } });
  assert.deepEqual(seen, [true]);
});

test('shape: a baseline arm runs the other checkout\'s cli and plugin directory', async () => {
  tmpHome();
  const other = mkdtempSync(join(tmpdir(), 'plan-arms-other-'));
  try {
    // A stand-in checkout: its cli notes that it ran and hands on to this one.
    mkdirSync(join(other, 'factory'), { recursive: true });
    writeFileSync(join(other, 'factory', 'cli.mjs'), [
      "import { appendFileSync } from 'node:fs';",
      "import { spawnSync } from 'node:child_process';",
      `appendFileSync(${JSON.stringify(join(other, 'used.log'))}, process.argv[2] + '\\n');`,
      `process.exit(spawnSync('node', [${JSON.stringify(join(PLUGIN, 'factory', 'cli.mjs'))}, ...process.argv.slice(2)], { stdio: 'inherit' }).status);`,
    ].join('\n'));
    const calls = [];
    const rows = await runShapeArms({ fixture: SHAPE_FIXTURE, runs: 1, baseline: other, runClaude: planner(calls, [SPLIT]) });
    assert.deepEqual(rows.map((r) => [r.arm, r.stage]), [['baseline', 'first draft'], ['current', 'first draft'], ['current', 'after shape round']]);
    assert.equal(calls[0].args[calls[0].args.indexOf('--plugin-dir') + 1], other);
    assert.notEqual(calls[1].args[calls[1].args.indexOf('--plugin-dir') + 1], other);
    const used = readFileSync(join(other, 'used.log'), 'utf8').split('\n');
    for (const verb of ['init', 'lock', 'start', 'validate']) assert.ok(used.includes(verb), verb);
  } finally { rmSync(other, { recursive: true, force: true }); }
});

test('shape: the table has the shape columns and a mean per arm and draft', () => {
  const row = (arm, stage, run, chain, queues) => ({ arm, stage, run, validated: true, coverage: 1, tasks: 8, longest_chain: chain, widest_level: 3, queues, unexplained: 1, calls: 1 });
  const lines = formatShapeTable([row('baseline', 'first draft', 1, 6, 2), row('baseline', 'first draft', 2, 8, 3), row('current', 'first draft', 1, 4, 0)]).trim().split('\n');
  assert.match(lines[0], /arm\s+draft\s+run\s+validated first time\s+coverage\s+tasks\s+longest chain\s+widest level\s+queues\s+unexplained/);
  assert.match(lines.find((l) => /^baseline\s+first draft\s+mean/.test(l)), /2\/2\s+1\.00\s+8\.0\s+7\.0\s+3\.0\s+2\.5\s+1\.0$/);
  assert.match(lines.find((l) => /^current\s+first draft\s+mean/.test(l)), /4\.0\s+3\.0\s+0\.0\s+1\.0$/);
});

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
