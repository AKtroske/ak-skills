import { existsSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, writeJsonAtomic, writeTextAtomic } from './fsx.mjs';
import { loadRun, approvedHead } from './runs.mjs';
import { loadRunProfile } from './profile.mjs';
import { loadTasks, matchesTouches } from './tasks.mjs';
import { auditCtx, changedFiles, onBranchAt, treeOf, parkPatch, patchOf, patchIsIn, restoreWorktree, applyPatch } from './git.mjs';
import { openPool, readPool, readyTasks, poolPlanWhy, taskDir, doneOf, highestPacket } from './next.mjs';
import { rungOf } from './commit.mjs';

// The mechanics of a pool of tasks written at the same time in one worktree. A round writes
// first: each worker changes only its own task's files. Then Factory lifts each task's files out
// of the tree into a patch (`settle`) and the tasks are checked one at a time, each put back
// alone (`take`) so that what is checked is exactly what is committed. A task that fails plainly
// is lifted out again (`hold`) and joins a later round. Every step can be run again after a crash.

const statePath = (runDir) => join(runDir, 'pool', 'state.json');
const writeState = (runDir, state) => writeJsonAtomic(statePath(runDir), state);
const heldPath = (runDir, id) => join(taskDir(runDir, id), 'held.patch');
const returnedPath = (runDir, id, k) => join(taskDir(runDir, id), `returned-${k}.json`);
const now = () => new Date().toISOString();

function contextOf(runDir) {
  const run = loadRun(runDir);
  if (!run.worktree) throw new Error('run has no worktree; run `factory start` first');
  return { run, ctx: auditCtx(run), since: approvedHead(run) };
}

const touchesOf = (runDir, id) => loadTasks(runDir).tasks.find((t) => t.id === id)?.touches ?? [];

// A member of the pool's members list with its state replaced.
const withState = (pool, id, state) => ({ ...pool, members: pool.members.map((m) => (m.task === id ? { ...m, state } : m)) });

// Keeps the task out of later pools. The first reason stays: a repeat must not change it.
function markSolo(runDir, id, round, reason) {
  const path = join(taskDir(runDir, id), 'solo.json');
  if (!existsSync(path)) writeJsonAtomic(path, { round, reason });
}

// Writes a patch file. A repeat after a crash finds the tree already clean and a patch that is
// empty: it must not blank the one that was saved.
function savePatch(path, patch) {
  if (patch || !existsSync(path)) writeTextAtomic(path, patch);
}

// ---- open ----

// Starts a round: the members the plan names get an attempt each, and any work a failed member
// left held goes back into the tree. A patch that does not apply because the tree already holds
// it is a repeat: it was put back before a crash. Held work is deleted only once it is in the tree.
export function poolOpen(runDir) {
  const { run, ctx, since } = contextOf(runDir);
  if (openPool(runDir)) throw new Error('a pool is already open');
  if (run.pending_unpark) throw new Error(`${run.pending_unpark.task} is half way through being brought back; finish that first`);
  if (run.pending_commit) throw new Error(`task ${run.pending_commit.task} has an unfinished commit; resolve it first`);
  if (!onBranchAt(ctx, run.branch, since)) throw new Error(`HEAD is not on ${run.branch} at the approved head ${since}; no pool was opened`);
  const tasks = loadTasks(runDir).tasks;
  const c = { profile: loadRunProfile(runDir, run), tasks };
  const pending = tasks.filter((t) => !doneOf(runDir, t.id));
  const plan = poolPlanWhy(runDir, c, readyTasks(runDir, run, pending), run);
  if (!plan.members) throw new Error(`no pool can be opened: ${plan.why}`);
  for (const m of plan.members) {
    const held = heldPath(runDir, m.task);
    if (!existsSync(held)) continue;
    const patch = readFileSync(held, 'utf8');
    if (!patch.trim() || applyPatch(run, patch) || patchIsIn(run, patch)) rmSync(held);
    else renameSync(held, join(taskDir(runDir, m.task), `unapplied-${m.attempt - 1}.patch`));
  }
  const round = (readPool(runDir)?.round ?? 0) + 1;
  writeState(runDir, { round, phase: 'write', head: since, at: now(), members: plan.members.map((m) => ({ ...m, state: 'writing' })), strays: [], taking: null });
  return { opened: round, members: plan.members.map((m) => ({ task: m.task, attempt: m.attempt, rung: m.rung })) };
}

// ---- returned ----

