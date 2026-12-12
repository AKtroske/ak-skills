import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { tmpRepo, factory, seedRun, SPEC, S1, S2, DESIGN, BASE_PROFILE } from './helpers.mjs';
import { writeRun, sampleRun } from './sample-run.mjs';
import { parsePrd, traceEntryProblem } from '../lib/prd.mjs';
import { validateSpec, loadGaps } from '../lib/spec.mjs';
import { verifyLock } from '../lib/lock.mjs';
import { renderPage } from '../lib/render.mjs';

const PROFILE = { ...BASE_PROFILE, plan: { design: false } };
const repo = tmpRepo({ 'a.txt': 'x' });

const PRD = `# Saved cards

**State:** Ready to build. Every question has an answer to use.
**Date:** 2026-01-02 · **Owner:** Sam

## Summary

Buyers can save a card and pay with one tap.

## Problem

Buyers type their card number every time they pay.

## Use cases

### U-1 Pay with a saved card

A buyer opens the cart and taps Pay.

### U-2 Remove a card

A buyer removes a card they no longer use.

## Evaluation

- **Value: High.** Fewer abandoned carts.
- **Complexity: Low.** One screen.
- **Validation:** Try it with ten buyers.
- **Priority: High, now.** Asked for twice.

## Behaviours

### R-1 Save a card

A buyer can save a card after paying.

### R-2 Remove a card

A buyer can remove a saved card.

### R-3 Copy link

The buyer can copy a link to the receipt.

## Open questions

| # | Question | Blocks the build? | Answer to use if nobody replies |
|---|---|---|---|
| Q-1 | How many cards can a buyer save? | Yes | Five. |
| Q-2 | Does a refund remove the card? | No | No, it stays. |
`;

const MINIMAL = '# Tiny\n\n## Behaviours\n\n### R-1 Only one\n\ntext\n';

function tmpDir() { return mkdtempSync(join(tmpdir(), 'factory-prd-')); }
function prdFile(text = PRD) {
  const d = tmpDir();
  const p = join(d, 'prd.md');
  writeFileSync(p, text);
  return { dir: d, file: p };
}
const init = (args) => factory(['init', ...args], { cwd: repo });
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

// ---- parsePrd ----

test('parsePrd reads a full PRD', () => {
  const p = parsePrd(PRD);
  assert.equal(p.title, 'Saved cards');
  assert.equal(p.state, 'Ready to build');
  assert.equal(p.state_reason, 'Every question has an answer to use.');
  assert.equal(p.summary, 'Buyers can save a card and pay with one tap.');
  assert.equal(p.problem, 'Buyers type their card number every time they pay.');
  assert.equal(p.priority, 'High, now');
  assert.deepEqual(p.behaviours, [{ id: 'R-1', title: 'Save a card' }, { id: 'R-2', title: 'Remove a card' }, { id: 'R-3', title: 'Copy link' }]);
  assert.deepEqual(p.use_cases, [{ id: 'U-1', title: 'Pay with a saved card' }, { id: 'U-2', title: 'Remove a card' }]);
  assert.deepEqual(p.questions, [
    { id: 'Q-1', question: 'How many cards can a buyer save?', blocks: true, answer: 'Five.' },
    { id: 'Q-2', question: 'Does a refund remove the card?', blocks: false, answer: 'No, it stays.' },
  ]);
});

test('parsePrd on a minimal PRD has no state, priority or questions', () => {
  const p = parsePrd(MINIMAL);
  assert.equal(p.title, 'Tiny');
  assert.equal(p.state, null);
  assert.equal(p.state_reason, '');
  assert.equal(p.priority, null);
  assert.deepEqual(p.questions, []);
  assert.deepEqual(p.behaviours, [{ id: 'R-1', title: 'Only one' }]);
  assert.deepEqual(p.use_cases, []);
  assert.equal(p.summary, '');
});

