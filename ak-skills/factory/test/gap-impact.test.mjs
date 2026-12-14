import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpRepo, factory, seedRun, SPEC, S1, DESIGN } from './helpers.mjs';
import { loadGaps } from '../lib/spec.mjs';
import { renderPage } from '../lib/render.mjs';
import { writeRun } from './sample-run.mjs';

const repo = tmpRepo({ 'a.txt': 'x' });
const record = (run, gaps, perspective = 'checks') => factory(['record', 'gaps', '--perspective', perspective, '--run', run], { input: JSON.stringify({ gaps }) });
const gap = (o = {}) => ({ about: 'R-1', missing: 'm', default: 'd', blocks: false, ...o });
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

// ---- record gaps ----

test('record gaps stores impact, stores owner when it is missing, and refuses a bad value', () => {
  const run = seedRun(repo, { spec: SPEC });
  const ok = record(run, [gap({ impact: 'detail' }), gap({ impact: 'owner', blocks: true }), gap()]);
  assert.equal(ok.code, 0, ok.stderr);
  assert.deepEqual(loadGaps(run).map((g) => g.impact), ['detail', 'owner', 'owner']);
  const bad = record(run, [gap({ impact: 'minor' })]);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /impact must be one of owner, detail/);
  assert.equal(loadGaps(run).length, 3);
});

test('record gaps refuses a blocking gap with impact detail', () => {
  const run = seedRun(repo, { spec: SPEC });
  const r = record(run, [gap({ impact: 'detail', blocks: true })]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /blocking gap cannot have impact detail/);
  assert.deepEqual(loadGaps(run), []);
});

// ---- gap settle ----

test('gap settle closes detail gaps with the settled reason and flag, and leaves owner gaps open', () => {
  const run = seedRun(repo, { spec: SPEC });
  record(run, [gap({ impact: 'detail', about: 'S-1', missing: 'code for a bad id', default: 'use 404' }), gap({ impact: 'owner', missing: 'price shown' }), gap({ missing: 'no impact given' })]);
  const r = factory(['gap', 'settle', '--run', run]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json, { settled: [{ id: 'G-1', about: 'S-1', default: 'use 404' }], left_open: [], owner_open: ['G-2', 'G-3'] });
  const [a, b, c] = loadGaps(run);
  assert.equal(a.state, 'closed');
  assert.equal(a.closed_by, 'default');
  assert.equal(a.reason, 'settled without asking: use 404');
  assert.equal(a.settled, true);
  assert.equal(b.state, 'open');
  assert.equal(c.state, 'open');
  assert.equal(b.settled, undefined);
});

test('gap settle leaves a detail gap with an empty default open and says why; a second run settles nothing', () => {
  const run = seedRun(repo, { spec: SPEC });
  record(run, [gap({ impact: 'detail', default: '' }), gap({ impact: 'detail', default: 'x' })]);
  const first = factory(['gap', 'settle', '--run', run]);
  assert.deepEqual(first.json.settled.map((s) => s.id), ['G-2']);
  assert.equal(first.json.left_open.length, 1);
  assert.equal(first.json.left_open[0].id, 'G-1');
  assert.match(first.json.left_open[0].why, /default is empty/);
  assert.equal(loadGaps(run)[0].state, 'open');
  const before = readFileSync(join(run, 'gaps.json'), 'utf8');
  const second = factory(['gap', 'settle', '--run', run]);
  assert.equal(second.code, 0, second.stderr);
  assert.deepEqual(second.json.settled, []);
  assert.deepEqual(second.json.left_open.map((x) => x.id), ['G-1']);
  assert.equal(readFileSync(join(run, 'gaps.json'), 'utf8'), before);
});

test('gap settle with no gaps file settles nothing', () => {
  const run = seedRun(repo, { spec: SPEC });
  const r = factory(['gap', 'settle', '--run', run]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json, { settled: [], left_open: [], owner_open: [] });
});

// ---- lock ----

test('lock refuses while an owner gap is open and locks once owner gaps are closed and detail gaps settled', () => {
  const run = seedRun(repo, { spec: SPEC, scenarios: [S1], design: DESIGN });
  record(run, [gap({ impact: 'detail' }), gap({ impact: 'owner' })]);
  assert.equal(factory(['lock', '--run', run]).code, 1);
  factory(['gap', 'settle', '--run', run]);
  const still = factory(['lock', '--run', run]);
  assert.equal(still.code, 1);
  assert.deepEqual(still.json.gaps, ['G-2']);
  assert.equal(factory(['gap', 'close', 'G-2', '--by', 'default', '--reason', 'owner accepted', '--run', run]).code, 0);
  assert.equal(factory(['lock', '--run', run]).code, 0);
});

test('a gaps.json written before impact existed renders and locks as before', () => {
  const run = seedRun(repo, { spec: SPEC, scenarios: [S1], design: DESIGN });
  const legacy = [
    { id: 'G-1', perspective: 'experience', about: 'R-1', missing: 'empty state', default: 'show nothing', blocks: false, state: 'closed', closed_by: 'default', reason: 'owner accepted' },
    { id: 'G-2', perspective: 'checks', about: 'S-1', missing: 'weak check', default: 'tighten it', blocks: true, state: 'closed', closed_by: 'spec-changed', reason: 'tightened' },
  ];
  writeFileSync(join(run, 'gaps.json'), JSON.stringify(legacy));
  const html = page(run);
  const d = block(html, 'decided');
  assert.match(d, /Decided with you \(2\)/);
  assert.match(d, /show nothing/);
  assert.match(d, /tightened/);
  assert.equal(block(html, 'settled'), null);
  assert.equal(factory(['lock', '--run', run]).code, 0);
});

