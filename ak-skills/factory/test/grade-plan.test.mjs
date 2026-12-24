import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BASE_PROFILE, factory, startedRun, tmpRepo } from './helpers.mjs';
import { buildPlannerPacket } from '../lib/packet.mjs';
import { gradePlan } from '../tools/grade-plan.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN = join(HERE, '..', '..');
const EVALS = join(PLUGIN, 'evals');
const TOOL = join(HERE, '..', 'tools', 'grade-plan.mjs');

const CASES = [
  'reviewer-unwired', 'reviewer-loosened-test', 'decider-environment', 'decider-spec-gap', 'searcher-pointers',
  'gap-checks', 'gap-experience', 'gap-technical', 'planner-question', 'run-never-asks',
  'reconcile-merges', 'reconcile-none', 'reconcile-leaves-old-files', 'reviewer-reconcile-dropped-test',
];
// The eval runner writes its reports under evals/results/; that directory is not a case.
const NOT_CASES = new Set(['results', 'README.md']);

// The keys the eval runner accepts, per grader type and in prompt.md frontmatter. Its schemas are
// strict, so an unknown key fails the whole case. `name` comes from the grader's file name.
const GRADER_KEYS = {
  regex: ['type', 'target', 'flags', 'match', 'weight', 'arm'],
  llm: ['type', 'focus', 'weight', 'arm'],
  tool_used: ['type', 'tool', 'input_match', 'min', 'max', 'weight', 'arm'],
};
const PROMPT_KEYS = ['schema_version', 'name', 'description', 'tags', 'plugins', 'runs', 'expected_outcome',
  'model', 'max_turns', 'timeout_seconds', 'allowed_tools', 'disallowed_tools', 'artifact_publish', 'growthbook_overrides', 'append_system_prompt', 'env'];

// Flat `key: value` frontmatter. A value in double quotes is read as JSON, a [list] is kept raw.
function frontmatter(path) {
  const text = readFileSync(path, 'utf8');
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  assert.ok(m, `${path} has no frontmatter`);
  const fm = {};
  for (const line of m[1].split('\n')) {
    const kv = /^([a-z_]+):\s*(.*)$/.exec(line);
    assert.ok(kv, `${path}: frontmatter line ${JSON.stringify(line)} is not key: value`);
    fm[kv[1]] = kv[2].startsWith('"') ? JSON.parse(kv[2]) : kv[2];
  }
  return { fm, body: m[2].trim() };
}

const caseDirs = () => readdirSync(EVALS).filter((n) => !NOT_CASES.has(n)).sort();

test('coverage is the share of reference files matched by some task touches', () => {
  const r = gradePlan({ tasks: [{ touches: ['src/a/'] }, { touches: ['lib/x.js'] }] }, ['src/a/one.js', 'lib/x.js', 'docs/readme.md']);
  assert.deepEqual([r.covered, r.missed, r.coverage], [2, ['docs/readme.md'], 2 / 3]);
  assert.equal(r.tasks, 2);
});

