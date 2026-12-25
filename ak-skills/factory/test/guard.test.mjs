import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync, lstatSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpRepo, factory, startedRun, seedRun, task, tasksFile, LOCKED, BASE_PROFILE } from './helpers.mjs';
import { guardDecision, within, PLANNER_AGENT, SEARCHER_AGENT, WORKER_AGENT, AGENT_RUN_WRITES } from '../lib/guard.mjs';
import { allowRules } from '../lib/permissions.mjs';
import { factoryHome, loadRun, saveRun } from '../lib/runs.mjs';
import { isFactoryOwned } from '../lib/owned.mjs';
import { drive, cleanup } from './drive.mjs';
import * as happy from './fixtures/happy.mjs';

const home = () => factoryHome();
const sid = (() => { let n = 0; return () => `s${++n}`; })();
const bash = (session_id, command, extra = {}) => ({ session_id, cwd: '/', tool_name: 'Bash', tool_input: { command }, ...extra });
const write = (session_id, file_path, extra = {}) => ({ session_id, cwd: '/', tool_name: 'Write', tool_input: { file_path }, ...extra });
const g = (input) => guardDecision(input, home());
const denied = (d, re) => { assert.equal(d.allow, false, JSON.stringify(d)); if (re) assert.match(d.reason, re); };
const allowed = (d) => assert.deepEqual({ allow: d.allow }, { allow: true }, JSON.stringify(d));

// A started run, with a session bound to it by the same call an orchestrator would make.
function bound(session = sid(), parts = {}) {
  const repo = tmpRepo({ 'src/keep.txt': 'keep\n' });
  const r = startedRun(repo, { tasks: tasksFile([task('T-001', { touches: ['src/'] })]), ...parts });
  allowed(g(bash(session, `factory next --run ${r.runDir}`)));
  return { ...r, session, repo };
}

test('S-19: in the run stage a protected command and an outside write are refused and logged', () => {
  const { runDir, worktree, session } = bound('s-log');
  const cli = (input) => factory(['guard'], { input: JSON.stringify(input) });
  let r = cli(bash(session, 'cd x && git push origin main'));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /protected command: git push/);
  r = cli(write(session, '/tmp/elsewhere.txt'));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /outside the run/);
  r = cli(write(session, join(worktree, 'src', 'new.js')));
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '');
  const log = readFileSync(join(runDir, 'guard.log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(log.length, 2);
  for (const l of log) {
    assert.equal(l.run_id, loadRun(runDir).run_id);
    assert.equal(l.session_id, session);
    assert.deepEqual(Object.keys(l).sort(), ['agent_type', 'reason', 'run_id', 'session_id', 'time', 'tool']);
  }
  assert.equal(log[0].tool, 'Bash');
  assert.ok(!JSON.stringify(log).includes('origin main'), 'the command text is never logged');
});

test('S-19: the same calls are allowed when the run is not in the run stage, and for an unbound session', () => {
  allowed(g(bash('nobody', 'git push origin main')));
  allowed(g(write('nobody', '/tmp/elsewhere.txt')));
  const { runDir, session } = bound();
  denied(g(bash(session, 'git push')), /protected/);
  saveRun(runDir, { ...loadRun(runDir), stage: 'locked' });
  allowed(g(bash(session, 'git push')));
  allowed(g(write(session, '/tmp/elsewhere.txt')));
});

test('a protected entry inside an argument is not a match', () => {
  const { session } = bound();
  allowed(g(bash(session, 'echo "do not git push"')));
  allowed(g(bash(session, 'grep -r "gh pr merge" .')));
  denied(g(bash(session, 'ls; git push')), /protected command: git push/);
  denied(g(bash(session, 'true || gh pr merge 5')), /protected command: gh pr merge/);
  denied(g(bash(session, 'echo $(git push)')), /protected command: git push/);
  denied(g(bash(session, 'git   push')), /protected command: git push/);
  allowed(g(bash(session, 'git pushx')));
});

