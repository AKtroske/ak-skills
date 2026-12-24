import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { devNull } from 'node:os';
import { join, dirname } from 'node:path';
import { loadRun, approvedHead, isLenient } from './runs.mjs';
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

// Check output is untrusted and goes into an agent's packet. Strip escape sequences whole, then
// every control character but newline and tab, then the characters that reorder text.
export function cleanOutput(text) {
  return String(text)
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, '');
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
  return template.replace(new RegExp(`\\{(${Object.keys(vars).join('|')})\\}`, 'g'), (_, k) => vars[k]);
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

// A red-first test that passes before its build exists is unwanted in a strict run and a note in
// a lenient one: the result keeps its reason so reviewers and the end report can see it.
const unwanted = (r, lenient = false) => (r.result === 'fail' && r.reason !== 'red') || r.result === 'blocked' || (!lenient && r.reason === 'passes-before-build');

// The last lines of a check's log, cut to a size that fits a pull-request body.
export function questionText(logPath) {
  const text = logPath ? tailLines(logPath, 20) : '';
  return text.length > QUESTION_LOG_CHARS ? text.slice(-QUESTION_LOG_CHARS) : text;
}

// The checks that asked for a person's ruling. They are not failures, so `summarize` leaves them out.
function questionsOf(results) {
  return results.filter((r) => r.result === 'question').map((r) => ({ id: r.id, output: questionText(r.log) }));
}

function verdictOf(results, audit, lenient = false) {
  if (results.some((r) => r.result === 'blocked')) return 'blocked';
  if (results.some((r) => unwanted(r, lenient)) || (audit && !audit.ok)) return 'fail';
  return 'pass';
}

function fileFingerprint(results, audit, lenient = false) {
  const fps = results.filter((r) => unwanted(r, lenient)).map((r) => r.fingerprint).sort();
  // A lenient audit lists files outside `touches` without failing on them; only owned tests count.
  if (audit?.outside_ok) return sha1(JSON.stringify([fps, [...(audit.owned_tests ?? [])].sort(), 'lenient']));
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
    has_judge: Boolean(profile.checkers?.[check.checker]?.judge),
  }));
}

// ---- Judges ----

export const CHECK_ID_RE = /^[A-Za-z0-9._-]+$/;

function checkIdOf(id) {
  if (typeof id !== 'string' || !CHECK_ID_RE.test(id)) throw new Error(`check id must match ${CHECK_ID_RE}; got ${JSON.stringify(id)}`);
  return id;
}

// The folder of a task attempt's check logs, or of a final round's.
export function logDirOf(runDir, { taskId, attempt, round }) {
  return taskId ? join(runDir, 'tasks', taskId, `checks-${attempt}`) : join(runDir, 'final', `round-${round}`);
}

// The result file that goes with `logDirOf`.
export function checksFileOf(runDir, { taskId, attempt, round }) {
  return taskId ? join(runDir, 'tasks', taskId, `checks-${attempt}.json`) : join(runDir, 'final', `round-${round}.json`);
}

// Where the judge's reply for one check is kept: beside that check's log.
export function answersPathOf(runDir, where, id) {
  return join(logDirOf(runDir, where), `${checkIdOf(id)}.answers.json`);
}

// Answers never outlive the run of the check they were given for.
function forgetAnswers(logDir, id) {
  if (CHECK_ID_RE.test(String(id))) rmSync(join(logDir, `${id}.answers.json`), { force: true });
}

// What the result entries of a file stand for: the check each was made from, by id.
function definitions(runDir, profile, taskId) {
  const out = { results: new Map(), standing: new Map() };
  if (taskId) for (const { check } of taskChecks(runDir, taskId)) out.results.set(check.id, check);
  else {
    const scenarios = loadScenarios(runDir);
    for (const s of Array.isArray(scenarios) ? scenarios : []) if (s?.id) out.results.set(s.id, { ...scenarioCheck(s), scenario: true });
  }
  for (const s of profile.standing ?? []) out.standing.set(s.id, { id: s.id, checker: s.checker, ref: s.ref });
  return out;
}

// The questions in a checks file or round file that a judge can still answer: a question that has
// not been judged, from a checker that has a judge. In file order, results first.
export function openJudgments(runDir, profile, file, taskId = null) {
  const open = [];
  let defs = null;
  for (const list of ['results', 'standing']) {
    for (const entry of file?.[list] ?? []) {
      if (entry?.result !== 'question' || entry.judged === true) continue;
      defs ??= definitions(runDir, profile, taskId);
      const check = defs[list].get(entry.id);
      const judge = profile.checkers?.[check?.checker]?.judge;
      if (judge) open.push({ id: entry.id, list, check, judge, entry });
    }
  }
  return open;
}

// One check of a checks file or round file that has a judge, with what is needed to judge it.
function judged(runDir, profile, where, checkId, { open }) {
  checkIdOf(checkId);
  const path = checksFileOf(runDir, where);
  const file = readJson(path);
  if (!file) throw new Error(`no result file at ${path}`);
  const taskId = where.taskId ?? null;
  const list = open ? openJudgments(runDir, profile, file, taskId) : null;
  let found = list?.find((o) => o.id === checkId);
  if (!open) {
    const defs = definitions(runDir, profile, taskId);
    for (const l of ['results', 'standing']) {
      const entry = (file[l] ?? []).find((r) => r?.id === checkId);
      const check = defs[l].get(checkId);
      if (entry && profile.checkers?.[check?.checker]?.judge) { found = { id: checkId, list: l, check, judge: profile.checkers[check.checker].judge, entry }; break; }
    }
  }
  if (!found) throw new Error(`${checkId} has ${open ? 'no open judgment' : 'no checker with a judge'} in ${path}`);
  return { ...found, file, path };
}

