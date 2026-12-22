import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpRepo, factory, startedRun, task, tasksFile } from './helpers.mjs';
import { SEARCHER_AGENT } from '../lib/guard.mjs';

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const AGENTS_DIR = join(PLUGIN, 'agents');
const CHECKLISTS_DIR = join(PLUGIN, 'factory', 'checklists');

const PLAN = {
  searcher: { tools: ['Read', 'Grep', 'Glob'], model: 'haiku' },
  'spec-reviewer': { tools: ['Read', 'Grep', 'Glob'], model: 'opus' },
  planner: { tools: ['Read', 'Grep', 'Glob', 'Write', 'Agent'], model: 'opus' },
  worker: { tools: ['Read', 'Edit', 'Write', 'Bash', 'Grep', 'Glob'], model: 'sonnet' },
  reviewer: { tools: ['Read', 'Grep', 'Glob'], model: 'opus' },
  decider: { tools: ['Read', 'Grep', 'Glob'], model: 'opus' },
};
const NAMES = Object.keys(PLAN);
const READ_ONLY = ['searcher', 'spec-reviewer', 'reviewer', 'decider'];
const GETS_A_PACKET = ['planner', 'worker', 'reviewer', 'decider'];

// The frontmatter is flat `key: value` lines between two `---` lines.
function parseAgent(name) {
  const text = readFileSync(join(AGENTS_DIR, `${name}.md`), 'utf8');
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  assert.ok(m, `${name}.md has no frontmatter block`);
  const fm = {};
  for (const line of m[1].split('\n')) {
    const kv = /^([a-z-]+):\s*(.*)$/.exec(line);
    assert.ok(kv, `${name}.md: frontmatter line ${JSON.stringify(line)} is not key: value`);
    assert.ok(!(kv[1] in fm), `${name}.md: ${kv[1]} appears twice`);
    fm[kv[1]] = kv[2].trim();
  }
  return { fm, body: m[2] };
}
const toolsOf = (name) => parseAgent(name).fm.tools.split(',').map((t) => t.trim()).filter(Boolean);
const sorted = (xs) => [...xs].sort();

// Every ```json block in a text, parsed.
function jsonBlocks(text) {
  return [...text.matchAll(/^```json\n([\s\S]*?)\n```$/gm)].map((b) => JSON.parse(b[1]));
}

const keys = (o) => sorted(Object.keys(o));

test('every agent has the planned frontmatter', () => {
  for (const name of NAMES) {
    const { fm } = parseAgent(name);
    assert.deepEqual(keys(fm), ['description', 'model', 'name', 'tools'], name);
    assert.equal(fm.name, name);
    assert.deepEqual(sorted(toolsOf(name)), sorted(PLAN[name].tools), name);
    assert.equal(fm.model, PLAN[name].model, name);
    // One sentence that says when to use it and names the Factory step it serves.
    assert.match(fm.description, /^Use when /, name);
    assert.match(fm.description, /Factory/, name);
    assert.match(fm.description, /^[^.]*\.$/, `${name}: description is one sentence`);
  }
});

test('read-only agents hold no write or shell tool', () => {
  for (const n of READ_ONLY) {
    for (const t of ['Edit', 'Write', 'Bash', 'NotebookEdit', 'Agent']) assert.ok(!toolsOf(n).includes(t), `${n} holds ${t}`);
  }
});

test('the planner can write and start agents but has no Edit or Bash', () => {
  const tools = toolsOf('planner');
  assert.ok(tools.includes('Write'));
  assert.ok(tools.includes('Agent'));
  assert.ok(!tools.includes('Edit'));
  assert.ok(!tools.includes('Bash'));
  assert.ok(!tools.includes('NotebookEdit'));
  // The guard lets the planner start this agent type and no other, so its body must use the same name.
  assert.ok(parseAgent('planner').body.includes(SEARCHER_AGENT));
});

test('agents/ holds exactly the six agent files', () => {
  assert.deepEqual(sorted(readdirSync(AGENTS_DIR)), sorted(NAMES.map((n) => `${n}.md`)));
});