test('a symlink inside the worktree that points outside is refused', () => {
  const { worktree, session } = bound();
  const outside = mkdtempSync(join(tmpdir(), 'factory-outside-'));
  symlinkSync(outside, join(worktree, 'escape'));
  denied(g(write(session, join(worktree, 'escape', 'x.txt'))), /outside the run/);
  denied(g(write(session, join(worktree, 'escape', 'deeper', 'x.txt'))), /outside the run/);
  // join() would fold `escape/..` away; the kernel would not.
  denied(g(write(session, `${worktree}/escape/../x.txt`)), /outside the run/);
  allowed(g(write(session, join(worktree, 'src', 'x.txt'))));
});

test('a path that only shares a prefix with the run folder is outside it', () => {
  const { runDir, worktree, session } = bound();
  denied(g(write(session, `${runDir}-2/x.txt`)), /outside the run/);
  denied(g(write(session, `${worktree}-copy/x.txt`)), /outside the run/);
  // relative paths resolve against cwd
  allowed(g({ ...write(session, 'src/new.js'), cwd: worktree }));
  denied(g({ ...write(session, 'src/new.js'), cwd: '/' }), /outside the run/);
});

test('rule 1 applies to this plugin\'s own planner only', () => {
  const agent = (subagent_type, agent_type) => ({ session_id: 'p', cwd: '/', tool_name: 'Agent', tool_input: { subagent_type }, ...(agent_type ? { agent_id: 'a1', agent_type } : {}) });
  denied(g(agent('ak-skills:worker', 'ak-skills:planner')), /planner/);
  denied(g(agent('general-purpose', 'ak-skills:planner')), /planner/);
  denied(g(agent('searcher', 'ak-skills:planner')), /planner/);
  allowed(g(agent('ak-skills:searcher', 'ak-skills:planner')));
  allowed(g(agent('ak-skills:worker', undefined)));
  allowed(g(agent('ak-skills:worker', 'ak-skills:worker')));
  // an unbound session's own planner agents are not the guard's business
  for (const type of ['planner', 'foo:planner', 'other-plugin:planner']) allowed(g(agent('general-purpose', type)));
});

test('the planner and searcher names carry the plugin name from plugin.json', () => {
  const name = JSON.parse(readFileSync(new URL('../../.claude-plugin/plugin.json', import.meta.url), 'utf8')).name;
  assert.equal(PLANNER_AGENT, `${name}:planner`);
  assert.equal(SEARCHER_AGENT, `${name}:searcher`);
});

test('the CLI exits 2 with the reason on stderr for a deny and 0 with no output for an allow', () => {
  const { session } = bound();
  const deny = factory(['guard'], { input: JSON.stringify(bash(session, 'git push')) });
  assert.equal(deny.code, 2);
  assert.equal(deny.stdout, '');
  assert.match(deny.stderr, /^protected command: git push\n?$/);
  const ok = factory(['guard'], { input: JSON.stringify(bash(session, 'ls')) });
  assert.equal(ok.code, 0);
  assert.equal(ok.stdout, '');
  assert.equal(ok.stderr, '');
});

test('S-20: permissions prints rules for the tool and both checkers and changes no file', () => {
  const profile = { ...BASE_PROFILE, checkers: { ui: { cmd: 'npx playwright test --grep {ref}' }, unit: { cmd: 'node --test {ref}' } },
    standing: [{ id: 'tests', checker: 'unit', ref: 'test/', paths: ['src/'] }] };
  const repo = tmpRepo({ 'a.txt': 'a\n' }, profile);
  const tree = (dir) => readdirSync(dir, { recursive: true }).sort().map((f) => {
    const p = join(dir, f);
    const st = statSync(p);
    return `${f}:${st.isDirectory() ? 'd' : readFileSync(p, 'utf8')}`;
  });
  const before = [tree(repo.replace(/\/?$/, '')), tree(home())];
  const r = factory(['permissions'], { cwd: repo });
  assert.equal(r.code, 0, r.stderr);
  const allow = r.json.permissions.allow;
  for (const rule of ['Bash(factory *)', 'Bash(npx playwright test --grep *)', 'Bash(node --test *)']) assert.ok(allow.includes(rule), `${rule} in ${allow}`);
  const edits = allow.filter((x) => x.startsWith('Edit('));
  assert.equal(edits.length, 2);
  assert.ok(!allow.includes('Bash(node --test test/)'), 'a checker with a wildcard needs no exact rule');
  assert.ok(edits[0].startsWith('Edit(//') && edits[0].endsWith(`/runs/${repo.split('/').at(-1)}/**)`));
  assert.ok(edits[1].endsWith(`/worktrees/${repo.split('/').at(-1)}/**)`));
  assert.deepEqual([tree(repo), tree(home())], before);
});