// The same, for a check whose judgment is open. Used where a reply is recorded.
export function openJudgment(runDir, profile, where, checkId) {
  return judged(runDir, profile, where, checkId, { open: true });
}

// The check, its judge and its result entry, as a judge's packet shows them.
export function judgedCheck(runDir, profile, where, checkId) {
  return judged(runDir, profile, where, checkId, { open: false });
}

export function artifactsDirOf(runDir, where, check) {
  return artifactsDirFor(runDir, logDirOf(runDir, where), check);
}

// Runs the judge command of one check whose question has an answer, once, and makes its result
// the check's result. The first run's log stays; the judged run has its own. Nothing is run
// again on a failure and no environment is recovered: the check has already had its chance.
export function judgeCheck(runDir, where, checkId) {
  requireLock(runDir);
  const run = loadRun(runDir);
  const profile = loadRunProfile(runDir, run);
  const worktree = run.worktree;
  if (!worktree) throw new Error('run has no worktree; run `factory start` first');
  const found = openJudgment(runDir, profile, where, checkId);
  const { file, path, check, judge, list, entry } = found;
  const answers = answersPathOf(runDir, where, checkId);
  if (!existsSync(answers)) throw new Error(`there is no answer for ${checkId} at ${answers}; nothing was run`);
  if (where.taskId && (file.tree !== treeOf(run) || file.approved_head !== approvedHead(run))) {
    throw new Error(`${path} checked a different tree than the one in the worktree; recheck first. Nothing was run`);
  }
  const logDir = logDirOf(runDir, where);
  const artifactsDir = artifactsDirFor(runDir, logDir, check);
  mkdirSync(artifactsDir, { recursive: true });
  const cmd = expand(judge.cmd, { id: check.id, ref: check.ref ?? '', artifacts: artifactsDir, worktree, answers });
  const logPath = join(logDir, `${checkId}.judged.log`);
  const ran = execShell(cmd, { cwd: worktree, logPath, timeoutS: profile.checkers[check.checker].timeout_s ?? DEFAULT_TIMEOUT_S });
  const now = { ...entry, ...classify(ran), exit: ran.exit, log: logPath, fingerprint: fingerprint(checkId, ran.exit, tailLines(logPath, 20), worktree), ms: (entry.ms ?? 0) + ran.ms, judged: true };
  const out = { ...file, [list]: file[list].map((r) => (r?.id === checkId ? now : r)) };
  const all = [...out.results, ...out.standing];
  out.questions = questionsOf(all);
  if (where.taskId) {
    out.verdict = verdictOf(all, out.audit, isLenient(run));
    out.fingerprint = fileFingerprint(all, out.audit, isLenient(run));
  } else out.verdict = verdictOf(all, null, isLenient(run));
  writeJsonAtomic(path, out);
  if (check.scenario) {
    const state = where.taskId ? { commit: file.commit, dirty: file.dirty, final: false } : { commit: head(worktree), dirty: changedFiles(auditCtx(run)).length > 0, final: true };
    writeEvidence(runDir, check.id, now, state);
  }
  return out;
}

function runList(runDir, profile, worktree, items, logDir, envs, state) {
  return items.map(({ check, expect }) => {
    forgetAnswers(logDir, check.id);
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
    const waiting = tasks.find((t) => t.id !== taskId && t.role !== 'check' && t.role !== 'reconcile' && (t.checks ?? []).includes(s) && !approved(t));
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
    ? relevant.map((s) => { forgetAnswers(logDir, s.id); return { id: s.id, result: 'skipped', reason: skip }; })
    : runList(runDir, profile, worktree, relevant.map((s) => ({ check: { id: s.id, checker: s.checker, ref: s.ref }, expect: 'pass' })), logDir, envs, state);

  const all = [...results, ...standing];
  const lenient = isLenient(run);
  const out = {
    task: taskId, attempt, approved_head: approvedHead(run), tree, commit: state.commit, dirty: state.dirty, results, standing, audit,
    questions: questionsOf(all), verdict: verdictOf(all, audit, lenient), fingerprint: fileFingerprint(all, audit, lenient),
    ...(lenient ? { build_mode: 'lenient' } : {}),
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
  const out = { round, commit: state.commit, approved_head: approvedHead(run), results, standing, questions: questionsOf([...results, ...standing]), verdict: verdictOf([...results, ...standing], null, isLenient(run)) };
  writeJsonAtomic(join(runDir, 'final', `round-${round}.json`), out);
  return out;
}

export function nextFinalRound(runDir) {
  const dir = join(runDir, 'final');
  const n = existsSync(dir) ? readdirSync(dir).filter((f) => /^triage-.*\.json$/.test(f)).length : 0;
  return n + 1;
}

// For each non-passing check: its id and the last 20 lines of its output.
export const OWNED_TESTS_WORDS = 'owned_tests: the task changed tests that an approved check task owns, and a build may not change the tests it is judged by';

export function summarize(file) {
  const out = [];
  const lenient = file.build_mode === 'lenient';
  for (const r of [...file.results, ...file.standing]) {
    if (!unwanted(r, lenient)) continue;
    out.push({ id: r.id, result: r.result, reason: r.reason, output: tailLines(r.log, 20) });
  }
  if (file.audit && !file.audit.ok) {
    const owned = file.audit.owned_tests ?? [];
    const shown = { outside: file.audit.outside, protected: file.audit.protected, lock_ok: file.audit.lock_ok, head_moved: file.audit.head_moved, hidden: file.audit.hidden, tampered: file.audit.tampered };
    if (file.audit.outside_ok) shown.owned_tests = owned;
    out.push({ id: 'audit', result: 'fail', reason: owned.length ? OWNED_TESTS_WORDS : null, output: JSON.stringify(shown) });
  }
  return out;
}
