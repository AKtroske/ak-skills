import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsx.mjs';
import { loadRun, approvedHead, isLenient } from './runs.mjs';
import { FINAL_REVIEW } from './gate.mjs';
import { checkTaskId, loadTasks, normalizeTouch, pathsOverlap } from './tasks.mjs';
import { addGaps, GAP_IMPACTS } from './spec.mjs';
import { answersPathOf, openJudgment } from './check.mjs';
import { loadRunProfile } from './profile.mjs';

// ---- Pulling JSON out of an agent's reply ----

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function parseObject(text, what) {
  let value;
  try { value = JSON.parse(text); } catch (e) { throw new Error(`${what} is not valid JSON: ${e.message}`); }
  if (!isObject(value)) throw new Error(`${what} is JSON but not an object`);
  return value;
}

// The text itself if it parses; else the single fenced `json` block; else the single
// outermost `{...}`. Throws when there is none, or more than one candidate.
export function extractJson(text) {
  try {
    const whole = JSON.parse(text);
    if (isObject(whole)) return whole;
  } catch { /* fall through to the other shapes */ }
  const blocks = [...text.matchAll(/```json[^\S\n]*\n([\s\S]*?)\n[^\S\n]*```/g)].map((m) => m[1]);
  if (blocks.length > 1) throw new Error('found more than one fenced json block; return exactly one JSON object');
  if (blocks.length === 1) return parseObject(blocks[0], 'the fenced json block');
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first === -1 || last < first) throw new Error('no JSON object found in the result');
  return parseObject(text.slice(first, last + 1), 'the outermost {...}');
}

// ---- Validation ----

const REVIEW_VERDICTS = ['approve', 'request-changes', 'open-question'];
const CAUSES = ['code', 'check', 'environment', 'spec-gap'];
// A stuck task has one cause triage does not: the plan gave it the wrong paths.
const DECISION_CAUSES = [...CAUSES, 'plan'];
const DECISION_ACTIONS = ['decide', 'replan', 'fix-first', 'land', 'park', 'halt'];
const TRIAGE_ACTIONS = ['repair', 'decide', 'park', 'halt'];
const PLANNER_STATUS = ['done', 'needs-input'];
const PLANNER_MODES = ['design', 'tasks', 'repair'];

const oneOf = (what, v, list) => {
  if (!list.includes(v)) throw new Error(`${what} must be one of ${list.join(', ')}; got ${JSON.stringify(v)}`);
};
const isText = (v) => typeof v === 'string' && v.trim() !== '';
const needText = (what, v) => { if (!isText(v)) throw new Error(`${what} must be a non-empty string`); };
const needStrings = (what, v) => {
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new Error(`${what} must be an array of strings`);
};
const needArray = (what, v) => { if (!Array.isArray(v)) throw new Error(`${what} must be an array`); };
const needPositive = (flag, v) => {
  if (!Number.isInteger(v) || v < 1) throw new Error(`${flag} must be a positive integer`);
};

function validateReview(r) {
  oneOf('verdict', r.verdict, REVIEW_VERDICTS);
  needArray('findings', r.findings);
  r.findings.forEach((f, i) => {
    if (!isObject(f)) throw new Error(`findings[${i}] must be an object`);
    needText(`findings[${i}].cites`, f.cites);
    needText(`findings[${i}].change`, f.change);
    if (f.repeats !== undefined && typeof f.repeats !== 'boolean') throw new Error(`findings[${i}].repeats must be true or false`);
  });
  if (r.question !== undefined && r.question !== null && typeof r.question !== 'string') throw new Error('question must be a string or null');
}