// The model a pool attempt ran on, from the rung its packet records.
export function poolModel(runDir, taskId, attempt) {
  const profile = loadRunProfile(runDir, loadRun(runDir));
  let rung = null;
  try { rung = rungOf(join(taskDir(runDir, taskId), `packet-${attempt}.md`)); } catch { rung = null; }
  return (rung && profile.ladder[rung - 1]) || null;
}

// Marks that the worker of one pool attempt returned. One file per member, so no two commands
// ever write the same file.
export function poolReturned(runDir, taskId, attempt) {
  const pool = openPool(runDir);
  const member = pool?.members.find((m) => m.task === taskId && m.attempt === attempt && m.state === 'writing' && !doneOf(runDir, m.task));
  if (!member) throw new Error(`${taskId} attempt ${attempt} is not a member being written in an open pool`);
  const path = returnedPath(runDir, taskId, attempt);
  if (!existsSync(path)) writeJsonAtomic(path, { at: now() });
  return { returned: taskId };
}

// ---- settle ----

const namesFile = (report, file) => Array.isArray(report?.changed) && report.changed.includes(file)
  || Array.isArray(report?.outside) && report.outside.some((o) => o?.path === file);

// Lifts each member's files out of the tree into `held.patch`, and the files no member owns into
// `stray-<round>.patch`, then restores the tree to the approved head. A file outside every
// member's `touches` goes with the one member whose report names it, and that member is never
// pooled again; a member whose report asks for a file outside `touches` is never pooled again.
// Files are credited by path. A worker that changes another member's file and does not report it
// is not seen here: the owner's check and review are what judge that file.
export function poolSettle(runDir) {
  const { run, ctx, since } = contextOf(runDir);
  const pool = openPool(runDir);
  if (!pool) throw new Error('no pool is open');
  if (pool.phase !== 'write') throw new Error('the pool is past its write phase; nothing to settle');
  const members = pool.members.filter((m) => m.state === 'writing' && !doneOf(runDir, m.task));
  const waiting = members.filter((m) => !existsSync(returnedPath(runDir, m.task, m.attempt)));
  if (waiting.length) throw new Error(`${waiting.map((m) => m.task).join(', ')} ${waiting.length === 1 ? 'has' : 'have'} not returned yet; nothing was settled`);
  // `lifted` is written once every patch is saved and before the tree is restored. A repeat that
  // finds it only finishes the restore: a tree cut short half way must not be lifted a second time.
  if (pool.lifted) return settled(runDir, run, pool, members, pool.strays ?? []);
  const reports = new Map(members.map((m) => [m.task, readJson(join(taskDir(runDir, m.task), `report-${m.attempt}.json`))]));
  const touches = new Map(members.map((m) => [m.task, touchesOf(runDir, m.task)]));
  const files = new Map(members.map((m) => [m.task, []]));
  const strays = [];
  const changed = changedFiles(ctx, since);
  for (const f of changed) {
    const own = members.find((m) => matchesTouches(f, touches.get(m.task)));
    const named = members.filter((m) => namesFile(reports.get(m.task), f));
    // A file under one member's `touches` that another member's report names was written across
    // tasks. Nobody can say whose lines are whose, so it is credited to neither: it goes to the
    // stray patch, and the member that wrote outside its own paths is never pooled again.
    const crossed = own ? named.filter((m) => m.task !== own.task) : [];
    if (crossed.length) {
      strays.push(f);
      for (const m of crossed) markSolo(runDir, m.task, pool.round, "changed a file under another task's touches");
    } else if (own) files.get(own.task).push(f);
    else if (named.length === 1) {
      files.get(named[0].task).push(f);
      markSolo(runDir, named[0].task, pool.round, 'changed a file outside touches');
    } else strays.push(f);
  }
  for (const m of members) {
    const outside = reports.get(m.task)?.outside;
    if (Array.isArray(outside) && outside.length) markSolo(runDir, m.task, pool.round, 'needs a file outside touches');
  }
  const tree = changed.length ? treeOf(run) : null;
  for (const m of members) savePatch(heldPath(runDir, m.task), changed.length ? patchOf(run, files.get(m.task), tree) : '');
  if (strays.length) savePatch(join(runDir, 'pool', `stray-${pool.round}.patch`), patchOf(run, strays, tree));
  writeState(runDir, { ...pool, strays, lifted: true });
  return settled(runDir, run, pool, members, strays);
}

