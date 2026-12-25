import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { tmpRepo, factory, seedRun, SPEC, S1, S2, DESIGN, BASE_PROFILE } from './helpers.mjs';
import { writeRun } from './sample-run.mjs';
import { parsePrd } from '../lib/prd.mjs';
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

// ---- init --from ----

test('init --from a file: request is the title, copy is frozen, run.json and printed JSON hold the facts', () => {
  const { file } = prdFile();
  const r = init(['--from', file]);
  assert.equal(r.code, 0, r.stderr);
  const run = JSON.parse(readFileSync(join(r.json.run_dir, 'run.json'), 'utf8'));
  assert.equal(readFileSync(join(r.json.run_dir, 'request.md'), 'utf8'), 'Saved cards\n');
  assert.equal(readFileSync(join(r.json.run_dir, 'source.md'), 'utf8'), PRD);
  assert.deepEqual(run.source, { path: resolve(file), sha256: sha(join(r.json.run_dir, 'source.md')), title: 'Saved cards', kind: 'prd', state: 'Ready to build' });
  assert.deepEqual(Object.keys(r.json).sort(), ['checklists', 'run_dir', 'run_id', 'source']);
  assert.deepEqual(r.json.source, {
    title: 'Saved cards', state: 'Ready to build', state_reason: 'Every question has an answer to use.', priority: 'High, now',
    behaviours: [{ id: 'R-1', title: 'Save a card' }, { id: 'R-2', title: 'Remove a card' }, { id: 'R-3', title: 'Copy link' }],
    use_cases: [{ id: 'U-1', title: 'Pay with a saved card' }, { id: 'U-2', title: 'Remove a card' }],
    open_questions: 2, blocking_questions: 1, files: 0, documents: [], gap_ids: ['G-1', 'G-2'],
    kind: 'prd', words: PRD.split(/\s+/).filter(Boolean).length, has_summary: true, has_problem: true,
  });
  // Editing the original afterwards does not change the run's copy.
  writeFileSync(file, 'changed\n');
  assert.equal(readFileSync(join(r.json.run_dir, 'source.md'), 'utf8'), PRD);
  assert.equal(sha(join(r.json.run_dir, 'source.md')), run.source.sha256);
});

test('init --from a folder copies only safe mock files into source-files/', () => {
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
  assert.equal(r.json.source.files, 4);
  const got = readdirSync(join(r.json.run_dir, 'source-files')).sort();
  assert.deepEqual(got, ['Shot.PNG', 'cart.svg', 'home.html', 'notes.txt']);
  assert.equal(readFileSync(join(r.json.run_dir, 'source-files', 'home.html'), 'utf8'), '<p>home</p>');
  assert.ok(!existsSync(join(r.json.run_dir, 'source-files', 'deep.png')));
  assert.ok(!existsSync(join(r.json.run_dir, 'secret.png')));
  assert.deepEqual(readdirSync(r.json.run_dir).filter((n) => n.endsWith('.png')), []);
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
  refuse(['--from', tmpDir()], /the folder has no \.md or \.txt file/);
  const empty = tmpDir();
  writeFileSync(join(empty, 'notes.md'), '  \n');
  writeFileSync(join(empty, 'pic.png'), 'x');
  refuse(['--from', empty], /the folder has no \.md or \.txt file/);
  const big = tmpDir();
  writeFileSync(join(big, 'prd.md'), `# Big\n\n## Behaviours\n\n### R-1 x\n${'a'.repeat(1024 * 1024 + 1)}`);
  refuse(['--from', join(big, 'prd.md')], /larger than 1 MB/);
  const bin = tmpDir();
  writeFileSync(join(bin, 'a.pdf'), Buffer.from([0x25, 0x50, 0, 0x44]));
  refuse(['--from', join(bin, 'a.pdf')], /not a text file; save its text to a file and pass that/);
  refuse(['--from', prdFile('  \n\n').file], /the file is empty/);
  refuse(['--from'], /--from needs the path/);
  refuse([], /--request <text> or --from/);
  assert.equal(runsOf().length, before);
});

// ---- the open questions are gaps ----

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
  assert.ok(done.json.files.includes('source.md') && done.json.files.includes('prd-trace.json'));
});

// ---- the trace ----

function traceRun({ trace, prd = PRD, spec = SPEC, format1 = false } = {}) {
  const dir = seedRun(repo, { spec, scenarios: [S1, S2], format1 });
  writeFileSync(join(dir, 'source.md'), prd);
  if (trace !== undefined) writeFileSync(join(dir, 'prd-trace.json'), typeof trace === 'string' ? trace : JSON.stringify(trace));
  return dir;
}
const codes = (dir) => validateSpec(dir, PROFILE).map((f) => [f.code, f.id]);
const GOOD = { 'R-1': { requirements: ['R-1', 'R-2'] }, 'R-2': { requirements: ['R-2'] }, 'R-3': { left_out: 'Moved to a later release.' } };

