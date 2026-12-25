import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpRepo, factory, startedRun, task, tasksFile } from './helpers.mjs';
import { SEARCHER_AGENT } from '../lib/guard.mjs';

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const AGENTS_DIR = join(PLUGIN, 'agents');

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

// ---- Skills, manifest and this repository's profile ----

const SKILLS_DIR = join(PLUGIN, 'skills');
const SKILL_LIMITS = { 'factory-run': 45, 'factory-spec': 90 };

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

const skillTexts = () => Object.keys(SKILL_LIMITS).map((n) => [n, readSkill(n).text]);

test('every factory verb the skills name exists in the verb table', async () => {
  const { verbs } = await import('../lib/verbs.mjs');
  for (const [name, text] of skillTexts()) {
    const named = [...text.matchAll(/\bfactory ([a-z][a-z-]*)/g)].map((m) => m[1]);
    assert.ok(named.length > 0, name);
    for (const v of named) assert.ok(Object.hasOwn(verbs, v), `${name} names factory ${v}, which is not a verb`);
  }
});

test('the new skill files do not contain the repo or auth-vendor words or a home path', () => {
  const files = ['demo/SKILL.md', 'open-pr/SKILL.md', 'open-pr/references/repo-checks.md', 'voiceover/SKILL.md'];
  for (const f of files) {
    const text = readFileSync(join(SKILLS_DIR, f), 'utf8');
    for (const word of ['sill', 'Sill', 'clerk', '/Users/']) assert.ok(!text.includes(word), `${f} contains ${word}`);
  }
});
