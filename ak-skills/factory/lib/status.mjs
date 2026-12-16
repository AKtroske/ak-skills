import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadRun, isLenient } from './runs.mjs';
import { computeGate, buildSummary, scoreSentence, notesCounts, NOTE_PLURAL_FOR } from './gate.mjs';
import { verifyLock } from './lock.mjs';
import { readJson } from './fsx.mjs';
import { loadTasks, hasValidatedPlan } from './tasks.mjs';
import { taskState, openPool } from './next.mjs';
import { usageTotals, usageSentences } from './usage.mjs';

const oneLine = (s, max = 200) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

// What a run looks like right now. Only reads: nothing in the run folder or the worktree changes.
export function statusInfo(runDir) {
  const run = loadRun(runDir);
  const counts = { approved: 0, parked: 0, pending: 0 };
  let inProgress = null;
  const parked = [];
  const tasks = hasValidatedPlan(runDir) ? loadTasks(runDir).tasks : [];
  for (const t of tasks) {
    const s = taskState(runDir, t);
    counts[s.state]++;
    if (s.state === 'parked') {
      const dir = join(runDir, 'tasks', t.id);
      const retried = (existsSync(dir) ? readdirSync(dir) : []).filter((f) => /^revived-\d+\.json$/.test(f) && !readJson(join(dir, f))?.via).length;
      const done = readJson(join(dir, 'done.json'));
      const waited = done?.waits_for ? readJson(join(runDir, 'tasks', done.waits_for, 'done.json')) : null;
      const set = waited?.state === 'parked' ? `; ${done.waits_for} was itself set aside: ${waited.reason ?? 'parked'}` : '';
      parked.push({ task: t.id, reason: done?.reason ?? null, waits_for: done?.waits_for ?? null, waits_parked: waited?.state === 'parked', retried, shown: `${done?.reason ?? ''}${set}` });
    }
    if (s.state === 'pending' && s.attempt > 0 && !inProgress) inProgress = { task: t.id, attempt: s.attempt, rung: s.rung };
  }
  let lockChanged = [];
  const locked = existsSync(join(runDir, 'lock.json'));
  let lockError = null;
  if (locked) { try { lockChanged = verifyLock(runDir).changed; } catch (e) { lockError = oneLine(e.message); } }
  // A lenient run reports its score once a final round has run, the notes it holds, and the
  // plain-words summary a person is handed at the end.
  let lenientPart = {};
  if (isLenient(run) && hasValidatedPlan(runDir) && existsSync(join(runDir, 'lock.json'))) {
    try {
      const g = computeGate(runDir);
      const rounds = existsSync(join(runDir, 'final')) && readdirSync(join(runDir, 'final')).some((f) => /^round-\d+\.json$/.test(f));
      lenientPart = { score: rounds ? g.score : null, notes: notesCounts(g.notes), ...(buildSummary(runDir) ?? {}) };
    } catch (e) { lenientPart = { summary_error: oneLine(e.message) }; }
  }
  // The pool of tasks written at the same time, when one is open.
  const open = openPool(runDir);
  const pool = open ? { round: open.round, phase: open.phase, members: open.members.map((m) => ({ task: m.task, attempt: m.attempt, state: m.state })) } : null;
  return {
    ...lenientPart,
    run_id: run.run_id, stage: run.stage, end_state: run.end_state ?? null, tasks: counts, total_tasks: tasks.length,
    usage: usageTotals(runDir), in_progress: inProgress, pool, parked, halt: run.halt ?? null, last_halt: run.last_halt ?? null, locked, lock_changed: lockChanged, lock_error: lockError, base_moved: run.base_moved ?? null,
  };
}

export function statusText(runDir) {
  const s = statusInfo(runDir);
  const lines = [`run ${s.run_id}`, `stage: ${s.stage}${s.end_state ? ` (${s.end_state})` : ''}`];
  lines.push(`tasks: ${s.total_tasks} total, ${s.tasks.approved} approved, ${s.tasks.parked} parked, ${s.tasks.pending} pending`);
  for (const p of s.parked) lines.push(`parked: ${p.task}, ${p.retried ? `retried ${p.retried === 1 ? 'once' : `${p.retried} times`}` : 'not retried'}${p.shown ? ` (${oneLine(p.shown, 160)})` : ''}`);
  if (s.score) lines.push(`score: ${scoreSentence(s.score)}`);
  if (s.notes?.length) lines.push(`notes: ${s.notes.map(NOTE_PLURAL_FOR).join(', ')}`);
  if (s.usage) lines.push(`tokens: ${usageSentences(s.usage).join(' ')}`);
  if (s.in_progress) lines.push(`in progress: ${s.in_progress.task}, attempt ${s.in_progress.attempt}, rung ${s.in_progress.rung}`);
  if (s.pool) lines.push(`pool: round ${s.pool.round}, ${s.pool.phase === 'write' ? 'writing' : 'checking'}; ${s.pool.members.map((m) => `${m.task} attempt ${m.attempt} ${m.state}`).join(', ')}`);
  if (s.halt) lines.push(`halt: ${s.halt.reason}${s.halt.detail == null ? '' : ` (${oneLine(s.halt.detail)})`}`);
  if (s.last_halt) lines.push(`last halt: ${s.last_halt.reason}${s.last_halt.detail == null ? '' : ` (${oneLine(s.last_halt.detail)})`}, before --resume`);
  const m = s.base_moved;
  if (m) {
    const how = m.rewritten ? 'was rewritten, now at' : `moved ${m.commits} commit${m.commits === 1 ? '' : 's'} to`;
    const n = m.grounded_changed.length;
    lines.push(`base: ${how} ${m.to.slice(0, 7)} (${m.source}) since the spec${n ? `; ${n} file${n === 1 ? '' : 's'} the spec was grounded on changed` : ''}`);
  }
  if (s.lock_error) lines.push(`lock: ${s.lock_error}`);
  else if (!s.locked) lines.push('lock: not locked');
  else if (s.lock_changed.length) lines.push(`lock: CHANGED since locking: ${s.lock_changed.join(', ')}`);
  else lines.push('lock: ok');
  return lines.join('\n');
}
