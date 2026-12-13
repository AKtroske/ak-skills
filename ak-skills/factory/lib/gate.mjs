import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, shellQuote, writeTextAtomic } from './fsx.mjs';
import { loadRun, saveRun, approvedHead } from './runs.mjs';
import { loadRunProfile, PR_PLACEHOLDERS } from './profile.mjs';
import { verifyLock } from './lock.mjs';
import { loadTasks } from './tasks.mjs';
import { loadScenarios } from './spec.mjs';
import { auditCtx, onBranchAt } from './git.mjs';
import { execShell, questionText } from './check.mjs';
import { renderPage } from './render.mjs';

const STOP_TIMEOUT_S = 120;
const COUNTED = new Set(['pass', 'flaky']);

const numbered = (dir, re) => (existsSync(dir) ? readdirSync(dir) : [])
  .map((f) => ({ f, n: Number(re.exec(f)?.[1]) })).filter((x) => Number.isInteger(x.n)).sort((a, b) => a.n - b.n);

// ---- Text safety ----
// Decision text, park reasons and halt reasons come from agents and are read by a person on a
// pull request. They go inside a blockquote or a one-line cell, so they cannot add headings.

// CR, U+2028 and U+2029 end a line in Markdown as well as LF.
const normalizeNewlines = (s) => String(s ?? '').replace(/\r\n?|\u2028|\u2029/g, '\n');
const oneLine = (s, max = 160) => normalizeNewlines(s).replace(/\s+/g, ' ').trim().slice(0, max);
const cell = (s) => oneLine(s).replaceAll('|', '\\|');
const quoted = (text) => normalizeNewlines(text).trim().split('\n').map((l) => (l.trim() ? `> ${l}` : '>')).join('\n');

// ---- Reading the run ----

function lockState(runDir) {
  try { return verifyLock(runDir); } catch { return { ok: false, changed: ['lock.json'] }; }
}

function branchOk(run) {
  if (!run.worktree || !run.branch) return false;
  try { return onBranchAt(auditCtx(run), run.branch, approvedHead(run)); } catch { return false; }
}