test('a checker whose command is only a placeholder yields a note and no wildcard rule, and an exact rule per standing check', () => {
  const profile = { ...BASE_PROFILE, checkers: { raw: { cmd: '{ref}' } }, standing: [{ id: 'tests', checker: 'raw', ref: 'node --test', paths: ['src/'] }] };
  const { rules, notes } = allowRules(profile, '/h', 'repo');
  assert.deepEqual(rules, ['Bash(factory *)', 'Bash(node --test)', 'Edit(//h/runs/repo/**)', 'Edit(//h/worktrees/repo/**)']);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /raw/);
  assert.deepEqual(allowRules({ ...profile, standing: [] }, '/h', 'repo').rules.filter((r) => r.startsWith('Bash(')), ['Bash(factory *)']);
});

// ---- decisions added by the controller ----

test('binding: only the main session binds, and only on a factory command', () => {
  const repo = tmpRepo({ 'src/keep.txt': 'keep\n' });
  const { runDir } = startedRun(repo, { tasks: tasksFile([task('T-001', { touches: ['src/'] })]) });
  const other = startedRun(tmpRepo({ 'src/keep.txt': 'keep\n' }), { tasks: tasksFile([task('T-001', { touches: ['src/'] })]) });
  const bindingOf = (s) => join(home(), 'sessions', `${s}.json`);
  const protectedCall = (s) => g(bash(s, 'git push'));
  // text that merely mentions the command does not bind
  allowed(g(bash('b1', `echo "factory next --run ${runDir}"`)));
  allowed(g(bash('b1', `grep 'factory start --run ${runDir}' notes.txt`)));
  assert.equal(existsSync(bindingOf('b1')), false);
  allowed(protectedCall('b1'));
  // the three forms bind
  for (const [s, cmd] of [['b2', `factory next --run ${runDir}`], ['b3', `node /p/factory/cli.mjs start --run ${runDir}`], ['b4', `cd x && /p/bin/factory next --run ${runDir}`], ['b5', `FACTORY_HOME=${home()} factory next --run=${runDir}`]]) {
    allowed(g(bash(s, cmd)));
    assert.ok(existsSync(bindingOf(s)), cmd);
    denied(protectedCall(s), /protected command/);
  }
  assert.deepEqual(JSON.parse(readFileSync(bindingOf('b2'), 'utf8')), { run_dir: runDir });
  // a run id binds like a path
  allowed(g(bash('b6', `factory next --run ${loadRun(runDir).run_id}`)));
  denied(protectedCall('b6'), /protected command/);
  // a subagent never creates or changes a binding
  allowed(g(bash('b7', `factory next --run ${runDir}`, { agent_id: 'a1', agent_type: 'ak-skills:worker' })));
  assert.equal(existsSync(bindingOf('b7')), false);
  const before = readFileSync(bindingOf('b2'), 'utf8');
  denied(g(bash('b2', `factory next --run ${other.runDir}`, { agent_id: 'a1', agent_type: 'ak-skills:worker' })), /subagent: next/);
  assert.equal(readFileSync(bindingOf('b2'), 'utf8'), before);
  // a run that does not resolve does not bind; a bad session id is unbound
  allowed(g(bash('b8', 'factory next --run no-such-run')));
  assert.equal(existsSync(bindingOf('b8')), false);
  allowed(g(bash('../evil', `factory next --run ${runDir}`)));
  assert.equal(existsSync(join(home(), 'evil.json')), false);
  allowed(g(bash('x'.repeat(129), `factory next --run ${runDir}`)));
  // binding does not excuse the rest of the command
  denied(g(bash('b9', `factory next --run ${runDir}; git push`)), /protected command: git push/);
});