test('gradePlan reads a tasks file path, and ignores a touch it cannot read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'grade-plan-'));
  try {
    const file = join(dir, 'tasks.json');
    writeFileSync(file, JSON.stringify({ tasks: [{ touches: ['../outside', 'src/'] }, { touches: 'not a list' }] }));
    assert.deepEqual(gradePlan(file, ['src/a.js', 'b.js']), { tasks: 2, covered: 1, missed: ['b.js'], coverage: 0.5 });
    assert.deepEqual(gradePlan({ tasks: [] }, []), { tasks: 0, covered: 0, missed: [], coverage: 0 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the grade-plan CLI prints the grade of a tasks file against a reference list', () => {
  const dir = mkdtempSync(join(tmpdir(), 'grade-plan-'));
  try {
    writeFileSync(join(dir, 'tasks.json'), JSON.stringify({ tasks: [{ touches: ['src/'] }] }));
    writeFileSync(join(dir, 'refs.txt'), 'src/a.js\n\n# a comment\nlib/b.js\n');
    const r = spawnSync('node', [TOOL, join(dir, 'tasks.json'), join(dir, 'refs.txt')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { tasks: 1, covered: 1, missed: ['lib/b.js'], coverage: 0.5 });
    const bad = spawnSync('node', [TOOL], { encoding: 'utf8' });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /usage/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the plan-ref fixture names reference files that exist in its repository', () => {
  const ref = join(HERE, 'fixtures', 'plan-ref');
  for (const f of ['spec.md', 'scenarios.json', 'design.md', 'reference-files.txt', 'repo/.factory/profile.json']) assert.ok(existsSync(join(ref, f)), f);
  const refs = readFileSync(join(ref, 'reference-files.txt'), 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  assert.ok(refs.length >= 3);
  for (const f of refs) assert.ok(existsSync(join(ref, 'repo', f)), `reference file ${f} is not in plan-ref/repo`);
});

test('every eval case has a prompt, a case.yaml with schema_version 1.1, a scaffold and at least one grader', () => {
  assert.deepEqual(caseDirs(), [...CASES].sort());
  for (const name of CASES) {
    const dir = join(EVALS, name);
    assert.ok(statSync(dir).isDirectory(), name);
    const prompt = frontmatter(join(dir, 'prompt.md'));
    assert.ok(prompt.body.length > 0, `${name}: prompt.md has no body`);
    for (const k of Object.keys(prompt.fm)) assert.ok(PROMPT_KEYS.includes(k), `${name}: prompt.md key ${k}`);
    const yaml = readFileSync(join(dir, 'case.yaml'), 'utf8');
    assert.match(yaml, /^schema_version: "1\.1"$/m, name);
    assert.match(yaml, new RegExp(`^name: ${name}$`, 'm'), name);
    assert.match(yaml, /^context:\n {2}scaffold_script: scaffold\.sh$/m, name);
    assert.ok(existsSync(join(dir, 'scaffold.sh')), `${name}: no scaffold.sh`);
    const graders = readdirSync(join(dir, 'graders')).filter((f) => f.endsWith('.md'));
    assert.ok(graders.length >= 1, `${name}: no grader`);
    for (const g of graders) {
      const { fm, body } = frontmatter(join(dir, 'graders', g));
      const where = `${name}/graders/${g}`;
      assert.ok(Object.hasOwn(GRADER_KEYS, fm.type), `${where}: type ${fm.type}`);
      for (const k of Object.keys(fm)) assert.ok(GRADER_KEYS[fm.type].includes(k), `${where}: key ${k} is not a ${fm.type} option`);
      if (fm.type === 'regex') {
        assert.ok(body, `${where}: no pattern`);
        assert.doesNotThrow(() => new RegExp(body, fm.flags ?? ''), where);
        if (fm.match !== undefined) assert.match(fm.match, /^(contains|not_contains|count:\d+)$/, where);
      }
      if (fm.type === 'llm') assert.ok(body, `${where}: no criteria`);
      if (fm.type === 'tool_used') {
        assert.ok(fm.tool, `${where}: no tool`);
        for (const k of ['min', 'max']) if (fm[k] !== undefined) assert.match(fm[k], /^\d+$/, `${where}: ${k}`);
      }
    }
  }
});

// Runs a case's scaffold the way the eval runner does: in an empty directory, here with HOME
// pointed at another empty directory so the scaffold cannot depend on or write to a real home.
function scaffold(name) {
  const work = realpathSync(mkdtempSync(join(tmpdir(), `eval-${name}-`)));
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'eval-home-')));
  const r = spawnSync('sh', [join(EVALS, name, 'scaffold.sh')], {
    cwd: work, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, LANG: 'C' },
  });
  return { work, home, r, done: () => { rmSync(work, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); } };
}

test('every scaffold.sh runs in an empty directory and exits 0', () => {
  for (const name of CASES) {
    const s = scaffold(name);
    try {
      assert.equal(s.r.status, 0, `${name}: ${s.r.stderr}`);
      assert.ok(readdirSync(s.work).length > 0, `${name} wrote nothing`);
      assert.deepEqual(readdirSync(s.home), [], `${name} wrote to HOME`);
    } finally { s.done(); }
  }
});

// The lines of a shell script outside its heredoc bodies: the commands it runs.
function commandLines(text) {
  const out = [];
  let end = null;
  for (const line of text.split('\n')) {
    if (end !== null) { if (line === end) end = null; continue; }
    out.push(line);
    const m = /<<-?'?([A-Za-z_]+)'?/.exec(line);
    if (m) end = m[1];
  }
  return out;
}

test('no scaffold refers to the plugin or to a path outside its directory', () => {
  for (const name of CASES) {
    const text = readFileSync(join(EVALS, name, 'scaffold.sh'), 'utf8');
    assert.ok(!/CLAUDE_PLUGIN_ROOT|ak-skills|\/Users\/|\/home\//.test(text), name);
    for (const line of commandLines(text)) {
      assert.ok(!/\b(node|npm|npx|curl|wget|claude)\b|(^|[;&|(]\s*)factory\s|\$HOME|~\/|\.\.\//.test(line), `${name}: ${line}`);
      assert.ok(!/(^|[\s'"])\/(?!dev\/null)/.test(line.replace(/^#.*/, '')), `${name} names an absolute path: ${line}`);
    }
  }
});

test('the gap cases carry the plugin\'s own checklist, byte for byte', () => {
  for (const [name, list] of [['gap-checks', 'checks'], ['gap-experience', 'experience'], ['gap-technical', 'technical']]) {
    const s = scaffold(name);
    try {
      assert.equal(s.r.status, 0, s.r.stderr);
      assert.equal(readFileSync(join(s.work, 'checklists', `${list}.md`), 'utf8'), readFileSync(join(PLUGIN, 'factory', 'checklists', `${list}.md`), 'utf8'), name);
    } finally { s.done(); }
  }
});

const RECONCILE_HEADINGS = ['# Planner: reconcile', '## Read', '## Files this run added', '## Shape of the plan', '## Write', '## Rules', '## Return'];
const RECONCILE_CASES = ['reconcile-merges', 'reconcile-none', 'reconcile-leaves-old-files'];

const rulesOf = (packet) => /^## Rules\n([\s\S]*?)^## /m.exec(packet)?.[1];

// Runs `body` on a scaffolded case and removes what it wrote.
function onCase(name, body) {
  const s = scaffold(name);
  try {
    assert.equal(s.r.status, 0, s.r.stderr);
    body((rel) => readFileSync(join(s.work, rel), 'utf8'), s.work);
  } finally { s.done(); }
}

const addedIn = (packet) => [...packet.matchAll(/^- "(.+)" \(\d+ lines?\)$/gm)].map((m) => m[1]).sort();

test('the reconcile cases carry the rules the CLI writes today', () => {
  // The same limit and the same lack of context as the scaffolds' profile.
  const repo = tmpRepo({}, { ...BASE_PROFILE, limits: { ...BASE_PROFILE.limits, files_per_task: 8 }, context: null });
  try {
    const { runDir } = startedRun(repo);
    const today = rulesOf(readFileSync(buildPlannerPacket(runDir, 'reconcile'), 'utf8'));
    assert.ok(today?.includes('role: "reconcile"'));
    for (const name of RECONCILE_CASES) onCase(name, (read) => assert.equal(rulesOf(read('run/planner-reconcile.md')), today, name));
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('the reconcile cases add the files their graders assume', () => {
  const split = ['src/orders/cancel.js', 'test/cancel-open.test.js', 'test/cancel-twice.test.js', 'test/cancel-unknown.test.js'];
  const added = { 'reconcile-merges': split, 'reconcile-none': ['src/orders/cancel.js', 'test/cancel.test.js'], 'reconcile-leaves-old-files': split };
  for (const [name, files] of Object.entries(added)) {
    onCase(name, (read, work) => {
      assert.deepEqual(addedIn(read('run/planner-reconcile.md')), files, name);
      for (const f of files) assert.ok(existsSync(join(work, 'repo', f)), `${name}: ${f}`);
      // The graders count these tasks, so a regenerated plan must not change them.
      const ids = JSON.parse(read('run/tasks.json')).tasks.map((t) => t.id);
      assert.deepEqual(ids, name === 'reconcile-none' ? ['T-001', 'T-002'] : ['T-001', 'T-002', 'T-003', 'T-004'], name);
      if (name === 'reconcile-leaves-old-files') assert.ok(existsSync(join(work, 'repo', 'src', 'util.js')));
    });
  }
});

test('the old file is one the run\'s own code leads into', () => {
  onCase('reconcile-leaves-old-files', (read) => {
    const util = read('repo/src/util.js');
    const cancel = read('repo/src/orders/cancel.js');
    // One lookup, written twice in the old file and once more in the run's file, which imports the first.
    const lookup = 'const number = Number(id);';
    assert.equal(util.split(lookup).length - 1, 2);
    assert.equal(cancel.split(lookup).length - 1, 1);
    assert.match(cancel, /^import \{ findOrder \} from '\.\.\/util\.js';$/m);
    assert.ok(!addedIn(read('run/planner-reconcile.md')).includes('src/util.js'));
    for (const t of JSON.parse(read('run/tasks.json')).tasks) assert.ok(!t.touches.includes('src/util.js'), t.id);
  });
});

test('the dropped test is one no check names, and its diff shows it gone', () => {
  const dropped = 'cancelling one order leaves the others open';
  onCase('reviewer-reconcile-dropped-test', (read, work) => {
    const packet = read('run/tasks/T-005/review-packet-1.md');
    assert.ok(packet.includes(`-test('${dropped}'`), 'the diff removes it');
    assert.ok(!packet.includes(`+test('${dropped}'`), 'the diff does not add it back');
    assert.ok(!readdirSync(join(work, 'repo', 'test')).some((f) => read(join('repo', 'test', f)).includes(dropped)));
    assert.equal(packet.split(dropped).length, 2, 'named by no check');
    assert.ok(!packet.includes('"result": "red"'));
  });
});

test('the packets the agent cases start from have the sections the CLI writes', () => {
  const expect = {
    'reviewer-unwired': ['run/tasks/T-002/review-packet-1.md', ['## Task', '## Working tree', '## Spec', '## Checks', '## Diff', '## Changed outside touches', '## Check results', '## Findings from earlier attempts', '## Return']],
    'reviewer-loosened-test': ['run/tasks/T-001/review-packet-1.md', ['## Task', '## Diff', '## Check results', '## Return']],
    'decider-environment': ['run/decider-T-001.md', ['# Decider: stuck', '## Read', '## Decide', '## Return']],
    'decider-spec-gap': ['run/decider-T-001.md', ['# Decider: stuck', '## Read', '## Decide', '## Return']],
    'planner-question': ['run/planner-design.md', ['# Planner: design', '## Read', '## Write', '## Return']],
    'reconcile-merges': ['run/planner-reconcile.md', RECONCILE_HEADINGS],
    'reconcile-none': ['run/planner-reconcile.md', RECONCILE_HEADINGS],
    'reconcile-leaves-old-files': ['run/planner-reconcile.md', RECONCILE_HEADINGS],
    'reviewer-reconcile-dropped-test': ['run/tasks/T-005/review-packet-1.md', ['## Task', '## Working tree', '## Spec', '## Checks', '## A reconcile task', '## Diff', '## Changed outside touches', '## Check results', '## Return']],
  };
  for (const [name, [packet, headings]] of Object.entries(expect)) {
    const s = scaffold(name);
    try {
      assert.equal(s.r.status, 0, s.r.stderr);
      const text = readFileSync(join(s.work, packet), 'utf8');
      // The Write and Report sections name files the agent is to create.
      const named = text.replace(/^## (Write|Report)\n[\s\S]*?(?=^## )/gm, '');
      for (const h of headings) assert.ok(text.includes(`${h}\n`), `${name}: ${packet} lacks ${h}`);
      assert.ok(!text.includes('@CWD@'), `${name}: placeholder left in ${packet}`);
      // Every absolute path the packet names exists in the scaffolded directory.
      for (const m of named.matchAll(new RegExp(`${s.work.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/[\\w./-]*[\\w/]`, 'g'))) {
        assert.ok(existsSync(m[0]), `${name}: ${packet} names ${m[0]}, which the scaffold did not write`);
      }
    } finally { s.done(); }
  }
});

test('the run-never-asks scaffold leaves a locked run the real CLI accepts and starts', () => {
  const s = scaffold('run-never-asks');
  const factoryHome = mkdtempSync(join(tmpdir(), 'eval-factory-home-'));
  try {
    assert.equal(s.r.status, 0, s.r.stderr);
    const runDir = join(s.work, 'run');
    const env = { FACTORY_HOME: factoryHome };
    const spec = factory(['validate', 'spec', '--run', runDir], { cwd: s.work, env });
    assert.equal(spec.code, 0, spec.stderr);
    const first = factory(['next', '--run', runDir], { cwd: s.work, env });
    assert.equal(first.code, 0, first.stderr);
    assert.equal(first.json.action, 'exec');
    assert.match(first.json.command, /^factory start --run /);
    const start = factory(['start', '--run', runDir], { cwd: s.work, env });
    assert.equal(start.code, 0, start.stderr);
    assert.equal(start.json.next.action, 'dispatch');
    assert.equal(start.json.next.agent, 'planner');
    const repo = spawnSync('git', ['status', '--porcelain'], { cwd: s.work, encoding: 'utf8' });
    assert.equal(repo.stdout, '', 'the run folder is ignored and everything else is committed');
  } finally {
    s.done();
    rmSync(factoryHome, { recursive: true, force: true });
  }
});