function decisionsOf(runDir) {
  const path = join(runDir, 'decisions.md');
  if (!existsSync(path)) return [];
  const text = readFileSync(path, 'utf8');
  if (!text.trim()) return [];
  const parts = text.split(/^(?=## D-)/m).map((p) => p.trim()).filter(Boolean);
  return parts;
}

// The path corrections the planner made to a task during the run: what its `touches` gained
// and lost each time. A person reading the pull request sees that the plan changed mid-run.
function correctionsOf(runDir, id) {
  const dir = join(runDir, 'tasks', id);
  const list = (v) => (Array.isArray(v) ? v.filter((p) => typeof p === 'string') : []);
  return numbered(dir, /^amend-(\d+)\.json$/).map(({ f }) => readJson(join(dir, f))).filter((a) => a?.changed === true).map((a) => {
    const before = list(a.before?.touches);
    const now = list(a.now?.touches);
    return { task: id, added: now.filter((p) => !before.includes(p)), removed: before.filter((p) => !now.includes(p)) };
  });
}

// Why a scenario's evidence is not counted, in words; null when it is.
function whyNot(e, headSha) {
  if (!e) return 'no evidence was recorded';
  if (!COUNTED.has(e.result)) return `result is ${e.result}`;
  if (e.final !== true) return 'evidence is not from a final round';
  if (e.dirty !== false) return 'evidence was made on a tree with uncommitted changes';
  if (e.commit !== headSha) return 'evidence was made on a commit other than the approved head';
  return null;
}

function lastRound(runDir) {
  const last = numbered(join(runDir, 'final'), /^round-(\d+)\.json$/).at(-1);
  return last ? readJson(join(runDir, 'final', last.f)) : null;
}

// The one review of the whole change that `review.tasks: "final"` asks for. It counts only for
// the approved head it was made at: a later commit makes it stale.
export const FINAL_REVIEW = 'review.json';

export function finalReviewAt(runDir, head) {
  const review = readJson(join(runDir, 'final', FINAL_REVIEW));
  return review && review.commit === head ? review : null;
}

// What the whole-change review leaves outstanding, as `{id, text}` items. An approval leaves none.
function finalReviewItems(runDir, head) {
  const review = finalReviewAt(runDir, head);
  if (review?.verdict === 'approve') return [];
  if (review?.verdict === 'request-changes') {
    const found = (Array.isArray(review.findings) ? review.findings : []).map((f) => ({ id: f?.cites ?? '', text: f?.change ?? '' }));
    return found.length ? found : [{ id: 'review', text: 'the reviewer asked for changes and named none' }];
  }
  if (review?.verdict === 'open-question') return [{ id: 'review', text: review.question || 'the reviewer asked a question and gave none' }];
  return [{ id: 'review', text: 'the whole-change review has not run at the head commit' }];
}

export function computeGate(runDir) {
  const run = loadRun(runDir);
  const lock = lockState(runDir);
  const onBranch = branchOk(run);
  const headSha = approvedHead(run);
  const tasks = loadTasks(runDir).tasks;
  const outstanding = [];
  const add = (kind, id, text) => outstanding.push({ kind, id: id ?? '', text });

  if (run.halt) add('halt', run.halt.reason, run.halt.detail == null ? run.halt.reason : `${run.halt.reason}: ${run.halt.detail}`);
  if (!lock.ok) add('lock', 'lock', `locked files changed: ${lock.changed.join(', ')}`);
  if (!onBranch) add('branch', run.branch ?? '', 'the branch moved: HEAD is not on the run branch at the approved head, so no evidence can be counted');

  // Tasks
  const state = (t) => readJson(join(runDir, 'tasks', t.id, 'done.json'));
  let approved = 0;
  let parked = 0;
  for (const t of tasks) {
    const done = state(t);
    if (done?.state === 'approved') {
      approved++;
      const latest = numbered(join(runDir, 'tasks', t.id), /^checks-(\d+)\.json$/).at(-1);
      const checks = latest ? readJson(join(runDir, 'tasks', t.id, latest.f)) : null;
      if (checks?.audit && checks.audit.ok !== true) add('audit', t.id, `the audit failed on ${latest.f}`);
    } else if (done?.state === 'parked') {
      parked++;
      const skipped = Array.isArray(done.skipped) && done.skipped.length ? `\nFiles that could not be deleted:\n${done.skipped.map((p) => `- ${oneLine(p, 200)}`).join('\n')}` : '';
      // A task that waited for a fix which was itself set aside says so.
      const waited = done.waits_for ? state({ id: done.waits_for }) : null;
      const why = waited?.state === 'parked' ? `\nIt waited for ${done.waits_for}, which was itself set aside: ${oneLine(waited.reason ?? 'parked', 200)}` : '';
      add('parked', t.id, `${done.reason ?? 'parked'}${why}${skipped}`);
    } else {
      add('task', t.id, 'not finished');
    }
  }

  // Evidence
  const scenarios = (Array.isArray(loadScenarios(runDir)) ? loadScenarios(runDir) : []).filter((s) => s && s.id);
  const evidence = scenarios.map((s) => {
    const e = readJson(join(runDir, 'evidence', `${s.id}.json`));
    const reason = onBranch ? whyNot(e, headSha) : 'the branch moved';
    const counted = reason === null;
    if (e?.result === 'question') add('question', s.id, [s.title ?? '', questionText(e.log)].filter(Boolean).join('\n\n'));
    else if (!counted) add('scenario', s.id, `${s.title ?? ''}: ${reason}`.replace(/^: /, ''));
    return { scenario: s.id, title: s.title ?? '', result: e?.result ?? 'missing', commit: e?.commit ?? null, counted };
  });

  // The final round and what triage parked
  const round = lastRound(runDir);
  const standingRan = round && round.commit === headSha && Array.isArray(round.standing);
  if (!standingRan) add('final', 'round', 'the standing checks have not run at the head commit');
  const standing = standingRan ? round.standing : [];
  const flakyStanding = [];
  for (const r of standing) {
    if (r?.result === 'flaky') flakyStanding.push(r.id);
    if (r?.result === 'question') add('question', r.id, `standing check ${r.id}\n\n${questionText(r.log)}`.trim());
    else if (!COUNTED.has(r?.result)) add('standing', r?.id, `standing check ${r?.result} in the last round`);
  }
  const triage = readJson(join(runDir, 'final', 'outstanding.json')) ?? [];
  if (!Array.isArray(triage)) add('triage', 'outstanding.json', 'final/outstanding.json is not a list');
  for (const item of Array.isArray(triage) ? triage : []) add('triage', item.scenario, [item.text, item.where?.length ? `Where: ${item.where.join(', ')}` : ''].filter(Boolean).join('\n'));

  // Without a review of each task, the one review of the whole change stands in for them.
  if (loadRunProfile(runDir, run).review.tasks === 'final') {
    for (const item of finalReviewItems(runDir, headSha)) add('review', item.id, item.text);
  }

  const decisions = decisionsOf(runDir);
  const corrections = tasks.flatMap((t) => correctionsOf(runDir, t.id));
  const hr = run.halt?.reason;
  let result;
  // A plan halt with approved work is handed to a person; with none there is nothing to hand over.
  if (hr === 'blocked' || approved === 0) result = 'blocked';
  else if (outstanding.length === 0 && decisions.length === 0 && parked === 0 && !run.halt) result = 'verified';
  else result = 'needs-human';
  return { state: result, evidence, decisions, corrections, outstanding, flaky: [...evidence.filter((e) => e.result === 'flaky').map((e) => ({ id: e.scenario, title: e.title })), ...flakyStanding.map((id) => ({ id, title: 'standing check' }))] };
}

// ---- Files ----

function outstandingList(g) {
  return g.outstanding.map((o) => `- **${o.kind}** \`${oneLine(o.id, 80).replaceAll('`', "'")}\`\n${quoted(o.text).split('\n').map((l) => `  ${l}`).join('\n')}`).join('\n');
}

function outstandingMd(g) {
  const body = g.outstanding.length ? outstandingList(g) : 'Nothing is outstanding.';
  return `# Outstanding\n\nEnd state: **${g.state}**\n\n${body}\n`;
}

function prBody(g) {
  const out = [];
  if (g.decisions.length) out.push('## Decisions made without you', '', ...g.decisions.flatMap((d) => [quoted(d), '']));
  if (g.outstanding.length) out.push('## Outstanding', '', outstandingList(g), '');
  if (g.corrections.length) {
    const code = (p) => `\`${oneLine(p, 200).replaceAll('`', "'")}\``;
    const line = (c) => [
      c.added.length ? `was also allowed to change ${c.added.map(code).join(', ')}` : '',
      c.removed.length ? `was no longer allowed to change ${c.removed.map(code).join(', ')}` : '',
    ].filter(Boolean).join('; ') || 'had its order among the tasks changed';
    out.push('## Paths corrected during the run', '', ...g.corrections.map((c) => `- ${code(c.task)} ${line(c)}`), '');
  }
  out.push('## Evidence', '', '| Scenario | Title | Result | Commit |', '| --- | --- | --- | --- |');
  for (const e of g.evidence) out.push(`| ${cell(e.scenario)} | ${cell(e.title)} | ${cell(e.result)}${e.counted ? '' : ' (not counted)'} | ${e.commit ? cell(e.commit.slice(0, 10)) : '-'} |`);
  out.push('');
  if (g.flaky.length) out.push('## Flaky checks', '', ...g.flaky.map((f) => `- \`${oneLine(f.id, 60).replaceAll('`', "'")}\` ${cell(f.title)}`), '');
  return out.join('\n');
}

// ---- The action ----

function prTitle(runDir, run) {
  const path = join(runDir, 'request.md');
  const first = existsSync(path) ? readFileSync(path, 'utf8').split('\n').find((l) => l.trim()) : '';
  return oneLine(first, 120) || `factory run ${run.run_id}`;
}

// The action for a run that has an end state. It is a function of run.json, so calling it again
// gives the same answer.
export function finishedAction(runDir) {
  const run = loadRun(runDir);
  if (run.end_state === 'blocked') return { action: 'done', state: 'blocked' };
  const draft = run.end_state === 'needs-human';
  const body = join(runDir, 'pr-body.md');
  // One pass, so a value that contains `{body}` is never substituted again. Each placeholder is
  // a whole shell word (the profile checks that), so a single-quoted value is one safe word.
  const pr = loadRunProfile(runDir, run).pull_request;
  const values = { branch: shellQuote(run.branch ?? ''), base: shellQuote(pr.base ?? run.pr_base ?? ''), title: shellQuote(prTitle(runDir, run)), body: shellQuote(body), draft_flag: draft ? '--draft' : '' };
  const filled = pr.command.replace(PR_PLACEHOLDERS, (_, k) => values[k]).trim();
  // The command runs in the run's worktree, whatever folder the caller is in.
  const command = run.worktree ? `cd ${shellQuote(run.worktree)} && ${filled}` : filled;
  return { action: 'open_pr', draft, body, command };
}

function stopEnvironments(run, profile) {
  for (const env of Object.values(profile.environments ?? {})) {
    if (!env?.stop || typeof env.stop !== 'string' || !env.stop.trim()) continue;
    try { execShell(env.stop, { cwd: run.worktree && existsSync(run.worktree) ? run.worktree : run.repo_root, timeoutS: STOP_TIMEOUT_S, killGroupAfter: false }); } catch { /* a failing stop never changes the outcome */ }
  }
}

// Decides the end state, writes outstanding.md and pr-body.md, stops the environments, records
// the end state and renders the run page again, so it shows the decisions made during the run.
// A page that cannot be rendered never fails the gate: its error is set on `report.render_error`.
// It never pushes and never opens a pull request. A second call on a finished run changes
// nothing and returns the same action.
export function writeGate(runDir, report = {}) {
  const run = loadRun(runDir);
  if (run.end_state) return finishedAction(runDir);
  const g = computeGate(runDir);
  writeTextAtomic(join(runDir, 'outstanding.md'), outstandingMd(g));
  if (g.state !== 'blocked') writeTextAtomic(join(runDir, 'pr-body.md'), prBody(g));
  stopEnvironments(run, loadRunProfile(runDir, run));
  saveRun(runDir, { ...loadRun(runDir), end_state: g.state, stage: 'done' });
  try { renderPage(runDir); } catch (e) {
    process.stderr.write(`render: ${e.message}\n`);
    report.render_error = e.message;
  }
  return finishedAction(runDir);
}