// The second half of `settle`: the tree goes back to the approved head and the round moves on to
// its verify phase.
function settled(runDir, run, pool, members, strays) {
  restoreWorktree(run);
  writeState(runDir, { ...pool, strays, lifted: false, phase: 'verify', members: pool.members.map((m) => (m.state === 'writing' ? { ...m, state: 'held' } : m)) });
  return { settled: pool.round, held: members.map((m) => m.task), strays };
}

// ---- take ----

// True when the worktree is on the run branch at the approved head with no change in it.
const treeClean = (run, ctx, since) => onBranchAt(ctx, run.branch, since) && changedFiles(ctx, since).length === 0;

// Puts one task's held work back into a clean tree. In an open pool's verify phase it is the next
// member to be checked, and none other may be in the tree. With no pool open it is a failed
// member about to get an attempt alone. The marker `taking` is written before the tree is touched
// and cleared last: a repeat that finds it and a tree that is not clean knows the patch is in.
export function poolTake(runDir, taskId) {
  const { run, ctx, since } = contextOf(runDir);
  const pool = openPool(runDir);
  const dir = taskDir(runDir, taskId);
  const patchFile = heldPath(runDir, taskId);
  if (pool) {
    if (pool.phase !== 'verify') throw new Error('the pool is still being written; nothing to take yet');
    if (!pool.members.some((m) => m.task === taskId && m.state === 'held' && !doneOf(runDir, m.task))) throw new Error(`${taskId} is not a held member of the open pool`);
    const live = pool.members.find((m) => m.state === 'live' && !doneOf(runDir, m.task));
    if (live) throw new Error(`${live.task} is being checked; ${taskId} waits for it`);
  } else if (!existsSync(patchFile)) {
    // A repeat whose patch is already gone: the marker has nothing left to guard.
    const left = readPool(runDir);
    if (left?.taking?.task === taskId) writeState(runDir, { ...left, taking: null });
    throw new Error(`${taskId} has no held work to take`);
  }
  const state = readPool(runDir) ?? { round: 0, phase: 'verify', head: since, at: now(), members: [], strays: [], taking: null };
  const repeat = state.taking?.task === taskId;
  const clean = treeClean(run, ctx, since);
  if (!clean && !repeat) throw new Error(`the worktree is not clean at the approved head ${since}; ${taskId}'s work was not put back`);
  if (!onBranchAt(ctx, run.branch, since)) throw new Error(`HEAD is not on ${run.branch} at the approved head ${since}; ${taskId}'s work was not put back`);
  writeState(runDir, { ...state, taking: { task: taskId } });
  let applied = true;
  if (existsSync(patchFile)) {
    const patch = readFileSync(patchFile, 'utf8');
    if (!clean || !patch.trim() || applyPatch(run, patch)) rmSync(patchFile);
    else {
      applied = false;
      renameSync(patchFile, join(dir, `unapplied-${highestPacket(dir)}.patch`));
    }
  }
  // An unapplied patch leaves the member live all the same: its check fails and the usual path takes over.
  const next = pool ? withState(state, taskId, 'live') : state;
  writeState(runDir, { ...next, taking: null });
  return { took: taskId, applied };
}

// ---- hold ----

// Lifts the live member's work out of the tree again after a plain failure, and keeps it for a
// later round. A member that touched a file outside its `touches` is never pooled again.
export function poolHold(runDir, taskId) {
  const { run, ctx, since } = contextOf(runDir);
  const pool = openPool(runDir);
  if (!pool || pool.phase !== 'verify') throw new Error('no pool is being checked');
  if (!pool.members.some((m) => m.task === taskId && m.state === 'live' && !doneOf(runDir, m.task))) throw new Error(`${taskId} is not the member being checked`);
  // `holding` is written once the patch is saved and before the tree is restored. A repeat that
  // finds it only finishes the restore: a tree cut short half way must not replace the saved patch.
  if (pool.holding?.task !== taskId) {
    const touches = touchesOf(runDir, taskId);
    const patch = parkPatch(run);
    if (patch) writeTextAtomic(heldPath(runDir, taskId), patch);
    if (changedFiles(ctx, since).some((f) => !matchesTouches(f, touches))) markSolo(runDir, taskId, pool.round, 'changed a file outside touches');
    writeState(runDir, { ...pool, holding: { task: taskId } });
  }
  restoreWorktree(run);
  writeState(runDir, { ...withState(pool, taskId, 'failed'), taking: null, holding: null });
  return { held: taskId };
}
