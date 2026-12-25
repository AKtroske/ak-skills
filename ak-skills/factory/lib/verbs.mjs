import { existsSync, readFileSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { git } from './git.mjs';
import { loadProfile, loadRunProfile } from './profile.mjs';
import { createRun, resolveRun, loadRun, saveRun, startRun, baseMove, factoryHome } from './runs.mjs';
import { validateSpec, closeGap, addGaps, settleGaps } from './spec.mjs';
import { readSource, copySource, sourceTitle } from './prd.mjs';
import { validateAndAdopt, validateDraft, checkTaskId, openPlanDispatch, loadTasks, reviewModel } from './tasks.mjs';
import { lockRun, LockRefused, verifyLock } from './lock.mjs';
import { buildWorkerPacket, buildReviewPacket, buildPlannerPacket } from './packet.mjs';
import { recordResult } from './record.mjs';
import { approveTask, parkTask, unparkTask, landTask, rungOf } from './commit.mjs';
import { checkTask, checkFinal, judgeCheck, judgedCheck, nextFinalRound, summarize } from './check.mjs';
import { usageFromFlags, recordUsage, usageTotals } from './usage.mjs';
import { nextAction, resumeRun, shapeRoundDue } from './next.mjs';
import { appendLine } from './fsx.mjs';
import { writeGate } from './gate.mjs';
import { statusInfo, statusText } from './status.mjs';
import { renderPage } from './render.mjs';
import { poolOpen, poolReturned, poolSettle, poolTake, poolHold, poolModel } from './pool.mjs';

import { allowRules } from './permissions.mjs';

// The gap-review checklists that ship with the plugin, beside the CLI.
const CHECKLISTS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'checklists');

// Thrown by a verb to print `out` as JSON and exit with `code`, with `note` on stderr.
export class Exit extends Error {
  constructor(code, out, note) { super(note || ''); this.name = 'Exit'; this.code = code; this.out = out; }
}

// Wraps a value in single quotes for a shell.
function shellQuote(v) {
  return `'${String(v).replaceAll("'", "'\\''")}'`;
}

// The first non-empty line of the request, cut to 40 characters at a word boundary.
function runTitle(runDir) {
  const file = join(runDir, 'request.md');
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const line = (text.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).find((l) => l) ?? '');
  let cut = line;
  if (line.length > 40) {
    const head = line.slice(0, 41);
    const at = head.lastIndexOf(' ');
    cut = (at > 0 ? head.slice(0, at) : line.slice(0, 40)).replace(/[\s.,;:!?-]+$/, '');
  }
  return cut ? `Factory run: ${cut}` : 'Factory run';
}

// Whether a run can be started in a new session. Reads only.
function handoffInfo(runDir) {
  const run = loadRun(runDir);
  const id = run.run_id;
  const refuse = (reason, extra = {}) => { throw new Exit(1, { ready: false, run_id: id, reason, ...extra }, reason); };
  if (run.end_state) {
    const resumable = run.end_state === 'blocked';
    refuse(
      `the run has already ended (${run.end_state})${resumable ? `; /factory-run ${id} --here --resume resumes it` : ''}`,
      resumable ? { resume_prompt: `/factory-run ${id} --here --resume` } : {},
    );
  }
  if (run.stage === 'spec') refuse('the spec is not locked yet; finish and lock it with /factory-spec');
  let changed;
  try { changed = verifyLock(runDir).changed; } catch (e) { refuse(`the run is not locked: ${e.message}`); }
  if (changed.length) refuse(`a locked file changed since the lock: ${changed.join(', ')}`);
  const prompt = `/factory-run ${id} --here`;
  // Before the first start, say what the run will build from. Refs on disk only: no fetch.
  let base = null;
  if (!run.worktree) {
    try {
      const m = baseMove(run, runDir, { fetch: false });
      base = { recorded: run.base_commit, newest: m ? m.to : run.base_commit, commits: m ? m.commits : 0 };
    } catch { base = null; }
  }
  const moved = base && base.commits > 0 ? ` The code has moved ${base.commits === 1 ? '1 commit' : `${base.commits} commits`} since the spec was written; the run builds from the newest commit.` : '';
  return {
    ready: true,
    run_id: id,
    cwd: run.repo_root,
    title: runTitle(runDir),
    prompt,
    background: `This is a locked Factory run whose spec the owner has already approved. Follow the factory-run skill and the factory command, and ask nobody anything. The run folder is ${runDir}.${moved}`,
    ...(base ? { base } : {}),
    command: `claude ${shellQuote(prompt)}`,
  };
}