test('parsePrd copes with no State line, a missing Open questions section, and odd table spacing', () => {
  const noState = parsePrd(PRD.replace(/\*\*State:\*\*.*\n/, ''));
  assert.equal(noState.state, null);
  assert.equal(noState.title, 'Saved cards');
  assert.equal(parsePrd(PRD.slice(0, PRD.indexOf('## Open questions'))).questions.length, 0);
  const odd = parsePrd(`${MINIMAL}\n## Open questions  \n\n|#|Question|Blocks the build?|Answer to use if nobody replies|\n|:--|---|:-:|---|\n|  Q-7 |   Why?  |  YES, probably  |  Because.\n| Q-8 | No third cell |\n`);
  assert.deepEqual(odd.questions, [
    { id: 'Q-7', question: 'Why?', blocks: true, answer: 'Because.' },
    { id: 'Q-8', question: 'No third cell', blocks: false, answer: '' },
  ]);
});

test('parsePrd handles trailing spaces on headings, CRLF, and states in other shapes', () => {
  const p = parsePrd('# Name  \r\n\r\n**State: Draft.**\r\n\r\n## Behaviours   \r\n\r\n### R-4 Four   \r\n');
  assert.equal(p.title, 'Name');
  assert.equal(p.state, 'Draft');
  assert.deepEqual(p.behaviours, [{ id: 'R-4', title: 'Four' }]);
  assert.equal(parsePrd('# T\n\n**State:** Unknown thing.\n').state, null);
});

test('parsePrd ignores R-n headings inside a code fence, and never throws', () => {
  const p = parsePrd(`${MINIMAL}\n\`\`\`\n### R-9 Not real\n\`\`\`\n\n~~~\n### R-8 Nor this\n~~~\n`);
  assert.deepEqual(p.behaviours.map((b) => b.id), ['R-1']);
  for (const odd of ['', '\u0000', '|||', '## Behaviours', '# \n## Open questions\n|', null, undefined]) {
    assert.doesNotThrow(() => parsePrd(odd));
  }
  // An R-n heading outside the Behaviours section is not a behaviour.
  assert.deepEqual(parsePrd('## Notes\n\n### R-1 Stray\n').behaviours, []);
});

// ---- init --from ----

test('init --from a file: request is the title, copy is frozen, run.json and printed JSON hold the facts', () => {
  const { file } = prdFile();
  const r = init(['--from', file]);
  assert.equal(r.code, 0, r.stderr);
  const run = JSON.parse(readFileSync(join(r.json.run_dir, 'run.json'), 'utf8'));
  assert.equal(readFileSync(join(r.json.run_dir, 'request.md'), 'utf8'), 'Saved cards\n');
  assert.equal(readFileSync(join(r.json.run_dir, 'prd.md'), 'utf8'), PRD);
  assert.deepEqual(run.prd, { source: resolve(file), sha256: sha(join(r.json.run_dir, 'prd.md')), state: 'Ready to build', title: 'Saved cards' });
  assert.deepEqual(Object.keys(r.json).sort(), ['checklists', 'prd', 'run_dir', 'run_id']);
  assert.deepEqual(r.json.prd, {
    title: 'Saved cards', state: 'Ready to build', state_reason: 'Every question has an answer to use.', priority: 'High, now',
    behaviours: [{ id: 'R-1', title: 'Save a card' }, { id: 'R-2', title: 'Remove a card' }, { id: 'R-3', title: 'Copy link' }],
    use_cases: [{ id: 'U-1', title: 'Pay with a saved card' }, { id: 'U-2', title: 'Remove a card' }],
    open_questions: 2, blocking_questions: 1, mocks: 0, gap_ids: ['G-1', 'G-2'],
  });
  // Editing the original afterwards does not change the run's copy.
  writeFileSync(file, 'changed\n');
  assert.equal(readFileSync(join(r.json.run_dir, 'prd.md'), 'utf8'), PRD);
  assert.equal(sha(join(r.json.run_dir, 'prd.md')), run.prd.sha256);
});

