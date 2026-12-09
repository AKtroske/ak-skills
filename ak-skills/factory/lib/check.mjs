import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { devNull } from 'node:os';
import { join, dirname } from 'node:path';
import { loadRun, approvedHead } from './runs.mjs';
import { loadRunProfile } from './profile.mjs';
import { loadTasks, normalizeTouch } from './tasks.mjs';
import { loadScenarios } from './spec.mjs';
import { auditTask } from './audit.mjs';
import { changedFiles, head, auditCtx, treeOf } from './git.mjs';
import { readJson, writeJsonAtomic } from './fsx.mjs';
import { verifyLock } from './lock.mjs';

export const ENV_COMMAND_LIMIT_S = 120;
export const DEFAULT_TIMEOUT_S = 600;
export const BLOCKED_EXIT = 75;
// The check ran and found nothing broken, but something only a person can rule on.
export const QUESTION_EXIT = 76;
// The most of a check's log a person is shown with a question: 20 lines, and no more than this.
export const QUESTION_LOG_CHARS = 4000;

// ---- Process handling ----

// Runs `sh -c cmd` in its own process group with output going straight to a file.
// The whole group is killed on timeout and, unless killGroupAfter is false (environment
// commands may leave a server running), again afterwards, so nothing is left behind.
export function execShell(cmd, { cwd, logPath, append = false, timeoutS, killGroupAfter = true }) {
  if (logPath) mkdirSync(dirname(logPath), { recursive: true });
  const fd = openSync(logPath ?? devNull, append ? 'a' : 'w');
  const started = Date.now();
  let r;
  try {
    r = spawnSync('sh', ['-c', cmd], {
      cwd, detached: true, stdio: ['ignore', fd, fd], timeout: timeoutS * 1000, killSignal: 'SIGKILL',
    });
  } finally {
    closeSync(fd);
  }
  const timedOut = r.error?.code === 'ETIMEDOUT';
  if (r.pid && (killGroupAfter || timedOut)) { try { process.kill(-r.pid, 'SIGKILL'); } catch { /* group already gone */ } }
  return { exit: timedOut ? -1 : (r.status ?? -1), timedOut, ms: Date.now() - started };
}

// The last `n` lines of a file, reading only its tail.
export function tailLines(path, n = 20) {
  if (!existsSync(path)) return '';
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, 64 * 1024);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    return lines.slice(-n).join('\n');
  } finally {
    closeSync(fd);
  }
}

const sha1 = (s) => createHash('sha1').update(s).digest('hex');

export function fingerprint(id, exit, output, worktree = null) {
  const lines = output.split('\n');
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  let text = lines.slice(-20).join('\n');
  if (worktree) {
    const paths = new Set([worktree]);
    try { paths.add(realpathSync(worktree)); } catch { /* worktree gone */ }
    for (const p of [...paths].sort((a, b) => b.length - a.length)) text = text.replaceAll(p, '<wt>');
  }
  text = text.replace(/\d+/g, '#');
  return sha1(`${id}\n${exit}\n${text}`);
}

// ---- Environments ----

// Health, then start, then recover, each followed by health. Remembered per invocation.
function environmentHealthy(profile, name, ctx) {
  const cache = ctx.envs;
  if (cache?.has(name)) return cache.get(name);
  const env = profile.environments?.[name];
  const run = (cmd) => execShell(cmd, { cwd: ctx.worktree, timeoutS: ENV_COMMAND_LIMIT_S, killGroupAfter: false }).exit === 0;
  let ok = true;
  if (env?.health) {
    ok = run(env.health);
    if (!ok && env.start) { run(env.start); ok = run(env.health); }
    if (!ok && env.recover) { run(env.recover); ok = run(env.health); }
  }
  cache?.set(name, ok);
  return ok;
}

// ---- One checker ----

function expand(template, vars) {
  return template.replace(/\{(id|ref|artifacts|worktree)\}/g, (_, k) => vars[k]);
}

// The command a check runs, with its template variables filled in; null for an unknown checker.
export function resolveCommand(profile, check, { worktree, artifactsDir }) {
  const def = profile.checkers?.[check.checker];
  if (!def || typeof def.cmd !== 'string') return null;
  return expand(def.cmd, { id: check.id, ref: check.ref ?? '', artifacts: artifactsDir ?? '', worktree });
}

