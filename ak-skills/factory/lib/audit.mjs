import { join } from 'node:path';
import { readJson } from './fsx.mjs';
import { loadRun, approvedHead, isLenient } from './runs.mjs';
import { loadRunProfile } from './profile.mjs';
import { loadTasks, matchesTouches, normalizeTouch } from './tasks.mjs';
import { verifyLock } from './lock.mjs';
import { changedFiles, hiddenFiles, onBranchAt, auditCtx, tamperingIn } from './git.mjs';

// A protected entry names a file or a whole directory, with or without a trailing slash.
function isProtected(file, paths) {
  return paths.some((p) => {
    const n = normalizeTouch(p).replace(/\/$/, '');
    return file === n || file.startsWith(`${n}/`);
  });
}

// The changed files that are not in the task's own `touches` but are in the `touches` of an
// approved `check` or `join` task: tests another task wrote or moved, which a build may not loosen.
function ownedTests(runDir, tasks, task, changed) {
  const owners = tasks.filter((t) => t.id !== task.id && (t.role === 'check' || t.role === 'join') && readJson(join(runDir, 'tasks', t.id, 'done.json'))?.state === 'approved');
  return changed.filter((f) => !matchesTouches(f, task.touches ?? []) && owners.some((t) => matchesTouches(f, t.touches ?? [])));
}

export function auditTask(runDir, taskId) {
  const run = loadRun(runDir);
  if (!run.worktree) throw new Error('run has no worktree; run `factory start` first');
  const { tasks } = loadTasks(runDir);
  const task = tasks.find((t) => t.id === taskId);
  if (!task) throw new Error(`no task ${taskId}`);
  const profile = loadRunProfile(runDir, run);
  const ctx = auditCtx(run);
  const since = approvedHead(run);
  const changed = changedFiles(ctx, since);
  const head_moved = !onBranchAt(ctx, run.branch, since);
  const hidden = hiddenFiles(ctx);
  const tampered = tamperingIn(run);
  const outside = changed.filter((f) => !matchesTouches(f, task.touches ?? []));
  const protectedFiles = changed.filter((f) => isProtected(f, profile.protected.paths ?? []));
  const lock_ok = verifyLock(runDir).ok;
  // In a lenient run `touches` is a guide: a file outside it is listed, and does not fail the
  // audit, unless it belongs to the tests of an approved check task.
  if (isLenient(run)) {
    const owned_tests = ownedTests(runDir, tasks, task, changed);
    const lenientOk = owned_tests.length === 0 && protectedFiles.length === 0 && lock_ok && !head_moved && hidden.length === 0 && tampered.length === 0;
    return { ok: lenientOk, outside, outside_ok: true, owned_tests, protected: protectedFiles, lock_ok, head_moved, hidden, tampered };
  }
  const ok = outside.length === 0 && protectedFiles.length === 0 && lock_ok && !head_moved && hidden.length === 0 && tampered.length === 0;
  return { ok, outside, protected: protectedFiles, lock_ok, head_moved, hidden, tampered };
}