test('init --from a folder takes prd.md; --request wins for the request text', () => {
  const { dir } = prdFile();
  const r = init(['--from', dir, '--request', 'My own words']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(readFileSync(join(r.json.run_dir, 'request.md'), 'utf8'), 'My own words\n');
  assert.equal(JSON.parse(readFileSync(join(r.json.run_dir, 'run.json'), 'utf8')).prd.title, 'Saved cards');
  // A PRD with no title works when a request is given.
  const noTitle = prdFile('## Behaviours\n\n### R-1 One\n');
  const ok = init(['--from', noTitle.file, '--request', 'Words']);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.json.prd.title, 'Words');
});

test('init --from a folder copies only safe mock files into prd-mocks/', () => {
  const { dir } = prdFile();
  const outside = tmpDir();
  writeFileSync(join(outside, 'secret.png'), 'secret');
  writeFileSync(join(dir, 'home.html'), '<p>home</p>');
  writeFileSync(join(dir, 'Shot.PNG'), 'png');
  writeFileSync(join(dir, 'notes.txt'), 'skip');
  writeFileSync(join(dir, 'run.sh'), 'skip');
  symlinkSync(join(outside, 'secret.png'), join(dir, 'link.png'));
  mkdirSync(join(dir, 'mocks', 'nested'), { recursive: true });
  writeFileSync(join(dir, 'mocks', 'cart.svg'), '<svg/>');
  writeFileSync(join(dir, 'mocks', 'home.html'), '<p>second home</p>');
  writeFileSync(join(dir, 'mocks', 'nested', 'deep.png'), 'deep');
  const r = init(['--from', dir]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.prd.mocks, 3);
  const got = readdirSync(join(r.json.run_dir, 'prd-mocks')).sort();
  assert.deepEqual(got, ['Shot.PNG', 'cart.svg', 'home.html']);
  assert.equal(readFileSync(join(r.json.run_dir, 'prd-mocks', 'home.html'), 'utf8'), '<p>home</p>');
  assert.ok(!existsSync(join(r.json.run_dir, 'prd-mocks', 'deep.png')));
  assert.ok(!existsSync(join(r.json.run_dir, 'secret.png')));
  assert.deepEqual(readdirSync(r.json.run_dir).filter((n) => n.endsWith('.png')), []);
});

test('init --from does not copy the PRD\'s own page as a mock', () => {
  const { dir } = prdFile();
  writeFileSync(join(dir, 'prd.html'), '<p>page</p>');
  writeFileSync(join(dir, 'PRD.HTML'), '<p>page</p>');
  writeFileSync(join(dir, 'mock-banner.html'), '<p>banner</p>');
  const r = init(['--from', dir]);
  assert.equal(r.json.prd.mocks, 1);
  assert.deepEqual(readdirSync(join(r.json.run_dir, 'prd-mocks')), ['mock-banner.html']);
});

test('init --from stops at 40 mock files', () => {
  const { dir } = prdFile();
  for (let i = 0; i < 45; i++) writeFileSync(join(dir, `m${String(i).padStart(2, '0')}.png`), 'x');
  const r = init(['--from', dir]);
  assert.equal(r.json.prd.mocks, 40);
  assert.equal(readdirSync(join(r.json.run_dir, 'prd-mocks')).length, 40);
});