export function classify(run) {
  if (run.timedOut) return { result: 'fail', reason: 'timeout' };
  if (run.exit === 0) return { result: 'pass', reason: null };
  if (run.exit === BLOCKED_EXIT) return { result: 'blocked', reason: null };
  if (run.exit === QUESTION_EXIT) return { result: 'question', reason: null };
  return { result: 'fail', reason: null };
}

export function runChecker(profile, check, ctx) {
  const { worktree, artifactsDir, logPath, expect = 'pass' } = ctx;
  const def = profile.checkers?.[check.checker];
  const base = { id: check.id, exit: null, ms: 0, reran: false, reason: null, log: logPath, fingerprint: null };
  const finish = (r, exit, text) => ({ ...base, ...r, exit, fingerprint: fingerprint(check.id, exit, text, worktree) });
  if (!def || typeof def.cmd !== 'string') {
    return finish({ result: 'fail', reason: 'unknown-checker' }, null, `no checker named ${check.checker}`);
  }
  if (def.env && !environmentHealthy(profile, def.env, ctx)) {
    if (logPath) { mkdirSync(dirname(logPath), { recursive: true }); writeFileSync(logPath, `environment ${def.env} is unhealthy; check not run\n`); }
    return finish({ result: 'blocked', reason: 'environment-unhealthy' }, null, `environment ${def.env} is unhealthy`);
  }
  if (artifactsDir) mkdirSync(artifactsDir, { recursive: true });
  const cmd = resolveCommand(profile, check, { worktree, artifactsDir });
  const timeoutS = def.timeout_s ?? DEFAULT_TIMEOUT_S;
  let ran = 0;
  const once = () => {
    const run = execShell(cmd, { cwd: worktree, logPath, append: ran++ > 0, timeoutS });
    return { run, ...classify(run) };
  };

  let cur = once();
  let ms = cur.run.ms;
  let reran = false;

  if (cur.result === 'blocked') {
    const recover = def.env ? profile.environments?.[def.env]?.recover : '';
    if (recover) {
      execShell(recover, { cwd: worktree, timeoutS: ENV_COMMAND_LIMIT_S, killGroupAfter: false });
      cur = once();
      ms += cur.run.ms;
    }
  } else if (cur.result === 'fail' && cur.reason !== 'timeout' && expect === 'pass') {
    const again = once();
    ms += again.run.ms;
    reran = true;
    if (again.result === 'pass') cur = { ...again, result: 'flaky' };
    else cur = again;
  }

  let { result, reason } = cur;
  if (expect === 'fail') {
    // A question is not a red test: the test did not fail, it asked for a ruling.
    if (result === 'question') { result = 'fail'; reason = 'question-before-build'; }
    else if (result === 'fail' && reason !== 'timeout') reason = 'red';
    else if (result === 'pass') reason = 'passes-before-build';
  }
  return { ...finish({ result, reason }, cur.run.exit, tailLines(logPath, 20)), ms, reran };
}

// ---- Task and final passes ----

const unwanted = (r) => (r.result === 'fail' && r.reason !== 'red') || r.result === 'blocked' || r.reason === 'passes-before-build';

// The last lines of a check's log, cut to a size that fits a pull-request body.
export function questionText(logPath) {
  const text = logPath ? tailLines(logPath, 20) : '';
  return text.length > QUESTION_LOG_CHARS ? text.slice(-QUESTION_LOG_CHARS) : text;
}

// The checks that asked for a person's ruling. They are not failures, so `summarize` leaves them out.
function questionsOf(results) {
  return results.filter((r) => r.result === 'question').map((r) => ({ id: r.id, output: questionText(r.log) }));
}

function verdictOf(results, audit) {
  if (results.some((r) => r.result === 'blocked')) return 'blocked';
  if (results.some(unwanted) || (audit && !audit.ok)) return 'fail';
  return 'pass';
}

function fileFingerprint(results, audit) {
  const fps = results.filter(unwanted).map((r) => r.fingerprint).sort();
  return sha1(JSON.stringify([fps, [...(audit?.outside ?? [])].sort()]));
}

