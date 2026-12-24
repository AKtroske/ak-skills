import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readJson, shellQuote, writeTextAtomic } from './fsx.mjs';
import { loadRun, saveRun, approvedHead, isLenient } from './runs.mjs';
import { loadRunProfile, PR_PLACEHOLDERS } from './profile.mjs';
import { verifyLock } from './lock.mjs';
import { loadTasks } from './tasks.mjs';
import { loadScenarios } from './spec.mjs';
import { auditCtx, onBranchAt } from './git.mjs';
import { execShell, questionText, OWNED_TESTS_WORDS } from './check.mjs';
import { renderPage } from './render.mjs';
import { usageTotals, usageSentences } from './usage.mjs';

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

// ---- Notes, score and the hand-back ----

// The kinds of note a lenient run returns, in the order they are shown, with their headings.
export const NOTE_KINDS = [
  ['decision', 'Rulings made without you'],
  ['landed', 'Tasks kept as they were, with failing checks'],
  ['findings', 'Review findings kept as notes'],
  ['outside', 'Files changed outside the plan'],
  ['early', 'Tests that passed before the build'],
  ['dropped', 'Reconciliation dropped'],
];
const NOTE_PLURAL = { decision: ['ruling', 'rulings'], landed: ['landed task', 'landed tasks'], findings: ['review finding kept', 'review findings kept'], outside: ['file outside the plan', 'files outside the plan'], early: ['test that passed early', 'tests that passed early'], dropped: ['dropped reconcile task', 'dropped reconcile tasks'] };

// One line per decision in decisions.md: its id, what it was about and its first line.
function decisionNotes(runDir) {
  return decisionsOf(runDir).map((d) => {
    const lines = d.split('\n');
    const head = /^## (D-\d+) (.*)$/.exec(lines[0]);
    const body = lines.slice(1).find((l) => l.trim()) ?? '';
    return { kind: 'decision', id: head?.[1] ?? 'D', text: `${head ? `${head[1]} ${head[2]}` : 'decision'}: ${oneLine(body, 200)}` };
  });
}

// What the tasks leave as notes in a lenient run: work kept as it was, review findings kept,
// files changed outside the plan and red-first tests that passed before their build.
function taskNotes(runDir, tasks) {
  const out = [];
  for (const t of tasks) {
    const dir = join(runDir, 'tasks', t.id);
    const done = readJson(join(dir, 'done.json'));
    if (done?.state !== 'approved') continue;
    const name = `${t.id} ${oneLine(t.title, 60)}`;
    if (done.landed) {
      const failing = Array.isArray(done.landed.failing) && done.landed.failing.length ? `; failing: ${done.landed.failing.join(', ')}` : '';
      out.push({ kind: 'landed', id: t.id, text: `${name}: ${oneLine(done.landed.reason, 200)}${failing}` });
    }
    for (const f of Array.isArray(done.findings) ? done.findings : []) {
      out.push({ kind: 'findings', id: t.id, text: `${name}: ${oneLine(f?.change, 200)}${f?.cites ? ` (${oneLine(f.cites, 40)})` : ''}` });
    }
    if (Array.isArray(done.outside) && done.outside.length) out.push({ kind: 'outside', id: t.id, text: `${name}: ${done.outside.map((p) => oneLine(p, 100)).join(', ')}` });
    const latest = numbered(dir, /^checks-(\d+)\.json$/).at(-1);
    const checks = latest ? readJson(join(dir, latest.f)) : null;
    for (const r of checks?.results ?? []) {
      if (r?.reason === 'passes-before-build') out.push({ kind: 'early', id: r.id, text: `${r.id} passed before its build existed (task ${name})` });
    }
  }
  return out;
}

// The share of scenarios whose evidence counts, against the profile's pass mark.
function scoreOf(evidence, passMark) {
  const total = evidence.length;
  const passed = evidence.filter((e) => e.counted).length;
  const met = total === 0 || passed >= passMark * total - 1e-9;
  return { passed, total, pass_mark: passMark, met };
}

