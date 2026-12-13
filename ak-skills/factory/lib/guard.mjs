import { existsSync, lstatSync, readlinkSync, realpathSync, unlinkSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { appendLine, readJson, writeJsonAtomic } from './fsx.mjs';
import { factoryHome, resolveRun } from './runs.mjs';
import { judgeAgents, loadRunProfile } from './profile.mjs';
import { isFactoryOwned } from './owned.mjs';

// The pre-tool-use guard is a SEATBELT, not a sandbox. It stops an agent that wanders (a push, a
// merge, an edit outside the run, an edit of a file the CLI owns); it cannot stop one that tries.
// A shell redirect, a script or `sh -c` can still write anywhere, and the command checks below
// read the command as text. It runs before every Bash, Write, Edit and Agent call of every
// session with the plugin installed, so a session that is not bound to a run must cost almost
// nothing and never fail: that path reads no profile and no run.

const SESSION_RE = /^[A-Za-z0-9_-]{1,128}$/;
const RUN_VALUE_RE = /^[A-Za-z0-9._/:@+-]{1,1024}$/;
const WRITE_TOOLS = new Set(['Write', 'Edit', 'NotebookEdit']);
const WRAPPERS = new Set(['env', 'command', 'exec', 'time', 'nohup', 'sudo']);
const SHELL_WRITERS = new Set(['tee', 'rm', 'mv', 'cp', 'truncate', 'dd', 'ln', 'chmod']);
const REPORT_PATH_RE = /[\\/]tasks[\\/]T-\d+[\\/]report-\d+\.json\b/;
const ALLOW = { allow: true };
// Rule 1 binds to this plugin's own planner and searcher only; other plugins' agents, and the
// user's own, are none of the guard's business. The prefix is the plugin's `name`.
export const PLANNER_AGENT = 'ak-skills:planner';
export const SEARCHER_AGENT = 'ak-skills:searcher';
export const WORKER_AGENT = 'ak-skills:worker';

// In the run stage, who may use the Write family on which file in the run folder. A path is the
// list of its parts relative to the run folder. The worker writes its report, the planner its
// plan, the main session the agent replies it passes to `factory record --from`. The searcher,
// reviewer, decider and spec reviewer have no Write tool and write nothing; any other agent, and
// any file not listed, is refused. Matching is exact and case-sensitive: it decides what is allowed.
export const AGENT_RUN_WRITES = [
  { who: WORKER_AGENT, files: 'tasks/<T-n>/report-<n>.json', ok: (p) => p.length === 3 && p[0] === 'tasks' && /^T-\d+$/.test(p[1]) && /^report-\d+\.json$/.test(p[2]) },
  { who: PLANNER_AGENT, files: 'design.md, tasks.json', ok: (p) => p.length === 1 && (p[0] === 'design.md' || p[0] === 'tasks.json') },
  { who: 'main session', files: 'replies/**', ok: (p) => p.length >= 2 && p[0] === 'replies' },
];

const deny = (reason, ctx) => ({ allow: false, reason, ...(ctx ? { run_dir: ctx.run_dir, run_id: ctx.run_id } : {}) });
const plain = (v) => String(v).replace(/[^\w:.@/-]/g, '?').slice(0, 120);

// ---- Reading a shell command ----

// Splits at ; & | newline ( ) and backticks outside quotes, and at $( and backticks inside double
// quotes (they run). `2>&1` and `&>` are not separators. This is a reader, not a shell parser.
function segmentsOf(command) {
  const out = [];
  let cur = '';
  let q = null;
  const cut = () => { out.push(cur); cur = ''; };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === '\\' && q !== "'") { cur += c + (command[i + 1] ?? ''); i++; continue; }
    if (q === "'") { if (c === "'") q = null; cur += c; continue; }
    if (q === '"') {
      if (c === '"') { q = null; cur += c; continue; }
      if (c === '`') { cut(); continue; }
      if (c === '$' && command[i + 1] === '(') { cut(); i++; continue; }
      cur += c;
      continue;
    }
    if (c === "'" || c === '"') { q = c; cur += c; continue; }
    if (c === '&' && (command[i - 1] === '>' || command[i - 1] === '<' || command[i + 1] === '>')) { cur += c; continue; }
    if (';&|\n()`'.includes(c)) { cut(); continue; }
    cur += c;
  }
  cut();
  return out.map((s) => s.trim().replace(/\s+/g, ' ')).filter(Boolean);
}

