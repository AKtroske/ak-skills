import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { factory, tmpHome, tmpRepo } from './helpers.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'cli.mjs');
const TERMINAL = new Set(['done', 'open_pr', 'refuse']);
// Every temp directory made by a drive, so nothing outlives the test file.
const made = new Set();

// Puts a `factory` launcher first on PATH so printed commands run as an agent would run them.
function launcher(home) {
  const bin = join(home, 'bin');
  mkdirSync(bin, { recursive: true });
  const path = join(bin, 'factory');
  writeFileSync(path, `#!/bin/sh\nexec node ${JSON.stringify(CLI)} "$@"\n`);
  chmodSync(path, 0o755);
  return bin;
}

function lastJson(stdout) {
  const lines = (stdout || '').split('\n').filter((l) => l.trim());
  try { return lines.length ? JSON.parse(lines.at(-1)) : null; } catch { return null; }
}

function shell(command, { cwd, home, input = '', timeoutS = 600 }) {
  const r = spawnSync('sh', ['-c', command], {
    cwd, input, encoding: 'utf8', timeout: timeoutS * 1000,
    env: { ...process.env, FACTORY_HOME: home, PATH: `${join(home, 'bin')}:${process.env.PATH}` },
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, json: lastJson(r.stdout) };
}

// What the packet's file name says about the job: planner-tasks.md, planner-repair-2.md, planner-reconcile.md,
// decider-T-002.md, decider-triage-1.md. Worker packets carry their rung on the first line.
function describe(action, packet) {
  const name = packet.split('/').at(-1);
  if (action.agent === 'planner') {
    if (/^planner-fix-/.test(name)) return { mode: 'fix', round: null, rung: null };
    const m = /^planner-(design|tasks|repair|reconcile)(?:-(\d+))?\.md$/.exec(name);
    return { mode: m?.[1] ?? 'tasks', round: m?.[2] ? Number(m[2]) : null, rung: null };
  }
  if (action.agent === 'decider') {
    const m = /^decider-triage-(\d+)\.md$/.exec(name);
    return m ? { mode: 'triage', round: Number(m[1]), rung: null } : { mode: 'stuck', round: null, rung: null };
  }
  if (action.agent === 'worker') {
    const rung = /^<!-- rung: (\d+) -->/.exec(readFileSync(packet, 'utf8'))?.[1];
    return { mode: 'work', round: null, rung: rung ? Number(rung) : null };
  }
  if (action.agent === 'judge') return { mode: 'judge', round: null, rung: null };
  return { mode: 'review', round: null, rung: null };
}

// Runs a whole run through the CLI with scripted stand-ins in place of model agents.
// `resume` takes the result of an earlier drive and carries on in the same run folder.
export function drive(fixture, opts = {}) {
  const before = process.env.FACTORY_HOME;
  const mine = [];
  try {
    return driveRun(fixture, opts, mine);
  } catch (e) {
    cleanup({ repo: mine[0], home: mine[1] });
    throw e;
  } finally {
    if (before === undefined) delete process.env.FACTORY_HOME; else process.env.FACTORY_HOME = before;
  }
}

// A verb may exit non-zero as a normal outcome: `validate tasks` with findings (the planner is
// sent back) and `next` refusing. Any other non-zero exit is a failure of the run.
function checkExit(action, r) {
  const normal = (action === 'factory next' && r.json?.action === 'refuse') || (/\bvalidate tasks\b/.test(action) && r.json?.ok === false);
  if (r.code !== 0 && !normal) throw new Error(`${action} exited ${r.code}: ${r.stderr}`);
}

function driveRun(fixture, { maxSteps = 200, killAfter = null, resume = null, resumeFlag = false }, mine) {
  const home = resume ? resume.home : tmpHome();
  process.env.FACTORY_HOME = home;
  if (!resume) mine[1] = home;
  launcher(home);
  let repo;
  let runDir;
  if (resume) ({ repo, runDir } = resume);
  else {
    repo = tmpRepo(fixture.files, fixture.profile);
    mine[0] = repo;
    const init = factory(['init', '--request', fixture.request ?? 'Build the fixture feature'], { cwd: repo });
    if (init.code !== 0) throw new Error(`init failed: ${init.stderr}`);
    runDir = init.json.run_dir;
    writeFileSync(join(runDir, 'spec.md'), fixture.spec);
    writeFileSync(join(runDir, 'design.md'), fixture.design);
    writeFileSync(join(runDir, 'scenarios.json'), `${JSON.stringify(fixture.scenarios, null, 2)}\n`);
    const lock = factory(['lock', '--run', runDir], { cwd: repo });
    if (lock.code !== 0) throw new Error(`lock failed: ${lock.stderr}`);
  }
  // `resumeFlag` asks the first `next` with --resume, as a person does after fixing a blocked run.
  let flag = resumeFlag ? ' --resume' : '';
  const ask = () => {
    const r = shell(`factory next --run ${JSON.stringify(runDir)}${flag}`, { cwd: repo, home });
    flag = '';
    checkExit('factory next', r);
    if (!r.json) throw new Error(`next printed no JSON: ${r.stderr}`);
    return r.json;
  };
  const worktreeOf = () => JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8')).worktree;

  const actions = [];
  let action = ask();
  while (!TERMINAL.has(action.action)) {
    if (killAfter !== null && actions.length >= killAfter) break;
    if (actions.length >= maxSteps) throw new Error(`no end after ${maxSteps} actions; last: ${JSON.stringify(action)}`);
    actions.push(action);
    let r;
    if (action.action === 'dispatch_all') {
      // Every worker stand-in runs first, as agents started together do, and only then each
      // entry's `after`, one at a time. The last `after` prints no next action, so `ask` follows.
      const each = action.dispatches;
      for (const d of each) {
        const stand = fixture.agents[d.agent];
        if (!stand) throw new Error(`fixture has no stand-in for ${d.agent}`);
        stand({ task: d.task, attempt: d.attempt, packet: d.packet, worktree: worktreeOf(), runDir, ...describe(d, d.packet) });
      }
      for (const d of each) {
        const used = fixture.usage ? fixture.usage(d) : null;
        const flags = used ? [` --tokens ${used.tokens}`, Number.isFinite(used.tool_uses) ? ` --tool-uses ${used.tool_uses}` : '', Number.isFinite(used.duration_ms) ? ` --duration-ms ${used.duration_ms}` : ''].join('') : '';
        r = shell(`${d.after}${flags}`, { cwd: repo, home });
        checkExit(d.after, r);
        if (!r.json) throw new Error(`dispatch_all entry printed no JSON (exit ${r.code}): ${r.stderr}`);
      }
      action = r.json.next ?? ask();
      continue;
    }
    if (action.action === 'dispatch') {
      const stand = fixture.agents[action.agent];
      if (!stand) throw new Error(`fixture has no stand-in for ${action.agent}`);
      const result = stand({
        task: action.task, attempt: action.attempt, packet: action.packet, worktree: worktreeOf(), runDir, ...describe(action, action.packet),
      });
      // As the skill does: a recorded reply is written, unchanged, to the file the action names,
      // and `after` reads it from there. Nothing goes to stdin.
      if (action.reply_file) {
        if (!action.after.includes(' --from ')) throw new Error(`after does not read reply_file: ${action.after}`);
        mkdirSync(dirname(action.reply_file), { recursive: true });
        writeFileSync(action.reply_file, result === undefined ? '' : typeof result === 'string' ? result : JSON.stringify(result));
      }
      // A fixture may report usage as a session does: flags on the end of `after`.
      const used = fixture.usage ? fixture.usage(action) : null;
      const flagsOf = (u) => [` --tokens ${u.tokens}`, Number.isFinite(u.tool_uses) ? ` --tool-uses ${u.tool_uses}` : '', Number.isFinite(u.duration_ms) ? ` --duration-ms ${u.duration_ms}` : ''].join('');
      r = shell(used ? `${action.after}${flagsOf(used)}` : action.after, { cwd: repo, home });
    } else if (action.action === 'exec') {
      r = shell(action.command, { cwd: repo, home, timeoutS: action.timeout_s });
    } else throw new Error(`unknown action ${JSON.stringify(action)}`);
    checkExit(action.action === 'dispatch' ? action.after : action.command, r);
    if (!r.json) throw new Error(`${action.action} printed no JSON (exit ${r.code}): ${r.stderr}`);
    // The gate renders the run page; a page it could not render fails the fixture.
    if (r.json.render_error !== undefined) throw new Error(`${action.command} could not render the page: ${r.json.render_error}`);
    if (action.action === 'exec' && /^factory gate /.test(action.command) && !existsSync(join(runDir, 'spec.html'))) throw new Error('the gate wrote no spec.html');
    // Every state-changing verb names the next action; ask only when it could not.
    action = r.json.next ?? ask();
  }
  if (TERMINAL.has(action.action)) actions.push(action);
  const result = { home, runDir, repo, worktree: worktreeOf(), actions };
  made.add(result);
  return result;
}

// Removes the given drives' directories, or every drive's when called with none.
export function cleanup(...results) {
  for (const r of results.length ? results : [...made]) {
    for (const dir of [r?.repo, r?.home]) if (dir) rmSync(dir, { recursive: true, force: true });
  }
}