export function scoreSentence(score) {
  if (!score.total) return 'The spec has no scenarios to score.';
  const pct = Math.round((score.passed / score.total) * 100);
  const mark = Math.round(score.pass_mark * 100);
  const base = `${score.passed} of ${score.total} scenarios pass (${pct}%)`;
  if (!score.met) return `${base}, below the ${mark}% pass mark: this needs a person before review.`;
  return `${base}, ${pct === mark ? 'at' : 'above'} the ${mark}% pass mark.`;
}

export function notesCounts(notes) {
  return NOTE_KINDS.map(([kind]) => ({ kind, count: notes.filter((n) => n.kind === kind).length })).filter((c) => c.count);
}

export const NOTE_PLURAL_FOR = ({ kind, count }) => `${count} ${NOTE_PLURAL[kind][count === 1 ? 0 : 1]}`;
const countWords = NOTE_PLURAL_FOR;

function notesSection(notes) {
  const out = ['## Notes from the run', ''];
  for (const [kind, heading] of NOTE_KINDS) {
    const mine = notes.filter((n) => n.kind === kind);
    if (!mine.length) continue;
    out.push(`### ${heading}`, '', ...mine.map((n) => `- ${oneLine(n.text, 300)}`), '');
  }
  return out;
}

const MAX_SUMMARY_ITEMS = 12;

// Short words for why an outstanding item is outstanding.
function causeOf(o, title) {
  let text = oneLine(String(o.text ?? '').split('\n')[0], 110);
  if (title && text.startsWith(`${title}: `)) text = text.slice(title.length + 2);
  const byKind = { halt: 'the run was stopped', lock: 'locked files changed', branch: 'the branch moved', task: 'not finished', final: 'the final checks have not run' };
  return text || byKind[o.kind] || o.kind;
}

// What a person is told when a run ends or halts, and the one question to ask, in plain
// sentences. One function, so `next` and `status` cannot drift apart. A strict run has none.
export function buildSummary(runDir) {
  const run = loadRun(runDir);
  if (!isLenient(run)) return null;
  const g = computeGate(runDir);
  const ended = run.end_state ?? null;
  const halted = run.halt ?? null;
  const finished = ended || halted;
  const state = ended ?? g.state;
  const lines = [];
  const why = halted ? ` (${oneLine(halted.detail == null ? halted.reason : `${halted.reason}: ${halted.detail}`, 120)})` : '';
  if (!finished) lines.push('The run is still going.');
  else if (state === 'verified') lines.push('The run finished and is verified: every scenario passes and nothing is outstanding.');
  else if (state === 'blocked') lines.push(`The run is blocked: no work could be approved, or the environment is broken${why}.`);
  else lines.push(`The run finished and needs a person${halted ? `: it was stopped early${why}` : ''}. It built what it could, and some items are left.`);
  const rounds = numbered(join(runDir, 'final'), /^round-(\d+)\.json$/).length;
  if (rounds || finished) lines.push(scoreSentence(g.score));
  const counts = notesCounts(g.notes);
  lines.push(counts.length ? `Notes from the run: ${counts.map(countWords).join(', ')}.` : 'There are no notes from the run.');
  if (finished) {
    const titles = new Map([...loadTasks(runDir).tasks.map((t) => [t.id, t.title]), ...g.evidence.map((e) => [e.scenario, e.title])]);
    const items = g.outstanding.map((o) => {
      const title = titles.get(o.id) ?? '';
      return `${o.id ? `${o.id} ` : ''}${title ? `"${oneLine(title, 70)}" ` : ''}${o.id || title ? '- ' : ''}${causeOf(o, title)}`.trim();
    });
    lines.push(...items.slice(0, MAX_SUMMARY_ITEMS));
    if (items.length > MAX_SUMMARY_ITEMS) lines.push(`and ${items.length - MAX_SUMMARY_ITEMS} more`);
  }
  let ask = null;
  if (finished && state !== 'verified') {
    if (state === 'blocked' || halted) {
      ask = `Shall I resume the run once the cause is fixed? I recommend yes: fix the cause first${halted ? ` (${oneLine(halted.reason, 60)})` : ''}, and the run carries on where it stopped.`;
    } else {
      const n = g.outstanding.length;
      ask = `Shall I fix the ${n === 1 ? 'outstanding item' : `${n} outstanding items`} in a new run before you review the draft pull request? I recommend ${g.score.met ? 'no: the score is above the pass mark and the draft lists what is left' : 'yes: the score is below the pass mark'}.`;
    }
  }
  return { summary: lines, ask };
}