function validateDecision(r, task, lenient) {
  oneOf('cause', r.cause, DECISION_CAUSES);
  oneOf('action', r.action, DECISION_ACTIONS);
  // `land` keeps work whose checks fail so later tasks can build on it; only a lenient run does.
  if (r.action === 'land') {
    if (!lenient) throw new Error('action land is only for lenient runs; this run is strict, so choose park, fix-first, replan, decide or halt');
    if (r.cause === 'plan') throw new Error('action land does not go with cause plan; use replan, park or halt');
  }
  // `replan` corrects the plan and nothing else does; any other pairing is a mistake in the reply.
  if (r.action === 'replan' && r.cause !== 'plan') throw new Error('action replan goes only with cause plan');
  if (r.cause === 'plan' && r.action === 'decide') throw new Error('cause plan takes replan, park or halt; decide is for a spec-gap');
  needText('text', r.text);
  needStrings('rejected', r.rejected);
  // `fix-first`: something outside the task's own paths has to change before it can pass.
  if (r.action === 'fix-first') {
    if (r.cause === 'plan' || r.cause === 'spec-gap') throw new Error(`action fix-first does not go with cause ${r.cause}`);
    if (!Array.isArray(r.where) || r.where.length === 0 || r.where.some((w) => typeof w !== 'string' || !w.trim())) throw new Error('fix-first needs where: a non-empty array of repository-relative paths');
    for (const w of r.where) {
      let path;
      try { path = normalizeTouch(w); } catch (e) { throw new Error(`where ${JSON.stringify(w)}: ${e.message}`); }
      const inside = (task?.touches ?? []).find((t) => { try { return pathsOverlap(path, t); } catch { return false; } });
      if (inside) throw new Error(`where ${JSON.stringify(w)} is inside the touches of ${task.id} (${inside}); fix-first is for paths outside them`);
    }
  }
}

function validateTriage(r) {
  needArray('items', r.items);
  r.items.forEach((it, i) => {
    if (!isObject(it)) throw new Error(`items[${i}] must be an object`);
    needText(`items[${i}].scenario`, it.scenario);
    oneOf(`items[${i}].cause`, it.cause, CAUSES);
    oneOf(`items[${i}].action`, it.action, TRIAGE_ACTIONS);
    needStrings(`items[${i}].where`, it.where);
    needText(`items[${i}].text`, it.text);
  });
}

function validateGaps(r) {
  needArray('gaps', r.gaps);
  r.gaps.forEach((g, i) => {
    if (!isObject(g)) throw new Error(`gaps[${i}] must be an object`);
    needText(`gaps[${i}].missing`, g.missing);
    if (g.about !== undefined && g.about !== null && typeof g.about !== 'string') throw new Error(`gaps[${i}].about must be a string`);
    if (g.default !== undefined && typeof g.default !== 'string') throw new Error(`gaps[${i}].default must be a string`);
    if (g.blocks !== undefined && typeof g.blocks !== 'boolean') throw new Error(`gaps[${i}].blocks must be true or false`);
    if (g.impact !== undefined) {
      oneOf(`gaps[${i}].impact`, g.impact, GAP_IMPACTS);
      // `blocks` is counted as true when it is left out, so only an explicit false can go with detail.
      if (g.impact === 'detail' && g.blocks !== false) throw new Error(`gaps[${i}]: a blocking gap cannot have impact detail; a blocking gap is the owner's (set blocks to false, or impact to owner)`);
    }
  });
}

function validatePlanner(r) {
  needStrings('questions', r.questions);
  needStrings('needs', r.needs);
  oneOf('status', r.status, PLANNER_STATUS);
}

// ---- Decisions log ----

