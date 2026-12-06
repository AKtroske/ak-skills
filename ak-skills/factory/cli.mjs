#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { git } from './lib/git.mjs';
import { loadProfile } from './lib/profile.mjs';
import { createRun, resolveRun, loadRun, startRun } from './lib/runs.mjs';
import { validateSpec, closeGap } from './lib/spec.mjs';
import { validateTasks, checkTaskId } from './lib/tasks.mjs';
import { lockRun, LockRefused } from './lib/lock.mjs';
import { buildWorkerPacket, buildReviewPacket, buildPlannerPacket } from './lib/packet.mjs';
import { recordResult } from './lib/record.mjs';
import { approveTask, parkTask } from './lib/commit.mjs';
import { checkTask, checkFinal, nextFinalRound, summarize } from './lib/check.mjs';
import { nextAction, resumeRun } from './lib/next.mjs';
import { appendLine } from './lib/fsx.mjs';
import { writeGate } from './lib/gate.mjs';
import { statusInfo, statusText } from './lib/status.mjs';
import { renderPage } from './lib/render.mjs';

// Thrown by a verb to print `out` as JSON and exit with `code`, with `note` on stderr.
class Exit extends Error {
  constructor(code, out, note) { super(note || ''); this.code = code; this.out = out; }
}

function runContext(flags) {
  const runDir = resolveRun(flags.run);
  const run = loadRun(runDir);
  return { runDir, run, profile: loadProfile(run.repo_root) };
}

// Flags that take no value. A value flag always consumes the next argument,
// even when that argument starts with `--`.
export const BOOLEAN_FLAGS = new Set(['relock', 'final', 'review', 'park', 'resume']);

export function parseArgs(argv) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const name = a.slice(2);
      const next = argv[i + 1];
      if (BOOLEAN_FLAGS.has(name) || next === undefined) flags[name] = true;
      else { flags[name] = next; i++; }
    } else positionals.push(a);
  }
  return { flags, positionals };
}

// Adds what the run does next to a verb's output. The verb has already changed state, so a
// failure to work out the next step is reported in the output, not thrown.
function withNext(out, runDir) {
  try {
    return { ...out, next: nextAction(runDir) };
  } catch (e) {
    process.stderr.write(`next: ${e.message}\n`);
    return { ...out, next: null, next_error: e.message };
  }
}

// A flag that must be a positive integer; absent gives the fallback.
function positive(flags, name, fallback) {
  const v = flags[name];
  if (v === undefined) return fallback;
  if (typeof v !== 'string' || !/^[1-9]\d*$/.test(v)) throw new Error(`--${name} must be a positive integer`);
  return Number(v);
}

