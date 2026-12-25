import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpRepo, factory, seedRun, task, tasksFile, LOCKED, openPlannerDispatch } from './helpers.mjs';
import { writeRun, sampleRun } from './sample-run.mjs';
import { mdToHtml } from '../lib/md.mjs';
import { graphSvg } from '../lib/diagram.mjs';
import { renderPage } from '../lib/render.mjs';

const repo = tmpRepo({ 'a.txt': 'x' });
const page = (runDir) => readFileSync(renderPage(runDir), 'utf8');
// The balanced element with the given id, tag included.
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
const GAP = (o) => ({ id: 'G-1', perspective: 'experience', about: 'R-2', missing: 'what an empty list says', default: 'show "No requests"', blocks: false, state: 'closed', closed_by: 'default', reason: '', ...o });
const SPEC1 = '# T\n\n## R-1 x\ntext\n';
const SC1 = { id: 'S-1', title: 'one', kind: 'happy', given: 'a', when: 'b', then: ['c'], check: { checker: 'cmd', ref: 'true' } };

// Replaced: the old "Assumptions"/"Gaps" section tests, the script-block tests, the old
// design/tasks/summary/unparsable tests; each has an equivalent below for the new structure.

test('the page makes no external request, has no script, and carries a policy', () => {
  const run = writeRun({ spec: SPEC1, scenarios: [SC1], gaps: [GAP()], tasks: { tasks: [{ id: 'T-001', title: 'a' }] }, decisions: '## D-1\nchose a thing\n' });
  const html = page(run);
  assert.doesNotMatch(html, /https?:\/\//);
  assert.doesNotMatch(html, /<link\b/);
  assert.doesNotMatch(html, /\ssrc=/);
  assert.doesNotMatch(html, /url\(|@import/);
  assert.doesNotMatch(html, /<script/i);
  assert.match(html, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">/);
  assert.match(html, /prefers-color-scheme:\s*dark/);
});

test('raw html in spec.md is shown as text', () => {
  const html = page(writeRun({ spec: '# T\n\n## R-1 x\n<img src=x onerror=alert(1)>\n' }));
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('links: only http, https, mailto and same-page fragments become anchors', () => {
  assert.match(mdToHtml('[x](javascript:alert(1))'), /^<p>x<\/p>$/);
  assert.doesNotMatch(mdToHtml('[x](JaVaScRiPt:alert(1))'), /<a\b/);
  assert.doesNotMatch(mdToHtml('[x](data:text/html,hi)'), /<a\b/);
  assert.doesNotMatch(mdToHtml('[x](//e.invalid/)'), /<a\b/);
  assert.match(mdToHtml('[x](#R-1)'), /<a href="#R-1">x<\/a>/);
  assert.match(mdToHtml('[x](mailto:a@b.invalid)'), /<a href="mailto:a@b.invalid"/);
  assert.match(mdToHtml('[x](https://e.invalid/a?b=1&c=2)'), /href="https:\/\/e\.invalid\/a\?b=1&amp;c=2"/);
});

test('link text and attribute values are escaped', () => {
  const h = mdToHtml('[<b>x</b>](https://e.invalid/"onmouseover="x)');
  assert.doesNotMatch(h, /<b>/);
  assert.doesNotMatch(h, /"onmouseover="/);
});

test('a sequence block becomes an svg naming each participant once', () => {
  const h = mdToHtml('```sequence\nUser -> API: withdraw\nAPI --> User: 200\n```');
  assert.equal((h.match(/<svg\b/g) || []).length, 1);
  assert.doesNotMatch(h, /<pre>/);
  assert.equal((h.match(/>User</g) || []).length, 1);
  assert.equal((h.match(/>API</g) || []).length, 1);
  assert.match(h, />withdraw</);
  assert.match(h, />200</);
  assert.match(h, /class="ar ret"/);
});

const yOf = (svg, id) => Number(new RegExp(`<g[^>]*data-id="${id}"[^>]*>\\s*<rect[^>]*\\sy="(\\d+(?:\\.\\d+)?)"`).exec(svg)[1]);

test('graphSvg returns on a cycle', () => {
  const n = (id) => ({ id, label: id });
  const svg = graphSvg([n('A'), n('B')], [['A', 'B'], ['B', 'A']]);
  assert.match(svg, /<svg\b/);
  assert.ok(yOf(svg, 'B') > yOf(svg, 'A'));
  assert.match(mdToHtml('```flow\nA -> B\nB -> A\nC -> C\n```'), /<svg\b/);
});

test('the design, tasks and decisions blocks appear only when their files exist', () => {
  const a = page(writeRun({ spec: SPEC1, scenarios: [SC1] }));
  for (const id of ['design', 'tasks', 'decisions', 'decided', 'settled', 'reference']) assert.equal(block(a, id), null, id);
  assert.ok(block(a, 'requirements'));
  const b = page(sampleRun());
  assert.match(block(b, 'design'), /Item page/);
  assert.match(block(b, 'tasks'), /<svg\b/);
  assert.match(block(b, 'tasks'), /Tasks \(3\)/);
  assert.match(block(b, 'decisions'), /Decisions \(1\)/);
  assert.match(block(b, 'decisions'), /Use a list/);
});

test('factory render prints the page and no next field, and writes only spec.html', () => {
  const run = seedRun(repo, { ...LOCKED, lock: false });
  const r = factory(['render', '--run', run]);
  assert.equal(r.code, 0);
  assert.deepEqual(Object.keys(r.json), ['page']);
  assert.equal(r.json.page, join(run, 'spec.html'));
  assert.ok(existsSync(r.json.page));
  assert.equal(existsSync(join(run, 'actions.jsonl')), false);
});

test('validate tasks renders the page, and a render failure does not fail it', () => {
  const run = seedRun(repo, { ...LOCKED, tasks: tasksFile([task('T-001')]), validated: false });
  const ok = factory(['validate', 'tasks', '--run', run]);
  assert.equal(ok.code, 0);
  assert.match(readFileSync(join(run, 'spec.html'), 'utf8'), /T-001/);
  assert.equal(ok.json.render_error, undefined);
  // A directory where the page goes makes the write fail.
  const run2 = seedRun(repo, { ...LOCKED, tasks: tasksFile([task('T-001')]), validated: false });
  factory(['validate', 'tasks', '--run', run2]);
  rmSync(join(run2, 'spec.html')); mkdirSync(join(run2, 'spec.html'));
  openPlannerDispatch(run2);
  const bad = factory(['validate', 'tasks', '--run', run2]);
  assert.equal(bad.code, 0);
  assert.equal(bad.json.ok, true);
  assert.equal(typeof bad.json.render_error, 'string');
});

// ---- fix round 1 ----

test('mdToHtml returns on random input built from markup characters', () => {
  let seed = 12345;
  const rnd = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const chars = ['`', '#', '|', '-', '*', '_', '[', ']', '(', ')', '<', '>', ':', '\n', ' ', 'a', 'b', 'R', '1', '`', '\n', '```'];
  for (let n = 0; n < 400; n++) {
    let s = '';
    const len = 1 + Math.floor(rnd() * 60);
    for (let k = 0; k < len; k++) s += chars[Math.floor(rnd() * chars.length)];
    assert.equal(typeof mdToHtml(s), 'string', JSON.stringify(s));
  }
});
