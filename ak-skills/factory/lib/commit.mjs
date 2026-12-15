import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { appendLine, readJson, readJsonLines, writeJsonAtomic, writeTextAtomic } from './fsx.mjs';
import { loadRun, saveRun, approvedHead, isLenient } from './runs.mjs';
import { loadRunProfile } from './profile.mjs';
import { loadTasks, dependsOn, checkTaskId } from './tasks.mjs';
import { auditCtx, auditHead, onBranchAt, treeOf, changedFiles, commitShape, filesInCommit, gitHookless, parkPatch, restoreWorktree, applyPatch } from './git.mjs';
import { auditTask } from './audit.mjs';
import { OWNED_TESTS_WORDS } from './check.mjs';
import { taskTokens } from './usage.mjs';

const numbered = (dir, re) => (existsSync(dir) ? readdirSync(dir) : [])
  .map((f) => ({ f, n: Number(re.exec(f)?.[1]) })).filter((x) => Number.isInteger(x.n)).sort((a, b) => a.n - b.n);

function findTask(runDir, taskId) {
  const task = loadTasks(runDir).tasks.find((t) => t.id === taskId);
  if (!task) throw new Error(`no task ${taskId}`);
  return task;
}

// The rung an attempt ran at, from the first-line comment of its packet.
export function rungOf(packetPath) {
  const first = readFileSync(packetPath, 'utf8').split('\n', 1)[0];
  const m = /^<!-- rung: (\d+) -->$/.exec(first.trim());
  return m ? Number(m[1]) : null;
}

// What the run log records about a task, read from its folder.
function taskStats(runDir, taskId) {
  const dir = join(runDir, 'tasks', taskId);
  const packets = numbered(dir, /^packet-(\d+)\.md$/);
  const reports = numbered(dir, /^report-(\d+)\.json$/);
  const checks = numbered(dir, /^checks-(\d+)\.json$/);
  return {
    attempts: packets.length,
    start_rung: packets.length ? rungOf(join(dir, packets[0].f)) : null,
    final_rung: packets.length ? rungOf(join(dir, packets.at(-1).f)) : null,
    context_missing_empty: reports.every(({ f }) => {
      const cm = readJson(join(dir, f))?.context_missing;
      return !Array.isArray(cm) || cm.length === 0;
    }),
    audit_failed: checks.some(({ f }) => readJson(join(dir, f))?.audit?.ok === false),
    lastReport: reports.length ? readJson(join(dir, reports.at(-1).f)) : null,
  };
}

function logLine(runDir, task, state, files) {
  const { lastReport, ...stats } = taskStats(runDir, task.id);
  // The sum of what the session reported for the task's agents so far, null when it reported
  // nothing; never an estimate.
  // Attempts the task made in a pool of tasks written at the same time; the key is absent for a task that made none.
  const pooled = numbered(join(runDir, 'tasks', task.id), /^returned-(\d+)\.json$/).length;
  return { task: task.id, role: task.role ?? 'build', state, ...stats, files, tokens: taskTokens(runDir, task.id), ...(pooled ? { pool_attempts: pooled } : {}) };
}

// One line per task and state: a recovery that repeats the step must not repeat the line.
function appendLog(runDir, line) {
  const path = join(runDir, 'log.jsonl');
  const seen = readJsonLines(path).some((o) => o.task === line.task && o.state === line.state);
  if (!seen) appendLine(path, JSON.stringify(line));
}

function mergeFacts(runDir, taskId, facts) {
  if (!Array.isArray(facts)) return;
  const path = join(runDir, 'facts.json');
  writeJsonAtomic(path, { ...(readJson(path) ?? {}), [taskId]: facts });
}