const verbs = {
  init({ flags }) {
    if (typeof flags.request !== 'string' || !flags.request.trim()) throw new Error('init needs --request <text>');
    const cwd = process.cwd();
    const root = git(cwd, 'rev-parse', '--show-toplevel');
    loadProfile(root);
    const { runId, runDir } = createRun({ cwd: root, request: flags.request });
    return { run_id: runId, run_dir: runDir };
  },
  validate({ flags, positionals }) {
    if (positionals[0] !== 'spec' && positionals[0] !== 'tasks') throw new Error('validate needs a target: spec or tasks');
    const { runDir, profile } = runContext(flags);
    if (positionals[0] === 'tasks') {
      const { errors, warnings } = validateTasks(runDir, profile);
      // `next` reads these lines: three failures in a row stop the planning loop.
      appendLine(join(runDir, 'plan-attempts.jsonl'), JSON.stringify({ ok: errors.length === 0, at: new Date().toISOString() }));
      const out = withNext({ ok: errors.length === 0, errors, warnings }, runDir);
      if (!out.ok) throw new Exit(1, out, errors.map((f) => `${f.code} ${f.id ?? ''}: ${f.message}`).join('\n'));
      // The page gains its task graph here. A page that cannot be written never fails the plan.
      try { renderPage(runDir); } catch (e) {
        process.stderr.write(`render: ${e.message}\n`);
        out.render_error = e.message;
      }
      return out;
    }
    const findings = validateSpec(runDir, profile);
    const out = { ok: findings.length === 0, findings };
    if (!out.ok) throw new Exit(1, out, findings.map((f) => `${f.code} ${f.id ?? ''}: ${f.message}`).join('\n'));
    return out;
  },
  gap({ flags, positionals }) {
    if (positionals[0] !== 'close' || !positionals[1]) throw new Error('usage: gap close <G-id> --by <how> --reason <text> --run <run>');
    const { runDir } = runContext(flags);
    closeGap(runDir, positionals[1], flags.by, flags.reason);
    return { id: positionals[1], state: 'closed', closed_by: flags.by };
  },
  start({ flags }) {
    const runDir = resolveRun(flags.run);
    const { branch, worktree } = startRun(runDir);
    return withNext({ branch, worktree }, runDir);
  },
  check({ flags, positionals }) {
    const runDir = resolveRun(flags.run);
    let file;
    if (flags.final === true) file = checkFinal(runDir, nextFinalRound(runDir));
    else {
      if (!positionals[0]) throw new Error('usage: check <T-id> --attempt <n> --run <run>, or check --final --run <run>');
      const attempt = positive(flags, 'attempt', 1);
      file = checkTask(runDir, checkTaskId(positionals[0]), attempt);
    }
    return withNext({ verdict: file.verdict, summary: summarize(file) }, runDir);
  },
  packet({ flags, positionals }) {
    const runDir = resolveRun(flags.run);
    if (flags.planner !== undefined) {
      if (typeof flags.planner !== 'string') throw new Error('--planner needs a mode: design, tasks or repair');
      const extra = flags.round === undefined ? {} : { round: positive(flags, 'round') };
      return { packet: buildPlannerPacket(runDir, flags.planner, extra) };
    }
    if (!positionals[0]) throw new Error('usage: packet <T-id> --attempt <n> [--rung <g>] [--review] --run <run>, or packet --planner <mode> --run <run>');
    const taskId = checkTaskId(positionals[0]);
    const attempt = positive(flags, 'attempt', 1);
    const rung = positive(flags, 'rung');
    if (flags.review === true) return { packet: buildReviewPacket(runDir, taskId, attempt) };
    return { packet: buildWorkerPacket(runDir, taskId, attempt, rung === undefined ? {} : { rung }) };
  },
  record({ flags, positionals }) {
    const kind = positionals[0];
    if (!kind) throw new Error('usage: record <review|decision|triage|gaps|planner> [flags] [--from <file>] --run <run>');
    const runDir = resolveRun(flags.run);
    const opts = {
      task: flags.task, attempt: positive(flags, 'attempt'), round: positive(flags, 'round'),
      perspective: flags.perspective, mode: flags.mode,
    };
    const text = typeof flags.from === 'string' ? readFileSync(flags.from, 'utf8') : readFileSync(0, 'utf8');
    return withNext(recordResult(runDir, kind, opts, text), runDir);
  },
  commit({ flags, positionals }) {
    if (!positionals[0]) throw new Error('usage: commit <T-id> [--park --reason <text>] --run <run>');
    const runDir = resolveRun(flags.run);
    checkTaskId(positionals[0]);
    if (flags.park === true) {
      if (typeof flags.reason !== 'string' || !flags.reason.trim()) throw new Error('--park needs --reason <text>');
      return withNext(parkTask(runDir, positionals[0], flags.reason), runDir);
    }
    return withNext(approveTask(runDir, positionals[0]), runDir);
  },
  next({ flags }) {
    const runDir = resolveRun(flags.run);
    if (flags.resume === true) resumeRun(runDir);
    const action = nextAction(runDir);
    if (action.action === 'refuse') throw new Exit(1, action, `refused: ${action.reason}${action.files.length ? `: ${action.files.join(', ')}` : ''}`);
    return action;
  },
  render({ flags }) {
    return { page: renderPage(resolveRun(flags.run)) };
  },
  gate({ flags }) {
    const runDir = resolveRun(flags.run);
    if (!existsSync(join(runDir, 'lock.json'))) throw new Error('run is not locked');
    const next = writeGate(runDir);
    return { state: loadRun(runDir).end_state, next };
  },
  status({ flags }) {
    const runDir = resolveRun(flags.run);
    process.stdout.write(`${statusText(runDir)}\n`);
    return statusInfo(runDir);
  },
  lock({ flags }) {
    const { runDir, profile } = runContext(flags);
    try {
      const lock = lockRun(runDir, profile, { relock: flags.relock === true });
      return { ok: true, locked_at: lock.locked_at, files: Object.keys(lock.files) };
    } catch (e) {
      if (e instanceof LockRefused) throw new Exit(1, { ok: false, findings: e.findings, gaps: e.gaps.map((g) => g.id) }, e.message);
      throw e;
    }
  },
};

function main() {
  const { flags, positionals } = parseArgs(process.argv.slice(2));
  try {
    const verb = positionals[0];
    if (!verb || !verbs[verb]) throw new Error(`unknown verb: ${verb ?? '(none)'}; known: ${Object.keys(verbs).join(', ')}`);
    const out = verbs[verb]({ flags, positionals: positionals.slice(1) });
    if (out !== undefined) process.stdout.write(JSON.stringify(out) + '\n');
  } catch (e) {
    if (e instanceof Exit) process.stdout.write(JSON.stringify(e.out) + '\n');
    process.stderr.write(`${e.message}\n`);
    process.exit(e instanceof Exit ? e.code : 1);
  }
}

function isEntryScript() {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (isEntryScript()) main();