test('factory-owned files cannot be written by the Write family; other run files can', () => {
  const { runDir, worktree, session } = bound();
  for (const rel of ['run.json', 'lock.json', 'actions.jsonl', 'log.jsonl', 'guard.log', 'plan-attempts.jsonl', 'decisions.md', 'outstanding.md', 'pr-body.md', 'final/round-1.json', 'final/anything/x.txt',
    'tasks/T-001/checks-2.json', 'tasks/T-001/review-1.json', 'tasks/T-001/decision-1.json', 'tasks/T-001/done.json', 'tasks/T-001/packet-1.md', 'tasks/T-001/parked.patch', 'tasks/T-001/revived-1.json']) {
    for (const tool_name of ['Write', 'Edit']) denied(g({ ...write(session, join(runDir, rel)), tool_name }), /^factory-owned file: /);
  }
  denied(g({ session_id: session, cwd: '/', tool_name: 'NotebookEdit', tool_input: { notebook_path: join(runDir, 'run.json') } }), /factory-owned/);
  denied(g(write(session, join(runDir, 'tasks', 'T-001', '..', '..', 'run.json'))), /factory-owned/);
  // The main session writes only agent replies in the run folder; other agents' files are theirs.
  allowed(g(write(session, join(runDir, 'replies', 'reviewer-T-001-1.json'))));
  for (const rel of ['tasks/T-001/report-2.json', 'tasks.json', 'design.md', 'spec.md', 'scenarios.json', 'tasks/T-001/notes.md']) denied(g(write(session, join(runDir, rel))), /^main session may not write /);
  // git metadata in the worktree
  denied(g({ ...write(session, join(worktree, '.git')), tool_name: 'Edit' }), /git/);
  denied(g(write(session, join(worktree, '.git', 'hooks', 'pre-commit'))), /git/);
  denied(g(write(session, join(worktree, 'sub', '.git', 'config'))), /git/);
  allowed(g(write(session, join(worktree, '.gitignore'))));
  allowed(g(write(session, join(worktree, 'src', '.github', 'x'))));
  // a symlink in the run folder to an owned file is still the owned file
  symlinkSync(join(runDir, 'run.json'), join(runDir, 'alias.json'));
  denied(g(write(session, join(runDir, 'alias.json'))), /factory-owned/);
});

test('a write call without a usable path is refused on a bound session in the run stage', () => {
  const { session } = bound();
  denied(g({ session_id: session, cwd: '/', tool_name: 'Write', tool_input: {} }), /path/);
  denied(g({ session_id: session, cwd: '/', tool_name: 'Edit', tool_input: { file_path: 5 } }), /path/);
  denied(g({ session_id: session, cwd: '/', tool_name: 'Write' }), /path/);
  allowed(g({ session_id: 'unbound', cwd: '/', tool_name: 'Write', tool_input: {} }));
});

test('a shell write of a worker report is refused with a pointer to the Write tool', () => {
  const { runDir, session } = bound();
  const sub = (command) => bash(session, command, { agent_id: 'a1', agent_type: WORKER_AGENT });
  const report = join(runDir, 'tasks', 'T-001', 'report-1.json');
  const hint = /^shell write into the run folder: write the report with the Write tool$/;
  denied(g(sub(`cat > ${report} <<'EOF'\n{"status": "done"}\nEOF`)), hint);
  denied(g(sub(`echo '{}' | tee ${report}`)), hint);
  // Other files in the run folder keep the plain reason.
  denied(g(sub(`echo x > ${runDir}/run.json`)), /^shell write into the run folder$/);
  // The Write tool on the report is the way that works.
  allowed(g(write(session, report, { agent_id: 'a1', agent_type: WORKER_AGENT })));
});

test('factory verbs from a subagent are refused except status', () => {
  const { runDir, session } = bound();
  const sub = (command) => bash(session, command, { agent_id: 'a1', agent_type: 'ak-skills:worker' });
  denied(g(sub(`factory commit T-001 --run ${runDir}`)), /^factory verb from a subagent: commit$/);
  denied(g(sub('cd x && node /p/factory/cli.mjs check T-001')), /subagent: check/);
  denied(g(sub('/p/bin/factory next')), /subagent: next/);
  allowed(g(sub(`factory status --run ${runDir}`)));
  allowed(g(sub('echo factory commit')));
  // the main session may run them
  allowed(g(bash(session, `factory check T-001 --run ${runDir}`)));
});