function underPaths(file, paths) {
  return paths.some((p) => {
    const n = normalizeTouch(p).replace(/\/$/, '');
    return file === n || file.startsWith(`${n}/`);
  });
}

function writeEvidence(runDir, scenarioId, r, { commit, dirty, final }) {
  writeJsonAtomic(join(runDir, 'evidence', `${scenarioId}.json`), {
    scenario: scenarioId, result: r.result, commit, dirty, final, time: new Date().toISOString(), exit: r.exit, log: r.log,
  });
}

function scenarioCheck(s) {
  return { id: s.id, checker: s.check?.checker, ref: s.check?.ref };
}

function artifactsDirFor(runDir, logDir, check) {
  return check.scenario ? join(runDir, 'evidence', check.id) : join(logDir, `${check.id}.artifacts`);
}

// The checks of a task, in order: for each the check to run and what outcome is wanted.
// The one place that works this out; `checkTask` and `taskCheckCommands` both read it.
export function taskChecks(runDir, taskId) {
  const file = loadTasks(runDir);
  const task = file.tasks.find((t) => t.id === taskId);
  if (!task) throw new Error(`no task ${taskId}`);
  const scenarios = loadScenarios(runDir);
  const scenarioList = Array.isArray(scenarios) ? scenarios : [];
  return (task.checks ?? []).map((id) => {
    const s = scenarioList.find((x) => x && x.id === id);
    if (s) return { check: { ...scenarioCheck(s), scenario: true }, expect: task.role === 'check' && s.red_first ? 'fail' : 'pass' };
    const c = file.checks.find((x) => x.id === id);
    return { check: { id, checker: c?.checker, ref: c?.ref }, expect: 'pass' };
  });
}

// Each check of a task with the command `checkTask` runs for it in the given attempt.
export function taskCheckCommands(runDir, taskId, attempt) {
  const run = loadRun(runDir);
  const profile = loadRunProfile(runDir, run);
  const logDir = join(runDir, 'tasks', taskId, `checks-${attempt}`);
  return taskChecks(runDir, taskId).map(({ check }) => ({
    id: check.id,
    command: resolveCommand(profile, check, { worktree: run.worktree, artifactsDir: artifactsDirFor(runDir, logDir, check) }),
    timeout_s: profile.checkers?.[check.checker]?.timeout_s ?? DEFAULT_TIMEOUT_S,
  }));
}

function runList(runDir, profile, worktree, items, logDir, envs, state) {
  return items.map(({ check, expect }) => {
    const r = runChecker(profile, check, {
      worktree, envs, expect,
      artifactsDir: artifactsDirFor(runDir, logDir, check),
      logPath: join(logDir, `${check.id}.log`),
    });
    if (check.scenario) writeEvidence(runDir, check.id, r, state);
    return r;
  });
}

function requireLock(runDir) {
  const lock = verifyLock(runDir);
  if (!lock.ok) throw new Error(`locked files changed since the lock: ${lock.changed.join(', ')}; nothing was run`);
}

// Why a task's standing checks are skipped, or null to run them. A red-first test fails the
// project's suite until its build lands, so the suite is skipped for the check task that writes
// it, and for any other task while an approved red-first test still waits for its build. The
// final round always runs every standing check, and verified still needs them to pass.
export function standingSkipReason(runDir, taskId) {
  const { tasks } = loadTasks(runDir);
  const scenarios = loadScenarios(runDir);
  const redFirst = new Set((Array.isArray(scenarios) ? scenarios : []).filter((s) => s?.red_first).map((s) => s.id));
  const isRedCheck = (t) => t.role === 'check' && (t.checks ?? []).some((id) => redFirst.has(id));
  const approved = (t) => readJson(join(runDir, 'tasks', t.id, 'done.json'))?.state === 'approved';
  const task = tasks.find((t) => t.id === taskId);
  if (task && isRedCheck(task)) return `${taskId} is a red-first check task; its test fails until the build lands`;
  for (const s of redFirst) {
    const tested = tasks.some((t) => t.role === 'check' && (t.checks ?? []).includes(s) && approved(t));
    const waiting = tasks.find((t) => t.id !== taskId && t.role !== 'check' && (t.checks ?? []).includes(s) && !approved(t));
    if (tested && waiting) return `${s} has an approved red-first test whose build (${waiting.id}) is not approved yet`;
  }
  return null;
}