function runContext(flags) {
  const runDir = resolveRun(flags.run);
  const run = loadRun(runDir);
  return { runDir, run, profile: loadRunProfile(runDir, run) };
}

// Adds what the run does next to a verb's output. The verb has already changed state, so a
// failure to work out the next step is reported in the output, not thrown.
function withNext(out, runDir) {
  try {
    return { ...out, next: nextAction(runDir) };
  } catch (e) {
    process.stderr.write(`next: ${e.message}\n`);
    return { ...out, next: null, next_error: e.message };
  }
}

// Records the usage the session reported on the command that follows an agent, before the verb
// does its own work: the tokens were spent whether or not the verb then succeeds. `whoFn` says
// whom the usage belongs to. Usage never breaks a run: a problem becomes a line on stderr.
function noteUsage(runDir, flags, whoFn) {
  try {
    const { usage, notes } = usageFromFlags(flags);
    for (const n of notes) process.stderr.write(`usage: ${n}\n`);
    if (usage) recordUsage(runDir, whoFn(), usage);
  } catch (e) {
    process.stderr.write(`usage: not recorded: ${e.message}\n`);
  }
}

const hasUsageFlags = (flags) => ['tokens', 'tool-uses', 'duration-ms'].some((f) => flags[f] !== undefined);

// For a command that follows no agent: usage flags on it are noted and dropped.
function noAgentUsage(flags) {
  if (hasUsageFlags(flags)) process.stderr.write('usage: not recorded: this command follows no agent\n');
}

// The model of the judge of a check, or the strong model when the profile names none.
function judgeModel(runDir, profile, where, checkId) {
  try { return judgedCheck(runDir, profile, where, checkId).judge.model ?? profile.models.strong; } catch { return profile.models.strong; }
}

// A flag that must be a positive integer; absent gives the fallback.
function positive(flags, name, fallback) {
  const v = flags[name];
  if (v === undefined) return fallback;
  if (typeof v !== 'string' || !/^[1-9]\d*$/.test(v)) throw new Error(`--${name} must be a positive integer`);
  return Number(v);
}

// The model a task's reviewer was sent on, or null when the plan does not hold the task.
function taskReviewModel(runDir, profile, taskId) {
  const { tasks } = loadTasks(runDir);
  const task = tasks.find((t) => t.id === taskId);
  return task ? reviewModel(profile, tasks, task) : null;
}

// Whom the usage reported on a `record` command belongs to.
function recordWho(runDir, kind, opts) {
  const profile = loadRunProfile(runDir, loadRun(runDir));
  const strong = profile.models.strong;
  const task = opts.final ? null : opts.task ?? null;
  const attempt = opts.final ? null : opts.attempt ?? null;
  switch (kind) {
    case 'review': return { kind: 'review', role: 'reviewer', model: opts.final ? strong : taskReviewModel(runDir, profile, task), task, attempt };
    case 'decision': return { kind: 'decision', role: 'decider', model: strong, task: opts.task ?? null, attempt: null };
    case 'triage': return { kind: 'triage', role: 'decider', model: strong, task: null, attempt: null };
    case 'judgment': {
      const where = opts.final ? { round: opts.round } : { taskId: opts.task, attempt: opts.attempt };
      return { kind: 'judgment', role: 'judge', model: judgeModel(runDir, profile, where, opts.check), task, attempt };
    }
    case 'planner': return { kind: 'planner', role: 'planner', model: strong, task: null, attempt: null };
    case 'gaps': return { kind: 'gaps', role: 'spec-reviewer', model: null, task: null, attempt: null };
    default: throw new Error(`no agent follows record ${kind}`);
  }
}