test('shell writes into the run folder are refused; reads and factory calls are not', () => {
  const { runDir, session } = bound();
  denied(g(bash(session, `echo x > ${runDir}/run.json`)), /^shell write into the run folder$/);
  for (const cmd of [`rm ${runDir}/tasks.json`, `mv ${runDir}/a ${runDir}/b`, `cp /tmp/x ${runDir}/y`, `sed -i s/a/b/ ${runDir}/spec.md`, `truncate -s0 ${runDir}/log.jsonl`,
    `dd if=/dev/null of=${runDir}/x`, `ln -s /x ${runDir}/y`, `chmod 600 ${runDir}/run.json`, `cat a | tee ${runDir}/x`, `cd ${runDir} && echo x >> run.json`]) {
    denied(g(bash(session, cmd)), /shell write/);
  }
  allowed(g(bash(session, `cat ${runDir}/tasks/T-001/packet-1.md`)));
  allowed(g(bash(session, `cat ${runDir}/spec.md 2>&1`)));
  allowed(g(bash(session, `grep -r x ${runDir} 2>/dev/null`)));
  allowed(g(bash(session, `factory check T-001 --attempt 1 --run ${runDir}`)));
  allowed(g(bash(session, `echo x > /tmp/elsewhere.txt`)));
  denied(g(bash(session, `factory check T-001 --run ${runDir}; rm ${runDir}/run.json`)), /shell write/);
});

test('a finished run guards nothing but keeps its binding, so a resumed run is guarded again; a missing run folder is dropped', () => {
  const { runDir, session } = bound();
  const file = join(home(), 'sessions', `${session}.json`);
  saveRun(runDir, { ...loadRun(runDir), stage: 'done', end_state: 'blocked' });
  allowed(g(bash(session, 'git push')));
  allowed(g(bash(session, `factory next --run ${runDir} --resume`)));
  assert.equal(existsSync(file), true);
  saveRun(runDir, { ...loadRun(runDir), stage: 'run', end_state: null });
  denied(g(bash(session, 'git push')), /protected command/);
  const second = bound();
  writeFileSync(join(home(), 'sessions', 'gone.json'), JSON.stringify({ run_dir: join(second.runDir, 'nope') }));
  allowed(g(bash('gone', 'git push')));
  assert.equal(existsSync(join(home(), 'sessions', 'gone.json')), false);
});

test('an internal error allows an unbound session and denies a bound one', () => {
  const { runDir, session } = bound();
  writeFileSync(join(runDir, 'run.json'), '{ not json');
  denied(g(bash(session, 'ls')), /^guard error: /);
});

test('the hook never breaks an ordinary session: bad stdin, unknown tools, no binding', () => {
  for (const input of ['', 'not json', '[]', 'null', '42']) {
    const r = factory(['guard'], { input });
    assert.equal(r.code, 0, input);
    assert.equal(r.stderr, '');
  }
  allowed(g({ tool_name: 'Mystery' }));
  allowed(g({}));
  allowed(g(null));
  allowed(g({ session_id: 's', tool_name: 'Bash', tool_input: null }));
  allowed(g({ session_id: 's', tool_name: 'Bash', tool_input: { command: 5 } }));
  // with no home at all, the unbound path reads nothing
  assert.equal(guardDecision(bash('zz', 'git push'), join(tmpdir(), 'no-such-home')).allow, true);
});

test('the guard and the CLI entry load none of the heavy modules', () => {
  // Static imports, followed through the lib folder.
  const seen = new Set();
  const walk = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const src = readFileSync(new URL(file, import.meta.url), 'utf8');
    for (const m of src.matchAll(/^import .* from '(\.{1,2}\/[^']+\.mjs)';$/gm)) walk(new URL(m[1], new URL(file, import.meta.url)).href.replace(new URL('.', import.meta.url).href, './'));
  };
  walk('../cli.mjs');
  walk('../lib/guard.mjs');
  const names = [...seen].map((f) => f.split('/').at(-1));
  assert.ok(names.includes('guard.mjs') && names.includes('runs.mjs'), `the walk found ${names}`);
  for (const heavy of ['render.mjs', 'md.mjs', 'diagram.mjs', 'gate.mjs', 'next.mjs', 'check.mjs', 'verbs.mjs']) assert.ok(!names.includes(heavy), `${heavy} is imported statically: ${names}`);
});