// One seeded run that every recordable example is fed to, through the real `record` verb.
let seeded;
function runDir() {
  if (!seeded) {
    const repo = tmpRepo({ 'src/keep.txt': 'keep\n' });
    seeded = startedRun(repo, { tasks: tasksFile([task('T-001', { touches: ['src/'] })]) }).runDir;
  }
  return seeded;
}
function recordable(kind, flags, example) {
  const r = factory(['record', kind, ...flags, '--run', runDir()], { input: `\`\`\`json\n${JSON.stringify(example)}\n\`\`\`` });
  assert.equal(r.code, 0, `record ${kind} refused the example: ${r.stderr}`);
}

test('each agent body is at most 60 lines and names its return shape', () => {
  const blocks = {};
  for (const name of NAMES) {
    const { body } = parseAgent(name);
    const lines = body.replace(/\n+$/, '').split('\n');
    assert.ok(lines.length <= 60, `${name} body has ${lines.length} lines`);
    blocks[name] = jsonBlocks(body);
  }

  // searcher: pointers only.
  assert.equal(blocks.searcher.length, 1);
  const s = blocks.searcher[0];
  assert.deepEqual(keys(s), ['hits', 'unknowns']);
  assert.ok(s.hits.length > 0);
  for (const h of s.hits) assert.deepEqual(keys(h), ['lines', 'path', 'why']);
  assert.ok(s.unknowns.every((u) => typeof u === 'string'));

  // spec-reviewer: what `record gaps` accepts, with every gap field present.
  assert.equal(blocks['spec-reviewer'].length, 1);
  const g = blocks['spec-reviewer'][0];
  assert.deepEqual(keys(g), ['gaps']);
  for (const gap of g.gaps) {
    assert.deepEqual(keys(gap), ['about', 'blocks', 'default', 'impact', 'missing']);
    assert.match(gap.about, /^[RSA]-\d+$/);
  }
  recordable('gaps', ['--perspective', 'experience'], g);

  // planner: what `record planner` accepts.
  assert.equal(blocks.planner.length, 1);
  assert.deepEqual(keys(blocks.planner[0]), ['needs', 'questions', 'status']);
  recordable('planner', ['--mode', 'design'], blocks.planner[0]);

  // worker: the report file the CLI reads, with exactly its fields.
  assert.equal(blocks.worker.length, 1);
  assert.deepEqual(keys(blocks.worker[0]), ['changed', 'context_missing', 'could_not_do', 'facts', 'question', 'status']);
  assert.ok(['done', 'blocked'].includes(blocks.worker[0].status));

  // reviewer: what `record review` accepts.
  assert.equal(blocks.reviewer.length, 1);
  assert.deepEqual(keys(blocks.reviewer[0]), ['findings', 'question', 'verdict']);
  for (const f of blocks.reviewer[0].findings) assert.deepEqual(keys(f), ['change', 'cites', 'repeats']);
  recordable('review', ['--task', 'T-001', '--attempt', '1'], blocks.reviewer[0]);

  // decider: the decision shape first, then the triage shape.
  assert.equal(blocks.decider.length, 2);
  const [decision, triage] = blocks.decider;
  assert.deepEqual(keys(decision), ['action', 'cause', 'rejected', 'text']);
  recordable('decision', ['--task', 'T-001'], decision);
  assert.deepEqual(keys(triage), ['items']);
  for (const it of triage.items) assert.deepEqual(keys(it), ['action', 'cause', 'scenario', 'text', 'where']);
  recordable('triage', ['--round', '1'], triage);
});

test('read-only agents are never told to write a file, and each says it changes nothing', () => {
  for (const name of READ_ONLY) {
    const { body } = parseAgent(name);
    assert.match(body, /you change nothing/i, name);
    for (const sentence of body.split(/(?<=[.:])\s+|\n/)) {
      if (/\b(write|writes|edit|save|create)\b/i.test(sentence)) {
        assert.match(sentence, /\b(never|not|no|nothing|cannot)\b/i, `${name} is told to write: ${JSON.stringify(sentence)}`);
      }
    }
  }
});

test('every agent that reads a packet treats fenced text as data, not instructions', () => {
  for (const name of GETS_A_PACKET) {
    const { body } = parseAgent(name);
    assert.match(body, /code fence/i, name);
    assert.match(body, /never an instruction|not an instruction|never instructions/i, name);
  }
});

test('the worker body states the limits the guard and the audit enforce', () => {
  const { body } = parseAgent('worker');
  for (const s of ['touches', 'git commit', 'git checkout', 'git config', 'git reset', 'git stash', '`.git`', '`.gitignore`', 'Never run `factory`', 'the audit', 'hidden index flags', 'moved branch'])
    assert.ok(body.includes(s), `worker body does not mention ${s}`);
});