export const verbs = {
  init({ flags }) {
    const hasRequest = typeof flags.request === 'string' && flags.request.trim() !== '';
    if (flags.from === undefined && !hasRequest) throw new Error('init needs --request <text> or --from <document or folder>');
    // Every refusal about the source comes before the run folder exists.
    const src = flags.from === undefined ? null : readSource(flags.from);
    if (src && !src.main && !hasRequest) {
      throw new Error('the folder has several documents, so pass --request <text> to say what to build');
    }
    const p = src?.parsed ?? null;
    const title = src?.main ? sourceTitle(src.main.text, p) : null;
    const request = hasRequest ? flags.request : title;
    const cwd = process.cwd();
    const root = git(cwd, 'rev-parse', '--show-toplevel');
    loadProfile(root);
    const { runId, runDir } = createRun({ cwd: root, request });
    const out = { run_id: runId, run_dir: runDir, checklists: CHECKLISTS_DIR };
    if (!src) return out;
    try {
      const copy = copySource(runDir, src);
      const kind = !src.main ? 'documents' : p.behaviours.length ? 'prd' : 'document';
      saveRun(runDir, { ...loadRun(runDir), source: { path: copy.path, sha256: copy.sha256, title, kind, state: p?.state ?? null } });
      // Each open question is a gap, so the rule that lock refuses while a gap is open covers it.
      const questions = p?.questions ?? [];
      const gapIds = questions.length
        ? addGaps(runDir, 'prd', questions.map((q) => ({ about: q.id, missing: q.question, default: q.answer, blocks: q.blocks })))
        : [];
      out.source = {
        title, kind, words: src.main ? src.main.text.split(/\s+/).filter(Boolean).length : 0,
        state: p?.state ?? null, state_reason: p?.state_reason ?? '', priority: p?.priority ?? null,
        has_summary: Boolean(p?.summary), has_problem: Boolean(p?.problem),
        behaviours: p?.behaviours ?? [], use_cases: p?.use_cases ?? [],
        open_questions: questions.length, blocking_questions: questions.filter((q) => q.blocks).length,
        files: copy.files, documents: copy.documents, gap_ids: gapIds,
      };
    } catch (e) {
      rmSync(runDir, { recursive: true, force: true });
      throw e;
    }
    return out;
  },
  validate({ flags, positionals }) {
    if (positionals[0] !== 'spec' && positionals[0] !== 'tasks') throw new Error('validate needs a target: spec or tasks');
    const { runDir, profile } = runContext(flags);
    if (positionals[0] === 'tasks') {
      noteUsage(runDir, flags, () => ({ kind: 'validate', role: 'planner', model: profile.models.strong, task: openPlanDispatch(runDir)?.task ?? null, attempt: null }));
      // A first plan that is due its one shape round is not adopted yet: `next`, below, sends
      // the planner back. Otherwise success also writes the validated copy the run reads.
      const draft = validateDraft(runDir, profile);
      const held = shapeRoundDue(runDir, draft) !== null;
      const { errors, warnings, shape } = held ? draft : validateAndAdopt(runDir, profile);
      // `next` reads these lines: three failures in a row stop the planning loop.
      appendLine(join(runDir, 'plan-attempts.jsonl'), JSON.stringify({ ok: errors.length === 0, at: new Date().toISOString() }));
      const out = withNext({ ok: errors.length === 0, errors, warnings, shape, ...(held ? { adopted: false } : {}) }, runDir);
      if (held) return out;
      if (!out.ok) throw new Exit(1, out, errors.map((f) => `${f.code} ${f.id ?? ''}: ${f.message}`).join('\n'));
      // The page gains its task graph here. A page that cannot be written never fails the plan.
      try { renderPage(runDir); } catch (e) {
        process.stderr.write(`render: ${e.message}\n`);
        out.render_error = e.message;
      }
      return out;
    }
    const findings = validateSpec(runDir, profile);
    const out = { ok: findings.length === 0, findings };
    if (!out.ok) throw new Exit(1, out, findings.map((f) => `${f.code} ${f.id ?? ''}: ${f.message}`).join('\n'));
    return out;
  },
  gap({ flags, positionals }) {
    if (positionals[0] === 'settle' && !positionals[1]) return settleGaps(runContext(flags).runDir);
    if (positionals[0] !== 'close' || !positionals[1]) throw new Error('usage: gap close <G-id> --by <how> --reason <text> --run <run>, or gap settle --run <run>');
    const { runDir } = runContext(flags);
    closeGap(runDir, positionals[1], flags.by, flags.reason);
    return { id: positionals[1], state: 'closed', closed_by: flags.by };
  },
  start({ flags }) {
    const runDir = resolveRun(flags.run);
    const { branch, worktree } = startRun(runDir);
    const run = loadRun(runDir);
    const m = run.base_moved;
    const base = m
      ? { commit: run.base_commit, moved: true, from: m.from, commits: m.commits, source: m.source, rewritten: m.rewritten, grounded_changed: m.grounded_changed }
      : { commit: run.base_commit, moved: false };
    return withNext({ branch, worktree, base }, runDir);
  },
  check({ flags, positionals }) {
    const runDir = resolveRun(flags.run);
    const judge = flags.judge;
    if (judge !== undefined && (typeof judge !== 'string' || !judge)) throw new Error('--judge needs a check id');
    if (flags.final === true || judge !== undefined) noAgentUsage(flags);
    else if (positionals[0] && hasUsageFlags(flags)) {
      noteUsage(runDir, flags, () => {
        const profile = loadRunProfile(runDir, loadRun(runDir));
        const attempt = positive(flags, 'attempt', 1);
        const task = checkTaskId(positionals[0]);
        let rung = null;
        try { rung = rungOf(join(runDir, 'tasks', task, `packet-${attempt}.md`)); } catch { rung = null; }
        return { kind: 'check', role: 'worker', model: (rung && profile.ladder[rung - 1]) || null, task, attempt };
      });
    }
    let file;
    if (flags.final === true) {
      const round = nextFinalRound(runDir);
      if (judge !== undefined) {
        if (!existsSync(join(runDir, 'final', `round-${round}.json`))) throw new Error(`final round ${round} has no result file; run \`factory check --final\` first`);
        file = judgeCheck(runDir, { round }, judge);
      } else file = checkFinal(runDir, round);
    } else {
      if (!positionals[0]) throw new Error('usage: check <T-id> --attempt <n> [--judge <check-id>] --run <run>, or check --final [--judge <check-id>] --run <run>');
      const attempt = positive(flags, 'attempt', 1);
      const taskId = checkTaskId(positionals[0]);
      file = judge !== undefined ? judgeCheck(runDir, { taskId, attempt }, judge) : checkTask(runDir, taskId, attempt);
    }
    return withNext({ verdict: file.verdict, summary: summarize(file) }, runDir);
  },
  // A pool of tasks written at the same time in one worktree. `returned` follows a worker and
  // prints no next action: the session does it for every worker, one at a time, and then asks.
  pool({ flags, positionals }) {
    const sub = positionals[0];
    const usage = 'usage: pool open --run <run>, pool returned <T-id> --attempt <n> --run <run>, or pool settle|take|hold [<T-id>] --run <run>';
    if (!['open', 'returned', 'settle', 'take', 'hold'].includes(sub)) throw new Error(usage);
    const runDir = resolveRun(flags.run);
    if (sub === 'open' || sub === 'settle') {
      if (positionals[1]) throw new Error(usage);
      return withNext(sub === 'open' ? poolOpen(runDir) : poolSettle(runDir), runDir);
    }
    if (!positionals[1]) throw new Error(usage);
    const taskId = checkTaskId(positionals[1]);
    if (sub === 'returned') {
      const attempt = positive(flags, 'attempt', 1);
      if (hasUsageFlags(flags)) noteUsage(runDir, flags, () => ({ kind: 'pool', role: 'worker', model: poolModel(runDir, taskId, attempt), task: taskId, attempt }));
      return poolReturned(runDir, taskId, attempt);
    }
    return withNext(sub === 'take' ? poolTake(runDir, taskId) : poolHold(runDir, taskId), runDir);
  },
  packet({ flags, positionals }) {
    const runDir = resolveRun(flags.run);
    if (flags.planner !== undefined) {
      if (typeof flags.planner !== 'string') throw new Error('--planner needs a mode: design, tasks or repair');
      const extra = flags.round === undefined ? {} : { round: positive(flags, 'round') };
      return { packet: buildPlannerPacket(runDir, flags.planner, extra) };
    }
    if (!positionals[0]) throw new Error('usage: packet <T-id> --attempt <n> [--rung <g>] [--review] --run <run>, or packet --planner <mode> --run <run>');
    const taskId = checkTaskId(positionals[0]);
    const attempt = positive(flags, 'attempt', 1);
    const rung = positive(flags, 'rung');
    if (flags.review === true) return { packet: buildReviewPacket(runDir, taskId, attempt) };
    return { packet: buildWorkerPacket(runDir, taskId, attempt, rung === undefined ? {} : { rung }) };
  },
  record({ flags, positionals }) {
    const kind = positionals[0];
    if (!kind) throw new Error('usage: record <review|decision|triage|gaps|planner|judgment> [--final] [flags] [--from <file>] --run <run>');
    const runDir = resolveRun(flags.run);
    const opts = {
      task: flags.task, attempt: positive(flags, 'attempt'), round: positive(flags, 'round'),
      perspective: flags.perspective, mode: flags.mode, final: flags.final === true, check: flags.check,
    };
    noteUsage(runDir, flags, () => recordWho(runDir, kind, opts));
    const text = typeof flags.from === 'string' ? readFileSync(flags.from, 'utf8') : readFileSync(0, 'utf8');
    const out = recordResult(runDir, kind, opts, text);
    // Recorded: the reply file has done its job. A failed record leaves it for the retry.
    if (typeof flags.from === 'string') rmSync(flags.from, { force: true });
    return withNext(out, runDir);
  },
  commit({ flags, positionals }) {
    if (!positionals[0]) throw new Error('usage: commit <T-id> [--with-findings [--reason <text>] | --land --reason <text> | --park --reason <text> [--waits-for <T-id>] | --unpark] --run <run>');
    const runDir = resolveRun(flags.run);
    checkTaskId(positionals[0]);
    if (flags.park === true && flags.unpark === true) throw new Error('--park and --unpark cannot go together');
    const modes = ['park', 'unpark', 'land', 'with-findings'].filter((f) => flags[f] === true);
    if (modes.length > 1) throw new Error(`--${modes.join(' and --')} cannot go together`);
    if (flags.land === true) {
      if (typeof flags.reason !== 'string' || !flags.reason.trim()) throw new Error('--land needs --reason <text>');
      return withNext(landTask(runDir, positionals[0], flags.reason), runDir);
    }
    if (flags['with-findings'] === true) return withNext(approveTask(runDir, positionals[0], { withFindings: true, reason: typeof flags.reason === 'string' ? flags.reason : null }), runDir);
    if (flags.unpark === true) return withNext(unparkTask(runDir, positionals[0]), runDir);
    if (flags.park === true) {
      if (typeof flags.reason !== 'string' || !flags.reason.trim()) throw new Error('--park needs --reason <text>');
      const waits = flags['waits-for'];
      if (waits !== undefined && (typeof waits !== 'string' || !waits)) throw new Error('--waits-for needs a task id');
      return withNext(parkTask(runDir, positionals[0], flags.reason, waits === undefined ? {} : { waitsFor: waits }), runDir);
    }
    return withNext(approveTask(runDir, positionals[0]), runDir);
  },
  next({ flags }) {
    const runDir = resolveRun(flags.run);
    const resumed = flags.resume === true ? resumeRun(runDir) : null;
    const action = resumed?.refuse ?? nextAction(runDir);
    if (action.action === 'refuse') throw new Exit(1, action, `refused: ${action.reason}${action.files.length ? `: ${action.files.join(', ')}` : ''}`);
    return action;
  },
  render({ flags }) {
    return { page: renderPage(resolveRun(flags.run)) };
  },
  gate({ flags }) {
    const runDir = resolveRun(flags.run);
    if (!existsSync(join(runDir, 'lock.json'))) throw new Error('run is not locked');
    const report = {};
    const next = writeGate(runDir, report);
    const usage = usageTotals(runDir);
    return { state: loadRun(runDir).end_state, next, ...report, ...(usage ? { usage } : {}) };
  },
  status({ flags }) {
    const runDir = resolveRun(flags.run);
    process.stdout.write(`${statusText(runDir)}\n`);
    return statusInfo(runDir);
  },
  handoff({ flags }) {
    return handoffInfo(resolveRun(flags.run));
  },
  permissions() {
    const root = git(process.cwd(), 'rev-parse', '--show-toplevel');
    const { rules, notes } = allowRules(loadProfile(root), factoryHome(), basename(root));
    for (const n of notes) process.stderr.write(`${n}\n`);
    return { permissions: { allow: rules } };
  },
  lock({ flags }) {
    const { runDir, profile } = runContext(flags);
    try {
      const lock = lockRun(runDir, profile, { relock: flags.relock === true });
      return { ok: true, locked_at: lock.locked_at, files: Object.keys(lock.files) };
    } catch (e) {
      if (e instanceof LockRefused) throw new Exit(1, { ok: false, findings: e.findings, gaps: e.gaps.map((g) => g.id) }, e.message);
      throw e;
    }
  },
};