// The task's latest checks file must have passed, on exactly the content about to be committed.
// With `withFindings` the review asked for changes: the work is kept anyway and the findings
// travel with it. It still needs passing checks on this tree, and a review of that tree.
function requirePassingChecks(runDir, run, taskId, { withFindings = false } = {}) {
  const dir = join(runDir, 'tasks', taskId);
  const latest = numbered(dir, /^checks-(\d+)\.json$/).at(-1);
  if (!latest) throw new Error(`${taskId} has no checks file; run \`factory check\` first`);
  const checks = readJson(join(dir, latest.f));
  if (checks?.verdict !== 'pass') throw new Error(`${latest.f} has verdict ${JSON.stringify(checks?.verdict)}, not "pass"; nothing was committed`);
  const tree = treeOf(run);
  if (checks.tree !== tree || checks.approved_head !== approvedHead(run)) {
    throw new Error(`${latest.f} checked a different tree than the one to commit (checked ${checks.tree}, now ${tree}); run \`factory check\` again. Nothing was committed`);
  }
  // With `review.tasks` set to `final` no task is reviewed one by one; the whole change is.
  if (loadRunProfile(runDir, run).review.tasks === 'final') {
    if (withFindings) throw new Error(`${taskId} has no per-task review to take findings from: review.tasks is "final"; nothing was committed`);
    return { tree, findings: null };
  }
  // The reviewer approved this attempt, and saw exactly this tree.
  const reviewName = `review-${latest.n}.json`;
  const review = readJson(join(dir, reviewName));
  if (!review) throw new Error(`${taskId} has no ${reviewName} for the checked attempt; the reviewer must approve it first. Nothing was committed`);
  const wanted = withFindings ? 'request-changes' : 'approve';
  if (review.verdict !== wanted) throw new Error(`${reviewName} has verdict ${JSON.stringify(review.verdict)}, not "${wanted}"; nothing was committed`);
  if (review.tree !== checks.tree) throw new Error(`${reviewName} reviewed a different tree than ${latest.f} checked (reviewed ${review.tree}, checked ${checks.tree}); nothing was committed`);
  return { tree, findings: withFindings ? (Array.isArray(review.findings) ? review.findings : []) : null };
}

function requireCleanAudit(runDir, taskId) {
  const audit = auditTask(runDir, taskId);
  if (audit.ok) return audit;
  const why = [];
  if (audit.outside_ok !== true && audit.outside.length) why.push(`outside touches: ${audit.outside.join(', ')}`);
  if (audit.owned_tests?.length) why.push(`${OWNED_TESTS_WORDS}: ${audit.owned_tests.join(', ')}`);
  if (audit.protected.length) why.push(`protected paths: ${audit.protected.join(', ')}`);
  if (!audit.lock_ok) why.push('lock: locked files changed');
  if (audit.hidden.length) why.push(`hidden by index flags: ${audit.hidden.join(', ')}`);
  if (audit.head_moved) why.push('head_moved: HEAD is not the approved head');
  if (audit.tampered.length) why.push(`tampered: ${audit.tampered.join(', ')}`);
  throw new Error(`audit failed for ${taskId} (${why.join('; ')}); nothing was committed`);
}

// A crash between `git commit` and done.json leaves `pending_commit` in run.json. The commit it
// describes is adopted only if HEAD is exactly that: one parent, the prepared parent, the prepared tree.
function recoverPending(runDir, run, taskId) {
  const pending = run.pending_commit;
  if (!pending) return null;
  if (pending.task !== taskId) throw new Error(`task ${pending.task} has an unfinished commit; resolve it first`);
  const ctx = auditCtx(run);
  const current = gitHookless(ctx, ['rev-parse', 'HEAD']);
  if (current === pending.parent) {
    const { pending_commit: _gone, ...rest } = run;
    saveRun(runDir, rest);
    return null;
  }
  const { parents, tree } = commitShape(ctx, current);
  if (parents.length !== 1 || parents[0] !== pending.parent || tree !== pending.tree || !onBranchAt(ctx, run.branch, current)) {
    throw new Error(`HEAD ${current} is not the commit prepared for ${taskId} on ${run.branch} (pending parent ${pending.parent}, tree ${pending.tree}); nothing was adopted`);
  }
  gitHookless(ctx, ['reset', '-q']);
  return current;
}

// A crash after done.json but before the pending entry was cleared: the finished commit is
// checked against the entry, then the entry goes, so it can never block another task.
function settleFinished(runDir) {
  const run = loadRun(runDir);
  const pending = run.pending_commit;
  if (!pending) return;
  const done = readJson(join(runDir, 'tasks', pending.task, 'done.json'));
  if (done?.state !== 'approved') return;
  const { parents, tree } = commitShape(auditCtx(run), done.commit);
  if (parents.length !== 1 || parents[0] !== pending.parent || tree !== pending.tree) {
    throw new Error(`${pending.task} is approved at ${done.commit} but that commit is not the one that was prepared; resolve it by hand`);
  }
  const { pending_commit: _gone, ...rest } = run;
  saveRun(runDir, { ...rest, approved_head: run.approved_head === pending.parent ? done.commit : run.approved_head });
}