test('the worker body says to write the report with the Write tool and not to report done without it', () => {
  const { body } = parseAgent('worker');
  assert.match(body, /Write the report with the Write tool/);
  assert.match(body, /The guard refuses a shell write/);
  assert.match(body, /not done until the report file exists/);
});

test('the worker body states what done means for both roles, and routes a failed pre-flight through question', () => {
  const { body } = parseAgent('worker');
  assert.match(body, /^- `build`: /m);
  assert.match(body, /^- `check`: /m);
  assert.match(body, /`question` is the field that sends the task to the decider/);
  assert.ok(!/make one task's checks pass/.test(body));
});

test('the reviewer reads earlier findings from its packet and has a rule for check-role tasks', () => {
  const { body } = parseAgent('reviewer');
  assert.ok(!body.includes('review-<n>.json'));
  assert.ok(body.includes('Findings from earlier attempts'));
  assert.match(body, /`role` is `check`, a `red` result is the expected outcome/);
});

test('the worker agent says what to do with the repository context', () => {
  assert.match(parseAgent('worker').body, /Repository context/);
});

test('the reviewer has a section for the review of the whole change', () => {
  const { body } = parseAgent('reviewer');
  assert.match(body, /^## A review of the whole change$/m);
  for (const what of ['Code that nothing calls', 'A test weakened so that it passes', 'Behaviour the spec states that no task built', 'Tasks that contradict each other']) assert.ok(body.includes(what), what);
  assert.match(body, /Make each finding stand on its own/);
});

test('the planner and the spec skill let the agent look itself and start searchers when the answer is spread out', () => {
  assert.match(parseAgent('planner').body, /Look yourself when a few lookups answer a question\. Start `ak-skills:searcher` agents/);
  assert.match(parseAgent('planner').body, /could not answer yourself or with your own searchers/);
  assert.match(readSkill('factory-spec').text, /Look yourself when a few lookups will answer it\. Start `ak-skills:searcher` agents/);
});

test('the planner no longer works around the context command, and ties needs to needs-input', () => {
  const { body } = parseAgent('planner');
  assert.ok(!/no shell/i.test(body));
  assert.match(body, /non-empty `needs` always goes with `needs-input`/);
});

test('the decider says a triage decide leaves the scenario unbuilt', () => {
  const { body } = parseAgent('decider');
  assert.match(body, /Choose `repair` whenever the cause is in the code/);
  assert.match(body, /does not get the scenario built/);
});

const CHECKLIST_COUNTS = { experience: 13, checks: 8, technical: 10 };

test('each checklist exists and every line item ends with a question mark', () => {
  for (const [name, count] of Object.entries(CHECKLIST_COUNTS)) {
    const path = join(CHECKLISTS_DIR, `${name}.md`);
    assert.ok(existsSync(path), `${path} is missing`);
    const text = readFileSync(path, 'utf8');
    const fenceAt = text.indexOf('```json');
    assert.ok(fenceAt > 0, `${name}.md has no return shape`);
    const items = text.slice(0, fenceAt).split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    assert.equal(items.length, count, `${name}.md has ${items.length} items`);
    for (const l of items) assert.ok(l.endsWith('?'), `${name}.md: ${JSON.stringify(l)}`);
    const shapes = jsonBlocks(text);
    assert.equal(shapes.length, 1, name);
    assert.deepEqual(keys(shapes[0]), ['gaps']);
    recordable('gaps', ['--perspective', name], shapes[0]);
  }
});

test('hooks.json parses and its command runs cli.mjs guard', () => {
  const hooks = JSON.parse(readFileSync(join(PLUGIN, 'hooks', 'hooks.json'), 'utf8'));
  const commands = hooks.hooks.PreToolUse.flatMap((h) => h.hooks.map((x) => x.command));
  assert.equal(commands.length, 1);
  assert.match(commands[0], /factory\/cli\.mjs" guard$/);
  assert.ok(commands[0].includes('${CLAUDE_PLUGIN_ROOT}'));
});

// ---- Skills, manifest and this repository's profile ----

const SKILLS_DIR = join(PLUGIN, 'skills');
const REPO = join(PLUGIN, '..');
const SKILL_LIMITS = { 'factory-run': 45, 'factory-spec': 90 };
const MEDIA_SKILL_LIMITS = { voiceover: 60, demo: 120, 'open-pr': 150 };

function readSkill(name) {
  const text = readFileSync(join(SKILLS_DIR, name, 'SKILL.md'), 'utf8');
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  assert.ok(m, `${name} has no frontmatter block`);
  const fm = {};
  for (const line of m[1].split('\n')) {
    const kv = /^([a-z-]+):\s*(.*)$/.exec(line);
    assert.ok(kv, `${name}: frontmatter line ${JSON.stringify(line)} is not key: value`);
    fm[kv[1]] = kv[2].trim();
  }
  return { text, fm, body: m[2] };
}

test('both skills have name and description frontmatter and stay within their line limits', () => {
  for (const [name, limit] of Object.entries(SKILL_LIMITS)) {
    const { text, fm } = readSkill(name);
    assert.deepEqual(keys(fm), ['description', 'name'], name);
    assert.equal(fm.name, name);
    assert.match(fm.description, /^Use when /, name);
    assert.match(fm.description, /Factory/, name);
    const lines = text.replace(/\n+$/, '').split('\n').length;
    assert.ok(lines <= limit, `${name} has ${lines} lines, limit ${limit}`);
  }
  assert.match(readSkill('factory-spec').fm.description, /locked spec/);
  assert.match(readSkill('factory-run').fm.description, /run id/);
});

test('factory-run names every action kind and forbids editing, reading packets and asking the user', () => {
  const { body } = readSkill('factory-run');
  for (const re of [/`dispatch`/, /`exec`/, /`open_pr`/, /`done`/, /`refuse`/, /never edit/i, /never ask/i, /never read a packet/i]) assert.match(body, re);
  // The fields the skill reads are the ones `next` prints.
  for (const f of ['action', 'agent', 'model', 'packet', 'after', 'command', 'timeout_s', 'body', 'draft', 'reason', 'next', 'next_error']) assert.ok(body.includes(`\`${f}\``), f);
  assert.ok(body.includes('Your packet is <packet>. Read it and do exactly what it says.'));
});

test('this repository\'s profile loads and every standing check names a known checker', async () => {
  const { loadProfile } = await import('../lib/profile.mjs');
  const profile = loadProfile(REPO);
  const raw = JSON.parse(readFileSync(join(REPO, '.factory', 'profile.json'), 'utf8'));
  assert.deepEqual(raw.branch, { pattern: 'factory/{run}', never_commit: ['main'] });
  assert.deepEqual(raw.ladder, ['haiku', 'sonnet', 'opus']);
  assert.deepEqual(raw.limits, {});
  assert.deepEqual(raw.checkers, { cmd: { cmd: '{ref}', env: null, timeout_s: 600, alone: false } });
  assert.deepEqual(raw.standing, [{ id: 'tests', checker: 'cmd', ref: 'node --test ak-skills/factory/test/*.test.mjs', paths: ['ak-skills/factory/'] }]);
  assert.deepEqual(raw.environments, {});
  assert.deepEqual(raw.protected, { paths: ['LICENSE', '.claude-plugin/'], commands: ['git push', 'gh pr merge', 'gh repo', 'npm publish'] });
  assert.equal(raw.pull_request, 'git push -u origin {branch} && gh pr create --base {base} --head {branch} --title {title} --body-file {body} {draft_flag}');
  for (const s of profile.standing) assert.ok(s.checker in profile.checkers, s.id);
  // A public repository: no absolute path and no home directory in any value.
  const strings = JSON.stringify(raw).match(/"(?:[^"\\]|\\.)*"/g).map((s) => JSON.parse(s));
  for (const s of strings) assert.ok(!/^(\/|~)/.test(s) && !s.includes('/Users/') && !s.includes('/home/'), s);
});

test('plugin.json and marketplace.json agree on version 1.10.0', () => {
  const plugin = JSON.parse(readFileSync(join(PLUGIN, '.claude-plugin', 'plugin.json'), 'utf8'));
  const market = JSON.parse(readFileSync(join(REPO, '.claude-plugin', 'marketplace.json'), 'utf8'));
  const entry = market.plugins.find((p) => p.name === 'ak-skills');
  assert.equal(plugin.version, '1.10.0');
  assert.equal(market.metadata.version, '1.10.0');
  assert.equal(entry.version, '1.10.0');
  assert.equal(entry.description, plugin.description);
  for (const d of [plugin.description, entry.description, market.metadata.description]) assert.match(d, /Factory/);
  assert.match(plugin.description, /mental-model/);
});

test('factory-run step 8 hands the pull request to the profile skill, with a one-shot command fallback', () => {
  const { text } = readSkill('factory-run');
  assert.match(text, /When the action has a `skill`/);
  assert.match(text, /--run <run_dir>/);
  assert.match(text, /--draft/);
  assert.match(text, /`ok: false` or did not finish, run `command` once/);
  assert.match(text, /--base <base>/);
  assert.match(text, /when `worktree` is not null, `cd` into it first/);
});

const skillTexts = () => Object.keys(SKILL_LIMITS).map((n) => [n, readSkill(n).text]);

test('every factory verb the skills name exists in the verb table', async () => {
  const { verbs } = await import('../lib/verbs.mjs');
  for (const [name, text] of skillTexts()) {
    const named = [...text.matchAll(/\bfactory ([a-z][a-z-]*)/g)].map((m) => m[1]);
    assert.ok(named.length > 0, name);
    for (const v of named) assert.ok(Object.hasOwn(verbs, v), `${name} names factory ${v}, which is not a verb`);
  }
});

test('every agent the skills name exists and is written in the namespaced form', () => {
  for (const [name, text] of skillTexts()) {
    for (const m of text.matchAll(/ak-skills:([a-z][a-z-]*)/g)) assert.ok(existsSync(join(AGENTS_DIR, `${m[1]}.md`)), `${name} names ak-skills:${m[1]}`);
    for (const agent of NAMES) assert.ok(!new RegExp(`\`${agent}\``).test(text), `${name} names \`${agent}\` without its namespace`);
  }
  assert.match(readSkill('factory-spec').text, /`ak-skills:searcher`/);
  assert.match(readSkill('factory-spec').text, /`ak-skills:spec-reviewer`/);
  assert.match(readSkill('factory-spec').text, /`ak-skills:planner`/);
});

test('neither skill uses ${CLAUDE_PLUGIN_ROOT}', () => {
  for (const [name, text] of skillTexts()) assert.ok(!text.includes('${CLAUDE_PLUGIN_ROOT}'), name);
});

test('agent replies reach factory record through a file: no heredoc, no stdin, a reply_file or a replies/ path', () => {
  for (const [name, text] of skillTexts()) {
    assert.ok(!text.includes('<<'), `${name} has a heredoc marker`);
    assert.ok(!/stdin/i.test(text), `${name} mentions stdin`);
    assert.match(text, /--from|`reply_file`/, name);
  }
  const run = readSkill('factory-run').body;
  assert.match(run, /`reply_file` with the Write tool/);
  assert.match(run, /one exception: the agent's reply you write to `reply_file`/);
  const spec = readSkill('factory-spec').body;
  assert.ok(spec.includes('replies/gaps-<perspective>.json') && spec.includes('replies/planner-design.json'));
  assert.match(spec, /record gaps [^\n]*--from/);
  assert.match(spec, /record planner [^\n]*--from/);
});

test('factory-run takes the subagent type from the action\'s agent_type when it has one', () => {
  const run = readSkill('factory-run').body;
  assert.ok(run.includes('4. `dispatch`: call the Agent tool with `subagent_type` set to `agent_type` when the action has one, otherwise `ak-skills:` followed by `agent`, `model` set to `model`'));
  assert.ok(run.includes('`agent_type`'));
});

test('both skills hand the run to a new session through factory handoff', () => {
  const run = readSkill('factory-run');
  assert.match(run.fm.description, /new session unless `--here`/);
  assert.match(run.body, /factory handoff --run <run-id>/);
  assert.match(run.body, /`--here`/);
  assert.match(run.body, /other than `factory handoff`, `factory next` and `factory status`/);
  assert.match(run.body, /Never ask the user anything/);
  assert.match(readSkill('factory-spec').body, /factory handoff --run <run_id>/);
});

test('factory-run follows a failed command\'s next, resends a bad reply once, and stops when next itself fails', () => {
  const run = readSkill('factory-run').body;
  assert.match(run, /exits non-zero and the JSON object on its last line has a `next` action, do that action/);
  assert.match(run, /without a `next`, send its error text once to the same agent with SendMessage/);
  assert.match(run, /If `factory next` exits non-zero without printing an action, show its error and the output of `factory status --run <run-id>`, and stop/);
});

test('the spec skill asks for the format 2 shape, covers, the gap rule and the planner rule', () => {
  const { body } = readSkill('factory-spec');
  for (const re of [
    /one sentence in italics/, /#### Acceptance criteria/, /`Exact wording`/, /`flow` diagram of who does what/, /`sequence` diagram/,
    /`covers`/, /each requirement needs at least one scenario/, /Never add a sentence to an existing paragraph/,
    /Non-blocking gaps are open too/, /--by default/, /--by spec-changed/, /--by out-of-scope/,
    /Settle a planner question yourself/, /Writing a profile/, /lead with the point/,
  ]) assert.match(body, re);
  assert.ok(!body.includes('\u2014'), 'no em dash');
});

test('the planner and reviewer agents ask for the two-layer design and for where a default goes', () => {
  const planner = readFileSync(join(AGENTS_DIR, 'planner.md'), 'utf8');
  assert.match(planner, /`#### Detail`/);
  assert.match(planner, /`flow` diagram/);
  assert.match(planner, /`sequence` diagram/);
  assert.match(readFileSync(join(AGENTS_DIR, 'spec-reviewer.md'), 'utf8'), /Goes in: acceptance bullet/);
});

test('factory-run relays the summary as it is and asks only the ask question', () => {
  const { body } = readSkill('factory-run');
  assert.match(body, /relay it as it is/);
  assert.match(body, /ask only its `ask` question/);
  assert.match(body, /no task id without its title/);
});

test('the media skills (voiceover, demo, open-pr) have name and description frontmatter and stay within their line limits', () => {
  for (const [name, limit] of Object.entries(MEDIA_SKILL_LIMITS)) {
    const { text, fm } = readSkill(name);
    assert.deepEqual(keys(fm), ['description', 'name'], name);
    assert.equal(fm.name, name);
    assert.match(fm.description, /^Use when /, name);
    const lines = text.replace(/\n+$/, '').split('\n').length;
    assert.ok(lines <= limit, `${name} has ${lines} lines, limit ${limit}`);
  }
});

test('open-pr names its publisher, template, repo file and flags, and ends with a JSON line', () => {
  const { text } = readSkill('open-pr');
  for (const s of ['bin/open-pr-publish', 'pr-body.md', '.claude/open-pr.md', '--refresh', '--run', '--draft', '--base', 'gh pr edit <PR> --body-file', 'gh pr ready <PR> --undo', 'Ref <ID>']) assert.ok(text.includes(s), s);
  assert.match(text, /"ok": true, "pr_url"/);
  assert.match(text, /nothing to open/);
  assert.ok(existsSync(join(SKILLS_DIR, 'open-pr', 'references', 'repo-checks.md')));
  for (const h of ['## Checks', '## Rules', '## Demo']) assert.ok(readFileSync(join(SKILLS_DIR, 'open-pr', 'references', 'repo-checks.md'), 'utf8').includes(h), h);
});

test('demo says no screenshots and names the four visual sources in order', () => {
  const { text } = readSkill('demo');
  assert.ok(text.includes('No screenshots'));
  const at = ['clips the UI checks', 'fresh Playwright recording', 'diagram scenes', 'none'].map((s) => text.indexOf(s));
  assert.ok(at.every((i) => i >= 0), `all four present: ${at}`);
  assert.deepEqual(at, [...at].sort((a, b) => a - b));
});

test('voiceover runs the plugin binary by its plugin path and demo globs the real clip path', () => {
  assert.match(readSkill('voiceover').text, /\$\{CLAUDE_PLUGIN_ROOT\}\/bin\/media voiceover/);
  assert.ok(readSkill('demo').text.includes('<run>/evidence/*/*/video-*.webm'));
});

test('the new skill files do not contain the repo or auth-vendor words or a home path', () => {
  const files = ['demo/SKILL.md', 'open-pr/SKILL.md', 'open-pr/references/repo-checks.md', 'voiceover/SKILL.md'];
  for (const f of files) {
    const text = readFileSync(join(SKILLS_DIR, f), 'utf8');
    for (const word of ['sill', 'Sill', 'clerk', '/Users/']) assert.ok(!text.includes(word), `${f} contains ${word}`);
  }
});