export function appendDecision(runDir, subject, text, rejected) {
  const path = join(runDir, 'decisions.md');
  const existing = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const n = (existing.match(/^## D-/gm) ?? []).length + 1;
  const body = [`## D-${n} ${subject}`, '', text.trim()];
  if (rejected.length) body.push('', 'Rejected:', ...rejected.map((r) => `- ${r}`));
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${existing ? (existing.endsWith('\n') ? '\n' : '\n\n') : ''}${body.join('\n')}\n`);
  return `D-${n}`;
}

// ---- Recording ----

function requireTask(runDir, taskId) {
  checkTaskId(taskId);
  if (!loadTasks(runDir).tasks.some((t) => t.id === taskId)) throw new Error(`no task ${taskId}`);
}

// Parses and checks an agent result and writes it where the run expects it. Nothing is
// written when the result is refused.
export function recordResult(runDir, kind, opts, text) {
  const result = extractJson(text);
  if (kind === 'review' && opts.final) {
    if (opts.task !== undefined) throw new Error('--final reviews the whole change; it cannot go with --task');
    validateReview(result);
    // The review names the commit it was made at; the gate counts it only for that head.
    const file = join(runDir, 'final', FINAL_REVIEW);
    writeJsonAtomic(file, { ...result, commit: approvedHead(loadRun(runDir)) });
    return { file };
  }
  if (kind === 'review') {
    requireTask(runDir, opts.task);
    needPositive('--attempt', opts.attempt);
    validateReview(result);
    const file = join(runDir, 'tasks', opts.task, `review-${opts.attempt}.json`);
    // The review names the content it saw: the tree of that attempt's checks right now.
    // `next` counts a review only while its tree still equals the checks file's tree.
    const checks = readJson(join(runDir, 'tasks', opts.task, `checks-${opts.attempt}.json`));
    writeJsonAtomic(file, { ...result, tree: checks?.tree ?? null });
    return { file };
  }
  if (kind === 'decision') {
    requireTask(runDir, opts.task);
    validateDecision(result, loadTasks(runDir).tasks.find((t) => t.id === opts.task), isLenient(loadRun(runDir)));
    const dir = join(runDir, 'tasks', opts.task);
    const j = (existsSync(dir) ? readdirSync(dir).filter((f) => /^decision-\d+\.json$/.test(f)).length : 0) + 1;
    const file = join(dir, `decision-${j}.json`);
    // The attempt the task was on when this was decided, so `next` can tell whether a
    // later attempt has already acted on it.
    const attempt = existsSync(dir) ? readdirSync(dir).filter((f) => /^packet-\d+\.md$/.test(f)).length : 0;
    writeJsonAtomic(file, { ...result, attempt });
    if (result.action === 'decide') appendDecision(runDir, opts.task, result.text, result.rejected);
    return { file };
  }
  if (kind === 'triage') {
    needPositive('--round', opts.round);
    validateTriage(result);
    const file = join(runDir, 'final', `triage-${opts.round}.json`);
    writeJsonAtomic(file, result);
    for (const it of result.items) if (it.action === 'decide') appendDecision(runDir, it.scenario, it.text, []);
    return { file };
  }
  if (kind === 'gaps') {
    needText('--perspective', opts.perspective);
    validateGaps(result);
    const ids = addGaps(runDir, opts.perspective, result.gaps);
    return { file: join(runDir, 'gaps.json'), ids };
  }
  if (kind === 'planner') {
    oneOf('--mode', opts.mode, PLANNER_MODES);
    validatePlanner(result);
    const file = join(runDir, `planner-${opts.mode}-result.json`);
    writeJsonAtomic(file, result);
    return { file };
  }
  if (kind === 'judgment') {
    needText('--check', opts.check);
    let where;
    if (opts.final) {
      if (opts.task !== undefined) throw new Error('--final judges the final round; it cannot go with --task');
      needPositive('--round', opts.round);
      where = { round: opts.round };
    } else {
      requireTask(runDir, opts.task);
      needPositive('--attempt', opts.attempt);
      where = { taskId: opts.task, attempt: opts.attempt };
    }
    // Only a question that a judge can still answer takes an answer; nothing is written otherwise.
    openJudgment(runDir, loadRunProfile(runDir, loadRun(runDir)), where, opts.check);
    const file = answersPathOf(runDir, where, opts.check);
    // The object is the judge's own and goes to the check unchanged.
    writeJsonAtomic(file, result);
    return { file };
  }
  throw new Error(`unknown record kind: ${kind}; known: review, decision, triage, gaps, planner, judgment`);
}