test('init --from refuses a bad source in one line and leaves no run behind', () => {
  const runsOf = () => (existsSync(join(process.env.FACTORY_HOME, 'runs')) ? readdirSync(join(process.env.FACTORY_HOME, 'runs')).flatMap((d) => readdirSync(join(process.env.FACTORY_HOME, 'runs', d))) : []);
  const before = runsOf().length;
  const refuse = (args, re) => {
    const r = init(args);
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.stderr.trim(), re);
    assert.equal(r.stderr.trim().split('\n').length, 1, r.stderr);
  };
  refuse(['--from', join(tmpDir(), 'missing.md')], /no such file or folder/);
  refuse(['--from', tmpDir()], /the folder has no prd\.md/);
  const big = tmpDir();
  writeFileSync(join(big, 'prd.md'), `# Big\n\n## Behaviours\n\n### R-1 x\n${'a'.repeat(1024 * 1024 + 1)}`);
  refuse(['--from', big], /larger than 1 MB/);
  refuse(['--from', prdFile('## Behaviours\n\n### R-1 One\n').file], /no "# " title; pass --request/);
  refuse(['--from', prdFile('# Notes\n\nJust prose.\n').file], /does not look like a PRD/);
  refuse(['--from', prdFile('# Notes\n\n## Behaviours\n\nNo R headings.\n').file], /does not look like a PRD/);
  refuse(['--from', prdFile('# Notes\n\n## Behaviours\n\n```\n### R-1 In a fence\n```\n').file], /does not look like a PRD/);
  refuse(['--from'], /--from needs the path/);
  refuse([], /--request <text> or --from/);
  assert.equal(runsOf().length, before);
});