// ---- the page ----

const SPECP = '# T\n\n## R-1 x\ntext\n';
const G = (n, o = {}) => ({ id: `G-${n}`, perspective: 'checks', about: 'R-1', missing: `missing ${n}`, default: `default ${n}`, blocks: false, impact: 'owner', state: 'closed', closed_by: 'default', reason: '', ...o });
const settled = (n, about) => G(n, { about, impact: 'detail', closed_by: 'default', settled: true, reason: `settled without asking: default ${n}` });

test('Decided with you is open and Settled for you is folded; counts and group order are right', () => {
  const gaps = [
    G(1, { closed_by: 'spec-changed', reason: 'spec now says so' }), G(2, { closed_by: 'out-of-scope', reason: 'later' }), G(3),
    settled(4, 'A-2'), settled(5, 'S-3'), settled(6, 'R-2'), settled(7, 'S-1'), settled(8, 'R-10'), settled(9, null), settled(10, 'R-2'),
  ];
  const html = page(writeRun({ spec: SPECP, gaps }));
  const d = block(html, 'decided');
  assert.match(d, /Decided with you \(3\)/);
  assert.equal(count(html.slice(0, html.indexOf('id="decided"')), /<details/g), count(html.slice(0, html.indexOf('id="decided"')), /<\/details>/g));
  assert.doesNotMatch(d, /<details/);
  const s = block(html, 'settled');
  assert.match(s, /^<details id="settled"><summary>Settled for you \(7\)<\/summary>/);
  assert.match(html, /7 smaller questions were answered with the proposed default\. Open the list to check any of them\./);
  const order = ['<h4>R-2', '<h4>R-10', '<h4>S-1', '<h4>S-3', '<h4>A-2', '<h4>Not about'].map((h) => s.indexOf(h));
  assert.ok(order.every((n) => n > 0), JSON.stringify(order));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.match(d, /<td class="k">G-1<\/td>/);
  assert.match(s, /<td class="k">G-4<\/td>/);
  assert.match(d, /spec now says so/);
  assert.match(d, /left out of scope/);
  assert.match(d, /took the proposed default/);
  // The sentence sits above the fold, and the page opens with the fold closed.
  assert.ok(html.indexOf('smaller questions were answered') < html.indexOf('id="settled"'));
  assert.equal(count(html, /<details[^>]*\sopen/g), 0);
});

test('the advisory line shows at 11 owner gaps and not at 10', () => {
  const mk = (n) => Array.from({ length: n }, (_, i) => G(i + 1, i % 2 ? { state: 'open', closed_by: null } : {}));
  const at10 = block(page(writeRun({ spec: SPECP, gaps: mk(10) })), 'needs-you');
  assert.doesNotMatch(at10, /decisions from you/);
  const at11 = block(page(writeRun({ spec: SPECP, gaps: mk(11) })), 'needs-you');
  assert.match(at11, /This spec needed 11 decisions from you\. A spec that needs more than 10 is usually two specs\./);
  // Settled gaps are not the owner's and do not count.
  const withSettled = block(page(writeRun({ spec: SPECP, gaps: [...mk(10), settled(11, 'R-1'), settled(12, 'R-1')] })), 'needs-you');
  assert.doesNotMatch(withSettled, /decisions from you/);
});

test('open owner gaps come first and say so; open detail gaps are muted under them with a line', () => {
  const gaps = [
    G(1, { impact: 'detail', state: 'open', closed_by: null }),
    G(2, { state: 'open', closed_by: null }),
    G(3, { state: 'open', closed_by: null, impact: undefined, blocks: true }),
  ];
  const b = block(page(writeRun({ spec: SPECP, gaps })), 'needs-you');
  assert.ok(b.indexOf('G-3') < b.indexOf('G-2') && b.indexOf('G-2') < b.indexOf('G-1'));
  assert.equal(count(b, /your decision/g), 2);
  assert.match(b, /will be settled with their proposed defaults/);
  assert.match(b, /class="need soft"/);
});

test('hostile text in missing, default and reason is escaped and a settled gap shows once', () => {
  const bad = '<script>alert("x")</script>';
  const html = page(writeRun({ spec: SPECP, gaps: [
    G(1, { missing: `${bad}-m1`, default: `${bad}-d1`, closed_by: 'spec-changed', reason: `${bad}-r1` }),
    settled(2, 'R-1'),
    { ...settled(3, 'S-1'), missing: `${bad}-m3`, default: `${bad}-d3` },
    G(4, { state: 'open', closed_by: null, missing: `${bad}-m4`, default: `${bad}-d4` }),
  ] }));
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /alert\("x"\)/);
  assert.equal(count(html, /-m3/g), 1);
  assert.equal(count(html, /-d3/g), 1);
  assert.equal(count(html, /missing 2/g), 1);
  assert.equal(count(html, /default 2/g), 1);
  assert.equal(count(html, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;-r1/g), 1);
});
