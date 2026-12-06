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
    assert.deepEqual(keys(gap), ['about', 'blocks', 'default', 'missing']);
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

const CHECKLIST_COUNTS = { experience: 9, checks: 3, technical: 9 };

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
