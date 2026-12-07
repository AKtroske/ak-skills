import { loadRun, approvedHead } from './runs.mjs';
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

export function auditTask(runDir, taskId) {
  const run = loadRun(runDir);
  if (!run.worktree) throw new Error('run has no worktree; run `factory start` first');
  const task = loadTasks(runDir).tasks.find((t) => t.id === taskId);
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
  const ok = outside.length === 0 && protectedFiles.length === 0 && lock_ok && !head_moved && hidden.length === 0 && tampered.length === 0;
  return { ok, outside, protected: protectedFiles, lock_ok, head_moved, hidden, tampered };
}
