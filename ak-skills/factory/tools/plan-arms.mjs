#!/usr/bin/env node
// Compares the planner with and without a design. For each arm and run it builds a fresh repository
// from a fixture, locks and starts a run, hands the planner its tasks packet through `claude -p`,
// then validates and grades the tasks.json the planner wrote. Advisory: it measures, it gates nothing.
//
//   node plan-arms.mjs [--runs N] [--fixture <dir>] [--plugin-dir <dir>] [--model <m>]
//   node plan-arms.mjs --shape [--baseline <other checkout>/ak-skills] [--runs N] [...]
//
// `--shape` measures what makes a plan's tasks wait for each other, on the plan-shape fixture: one
// arm for this checkout (its first draft, and the plan after its shape round), and with `--baseline`
// one for another checkout, run with that checkout's CLI and plugin so its own planner rules apply.
// Both are measured by this checkout's code.
//
// The fixture holds repo/ (with .factory/profile.json), spec.md, scenarios.json, design.md and
// reference-files.txt. Each claude call costs money; the default is 3 runs per arm.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gradePlan, readReferenceFiles } from './grade-plan.mjs';
import { planShape } from '../lib/tasks.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, '..', 'cli.mjs');
const DEFAULT_FIXTURE = join(HERE, '..', 'test', 'fixtures', 'plan-ref');
const SHAPE_FIXTURE = join(HERE, '..', 'test', 'fixtures', 'plan-shape');
const DEFAULT_PLUGIN_DIR = resolve(HERE, '..', '..');
// The most planner calls one run of an arm may make: three tries, and the same again after a shape round.
const MAX_CALLS = 6;
export const ARMS = ['design', 'no-design'];

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.trim()}`);
}

function factory(cwd, home, args, cli = CLI) {
  const r = spawnSync('node', [cli, ...args], { cwd, encoding: 'utf8', env: { ...process.env, FACTORY_HOME: home } });
  const last = (r.stdout || '').trim().split('\n').pop();
  let json = null;
  try { json = last ? JSON.parse(last) : null; } catch { json = null; }
  return { code: r.status, json, stderr: r.stderr || '' };
}

function must(r, what) {
  if (r.code !== 0) throw new Error(`factory ${what} failed: ${r.stderr.trim()}`);
  return r.json;
}

// The one place `claude` is started. Tests pass their own.
export async function spawnClaude({ args, cwd }) {
  const r = spawnSync('claude', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error) return { code: 127, stdout: '', stderr: r.error.message };
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

// A fresh repository and a locked, started run for one arm. Returns where the planner is pointed.
function prepare(fixture, arm, { design = arm === 'design', cli = CLI } = {}) {
  const work = mkdtempSync(join(tmpdir(), `plan-arms-${arm}-`));
  const repo = join(work, 'repo');
  const home = join(work, 'home');
  cpSync(join(fixture, 'repo'), repo, { recursive: true });
  const profilePath = join(repo, '.factory', 'profile.json');
  const profile = JSON.parse(readFileSync(profilePath, 'utf8'));
  profile.plan = { ...(profile.plan || {}), design };
  writeFileSync(profilePath, `${JSON.stringify(profile, null, 2)}\n`);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'plan-arms');
  git(repo, 'config', 'user.email', 'plan-arms@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'initial');

  const run = (args) => factory(repo, home, args, cli);
  const { run_dir: runDir } = must(run(['init', '--request', 'plan-arms run']), 'init');
  const files = design ? ['spec.md', 'scenarios.json', 'design.md'] : ['spec.md', 'scenarios.json'];
  for (const f of files) cpSync(join(fixture, f), join(runDir, f));
  must(run(['lock', '--run', runDir]), 'lock');
  const next = must(run(['start', '--run', runDir]), 'start').next;
  if (next?.action !== 'dispatch' || next.agent !== 'planner') {
    throw new Error(`expected a planner dispatch after start, got ${JSON.stringify(next)}`);
  }
  return { repo, home, runDir, packet: next.packet };
}

// The one call of the planner on a packet.
function callPlanner({ runClaude, pluginDir, model, repo, runDir, packet }) {
  const prompt = `Your packet is ${packet}. Read it and do exactly what it says.`;
  const args = [
    '-p', prompt, '--plugin-dir', pluginDir, '--model', model, '--output-format', 'json',
    '--agent', 'ak-skills:planner', '--permission-mode', 'acceptEdits', '--setting-sources', 'local', '--add-dir', runDir,
  ];
  return runClaude({ prompt, args, cwd: repo, repo, runDir, packet });
}

const failed = (reply) => `claude exited ${reply.code}: ${(reply.stderr || '').trim().slice(0, 200)}`;

// One run of one arm: {arm, run, validated, coverage, tasks, missed, error?}.
async function runOnce({ fixture, arm, run, refs, runClaude, pluginDir, model }) {
  const { repo, home, runDir, packet } = prepare(fixture, arm);
  const row = { arm, run, validated: false, coverage: 0, tasks: 0, missed: refs.slice() };
  const reply = await callPlanner({ runClaude, pluginDir, model, repo, runDir, packet });
  if (reply.code !== 0) row.error = failed(reply);
  const tasksPath = join(runDir, 'tasks.json');
  if (!existsSync(tasksPath)) {
    row.error ??= 'the planner wrote no tasks.json';
    return row;
  }
  row.validated = factory(repo, home, ['validate', 'tasks', '--run', runDir]).code === 0;
  try {
    Object.assign(row, gradePlan(tasksPath, refs));
    delete row.covered;
  } catch (e) {
    row.error ??= `tasks.json does not parse: ${e.message}`;
  }
  return row;
}

export async function runArms({
  fixture = DEFAULT_FIXTURE, runs = 3, arms = ARMS, runClaude = spawnClaude,
  pluginDir = DEFAULT_PLUGIN_DIR, model = 'opus', onRow = () => {},
} = {}) {
  const refs = readReferenceFiles(join(fixture, 'reference-files.txt'));
  const rows = [];
  for (const arm of arms) {
    for (let run = 1; run <= runs; run++) {
      const row = await runOnce({ fixture, arm, run, refs, runClaude, pluginDir, model });
      rows.push(row);
      onRow(row);
    }
  }
  return rows;
}

// ---- Shape mode ----

const NO_SHAPE = { coverage: 0, tasks: 0, longest_chain: 0, widest_level: 0, queues: 0, unexplained: 0 };

// What a tasks file holds, measured by this checkout whichever CLI ran the planner.
function measure(path, refs) {
  const { covered: _covered, ...grade } = gradePlan(path, refs);
  const shape = planShape(JSON.parse(readFileSync(path, 'utf8')).tasks);
  return { ...grade, longest_chain: shape.longest_chain, widest_level: shape.widest_level, queues: shape.queues.length, unexplained: shape.unexplained.length };
}

// Drives one run's planning as a session would, until its CLI stops asking for the planner: a
// refused draft goes back with its errors, and a CLI that has a shape round holds its first valid
// draft for one. Returns the rows of this run.
async function runShapeOnce({ fixture, arm, run, refs, runClaude, pluginDir, model, cli }) {
  const { repo, home, runDir, packet } = prepare(fixture, arm, { design: true, cli });
  const tasksPath = join(runDir, 'tasks.json');
  const validated = join(runDir, 'tasks-validated.json');
  const read = (path) => { try { return existsSync(path) ? measure(path, refs) : null; } catch { return null; } };
  let next = { action: 'dispatch', agent: 'planner', packet };
  let calls = 0;
  let firstTime = false;
  let first = null;
  let held = false;
  let error = null;
  while (next?.action === 'dispatch' && next.agent === 'planner' && calls < MAX_CALLS && !existsSync(validated)) {
    const reply = await callPlanner({ runClaude, pluginDir, model, repo, runDir, packet: next.packet });
    calls++;
    if (reply.code !== 0) { error = failed(reply); break; }
    if (!existsSync(tasksPath)) { error = 'the planner wrote no tasks.json'; break; }
    const check = factory(repo, home, ['validate', 'tasks', '--run', runDir], cli);
    if (check.json?.ok) {
      if (calls === 1) firstTime = true;
      if (!first) { first = { ...read(tasksPath), calls }; held = check.json.adopted === false; }
    }
    next = check.json?.next ?? factory(repo, home, ['next', '--run', runDir], cli).json;
    // Three failed tries after a shape round end with the held draft put back, to be adopted.
    if (next?.action === 'exec' && /\bvalidate tasks\b/.test(next.command) && !existsSync(validated)) factory(repo, home, ['validate', 'tasks', '--run', runDir], cli);
  }
  if (!first) error ??= 'the plan never validated';
  const base = { arm, run, validated: firstTime, missed: refs.slice(), ...NO_SHAPE };
  const row = (stage, measured, extra = {}) => ({ ...base, stage, calls, ...measured, ...extra, ...(error ? { error } : {}) });
  const start = row('first draft', first ?? read(tasksPath) ?? {});
  // A CLI that holds no draft has one plan to report. This checkout's arm always shows both rows,
  // so two runs of it line up.
  if (!held) return arm === 'current' ? [start, { ...start, stage: 'after shape round', note: 'no shape round was due: the first draft again' }] : [start];
  return [start, row('after shape round', read(validated) ?? read(tasksPath) ?? {}, { validated: existsSync(validated) })];
}

export async function runShapeArms({
  fixture = SHAPE_FIXTURE, runs = 3, runClaude = spawnClaude, pluginDir = DEFAULT_PLUGIN_DIR,
  baseline = null, model = 'opus', onRow = () => {},
} = {}) {
  const refs = readReferenceFiles(join(fixture, 'reference-files.txt'));
  const arms = [
    ...(baseline ? [{ arm: 'baseline', pluginDir: baseline, cli: join(baseline, 'factory', 'cli.mjs') }] : []),
    { arm: 'current', pluginDir, cli: CLI },
  ];
  const rows = [];
  for (const arm of arms) {
    for (let run = 1; run <= runs; run++) {
      for (const row of await runShapeOnce({ ...arm, fixture, run, refs, runClaude, model })) {
        rows.push(row);
        onRow(row);
      }
    }
  }
  return rows;
}

function pad(cells, widths) {
  return cells.map((c, i) => String(c).padEnd(widths[i])).join('  ').trimEnd();
}

// One line per run, then a mean line per arm.
export function formatTable(rows) {
  const head = ['arm', 'run', 'validated first time', 'coverage', 'tasks'];
  const body = [];
  for (const arm of [...new Set(rows.map((r) => r.arm))]) {
    const mine = rows.filter((r) => r.arm === arm);
    for (const r of mine) body.push([arm, r.run, r.validated ? 'yes' : 'no', r.coverage.toFixed(2), r.tasks]);
    const n = mine.length;
    const ok = mine.filter((r) => r.validated).length;
    const cov = mine.reduce((s, r) => s + r.coverage, 0) / n;
    const tasks = mine.reduce((s, r) => s + r.tasks, 0) / n;
    body.push([arm, 'mean', `${ok}/${n}`, cov.toFixed(2), tasks.toFixed(1)]);
  }
  return table(head, body);
}

function table(head, body) {
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((b) => String(b[i] ?? '').length)));
  return `${[head, ...body].map((r) => pad(r, widths)).join('\n')}\n`;
}

const SHAPE_COLUMNS = ['longest_chain', 'widest_level', 'queues', 'unexplained'];

// One line per run and draft, then a mean line per arm and draft. Notes follow the table.
export function formatShapeTable(rows) {
  const head = ['arm', 'draft', 'run', 'validated first time', 'coverage', 'tasks', 'longest chain', 'widest level', 'queues', 'unexplained', 'planner calls'];
  const body = [];
  const mean = (mine, key) => mine.reduce((s, r) => s + r[key], 0) / mine.length;
  for (const key of [...new Set(rows.map((r) => `${r.arm}\n${r.stage}`))]) {
    const [arm, stage] = key.split('\n');
    const mine = rows.filter((r) => r.arm === arm && r.stage === stage);
    for (const r of mine) body.push([arm, stage, r.run, r.validated ? 'yes' : 'no', r.coverage.toFixed(2), r.tasks, ...SHAPE_COLUMNS.map((c) => r[c]), r.calls]);
    body.push([arm, stage, 'mean', `${mine.filter((r) => r.validated).length}/${mine.length}`, mean(mine, 'coverage').toFixed(2), mean(mine, 'tasks').toFixed(1), ...SHAPE_COLUMNS.map((c) => mean(mine, c).toFixed(1))]);
  }
  const notes = rows.filter((r) => r.note || r.error).map((r) => `${r.arm} run ${r.run}, ${r.stage}: ${r.error ?? r.note}`);
  return table(head, body) + (notes.length ? `${notes.join('\n')}\n` : '');
}

function flag(argv, name, fallback) {
  const i = argv.indexOf(name);
  return i === -1 ? fallback : argv[i + 1];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const refuse = (why) => {
    process.stderr.write(`${why}\nusage: plan-arms.mjs [--runs N] [--fixture <dir>] [--plugin-dir <dir>] [--model <m>] [--shape [--baseline <checkout>/ak-skills]]\n`);
    process.exit(2);
  };
  const runs = Number(flag(argv, '--runs', '3'));
  if (!Number.isInteger(runs) || runs < 1) refuse('--runs must be a whole number from 1');
  const shape = argv.includes('--shape');
  let baseline = null;
  if (argv.includes('--baseline')) {
    if (!shape) refuse('--baseline goes with --shape');
    const given = flag(argv, '--baseline', '');
    if (!given) refuse('--baseline needs a folder');
    baseline = resolve(given);
    if (!existsSync(join(baseline, 'factory', 'cli.mjs'))) refuse(`${baseline} has no factory/cli.mjs; point --baseline at a checkout's ak-skills folder`);
  }
  const fixture = flag(argv, '--fixture', '');
  const common = {
    runs,
    // Left out, each mode runs on its own fixture.
    fixture: fixture ? resolve(fixture) : undefined,
    pluginDir: resolve(flag(argv, '--plugin-dir', DEFAULT_PLUGIN_DIR)),
    model: flag(argv, '--model', 'opus'),
    onRow: (r) => process.stderr.write(`${r.arm} run ${r.run}${r.stage ? `, ${r.stage}` : ''}: ${r.validated ? 'valid' : 'invalid'}${r.error ? ` (${r.error})` : ''}\n`),
  };
  process.stdout.write(shape ? formatShapeTable(await runShapeArms({ ...common, baseline })) : formatTable(await runArms(common)));
}