test('an unbound guard call is fast', () => {
  const input = JSON.stringify(bash('fast', 'ls'));
  const one = () => { const t = process.hrtime.bigint(); const r = factory(['guard'], { input }); assert.equal(r.code, 0); return Number(process.hrtime.bigint() - t) / 1e6; };
  one();
  const ms = Math.min(one(), one(), one());
  assert.ok(ms < 500, `${ms} ms`);
});

test('hooks.json matches Bash, Write, Edit, NotebookEdit and Agent and runs the guard from the plugin root', () => {
  const file = new URL('../../hooks/hooks.json', import.meta.url);
  const hooks = JSON.parse(readFileSync(file, 'utf8'));
  const [entry] = hooks.hooks.PreToolUse;
  assert.equal(hooks.hooks.PreToolUse.length, 1);
  assert.equal(entry.matcher, 'Bash|Write|Edit|NotebookEdit|Agent');
  assert.equal(entry.hooks.length, 1);
  assert.equal(entry.hooks[0].type, 'command');
  assert.ok(entry.hooks[0].command.includes('${CLAUDE_PLUGIN_ROOT}/factory/cli.mjs'));
  assert.match(entry.hooks[0].command, /\bguard$/);
});

test('every file the CLI writes into a run folder is factory-owned or one an agent writes', () => {
  const r = drive(happy);
  try {
    const agentWritten = [/^request\.md$/, /^spec\.md$/, /^scenarios\.json$/, /^design\.md$/, /^tasks\.json$/, /^tasks\/T-\d+\/report-\d+\.json$/, /^tasks\/T-\d+\/(worker|reviewer)[^/]*$/, /^replies\/[\w.-]+\.json$/];
    const files = readdirSync(r.runDir, { recursive: true }).filter((f) => !lstatSync(join(r.runDir, f)).isDirectory());
    const stray = files.filter((f) => !isFactoryOwned(f) && !agentWritten.some((re) => re.test(f)));
    assert.deepEqual(stray, []);
    assert.ok(files.some((f) => isFactoryOwned(f)));
  } finally { cleanup(r); }
});

test('factory-owned and git paths match case-insensitively', () => {
  const { runDir, worktree, session } = bound();
  for (const rel of ['Run.json', 'RUN.JSON', 'tasks/T-001/Done.json', 'Final/round-1.json', 'TASKS/T-001/CHECKS-1.json', 'Evidence/S-1.json']) {
    denied(g(write(session, join(runDir, rel))), /^factory-owned file: /);
  }
  denied(g(write(session, join(worktree, '.GIT'))), /git/);
  denied(g(write(session, join(worktree, '.Git', 'config'))), /git/);
  allowed(g(write(session, join(worktree, 'SRC', 'x.txt'))));
  // Not owned, so not refused as owned; and the allow list is exact, so a re-cased name is not on it.
  denied(g(write(session, join(runDir, 'Design.md'))), /^main session may not write /);
  denied(g(write(session, join(runDir, 'Replies', 'x.json'))), /may not write/);
});

// Does this machine's file system treat names that differ only by case as one?
function caseInsensitiveFs() {
  const dir = mkdtempSync(join(tmpdir(), 'factory-case-'));
  writeFileSync(join(dir, 'aB'), '');
  return existsSync(join(dir, 'Ab'));
}

test('containment is case-sensitive on real paths: a re-cased folder is the worktree only where the file system says so', () => {
  const { runDir, worktree, session } = bound();
  const recased = (p) => join(dirname(p), basename(p).toUpperCase());
  const insensitive = caseInsensitiveFs();
  const wt2 = recased(worktree);
  const run2 = recased(runDir);
  if (insensitive) {
    // the path resolves to the real worktree and run folder
    allowed(g(write(session, join(wt2, 'src', 'x.txt'))));
    denied(g(write(session, join(run2, 'RUN.JSON'))), /factory-owned/);
    denied(g(write(session, join(wt2, '.GIT', 'config'))), /git/);
  } else {
    denied(g(write(session, join(wt2, 'src', 'x.txt'))), /outside the run/);
    denied(g(write(session, join(run2, 'tasks.json'))), /outside the run/);
    const sibling = `${worktree}x`;
    denied(g(write(session, join(sibling, 'a.txt'))), /outside the run/);
  }
  // either way, a lookalike that is not the real folder is outside, and a new subfolder is inside
  denied(g(write(session, join(dirname(worktree), `${basename(worktree)}-X`, 'a.txt'))), /outside the run/);
  allowed(g(write(session, join(worktree, 'not', 'yet', 'there', 'a.txt'))));
  denied(g(write(session, join(runDir, 'RUN.JSON'))), /factory-owned/);
});