test('init without --from prints the same keys as before and writes no prd files', () => {
  const r = init(['--request', 'Plain request']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(Object.keys(r.json), ['run_id', 'run_dir', 'checklists']);
  assert.ok(!existsSync(join(r.json.run_dir, 'prd.md')));
  assert.equal('prd' in JSON.parse(readFileSync(join(r.json.run_dir, 'run.json'), 'utf8')), false);
  assert.ok(!existsSync(join(r.json.run_dir, 'gaps.json')));
});

// ---- the open questions are gaps ----

function traceFor(ids) { return Object.fromEntries(ids.map((i) => [i, { requirements: ['R-1'] }])); }

test('open questions become gaps, lock refuses while they are open, and gap close lets it go on', () => {
  const r = init(['--from', prdFile().file]);
  const dir = r.json.run_dir;
  const gaps = loadGaps(dir);
  assert.equal(gaps.length, 2);
  assert.deepEqual(gaps.map((g) => [g.id, g.perspective, g.about, g.missing, g.default, g.blocks, g.state]), [
    ['G-1', 'prd', 'Q-1', 'How many cards can a buyer save?', 'Five.', true, 'open'],
    ['G-2', 'prd', 'Q-2', 'Does a refund remove the card?', 'No, it stays.', false, 'open'],
  ]);
  writeFileSync(join(dir, 'spec.md'), SPEC);
  writeFileSync(join(dir, 'scenarios.json'), JSON.stringify([S1, S2]));
  writeFileSync(join(dir, 'design.md'), DESIGN);
  writeFileSync(join(dir, 'prd-trace.json'), JSON.stringify({ 'R-1': { requirements: ['R-1'] }, 'R-2': { requirements: ['R-2'] }, 'R-3': { left_out: 'Later release.' } }));
  const refused = factory(['lock', '--run', dir]);
  assert.equal(refused.code, 1);
  assert.deepEqual(refused.json.gaps, ['G-1', 'G-2']);
  assert.deepEqual(refused.json.findings, []);
  assert.equal(factory(['gap', 'close', 'G-1', '--by', 'default', '--reason', 'Five is fine', '--run', dir]).code, 0);
  assert.equal(factory(['lock', '--run', dir]).json.gaps.length, 1);
  assert.equal(factory(['gap', 'close', 'G-2', '--by', 'out-of-scope', '--reason', 'Not now', '--run', dir]).code, 0);
  const done = factory(['lock', '--run', dir]);
  assert.equal(done.code, 0, done.stderr);
  assert.ok(done.json.files.includes('prd.md') && done.json.files.includes('prd-trace.json'));
});

test('a PRD with no open questions makes no gaps file', () => {
  const r = init(['--from', prdFile(MINIMAL).file]);
  assert.deepEqual(r.json.prd.gap_ids, []);
  assert.equal(r.json.prd.open_questions, 0);
  assert.ok(!existsSync(join(r.json.run_dir, 'gaps.json')));
});

// ---- the trace ----

function traceRun({ trace, prd = PRD, spec = SPEC, format1 = false } = {}) {
  const dir = seedRun(repo, { spec, scenarios: [S1, S2], format1 });
  writeFileSync(join(dir, 'prd.md'), prd);
  if (trace !== undefined) writeFileSync(join(dir, 'prd-trace.json'), typeof trace === 'string' ? trace : JSON.stringify(trace));
  return dir;
}
const codes = (dir) => validateSpec(dir, PROFILE).map((f) => [f.code, f.id]);
const GOOD = { 'R-1': { requirements: ['R-1', 'R-2'] }, 'R-2': { requirements: ['R-2'] }, 'R-3': { left_out: 'Moved to a later release.' } };

test('a clean trace produces no finding, and an unused spec requirement is allowed', () => {
  assert.deepEqual(codes(traceRun({ trace: GOOD })), []);
  assert.deepEqual(codes(traceRun({ trace: { ...GOOD, 'R-2': { requirements: ['R-1'] } } })), []);
});

test('prd-trace-missing', () => {
  assert.deepEqual(codes(traceRun()), [['prd-trace-missing', null]]);
});

test('prd-trace-invalid: not JSON, not an object, or a bad entry', () => {
  assert.deepEqual(codes(traceRun({ trace: '{nope' })), [['prd-trace-invalid', 'prd-trace.json']]);
  assert.deepEqual(codes(traceRun({ trace: '[]' })), [['prd-trace-invalid', 'prd-trace.json']]);
  assert.deepEqual(codes(traceRun({ trace: 'null' })), [['prd-trace-invalid', 'prd-trace.json']]);
  const bad = [
    {}, { requirements: ['R-1'], left_out: 'x' }, { requirements: [] }, { requirements: 'R-1' }, { requirements: [1] }, { requirements: [''] },
    { left_out: '' }, { left_out: '  ' }, { left_out: 5 }, 'R-1', null, [],
  ];
  for (const entry of bad) {
    assert.deepEqual(codes(traceRun({ trace: { ...GOOD, 'R-1': entry } })), [['prd-trace-invalid', 'R-1']], JSON.stringify(entry));
  }
  assert.equal(traceEntryProblem({ requirements: ['R-1'] }), null);
  assert.equal(traceEntryProblem({ left_out: 'Because.' }), null);
});

test('prd-behaviour-untraced: one finding per id', () => {
  assert.deepEqual(codes(traceRun({ trace: { 'R-1': GOOD['R-1'] } })), [['prd-behaviour-untraced', 'R-2'], ['prd-behaviour-untraced', 'R-3']]);
});

test('prd-trace-unknown-behaviour and prd-trace-unknown-requirement', () => {
  assert.deepEqual(codes(traceRun({ trace: { ...GOOD, 'R-9': { left_out: 'x' } } })), [['prd-trace-unknown-behaviour', 'R-9']]);
  assert.deepEqual(codes(traceRun({ trace: { ...GOOD, 'R-2': { requirements: ['R-2', 'R-7'] } } })), [['prd-trace-unknown-requirement', 'R-2']]);
});

test('a run without prd.md, and a format 1 run, are not checked for a trace', () => {
  assert.deepEqual(codes(seedRun(repo, { spec: SPEC, scenarios: [S1, S2] })), []);
  assert.deepEqual(codes(traceRun({ format1: true, spec: 'no requirements here' })), []);
});

// ---- the lock ----

test('the lock covers prd.md and prd-trace.json, and a run without them is unaffected', () => {
  const dir = seedRun(repo, { spec: SPEC, scenarios: [S1, S2], design: DESIGN });
  writeFileSync(join(dir, 'prd.md'), PRD);
  writeFileSync(join(dir, 'prd-trace.json'), JSON.stringify(GOOD));
  const r = factory(['lock', '--run', dir]);
  assert.equal(r.code, 0, r.stderr);
  const lock = JSON.parse(readFileSync(join(dir, 'lock.json'), 'utf8'));
  assert.ok(lock.files['prd.md'] && lock.files['prd-trace.json']);
  assert.deepEqual(verifyLock(dir), { ok: true, changed: [] });
  writeFileSync(join(dir, 'prd-trace.json'), JSON.stringify({ ...GOOD, 'R-3': { left_out: 'Edited.' } }));
  assert.deepEqual(verifyLock(dir), { ok: false, changed: ['prd-trace.json'] });
  writeFileSync(join(dir, 'prd-trace.json'), JSON.stringify(GOOD));
  writeFileSync(join(dir, 'prd.md'), `${PRD}\nmore\n`);
  assert.deepEqual(verifyLock(dir), { ok: false, changed: ['prd.md'] });

  const plain = seedRun(repo, { spec: SPEC, scenarios: [S1, S2], design: DESIGN, lock: true });
  const plainLock = JSON.parse(readFileSync(join(plain, 'lock.json'), 'utf8'));
  assert.equal('prd.md' in plainLock.files, false);
  assert.equal('prd-trace.json' in plainLock.files, false);
  assert.deepEqual(verifyLock(plain), { ok: true, changed: [] });
});

// ---- the page ----

const page = (dir) => readFileSync(renderPage(dir), 'utf8');
const count = (s, re) => (s.match(re) || []).length;
const block = (html, id) => {
  const m = new RegExp(`<(section|details|article|div) [^>]*id="${id}"`).exec(html);
  if (!m) return null;
  const re = new RegExp(`<${m[1]}[\\s>]|</${m[1]}>`, 'g');
  re.lastIndex = m.index;
  let depth = 0;
  for (let t = re.exec(html); t; t = re.exec(html)) {
    depth += t[0].startsWith('</') ? -1 : 1;
    if (depth === 0) return html.slice(m.index, re.lastIndex);
  }
  return null;
};
const sc = (o) => ({ id: 'S-1', title: 't', kind: 'happy', given: 'g', when: 'w', then: ['t'], check: { checker: 'cmd', ref: 'true' }, covers: ['R-1', 'R-2'], ...o });
const pageRun = (o = {}) => writeRun({ spec: SPEC, scenarios: [sc()], prd: PRD, prdTrace: GOOD, ...o });

test('the header line names the PRD, its state as a chip, and its priority', () => {
  const html = page(pageRun());
  assert.match(html, /<\/h1>\n<p class="counts">From the PRD "Saved cards" · <span class="tag">Ready to build<\/span> · Priority: High, now<\/p>/);
  const bare = page(pageRun({ prd: MINIMAL, prdTrace: {} }));
  assert.match(bare, /<p class="counts">From the PRD "Tiny"<\/p>/);
});

test('the From the PRD section sits after At a glance and before Behaviour by surface, with a nav entry', () => {
  const html = page(sampleRun(6, { surfaces: true, prd: PRD, prdTrace: { 'R-1': { requirements: ['R-1'] } } }));
  const at = ['id="glance"', 'id="prd"', 'id="surfaces"', 'id="requirements"'].map((x) => html.indexOf(x));
  assert.ok(at.every((n) => n > 0), JSON.stringify(at));
  assert.deepEqual([...at].sort((a, b) => a - b), at);
  assert.match(html, /<nav>.*<a href="#glance">At a glance<\/a><a href="#prd">PRD<\/a><a href="#surfaces">/);
  assert.match(block(html, 'prd'), /<h2>From the PRD<\/h2>/);
});

test('each behaviour shows links to its requirements, a Left out reason, or a flagged Not traced', () => {
  const trace = { 'R-1': { requirements: ['R-1', 'R-2'] }, 'R-3': { left_out: 'Moved to a later release.' } };
  const html = page(pageRun({ prdTrace: trace }));
  const b = block(html, 'prd');
  assert.match(b, /<td><strong>R-1<\/strong> Save a card<\/td><td><a href="#R-1">R-1<\/a>, <a href="#R-2">R-2<\/a><\/td>/);
  assert.match(b, /<td><strong>R-2<\/strong> Remove a card<\/td><td><span class="tag blocks gap">⚠ Not traced<\/span><\/td>/);
  assert.match(b, /<td><strong>R-3<\/strong> Copy link<\/td><td>Left out: Moved to a later release\.<\/td>/);
  assert.match(b, /<div class="tw"><table>/);
  for (const m of b.matchAll(/href="#([^"]+)"/g)) assert.ok(html.includes(`id="${m[1]}"`), m[1]);
});

test('a missing or invalid trace still renders the section, every row Not traced', () => {
  for (const prdTrace of [undefined, '{nope', '[]', { 'R-1': { requirements: [] }, 'R-2': 5, 'R-3': { left_out: '' } }]) {
    const b = block(page(pageRun({ prdTrace })), 'prd');
    assert.equal(count(b, /Not traced/g), 3, JSON.stringify(prdTrace));
    assert.doesNotMatch(b, /Left out/);
  }
  assert.match(block(page(pageRun({ prdTrace: undefined })), 'prd'), /prd-trace\.json is missing or could not be read/);
  assert.doesNotMatch(block(page(pageRun()), 'prd'), /could not be read/);
});

test('a requirement the spec does not have is shown as text, not as a link', () => {
  const b = block(page(pageRun({ prdTrace: { ...GOOD, 'R-2': { requirements: ['R-7'] } } })), 'prd');
  assert.match(b, /<td>R-7<\/td>/);
  assert.doesNotMatch(b, /href="#R-7"/);
});

test('the page keeps its rules with a PRD: escaped text, no script, no duplicate ids, balanced tags', () => {
  const bad = '<img src=x onerror=1>';
  const reason = 'It said "no" & <b>stop</b>\'s';
  const prd = PRD.replace('# Saved cards', `# ${bad}`).replace('### R-3 Copy link', `### R-3 ${bad}`);
  const html = page(pageRun({ prd, prdTrace: { ...GOOD, 'R-3': { left_out: reason }, 'R-2': { requirements: [bad] } } }));
  assert.equal(count(html, /<img/gi), 0);
  assert.equal(count(html, /<script/gi), 0);
  assert.ok(html.includes('From the PRD "&lt;img src=x onerror=1&gt;"'));
  assert.ok(html.includes('Left out: It said &quot;no&quot; &amp; &lt;b&gt;stop&lt;/b&gt;&#39;s'));
  const ids = [...html.matchAll(/\sid="([^"]*)"/g)].map((m) => m[1]);
  assert.deepEqual(ids.filter((x, i) => ids.indexOf(x) !== i), []);
  for (const id of ids) assert.match(id, /^[\w.-]+$/);
  for (const m of html.matchAll(/\shref="#([^"]*)"/g)) assert.match(m[1], /^[\w.-]*$/);
  for (const tag of ['details', 'section', 'article', 'table', 'div', 'p']) {
    assert.equal(count(html, new RegExp(`<${tag}[\\s>]`, 'g')), count(html, new RegExp(`</${tag}>`, 'g')), tag);
  }
});

test('a run without prd.md renders with no PRD line, section or nav entry', () => {
  const html = page(writeRun({ spec: SPEC, scenarios: [sc()] }));
  assert.doesNotMatch(html, /From the PRD|id="prd"|href="#prd"/);
  assert.match(html, /<\/h1>\n<section id="summary"/);
});