test('prd-trace-missing', () => {
  assert.deepEqual(codes(traceRun()), [['prd-trace-missing', null]]);
});

test('prd-behaviour-untraced: one finding per id', () => {
  assert.deepEqual(codes(traceRun({ trace: { 'R-1': GOOD['R-1'] } })), [['prd-behaviour-untraced', 'R-2'], ['prd-behaviour-untraced', 'R-3']]);
});

test('prd-trace-unknown-behaviour and prd-trace-unknown-requirement', () => {
  assert.deepEqual(codes(traceRun({ trace: { ...GOOD, 'R-9': { left_out: 'x' } } })), [['prd-trace-unknown-behaviour', 'R-9']]);
  assert.deepEqual(codes(traceRun({ trace: { ...GOOD, 'R-2': { requirements: ['R-2', 'R-7'] } } })), [['prd-trace-unknown-requirement', 'R-2']]);
});

// ---- the lock ----

test('the lock covers source.md and prd-trace.json, and a run without them is unaffected', () => {
  const dir = seedRun(repo, { spec: SPEC, scenarios: [S1, S2], design: DESIGN });
  writeFileSync(join(dir, 'source.md'), PRD);
  writeFileSync(join(dir, 'prd-trace.json'), JSON.stringify(GOOD));
  const r = factory(['lock', '--run', dir]);
  assert.equal(r.code, 0, r.stderr);
  const lock = JSON.parse(readFileSync(join(dir, 'lock.json'), 'utf8'));
  assert.ok(lock.files['source.md'] && lock.files['prd-trace.json']);
  assert.deepEqual(verifyLock(dir), { ok: true, changed: [] });
  writeFileSync(join(dir, 'prd-trace.json'), JSON.stringify({ ...GOOD, 'R-3': { left_out: 'Edited.' } }));
  assert.deepEqual(verifyLock(dir), { ok: false, changed: ['prd-trace.json'] });
  writeFileSync(join(dir, 'prd-trace.json'), JSON.stringify(GOOD));
  writeFileSync(join(dir, 'source.md'), `${PRD}\nmore\n`);
  assert.deepEqual(verifyLock(dir), { ok: false, changed: ['source.md'] });

  const plain = seedRun(repo, { spec: SPEC, scenarios: [S1, S2], design: DESIGN, lock: true });
  const plainLock = JSON.parse(readFileSync(join(plain, 'lock.json'), 'utf8'));
  assert.equal('source.md' in plainLock.files, false);
  assert.equal('prd-trace.json' in plainLock.files, false);
  assert.deepEqual(verifyLock(plain), { ok: true, changed: [] });
});

// ---- the page ----

const page = (dir) => readFileSync(renderPage(dir), 'utf8');
const count = (s, re) => (s.match(re) || []).length;
const sc = (o) => ({ id: 'S-1', title: 't', kind: 'happy', given: 'g', when: 'w', then: ['t'], check: { checker: 'cmd', ref: 'true' }, covers: ['R-1', 'R-2'], ...o });
const pageRun = (o = {}) => writeRun({ spec: SPEC, scenarios: [sc()], source: PRD, prdTrace: GOOD, ...o });

test('the page keeps its rules with a PRD: escaped text, no script, no duplicate ids, balanced tags', () => {
  const bad = '<img src=x onerror=1>';
  const reason = 'It said "no" & <b>stop</b>\'s';
  const prd = PRD.replace('# Saved cards', `# ${bad}`).replace('### R-3 Copy link', `### R-3 ${bad}`);
  const html = page(pageRun({ source: prd, prdTrace: { ...GOOD, 'R-3': { left_out: reason }, 'R-2': { requirements: [bad] } } }));
  assert.equal(count(html, /<img/gi), 0);
  assert.equal(count(html, /<script/gi), 0);
  assert.ok(html.includes('Started from "&lt;img src=x onerror=1&gt;"'));
  assert.ok(html.includes('Left out: It said &quot;no&quot; &amp; &lt;b&gt;stop&lt;/b&gt;&#39;s'));
  const ids = [...html.matchAll(/\sid="([^"]*)"/g)].map((m) => m[1]);
  assert.deepEqual(ids.filter((x, i) => ids.indexOf(x) !== i), []);
  for (const id of ids) assert.match(id, /^[\w.-]+$/);
  for (const m of html.matchAll(/\shref="#([^"]*)"/g)) assert.match(m[1], /^[\w.-]*$/);
  for (const tag of ['details', 'section', 'article', 'table', 'div', 'p']) {
    assert.equal(count(html, new RegExp(`<${tag}[\\s>]`, 'g')), count(html, new RegExp(`</${tag}>`, 'g')), tag);
  }
});