export function checkTask(runDir, taskId, attempt) {
  requireLock(runDir);
  const run = loadRun(runDir);
  const profile = loadRunProfile(runDir, run);
  const worktree = run.worktree;
  if (!worktree) throw new Error('run has no worktree; run `factory start` first');
  const changed = changedFiles(auditCtx(run), approvedHead(run));
  const state = { commit: head(worktree), dirty: changed.length > 0, final: false };
  const audit = auditTask(runDir, taskId);
  const items = taskChecks(runDir, taskId);
  const tree = treeOf(run);
  const logDir = join(runDir, 'tasks', taskId, `checks-${attempt}`);
  const envs = new Map();
  const results = runList(runDir, profile, worktree, items, logDir, envs, state);

  const relevant = (profile.standing ?? []).filter((s) => changed.some((f) => underPaths(f, s.paths ?? [])));
  const skip = standingSkipReason(runDir, taskId);
  const standing = skip
    ? relevant.map((s) => ({ id: s.id, result: 'skipped', reason: skip }))
    : runList(runDir, profile, worktree, relevant.map((s) => ({ check: { id: s.id, checker: s.checker, ref: s.ref }, expect: 'pass' })), logDir, envs, state);

  const all = [...results, ...standing];
  const out = {
    task: taskId, attempt, approved_head: approvedHead(run), tree, commit: state.commit, dirty: state.dirty, results, standing, audit,
    questions: questionsOf(all), verdict: verdictOf(all, audit), fingerprint: fileFingerprint(all, audit),
  };
  writeJsonAtomic(join(runDir, 'tasks', taskId, `checks-${attempt}.json`), out);
  return out;
}

export function checkFinal(runDir, round) {
  requireLock(runDir);
  const run = loadRun(runDir);
  const profile = loadRunProfile(runDir, run);
  const worktree = run.worktree;
  if (!worktree) throw new Error('run has no worktree; run `factory start` first');
  const scenarios = loadScenarios(runDir);
  const state = { commit: head(worktree), dirty: changedFiles(auditCtx(run)).length > 0, final: true };
  const items = (Array.isArray(scenarios) ? scenarios : []).filter((s) => s && s.id)
    .map((s) => ({ check: { ...scenarioCheck(s), scenario: true }, expect: 'pass' }));
  const logDir = join(runDir, 'final', `round-${round}`);
  const envs = new Map();
  const results = runList(runDir, profile, worktree, items, logDir, envs, state);
  const standingItems = (profile.standing ?? []).map((s) => ({ check: { id: s.id, checker: s.checker, ref: s.ref }, expect: 'pass' }));
  const standing = runList(runDir, profile, worktree, standingItems, logDir, envs, state);
  const out = { round, commit: state.commit, results, standing, questions: questionsOf([...results, ...standing]), verdict: verdictOf([...results, ...standing], null) };
  writeJsonAtomic(join(runDir, 'final', `round-${round}.json`), out);
  return out;
}

export function nextFinalRound(runDir) {
  const dir = join(runDir, 'final');
  const n = existsSync(dir) ? readdirSync(dir).filter((f) => /^triage-.*\.json$/.test(f)).length : 0;
  return n + 1;
}

// For each non-passing check: its id and the last 20 lines of its output.
export function summarize(file) {
  const out = [];
  for (const r of [...file.results, ...file.standing]) {
    if (!unwanted(r)) continue;
    out.push({ id: r.id, result: r.result, reason: r.reason, output: tailLines(r.log, 20) });
  }
  if (file.audit && !file.audit.ok) {
    out.push({ id: 'audit', result: 'fail', reason: null, output: JSON.stringify({ outside: file.audit.outside, protected: file.audit.protected, lock_ok: file.audit.lock_ok, head_moved: file.audit.head_moved, hidden: file.audit.hidden, tampered: file.audit.tampered }) });
  }
  return out;
}