test('a bound session whose run.json is unreadable keeps its binding and cannot be rebound', () => {
  const { runDir, session } = bound();
  const finished = bound('fin2');
  saveRun(finished.runDir, { ...loadRun(finished.runDir), stage: 'done' });
  const file = join(home(), 'sessions', `${session}.json`);
  const before = readFileSync(file, 'utf8');
  writeFileSync(join(runDir, 'run.json'), '{ not json');
  denied(g(bash(session, `factory next --run ${finished.runDir} && git push origin main`)), /^guard error: /);
  assert.equal(readFileSync(file, 'utf8'), before);
  denied(g(bash(session, 'ls')), /^guard error: /);
  // a run folder that is gone does unbind
  rmSync(runDir, { recursive: true });
  allowed(g(bash(session, 'git push')));
  assert.equal(existsSync(file), false);
});

test('a standing check that resolves to an empty command gets its own note', () => {
  const profile = { ...BASE_PROFILE, checkers: { raw: { cmd: '{ref}' } }, standing: [{ id: 'blank', checker: 'raw', ref: '', paths: [] }] };
  const { rules, notes } = allowRules(profile, '/h', 'repo');
  assert.ok(!rules.includes('Bash()'));
  assert.equal(notes.filter((n) => /empty/.test(n) && !/placeholder/.test(n) && /blank/.test(n)).length, 1);
});