// The words of a segment without leading VAR=value assignments and wrapper commands.
function wordsOf(segment) {
  const words = segment.split(' ').map((w) => w.replace(/^["']+|["']+$/g, ''));
  while (words.length && (/^[A-Za-z_]\w*=/.test(words[0]) || WRAPPERS.has(words[0]))) words.shift();
  return words;
}

// `factory <verb>`, `node <path>/factory/cli.mjs <verb>` or `<path>/bin/factory <verb>`, at the
// start of the segment. Returns the words after the program, else null.
function factoryCall(words) {
  const [first, second] = words;
  if (first === 'factory' || (first && first.endsWith('/bin/factory'))) return words.slice(1);
  if (first === 'node' && second && (second === 'factory/cli.mjs' || second.endsWith('/factory/cli.mjs'))) return words.slice(2);
  return null;
}
const verbOf = (rest) => (rest[0] && !rest[0].startsWith('-') ? rest[0] : '');

function runValueOf(rest) {
  const i = rest.indexOf('--run');
  const v = i >= 0 ? rest[i + 1] : rest.find((w) => w.startsWith('--run='))?.slice(6);
  return typeof v === 'string' && RUN_VALUE_RE.test(v) && !v.startsWith('-') ? v : null;
}

// ---- Paths ----

// Resolves symlinks on every part that exists, one component at a time (so `link/..` goes to the
// link's parent, as the kernel does), and takes the rest as written.
function realResolve(path) {
  let todo = path.split(sep).filter(Boolean);
  let cur = sep;
  for (let hops = 0; todo.length;) {
    const part = todo.shift();
    if (part === '.') continue;
    if (part === '..') { cur = dirname(cur); continue; }
    const next = join(cur, part);
    let st = null;
    try { st = lstatSync(next); } catch { /* missing: the rest is taken as written */ }
    if (st?.isSymbolicLink()) {
      if (++hops > 40) throw new Error('too many symbolic links');
      const target = readlinkSync(next);
      if (isAbsolute(target)) cur = sep;
      todo = [...target.split(sep).filter(Boolean), ...todo];
    } else cur = next;
  }
  return onDiskCase(cur);
}

// The deepest existing ancestor goes through realpath.native, which returns the casing the file
// system stores; the part that does not exist yet is kept as written. On a case-insensitive file
// system `/X/Work` and `/x/work` so become one path; on a case-sensitive one they stay two.
function onDiskCase(path) {
  let head = path;
  const rest = [];
  while (!existsSync(head) && head !== dirname(head)) { rest.unshift(basename(head)); head = dirname(head); }
  return join(realpathSync.native(head), ...rest);
}

// Containment is case-SENSITIVE, on paths already put in on-disk case: it decides what is
// allowed, so a path that differs only by case must not count as inside on a file system where
// it is a different folder. (Rules that DENY on a match, owned names and `.git`, fold case.)
export const within = (root, path) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
const relIn = (root, path) => path.slice(root.length).replace(/^[\\/]+/, '');

// ---- Sessions ----

const bindingPath = (home, session) => join(home, 'sessions', `${session}.json`);

// The run a session is bound to, or null. A binding whose run folder is gone, finished or
// unreadable is stale: it is removed and the session is unbound.
function boundRun(home, session) {
  if (!SESSION_RE.test(session ?? '')) return null;
  const file = bindingPath(home, session);
  if (!existsSync(file)) return null;
  const drop = () => { try { unlinkSync(file); } catch { /* already gone */ } return null; };
  let run_dir;
  try { run_dir = readJson(file)?.run_dir; } catch { return drop(); }
  if (typeof run_dir !== 'string' || !existsSync(run_dir)) return drop();
  let run;
  try { run = readJson(join(run_dir, 'run.json')); } catch (e) { return { run_dir, run: null, broken: `run.json: ${e.message}` }; }
  if (!run) return { run_dir, run: null, broken: 'run.json is missing' };
  if (typeof run !== 'object' || Array.isArray(run) || typeof run.stage !== 'string') return { run_dir, run: null, broken: 'run.json is not a run' };
  // A finished run guards nothing, but its binding stays: `next --resume` can bring it back.
  if (run?.stage === 'done') return null;
  return { run_dir, run };
}

// Rule 2: the run a main-session `factory next|start --run <value>` names, or null.
function bindTarget(input, segments) {
  if (!SESSION_RE.test(input.session_id ?? '')) return null;
  for (const seg of segments) {
    const rest = factoryCall(wordsOf(seg));
    if (!rest || (verbOf(rest) !== 'next' && verbOf(rest) !== 'start')) continue;
    let value = runValueOf(rest);
    if (!value) continue;
    if (value.includes('/') && !isAbsolute(value) && typeof input.cwd === 'string') value = resolve(input.cwd, value);
    try { return resolveRun(value); } catch { /* not a run: look at the next segment */ }
  }
  return null;
}

function logLine(run_dir, run_id, input, reason) {
  appendLine(join(run_dir, 'guard.log'), JSON.stringify({ time: new Date().toISOString(), run_id: run_id ?? null, session_id: input.session_id ?? null, agent_type: input.agent_type ?? null, tool: input.tool_name ?? null, reason }));
}

// A session bound to a run in the run stage stays bound to it: a command that names another run
// does not move the binding, and is judged by the current run's rules.
function bind(home, input, segments) {
  const target = bindTarget(input, segments);
  if (!target) return;
  const current = boundRun(home, input.session_id);
  // An unreadable run.json keeps the binding too: it cannot be shown to be finished.
  if (current && (current.broken || current.run?.stage === 'run') && current.run_dir !== target) {
    logLine(current.run_dir, current.run?.run_id, input, 'rebind ignored');
    return;
  }
  writeJsonAtomic(bindingPath(home, input.session_id), { run_dir: target });
}

// ---- The decision ----

// The forms a command may use to name the session bindings folder. Deleting a binding file
// would unguard the session, so in the run stage no command may name it.
function sessionsForms(home) {
  const dir = join(home, 'sessions');
  const forms = new Set([dir]);
  try { forms.add(realResolve(dir)); } catch { /* not resolvable: the written form is enough */ }
  const h = homedir();
  if (dir.startsWith(h + sep)) {
    const rest = dir.slice(h.length);
    for (const p of ['~', '$HOME', '${HOME}']) forms.add(`${p}${rest}`);
  }
  return [...forms];
}

function checkBash(command, input, ctx, run, home) {
  const segments = segmentsOf(command);
  const sub = Boolean(input.agent_id);
  if (sessionsForms(home).some((f) => command.includes(f))) return deny('the session bindings folder is off limits', ctx);
  // 3: a subagent never drives the run.
  if (sub) {
    for (const seg of segments) {
      const rest = factoryCall(wordsOf(seg));
      if (rest && verbOf(rest) !== 'status') return deny(`factory verb from a subagent: ${plain(verbOf(rest) || '(none)')}`, ctx);
    }
  }
  // 4: a shell write into the run folder. A seatbelt: it only sees the command as text, so a
  // variable, a script or `sh -c` gets past it. The main session's own factory calls are exempt.
  const residual = segments.filter((seg) => sub || !factoryCall(wordsOf(seg)));
  const text = residual.join(' ; ');
  const paths = [...new Set([ctx.run_dir, realResolve(ctx.run_dir)])];
  if (paths.some((p) => text.includes(p))) {
    const bare = text.replace(/\d*[<>]&\d+/g, '').replace(/\d*>>?\s*\/dev\/null/g, '');
    const writes = bare.includes('>') || residual.some((seg) => {
      const w = wordsOf(seg);
      const cmd = basename(w[0] ?? '');
      return SHELL_WRITERS.has(cmd) || (cmd === 'sed' && w.some((x) => /^-[A-Za-z]*i/.test(x) && !x.startsWith('--')));
    });
    // A worker that writes its report from the shell is told the way that works: a worker that
    // misses this refusal returns with no report, and the run sends it back until it is stuck.
    if (writes && REPORT_PATH_RE.test(text)) return deny('shell write into the run folder: write the report with the Write tool', ctx);
    if (writes) return deny('shell write into the run folder', ctx);
  }
  // 5: protected commands, only at the start of a command.
  const hit = protectedCommandIn(command, loadRunProfile(ctx.run_dir, run).protected?.commands);
  if (hit !== null) return deny(`protected command: ${hit}`, ctx);
  return ALLOW;
}

// The first entry of `entries` that starts a command segment of `command`, or null. Shared with
// `validate tasks`, which refuses a planner-written check that would run one.
export function protectedCommandIn(command, entries) {
  const list = (Array.isArray(entries) ? entries : []).filter((e) => typeof e === 'string' && e.trim());
  for (const seg of segmentsOf(String(command))) {
    const line = wordsOf(seg).join(' ');
    for (const entry of list) {
      const e = entry.trim().replace(/\s+/g, ' ');
      if (line === e || (line.startsWith(e) && /[\s<>]/.test(line[e.length]))) return entry;
    }
  }
  return null;
}

// A judge is a subagent whose type a checker of the run's profile names as its judge. It reads
// and answers. The profile is read only for a subagent's call in the run stage, so a session that
// is not bound to a run still reads nothing.
function isJudge(input, run_dir, run) {
  if (!input.agent_id || typeof input.agent_type !== 'string' || !input.agent_type) return false;
  return judgeAgents(loadRunProfile(run_dir, run)).has(input.agent_type);
}

// Who is writing: the main session has no agent id; a subagent is known by its agent type.
const writerOf = (input) => (input.agent_id ? (typeof input.agent_type === 'string' ? input.agent_type : '') : 'main session');

function checkWrite(input, ctx, run, home) {
  const ti = input.tool_input;
  const given = input.tool_name === 'NotebookEdit' ? ti?.notebook_path : ti?.file_path;
  if (typeof given !== 'string' || !given) return deny('write without a usable path', ctx);
  const base = typeof input.cwd === 'string' && isAbsolute(input.cwd) ? input.cwd : sep;
  const target = realResolve(isAbsolute(given) ? given : `${base}${sep}${given}`);
  const runReal = realResolve(ctx.run_dir);
  const worktree = typeof run.worktree === 'string' ? realResolve(run.worktree) : null;
  if (within(realResolve(join(home, 'sessions')), target)) return deny('the session bindings folder is off limits', ctx);
  if (within(runReal, target) && isFactoryOwned(relIn(runReal, target))) return deny(`factory-owned file: ${target}`, ctx);
  if (worktree && within(worktree, target)) {
    if (relIn(worktree, target).split(sep).some((p) => p.normalize('NFC').toLowerCase() === '.git')) return deny(`git metadata is off limits: ${target}`, ctx);
    return ALLOW;
  }
  if (within(runReal, target)) {
    const parts = relIn(runReal, target).split(sep).filter(Boolean);
    const who = writerOf(input);
    if (AGENT_RUN_WRITES.some((w) => w.who === who && w.ok(parts))) return ALLOW;
    const name = who === 'main session' ? who : plain(who || 'an unnamed agent');
    return deny(`${name} may not write ${plain(parts.join('/'))} in the run folder`, ctx);
  }
  return deny(`write outside the run: ${target}`, ctx);
}

export function guardDecision(input, home) {
  let bound = null;
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return ALLOW;
    const tool = input.tool_name;
    const ti = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
    // 1: an agent file cannot restrict which agents a subagent starts, so the guard does.
    if (tool === 'Agent' && input.agent_type === PLANNER_AGENT) {
      return ti.subagent_type === SEARCHER_AGENT ? ALLOW : deny(`a planner may start only a searcher, not ${plain(ti.subagent_type)}`);
    }
    const command = tool === 'Bash' && typeof ti.command === 'string' ? ti.command : null;
    // 2: only the main session binds, and only on a command that is a factory call.
    if (command !== null && !input.agent_id && command.includes('factory')) bind(home, input, segmentsOf(command));
    // 3: no binding, nothing to enforce.
    bound = boundRun(home, input.session_id);
    if (!bound) return ALLOW;
    if (bound.broken) return deny(`guard error: ${plain(bound.broken)}`, { run_dir: bound.run_dir });
    const ctx = { run_dir: bound.run_dir, run_id: bound.run.run_id };
    // 4: outside the run stage the run is not under the guard.
    if (bound.run.stage !== 'run') return ALLOW;
    if ((command !== null || WRITE_TOOLS.has(tool)) && isJudge(input, bound.run_dir, bound.run)) {
      return deny(`a judge only reads: ${plain(tool)} is not allowed`, ctx);
    }
    if (command !== null) return checkBash(command, input, ctx, bound.run, home);
    if (WRITE_TOOLS.has(tool)) return checkWrite(input, ctx, bound.run, home);
    return ALLOW;
  } catch (e) {
    return bound ? deny(`guard error: ${plain(e.message)}`, { run_dir: bound.run_dir, run_id: bound.run?.run_id }) : ALLOW;
  }
}

// What `factory guard` does with the hook's stdin: nothing to say is exit 0, a deny is exit 2 with
// the reason on stderr and one line in the run's guard.log (never the command or file content).
export function runGuard(text) {
  let input;
  try { input = JSON.parse(text); } catch { return { code: 0, stderr: '' }; }
  const home = factoryHome();
  const d = guardDecision(input, home);
  if (d.allow) return { code: 0, stderr: '' };
  try {
    const run_dir = d.run_dir ?? boundRun(home, input.session_id)?.run_dir;
    if (run_dir) logLine(run_dir, d.run_id ?? readJson(join(run_dir, 'run.json'))?.run_id, input, d.reason);
  } catch { /* a log that cannot be written never turns a deny into an allow */ }
  return { code: 2, stderr: `${d.reason}\n` };
}