// The pending entry goes last, so a crash anywhere in here is still recoverable.
// `noChange` marks an approval with nothing to commit: the task is approved at the approved head.
// `extra` goes into done.json: the files outside the plan, the findings kept, the reason landed.
function finishApproval(runDir, task, commit, noChange = false, extra = {}) {
  const run = loadRun(runDir);
  saveRun(runDir, { ...run, approved_head: commit });
  mergeFacts(runDir, task.id, taskStats(runDir, task.id).lastReport?.facts);
  appendLog(runDir, logLine(runDir, task, 'approved', noChange ? 0 : filesInCommit(auditCtx(run), commit).length));
  writeJsonAtomic(join(runDir, 'tasks', task.id, 'done.json'), { state: 'approved', commit, ...(noChange ? { no_change: true } : {}), ...extra });
  const { pending_commit: _gone, ...rest } = loadRun(runDir);
  saveRun(runDir, rest);
  return { commit };
}

// `withFindings`: commit work whose checks pass although its review asked for changes.
// `land`: `{ reason }`, commit the work as it is although its checks fail (lenient runs only).
export function approveTask(runDir, taskId, { withFindings = false, land = null, reason = null } = {}) {
  checkTaskId(taskId);
  const task = findTask(runDir, taskId);
  settleFinished(runDir);
  const done = readJson(join(runDir, 'tasks', taskId, 'done.json'));
  if (done?.state === 'approved') return { commit: done.commit };
  if (done?.state === 'parked') throw new Error(`${taskId} is parked`);
  const run = loadRun(runDir);
  const worktree = run.worktree;
  if (!worktree) throw new Error('run has no worktree; run `factory start` first');
  if (run.pending_unpark) throw new Error(`${run.pending_unpark.task} is half way through being brought back; run \`factory commit ${run.pending_unpark.task} --unpark\` to finish it first`);

  if ((withFindings || land) && !isLenient(run)) {
    throw new Error(`${withFindings ? '--with-findings' : '--land'} is only for lenient runs; this run is strict. Nothing was committed`);
  }
  const recovered = recoverPending(runDir, run, taskId);
  if (recovered) return finishApproval(runDir, task, recovered, false, run.pending_commit?.extra ?? {});

  const audit = requireCleanAudit(runDir, taskId);
  let tree;
  let extra = {};
  if (land) {
    tree = treeOf(run);
    extra = { landed: { reason: land.reason, failing: failingChecks(runDir, taskId) } };
  } else {
    const passed = requirePassingChecks(runDir, run, taskId, { withFindings });
    tree = passed.tree;
    if (passed.findings) extra = { findings: passed.findings, ...(typeof reason === 'string' && reason.trim() ? { kept: { reason: reason.trim() } } : {}) };
  }
  if (audit.outside_ok && audit.outside.length) extra = { ...extra, outside: audit.outside };
  const since = approvedHead(run);
  // The checks passed and the reviewer approved this very tree, which is already the approved
  // head's: the task needed no change. It is approved there, with no new commit.
  if (tree === gitHookless(auditCtx(run), ['rev-parse', `${since}^{tree}`])) return { ...finishApproval(runDir, task, since, true, extra), no_change: true };
  if (!changedFiles(auditCtx(run), since).length) throw new Error(`nothing inside touches changed for ${taskId}; nothing to commit`);
  saveRun(runDir, { ...loadRun(runDir), pending_commit: { task: taskId, parent: since, tree, ...(Object.keys(extra).length ? { extra } : {}) } });
  // Commit exactly the tree that was checked, without hooks: commit-tree makes the commit, the
  // old-value update-ref of the run branch fails if it moved, and reset brings the real index in line.
  const ctx = auditCtx(run);
  const commit = gitHookless(ctx, ['commit-tree', '--no-gpg-sign', tree, '-p', since, '-m', `${taskId}: ${task.title}`, '-m', `Factory-Run: ${run.run_id}\nFactory-Task: ${taskId}`]);
  gitHookless(ctx, ['update-ref', `refs/heads/${run.branch}`, commit, since]);
  gitHookless(ctx, ['reset', '-q']);
  return finishApproval(runDir, task, commit, false, extra);
}

// The ids of the checks of the task's latest checks file that did not pass: what a landed task
// leaves for the final round to judge. A red-first check that failed as wanted is not one.
function failingChecks(runDir, taskId) {
  const dir = join(runDir, 'tasks', taskId);
  const latest = numbered(dir, /^checks-(\d+)\.json$/).at(-1);
  const checks = latest ? readJson(join(dir, latest.f)) : null;
  return [...(checks?.results ?? []), ...(checks?.standing ?? [])]
    .filter((r) => (r?.result === 'fail' && r.reason !== 'red') || r?.result === 'blocked').map((r) => r.id);
}

