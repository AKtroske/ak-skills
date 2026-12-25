import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

// ---- the page ----

const SPECP = '# T\n\n## R-1 x\ntext\n';
const G = (n, o = {}) => ({ id: `G-${n}`, perspective: 'checks', about: 'R-1', missing: `missing ${n}`, default: `default ${n}`, blocks: false, impact: 'owner', state: 'closed', closed_by: 'default', reason: '', ...o });
const settled = (n, about) => G(n, { about, impact: 'detail', closed_by: 'default', settled: true, reason: `settled without asking: default ${n}` });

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