test('a session bound to a run in the run stage cannot be moved by a command that names another run', () => {
  const { runDir, session } = bound();
  const file = join(home(), 'sessions', `${session}.json`);
  const before = readFileSync(file, 'utf8');
  const sub = { agent_id: 'a1', agent_type: 'ak-skills:worker' };
  // a finished run, and a run still in the spec stage
  const finished = bound('fin');
  saveRun(finished.runDir, { ...loadRun(finished.runDir), stage: 'done' });
  const spec = seedRun(tmpRepo({ 'a.txt': 'a\n' }), LOCKED);
  saveRun(spec, { ...loadRun(spec), stage: 'spec' });
  for (const other of [finished.runDir, spec]) {
    denied(g(bash(session, `factory next --run ${other} && git push origin main`)), /protected command: git push/);
    assert.equal(readFileSync(file, 'utf8'), before);
    denied(g(bash(session, 'git push', sub)), /protected command/);
    denied(g(write(session, '/tmp/elsewhere.txt', sub)), /outside the run/);
  }
  const lines = readFileSync(join(runDir, 'guard.log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(lines.filter((l) => l.reason === 'rebind ignored').length, 2);
  // the same run again is not a rebind; an unbound session binds as before
  allowed(g(bash(session, `factory next --run ${runDir}`)));
  const after = readFileSync(join(runDir, 'guard.log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(after.filter((l) => l.reason === 'rebind ignored').length, 2);
  assert.equal(readFileSync(file, 'utf8'), before);
});

test('within compares case-sensitively and on whole path components', () => {
  assert.equal(within('/x/wt', '/x/wt/f'), true);
  assert.equal(within('/x/wt', '/x/wt'), true);
  assert.equal(within('/x/wt', '/x/WT/f'), false);
  assert.equal(within('/x/wt', '/x/wtx/f'), false);
});

test('a readable run.json that is not an object with a stage is treated like an unreadable one', () => {
  for (const body of ['[]', '"run"', 'null', '42', '{}', '{"stage":5}']) {
    const { runDir, session } = bound();
    const file = join(home(), 'sessions', `${session}.json`);
    const before = readFileSync(file, 'utf8');
    writeFileSync(join(runDir, 'run.json'), body);
    denied(g(bash(session, 'ls')), /^guard error: /);
    assert.equal(readFileSync(file, 'utf8'), before, body);
  }
});

test('the session writes an agent reply to replies/ and records it with --from, whatever the reply says', () => {
  const { runDir, session } = bound();
  const file = join(runDir, 'replies', 'reviewer-T-001-1.json');
  assert.equal(isFactoryOwned('replies/reviewer-T-001-1.json'), false);
  assert.equal(isFactoryOwned('tasks/T-001/amend-1.json'), true, 'the record of a path correction is the CLI\'s');
  assert.equal(isFactoryOwned('tasks-before-shape.json'), true, 'the plan kept from before a shape round is the CLI\'s');
  allowed(g(write(session, file)));
  // The reply text never reaches the command line, so text the guard would refuse as a command
  // cannot get the record refused.
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `{"verdict": "approve", "findings": [], "question": "gh repo -> ${runDir}/tasks/T-001/x.md"}\n`);
  allowed(g(bash(session, `factory record review --task T-001 --attempt 1 --run ${runDir} --from ${file}`)));
});

test('in the run stage each agent writes only its own files in the run folder', () => {
  const { runDir, worktree, session } = bound();
  const as = (agent_type, rel) => g(write(session, join(runDir, rel), { agent_id: 'a1', agent_type }));
  // A worker: its report, and nothing else of the run's.
  allowed(as(WORKER_AGENT, 'tasks/T-001/report-1.json'));
  allowed(as(WORKER_AGENT, 'tasks/T-002/report-12.json'));
  for (const rel of ['tasks.json', 'design.md', 'grounding.md', 'replies/reviewer-T-001-1.json', 'tasks/T-001/notes.md', 'tasks/T-001/report-1.json.bak', 'report-1.json']) {
    denied(as(WORKER_AGENT, rel), /^ak-skills:worker may not write /);
  }
  denied(as(WORKER_AGENT, 'tasks-validated.json'), /factory-owned/);
  // Its work in the worktree is governed as before.
  allowed(g(write(session, join(worktree, 'src', 'x.js'), { agent_id: 'a1', agent_type: WORKER_AGENT })));
  // The planner: the plan files.
  allowed(as(PLANNER_AGENT, 'tasks.json'));
  allowed(as(PLANNER_AGENT, 'design.md'));
  denied(as(PLANNER_AGENT, 'tasks/T-001/report-1.json'), /may not write/);
  denied(as(PLANNER_AGENT, 'replies/x.json'), /may not write/);
  // The main session: replies only.
  allowed(g(write(session, join(runDir, 'replies', 'decider-T-001-1.json'))));
  denied(g(write(session, join(runDir, 'tasks.json'))), /^main session may not write tasks\.json/);
  // Every other agent, named in the table or not, writes nothing in the run folder.
  for (const type of ['ak-skills:reviewer', 'ak-skills:decider', 'ak-skills:searcher', 'ak-skills:spec-reviewer', 'other-plugin:worker', undefined]) {
    denied(as(type, 'tasks/T-001/report-1.json'), /may not write/);
    denied(as(type, 'replies/x.json'), /may not write/);
  }
  assert.deepEqual(AGENT_RUN_WRITES.map((w) => [w.who, w.files]), [
    ['ak-skills:worker', 'tasks/<T-n>/report-<n>.json'],
    ['ak-skills:planner', 'design.md, tasks.json'],
    ['main session', 'replies/**'],
  ]);
});

test('in the run stage nothing may name or write the session bindings folder', () => {
  const { session } = bound();
  const sessions = join(home(), 'sessions');
  denied(g(bash(session, `rm ${sessions}/${session}.json`)), /session bindings/);
  denied(g(bash(session, `ls ${sessions}`, { agent_id: 'a1', agent_type: WORKER_AGENT })), /session bindings/);
  denied(g(write(session, join(sessions, `${session}.json`))), /session bindings/);
  denied(g(write(session, join(sessions, 'other.json'), { agent_id: 'a1', agent_type: WORKER_AGENT })), /session bindings/);
  allowed(g(bash(session, 'ls /tmp')));
});