// Commits the task's work as it is although its checks fail, so later tasks can build on it. The
// failing scenarios are judged in the final round; no passing evidence is written for them.
export function landTask(runDir, taskId, reason) {
  checkTaskId(taskId);
  if (typeof reason !== 'string' || !reason.trim()) throw new Error('landing a task needs a reason');
  return approveTask(runDir, taskId, { land: { reason: reason.trim() } });
}

// Tasks that come after `taskId`, directly or not, in task order.
function dependents(tasks, taskId) {
  return tasks.filter((t) => t.id !== taskId && dependsOn(tasks, t.id, taskId)).map((t) => t.id);
}

export function parkTask(runDir, taskId, reason, { waitsFor = null } = {}) {
  checkTaskId(taskId);
  if (typeof reason !== 'string' || !reason.trim()) throw new Error('parking a task needs a reason');
  const file = loadTasks(runDir);
  const task = findTask(runDir, taskId);
  const done = readJson(join(runDir, 'tasks', taskId, 'done.json'));
  if (done?.state === 'approved') throw new Error(`${taskId} is approved and cannot be parked`);
  const run = loadRun(runDir);
  if (!run.worktree) throw new Error('run has no worktree; run `factory start` first');
  if (run.pending_unpark) throw new Error(`${run.pending_unpark.task} is half way through being brought back; run \`factory commit ${run.pending_unpark.task} --unpark\` to finish it first`);
  if (waitsFor !== null) {
    checkTaskId(waitsFor);
    if (waitsFor === taskId) throw new Error(`${taskId} cannot wait for itself`);
    findTask(runDir, waitsFor);
  }
  const since = approvedHead(run);
  const patchPath = join(runDir, 'tasks', taskId, 'parked.patch');
  const patch = parkPatch(run);
  // A repeat after a crash finds the tree already clean; it must not blank the saved patch.
  if (patch || !existsSync(patchPath)) writeTextAtomic(patchPath, patch);
  const { skipped } = restoreWorktree(run);
  const { pending_commit: pendingNow, ...unpended } = loadRun(runDir);
  if (pendingNow?.task === taskId) saveRun(runDir, unpended);
  const parked = [taskId];
  writeJsonAtomic(join(runDir, 'tasks', taskId, 'done.json'), { state: 'parked', reason, head: since, ...(waitsFor ? { waits_for: waitsFor } : {}), ...(skipped.length ? { skipped } : {}) });
  appendLog(runDir, logLine(runDir, task, 'parked', 0));
  // In a lenient run the tasks after a parked one are still attempted: only this one is set aside.
  for (const id of isLenient(run) ? [] : dependents(file.tasks, taskId)) {
    const doneFile = join(runDir, 'tasks', id, 'done.json');
    if (existsSync(doneFile)) continue;
    writeJsonAtomic(doneFile, { state: 'parked', reason: `depends on ${taskId}`, head: since });
    appendLog(runDir, logLine(runDir, file.tasks.find((t) => t.id === id), 'parked', 0));
    parked.push(id);
  }
  return { parked, skipped };
}

// ---- Bringing a parked task back ----

const DEPENDS = 'depends on ';

// The highest attempt number a task has a packet for; 0 when it was never attempted.
const highestAttempt = (dir) => numbered(dir, /^packet-(\d+)\.md$/).at(-1)?.n ?? 0;

// The task's `revived-<n>.json` stamped with `at`, if one was written.
const revivedAt = (dir, at) => numbered(dir, /^revived-(\d+)\.json$/).map(({ f }) => readJson(join(dir, f))).find((r) => r?.at === at) ?? null;

// Writes the task's next `revived-<n>.json`.
function writeRevived(dir, record) {
  const n = (numbered(dir, /^revived-(\d+)\.json$/).at(-1)?.n ?? 0) + 1;
  writeJsonAtomic(join(dir, `revived-${n}.json`), record);
  return n;
}

const withoutMarker = (runDir) => {
  const { pending_unpark: _gone, ...rest } = loadRun(runDir);
  saveRun(runDir, rest);
};

