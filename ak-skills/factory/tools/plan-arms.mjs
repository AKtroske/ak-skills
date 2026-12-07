#!/usr/bin/env node
// Compares the planner with and without a design. For each arm and run it builds a fresh repository
// from a fixture, locks and starts a run, hands the planner its tasks packet through `claude -p`,
// then validates and grades the tasks.json the planner wrote. Advisory: it measures, it gates nothing.
//
//   node plan-arms.mjs [--runs N] [--fixture <dir>] [--plugin-dir <dir>] [--model <m>]
//
// The fixture holds repo/ (with .factory/profile.json), spec.md, scenarios.json, design.md and
// reference-files.txt. Each claude call costs money; the default is 3 runs per arm.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gradePlan, readReferenceFiles } from './grade-plan.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, '..', 'cli.mjs');
const DEFAULT_FIXTURE = join(HERE, '..', 'test', 'fixtures', 'plan-ref');
const DEFAULT_PLUGIN_DIR = resolve(HERE, '..', '..');
export const ARMS = ['design', 'no-design'];

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.trim()}`);
}

function factory(cwd, home, args) {
  const r = spawnSync('node', [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, FACTORY_HOME: home } });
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
function prepare(fixture, arm) {
  const work = mkdtempSync(join(tmpdir(), `plan-arms-${arm}-`));
  const repo = join(work, 'repo');
  const home = join(work, 'home');
  cpSync(join(fixture, 'repo'), repo, { recursive: true });
  const profilePath = join(repo, '.factory', 'profile.json');
  const profile = JSON.parse(readFileSync(profilePath, 'utf8'));
  profile.plan = { ...(profile.plan || {}), design: arm === 'design' };
  writeFileSync(profilePath, `${JSON.stringify(profile, null, 2)}\n`);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'plan-arms');
  git(repo, 'config', 'user.email', 'plan-arms@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'initial');

  const { run_dir: runDir } = must(factory(repo, home, ['init', '--request', 'plan-arms run']), 'init');
  const files = arm === 'design' ? ['spec.md', 'scenarios.json', 'design.md'] : ['spec.md', 'scenarios.json'];
  for (const f of files) cpSync(join(fixture, f), join(runDir, f));
  must(factory(repo, home, ['lock', '--run', runDir]), 'lock');
  const next = must(factory(repo, home, ['start', '--run', runDir]), 'start').next;
  if (next?.action !== 'dispatch' || next.agent !== 'planner') {
    throw new Error(`expected a planner dispatch after start, got ${JSON.stringify(next)}`);
  }
  return { repo, home, runDir, packet: next.packet };
}

// One run of one arm: {arm, run, validated, coverage, tasks, missed, error?}.
async function runOnce({ fixture, arm, run, refs, runClaude, pluginDir, model }) {
  const { repo, home, runDir, packet } = prepare(fixture, arm);
  const prompt = `Your packet is ${packet}. Read it and do exactly what it says.`;
  const args = [
    '-p', prompt, '--plugin-dir', pluginDir, '--model', model, '--output-format', 'json',
    '--agent', 'ak-skills:planner', '--permission-mode', 'acceptEdits', '--add-dir', runDir,
  ];
  const row = { arm, run, validated: false, coverage: 0, tasks: 0, missed: refs.slice() };
  const reply = await runClaude({ prompt, args, cwd: repo, repo, runDir, packet });
  if (reply.code !== 0) row.error = `claude exited ${reply.code}: ${(reply.stderr || '').trim().slice(0, 200)}`;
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
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((b) => String(b[i]).length)));
  return `${[head, ...body].map((r) => pad(r, widths)).join('\n')}\n`;
}

function flag(argv, name, fallback) {
  const i = argv.indexOf(name);
  return i === -1 ? fallback : argv[i + 1];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const runs = Number(flag(argv, '--runs', '3'));
  if (!Number.isInteger(runs) || runs < 1) {
    process.stderr.write('usage: plan-arms.mjs [--runs N] [--fixture <dir>] [--plugin-dir <dir>] [--model <m>]\n');
    process.exit(2);
  }
  const rows = await runArms({
    runs,
    fixture: resolve(flag(argv, '--fixture', DEFAULT_FIXTURE)),
    pluginDir: resolve(flag(argv, '--plugin-dir', DEFAULT_PLUGIN_DIR)),
    model: flag(argv, '--model', 'opus'),
    onRow: (r) => process.stderr.write(`${r.arm} run ${r.run}: ${r.validated ? 'valid' : 'invalid'}${r.error ? ` (${r.error})` : ''}\n`),
  });
  process.stdout.write(formatTable(rows));
}