// What the audits of a task's attempts found that a person has to hear of, even when setting the
// task aside is harmless. A file outside `touches` alone is not one: setting it aside undid that.
function seriousAudits(runDir, id) {
  const dir = join(runDir, 'tasks', id);
  return numbered(dir, /^checks-(\d+)\.json$/).flatMap(({ f }) => {
    const audit = readJson(join(dir, f))?.audit;
    if (!audit || audit.ok === true) return [];
    const found = [['protected paths', audit.protected], ['hidden index flags', audit.hidden], ['tampering', audit.tampered], [OWNED_TESTS_WORDS, audit.owned_tests]]
      .filter(([, list]) => list?.length).map(([what, list]) => `${what}: ${list.map((p) => oneLine(p, 200)).join(', ')}`);
    if (audit.head_moved) found.push('the branch moved');
    if (audit.lock_ok === false) found.push('locked files changed');
    return found.length ? [`\nthe audit failed on ${f}: ${found.join('; ')}`] : [];
  });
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
  const dropped = [];
  for (const t of tasks) {
    const done = state(t);
    const serious = done?.state === 'parked' && t.role === 'reconcile' ? seriousAudits(runDir, t.id) : [];
    if (done?.state === 'approved') {
      approved++;
      const latest = numbered(join(runDir, 'tasks', t.id), /^checks-(\d+)\.json$/).at(-1);
      const checks = latest ? readJson(join(runDir, 'tasks', t.id, latest.f)) : null;
      if (checks?.audit && checks.audit.ok !== true) add('audit', t.id, `the audit failed on ${latest.f}${checks.audit.owned_tests?.length ? `: ${OWNED_TESTS_WORDS}: ${checks.audit.owned_tests.join(', ')}` : ''}`);
    } else if (done?.state === 'parked' && t.role === 'reconcile' && !done.skipped?.length && !serious.length) {
      // It only tidies work that stands without it, so setting it aside cleanly leaves nothing to do.
      dropped.push({ kind: 'dropped', id: t.id, text: `${t.id} ${oneLine(t.title, 60)}: ${oneLine(done.reason ?? 'parked', 200)}` });
    } else if (done?.state === 'parked') {
      parked++;
      const skipped = Array.isArray(done.skipped) && done.skipped.length ? `\nFiles that could not be deleted:\n${done.skipped.map((p) => `- ${oneLine(p, 200)}`).join('\n')}` : '';
      // A task that waited for a fix which was itself set aside says so.
      const waited = done.waits_for ? state({ id: done.waits_for }) : null;
      const why = waited?.state === 'parked' ? `\nIt waited for ${done.waits_for}, which was itself set aside: ${oneLine(waited.reason ?? 'parked', 200)}` : '';
      add('parked', t.id, `${done.reason ?? 'parked'}${why}${serious.join('')}${skipped}`);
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
  const lenient = isLenient(run);
  // A task kept with failing checks that no scenario's evidence will judge stays outstanding.
  if (lenient) {
    for (const t of tasks) {
      const landed = state(t)?.landed;
      const loose = (Array.isArray(landed?.failing) ? landed.failing : []).filter((id) => !scenarios.some((s) => s.id === id));
      if (loose.length) add('landed', t.id, `kept as it was with failing checks: ${loose.join(', ')}`);
    }
  }
  const notes = [...(lenient ? [...decisionNotes(runDir), ...taskNotes(runDir, tasks)] : []), ...dropped];
  const score = scoreOf(evidence, loadRunProfile(runDir, run).verify.pass_mark);
  let result;
  // A plan halt with approved work is handed to a person; with none there is nothing to hand over.
  // In a lenient run a ruling made during the build does not stop `verified`; it is a note.
  if (hr === 'blocked' || approved === 0) result = 'blocked';
  else if (outstanding.length === 0 && (lenient || decisions.length === 0) && parked === 0 && !run.halt) result = 'verified';
  else result = 'needs-human';
  return { state: result, usage: usageTotals(runDir), evidence, decisions, corrections, outstanding, notes, score, flaky: [...evidence.filter((e) => e.result === 'flaky').map((e) => ({ id: e.scenario, title: e.title })), ...flakyStanding.map((id) => ({ id, title: 'standing check' }))] };
}

// ---- Files ----

function outstandingList(g) {
  return g.outstanding.map((o) => `- **${o.kind}** \`${oneLine(o.id, 80).replaceAll('`', "'")}\`\n${quoted(o.text).split('\n').map((l) => `  ${l}`).join('\n')}`).join('\n');
}

function outstandingMd(g, lenient) {
  const body = g.outstanding.length ? outstandingList(g) : 'Nothing is outstanding.';
  const score = lenient ? `${scoreSentence(g.score)}\n\n` : '';
  return `# Outstanding\n\nEnd state: **${g.state}**\n\n${score}${body}\n`;
}

function prBody(g, lenient) {
  const out = [];
  if (lenient) out.push(scoreSentence(g.score), '');
  // In a lenient run the rulings are notes, one line each, with the other notes.
  if (g.decisions.length && !lenient) out.push('## Decisions made without you', '', ...g.decisions.flatMap((d) => [quoted(d), '']));
  if (g.outstanding.length) out.push('## Outstanding', '', outstandingList(g), '');
  if (g.notes.length) out.push(...notesSection(g.notes));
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
  if (g.usage) out.push('## Tokens', '', ...usageSentences(g.usage).map((l) => `- ${l}`), '', 'An agent return that reported no usage is not counted, and nothing is estimated.', '');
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
  const hand = buildSummary(runDir) ?? {};
  if (run.end_state === 'blocked') return { action: 'done', state: 'blocked', ...hand };
  const draft = run.end_state === 'needs-human';
  const body = join(runDir, 'pr-body.md');
  // One pass, so a value that contains `{body}` is never substituted again. Each placeholder is
  // a whole shell word (the profile checks that), so a single-quoted value is one safe word.
  const pr = loadRunProfile(runDir, run).pull_request;
  const base = pr.base ?? run.pr_base ?? '';
  const values = { branch: shellQuote(run.branch ?? ''), base: shellQuote(base), title: shellQuote(prTitle(runDir, run)), body: shellQuote(body), draft_flag: draft ? '--draft' : '' };
  const filled = pr.command.replace(PR_PLACEHOLDERS, (_, k) => values[k]).trim();
  // The command runs in the run's worktree, whatever folder the caller is in.
  const command = run.worktree ? `cd ${shellQuote(run.worktree)} && ${filled}` : filled;
  return { action: 'open_pr', draft, body, command, base: base || null, skill: pr.skill ?? null, run_dir: resolve(runDir), worktree: run.worktree ?? null, ...hand };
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
  const lenient = isLenient(run);
  writeTextAtomic(join(runDir, 'outstanding.md'), outstandingMd(g, lenient));
  if (g.state !== 'blocked') writeTextAtomic(join(runDir, 'pr-body.md'), prBody(g, lenient));
  stopEnvironments(run, loadRunProfile(runDir, run));
  saveRun(runDir, { ...loadRun(runDir), end_state: g.state, stage: 'done' });
  try { renderPage(runDir); } catch (e) {
    process.stderr.write(`render: ${e.message}\n`);
    report.render_error = e.message;
  }
  return finishedAction(runDir);
}