// A task that was parked (not just left behind) and is set pending again, with the patch of its
// earlier work put back when it still applies. The task is retried once; see `taskAction`.
//
// `pending_unpark` in run.json marks the work in progress, as `pending_commit` does for a
// commit. It is written before the worktree is touched and cleared last. A repeat finds it,
// skips the clean-tree refusal, does not apply the patch twice and does not write a second
// record, and finishes what was left. `stopAfter` names a step to stop at, for tests.
export function unparkTask(runDir, taskId, { stopAfter = null } = {}) {
  checkTaskId(taskId);
  const file = loadTasks(runDir);
  const task = findTask(runDir, taskId);
  const dir = join(runDir, 'tasks', taskId);
  let run = loadRun(runDir);
  const marker = run.pending_unpark ?? null;
  if (marker && marker.task !== taskId) throw new Error(`${marker.task} is half way through being brought back; run \`factory commit ${marker.task} --unpark\` to finish it first`);
  const done = readJson(join(dir, 'done.json'));
  const stop = (step) => { if (stopAfter === step) throw new Error(`stopped after ${step}`); };
  if (done?.state !== 'parked') {
    // A repeat after the crash that came last: everything is done but the marker.
    if (marker) {
      const brought = file.tasks.filter((t) => revivedAt(join(runDir, 'tasks', t.id), marker.at)).map((t) => t.id);
      withoutMarker(runDir);
      return { revived: [taskId, ...brought.filter((id) => id !== taskId)], applied: revivedAt(dir, marker.at)?.applied ?? false };
    }
    throw new Error(`${taskId} is not parked; nothing to bring back`);
  }
  if (!run.worktree) throw new Error('run has no worktree; run `factory start` first');
  if (run.pending_commit) throw new Error(`task ${run.pending_commit.task} has an unfinished commit; resolve it first`);
  const ctx = auditCtx(run);
  const since = approvedHead(run);
  if (!marker && (auditHead(ctx) !== since || changedFiles(ctx, since).length)) {
    throw new Error(`the worktree is not clean at the approved head ${since}; ${taskId} was not brought back`);
  }
  const reason = typeof done.reason === 'string' ? done.reason : 'parked';
  if (reason.startsWith(DEPENDS)) {
    const other = reason.slice(DEPENDS.length).trim();
    const otherDone = /^T-\d+$/.test(other) ? readJson(join(runDir, 'tasks', other, 'done.json')) : { state: 'parked' };
    if (otherDone?.state === 'parked') throw new Error(`${taskId} was parked only because it ${reason}, and that task is still parked; bring ${/^T-\d+$/.test(other) ? other : 'the task it waits for'} back first`);
  }
  const at = marker?.at ?? new Date().toISOString();
  if (!marker) saveRun(runDir, { ...run, pending_unpark: { task: taskId, at } });
  stop('marker');
  // Tasks parked with this one: exactly `depends on <id>`, and those parked behind them; on a
  // repeat, also those a first try already brought back.
  const brought = [taskId];
  for (let i = 0; i < brought.length; i++) {
    for (const t of file.tasks) {
      if (brought.includes(t.id)) continue;
      const d = readJson(join(runDir, 'tasks', t.id, 'done.json'));
      const gone = !d && revivedAt(join(runDir, 'tasks', t.id), at)?.via === taskId;
      if ((d?.state === 'parked' && d.reason === `${DEPENDS}${brought[i]}`) || gone) brought.push(t.id);
    }
  }
  const patchPath = join(dir, 'parked.patch');
  const patch = existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : '';
  const made = revivedAt(dir, at);
  let applied;
  if (made) applied = made.applied;
  else if (!patch.trim()) applied = false;
  // A tree that is not clean on a repeat already holds the patch; a clean one gets it now.
  else if (marker && changedFiles(ctx, since).length) applied = true;
  else applied = applyPatch(run, patch);
  stop('patch');
  for (const id of brought.slice(1)) {
    const own = join(runDir, 'tasks', id);
    if (revivedAt(own, at)) continue;
    const previous = readJson(join(own, 'done.json'));
    writeRevived(own, { at, head: since, attempt: highestAttempt(own), applied: false, reason: previous.reason, via: taskId, previous });
  }
  stop('dependents');
  if (!made) {
    const waited = done.waits_for ? { for: 'fix', awaited: done.waits_for } : {};
    writeRevived(dir, { at, head: since, attempt: highestAttempt(dir), applied, reason, ...waited });
  }
  stop('record');
  // This task's file goes last, so a repeat after a crash still finds it parked.
  for (const id of [...brought.slice(1), taskId]) {
    rmSync(join(runDir, 'tasks', id, 'done.json'), { force: true });
    appendLog(runDir, logLine(runDir, file.tasks.find((t) => t.id === id) ?? task, 'revived', 0));
    if (id !== taskId) stop('dependent-done');
  }
  stop('done');
  withoutMarker(runDir);
  return { revived: brought, applied };
}
