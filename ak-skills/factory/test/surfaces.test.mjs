import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpRepo, factory, seedRun, SPEC, S1, S2, DESIGN, BASE_PROFILE } from './helpers.mjs';
import { writeRun, sampleRun, SURFACES_EXAMPLE, surfaceScenarios } from './sample-run.mjs';
import { validateSpec, loadSurfaces, SURFACE_KINDS } from '../lib/spec.mjs';
import { verifyLock } from '../lib/lock.mjs';
import { renderPage } from '../lib/render.mjs';

const repo = tmpRepo({ 'a.txt': 'x' });
const PROFILE = { ...BASE_PROFILE, plan: { design: false } };
const clone = (v) => JSON.parse(JSON.stringify(v));

// A valid format 2 run holding the example surfaces; `edit` may change them or the scenarios.
function run({ surfaces = SURFACES_EXAMPLE, scenarios = [], format1 = false, format2 = false, design, files = [] } = {}) {
  const dir = seedRun(repo, { spec: SPEC, scenarios: [S1, S2, ...surfaceScenarios(), ...scenarios], format1, design });
  if (format2) {
    const r = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
    r.spec_format = 2;
    writeFileSync(join(dir, 'run.json'), JSON.stringify(r));
  }
  if (files.length) {
    mkdirSync(join(dir, 'source-files'));
    for (const f of files) writeFileSync(join(dir, 'source-files', f), 'x');
  }
  if (surfaces !== null) writeFileSync(join(dir, 'surfaces.json'), typeof surfaces === 'string' ? surfaces : `${JSON.stringify(surfaces, null, 2)}\n`);
  return dir;
}
const codes = (dir) => validateSpec(dir, PROFILE).map((f) => [f.code, f.id]);
const extra = (o) => ({ ...surfaceScenarios()[0], id: 'S-109', ...o });
const edit = (fn) => { const s = clone(SURFACES_EXAMPLE); fn(s); return s; };

test('the example surfaces and scenarios are valid and produce no finding', () => {
  assert.deepEqual(codes(run()), []);
  assert.deepEqual(SURFACE_KINDS, ['ui', 'api', 'job', 'other']);
  assert.equal(loadSurfaces(run()).length, 2);
  assert.equal(loadSurfaces(run({ surfaces: null })), null);
});

test('surfaces-invalid: not an array, not JSON, or a broken entry', () => {
  assert.deepEqual(codes(run({ surfaces: '{}' })), [['surfaces-invalid', 'surfaces.json']]);
  assert.deepEqual(codes(run({ surfaces: '{nope' })), [['surfaces-invalid', 'surfaces.json']]);
  const bad = [
    (s) => { s[0].kind = 'screen'; },
    (s) => { s[0].states = []; },
    (s) => { s[0].states.push({ name: 'Pending', when: 'x' }); },
    (s) => { delete s[0].states[0].when; },
    (s) => { s[0].actions = []; },
    (s) => { s[0].not_possible[0].state = 'Ghost'; },
    (s) => { s[0].not_possible[0].action = 'Ghost'; },
    (s) => { s[0].not_possible[0].why = ''; },
  ];
  for (const fn of bad) assert.deepEqual(codes(run({ surfaces: edit(fn) })), [['surfaces-invalid', 'Request card']], fn.toString());
});

test('surface-duplicate', () => {
  const s = edit((x) => x.push(clone(x[0])));
  assert.deepEqual(codes(run({ surfaces: s })), [['surface-duplicate', 'Request card']]);
});

test('scenario-surface-unknown, also when there is no surfaces.json', () => {
  assert.deepEqual(codes(run({ scenarios: [extra({ surface: 'Nope' })] })), [['scenario-surface-unknown', 'S-109']]);
  const none = seedRun(repo, { spec: SPEC, scenarios: [S1, S2, { ...S1, id: 'S-3', surface: 'Request card', state: 'Pending', action: 'Press Edit' }] });
  assert.deepEqual(codes(none), [['scenario-surface-unknown', 'S-3']]);
});

test('scenario-surface-incomplete: surface without state or action, or state/action/next without surface', () => {
  const noAction = extra({ action: undefined });
  const noState = extra({ state: undefined });
  assert.deepEqual(codes(run({ scenarios: [noAction] })), [['scenario-surface-incomplete', 'S-109']]);
  assert.deepEqual(codes(run({ scenarios: [noState] })), [['scenario-surface-incomplete', 'S-109']]);
  for (const f of ['state', 'action', 'next']) {
    const s = { ...S2, id: 'S-3', [f]: 'Pending' };
    assert.deepEqual(codes(run({ scenarios: [s] })), [['scenario-surface-incomplete', 'S-3']], f);
  }
});

test('scenario-state-unknown for state and for next, scenario-action-unknown', () => {
  assert.deepEqual(codes(run({ scenarios: [extra({ state: 'Ghost' })] })), [['scenario-state-unknown', 'S-109']]);
  assert.deepEqual(codes(run({ scenarios: [extra({ state: 'Pending', action: 'Press Edit', next: 'Ghost' })] })), [['scenario-state-unknown', 'S-109']]);
  assert.deepEqual(codes(run({ scenarios: [extra({ action: 'Ghost' })] })), [['scenario-action-unknown', 'S-109']]);
});

test('scenario-not-possible', () => {
  const s = extra({ kind: 'sad', state: 'Withdrawn', action: 'Press Edit' });
  assert.deepEqual(codes(run({ scenarios: [s] })), [['scenario-not-possible', 'S-109']]);
});

test('surface-no-happy-path and surface-no-unhappy-path', () => {
  const noHappy = run({ scenarios: [] });
  const sc = JSON.parse(readFileSync(join(noHappy, 'scenarios.json'), 'utf8'));
  for (const s of sc) if (s.id === 'S-104') s.kind = 'edge';
  writeFileSync(join(noHappy, 'scenarios.json'), JSON.stringify(sc));
  assert.deepEqual(codes(noHappy), [['surface-no-happy-path', 'POST /requests/:id/withdraw']]);
  const noSad = run();
  const sc2 = JSON.parse(readFileSync(join(noSad, 'scenarios.json'), 'utf8'));
  for (const s of sc2) if (s.id === 'S-105' || s.id === 'S-106') s.kind = 'happy';
  writeFileSync(join(noSad, 'scenarios.json'), JSON.stringify(sc2));
  assert.deepEqual(codes(noSad), [['surface-no-unhappy-path', 'POST /requests/:id/withdraw']]);
});

test('surface-state-unused, but a state whose every action is not possible needs nothing', () => {
  const s = edit((x) => x[1].states.push({ name: 'Locked', when: 'The request is locked.' }));
  assert.deepEqual(codes(run({ surfaces: s })), [['surface-state-unused', 'POST /requests/:id/withdraw']]);
  // "Withdrawn" on the card has no scenario and passes because both of its actions are not possible.
  assert.deepEqual(codes(run()), []);
});

test('surface-action-unused', () => {
  const s = edit((x) => x[1].actions.push('Call it twice'));
  assert.deepEqual(codes(run({ surfaces: s })), [['surface-action-unused', 'POST /requests/:id/withdraw']]);
});

test('a format 1 run ignores surfaces and the four scenario fields', () => {
  const dir = seedRun(repo, { spec: 'no requirements here', scenarios: [{ ...S1, surface: 'Nope', state: 'x' }], format1: true });
  writeFileSync(join(dir, 'surfaces.json'), '{broken');
  assert.deepEqual(validateSpec(dir, PROFILE), []);
});

test('the lock covers surfaces.json: hashed at lock and a later change is seen', () => {
  const serves = `Serves: S-1, S-2, ${surfaceScenarios().map((s) => s.id).join(', ')}`;
  const dir = run({ design: DESIGN.replace('Serves: S-1, S-2', serves) });
  const r = factory(['lock', '--run', dir]);
  assert.equal(r.code, 0, r.stderr);
  const lock = JSON.parse(readFileSync(join(dir, 'lock.json'), 'utf8'));
  assert.ok(lock.files['surfaces.json']);
  assert.deepEqual(verifyLock(dir), { ok: true, changed: [] });
  writeFileSync(join(dir, 'surfaces.json'), '[]\n');
  assert.deepEqual(verifyLock(dir), { ok: false, changed: ['surfaces.json'] });
});

test('a locked run without surfaces.json has no entry for it and stays ok', () => {
  const dir = seedRun(repo, { spec: SPEC, scenarios: [S1, S2], design: DESIGN, lock: true });
  const lock = JSON.parse(readFileSync(join(dir, 'lock.json'), 'utf8'));
  assert.equal('surfaces.json' in lock.files, false);
  assert.deepEqual(verifyLock(dir), { ok: true, changed: [] });
});

test('surface-sketch-invalid: any format, one finding per bad state, naming the state, the problems and the kinds', () => {
  const bad = edit((x) => { x[0].states[1].sketch = ['paragraph: hi']; });
  assert.deepEqual(codes(run({ surfaces: bad })), [['surface-sketch-invalid', 'Request card']]);
  assert.deepEqual(codes(run({ surfaces: bad, format2: true })), [['surface-sketch-invalid', 'Request card']]);
  const f = validateSpec(run({ surfaces: bad }), PROFILE)[0];
  assert.match(f.message, /"Withdrawn"/);
  assert.match(f.message, /start with a kind/);
  assert.match(f.message, /title, text, note/);
  // A sketch on an api surface is checked too.
  const api = edit((x) => { x[1].states[0].sketch = 'title: x'; });
  assert.deepEqual(codes(run({ surfaces: api })), [['surface-sketch-invalid', 'POST /requests/:id/withdraw']]);
});

test('surface-sketch-missing: format 3 ui surfaces need a sketch on every state; one finding per surface', () => {
  const none = edit((x) => { delete x[0].states[0].sketch; delete x[0].states[2].sketch; });
  assert.deepEqual(codes(run({ surfaces: none })), [['surface-sketch-missing', 'Request card']]);
  const f = validateSpec(run({ surfaces: none }), PROFILE)[0];
  assert.match(f.message, /"Pending"/);
  assert.match(f.message, /"No phone on file"/);
  assert.doesNotMatch(f.message, /"Withdrawn"/);
});

test('surface-mock-unknown: a plain base name of a file in source-files/', () => {
  const withMock = (m) => edit((x) => { x[0].states[0].mock = m; });
  assert.deepEqual(codes(run({ surfaces: withMock('card.png'), files: ['card.png'] })), []);
  for (const m of ['card.png', '../card.png', 'a/b.png', 'a\\b.png', '.hidden', '', 5]) {
    const files = ['.hidden', 'b.png'];
    assert.deepEqual(codes(run({ surfaces: withMock(m), files })), [['surface-mock-unknown', 'Request card']], String(m));
  }
  // A folder is not a mock.
  const dir = run({ surfaces: withMock('sub') });
  mkdirSync(join(dir, 'source-files', 'sub'), { recursive: true });
  assert.deepEqual(codes(dir), [['surface-mock-unknown', 'Request card']]);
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

test('the coverage grid shows scenario links, not-possible reasons and a flagged gap', () => {
  const html = page(sampleRun(6, { surfaces: true }));
  const card = block(html, 'surf-1');
  assert.match(card, /<span class="tag">ui<\/span>/);
  assert.match(card, /Covers <a href="#R-1">R-1<\/a>/);
  assert.match(card, /<th scope="row">Pending<span class="muted">The request has no reply yet\.<\/span><span class="muted">Shows: Withdraw and Edit buttons\.<\/span><\/th>/);
  assert.match(card, /<a href="#S-101">S-101<\/a> <span class="mk" title="happy path">✔ happy<\/span>/);
  assert.match(card, /<a href="#S-103">S-103<\/a> <span class="mk odd" title="not the happy path">▲ edge<\/span>/);
  assert.equal(count(card, /Not possible: The button is not shown\./g), 2);
  assert.equal(count(card, /No scenario/g), 1);
  assert.equal(count(block(html, 'surf-2'), /No scenario/g), 0);
  assert.match(card, /<div class="tw"><table>/);
});

test('hostile surface, state, action and scenario text is escaped; no script; ids unique', () => {
  const evil = '<img src=x onerror=alert(1)>';
  const surfaces = [{
    name: evil, kind: 'ui',
    states: [{ name: `${evil}A`, when: evil, shows: evil }, { name: `${evil}B`, when: 'x' }],
    actions: [evil, `${evil}2`],
    not_possible: [{ state: `${evil}B`, action: evil, why: evil }],
  }];
  const scenarios = [
    { ...surfaceScenarios()[0], id: 'S-1', title: evil, surface: evil, state: `${evil}A`, action: evil, next: `${evil}B`, given: [evil] },
    { ...surfaceScenarios()[1], id: 'S-2', surface: evil, state: `${evil}A`, action: `${evil}2` },
  ];
  const html = page(writeRun({ spec: '# T\n\n## R-1 One\n*s.*\n\n#### Acceptance criteria\n\n- a\n', scenarios, surfaces }));
  assert.ok(!html.includes('<img'));
  assert.ok(!html.includes('<script'));
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  const ids = [...html.matchAll(/ id="([^"]*)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length, ids.join(','));
});

const MINI = '# T\n\n## R-1 One\n*s.*\n\n#### Acceptance criteria\n\n- a\n';

// ---- sketches on the page ----

const sketched = (surfaces, scenarios, dir = {}) => page(writeRun({ spec: MINI, scenarios, surfaces, ...dir }));
const mini = (id, surface, state, action, next, kind = 'happy') => ({ ...surfaceScenarios()[0], id, kind, surface, state, action, next });
const CARD = (extra = {}) => [{ name: 'Shopping list', kind: 'ui', states: [
  { name: 'Empty', when: 'w', sketch: ['title: Shopping list', 'note: Nothing here yet', 'button: Add item*'], ...extra },
  { name: 'Filled', when: 'w', sketch: ['title: Shopping list', 'list: Milk* | Eggs (off)'] },
  { name: 'Bare', when: 'w' },
], actions: ['Add', 'Clear'] }];

test('a mock is a link, URL-encoded, and is never embedded', () => {
  const html = sketched(CARD({ mock: 'my card & "1".png' }), [mini('S-1', 'Shopping list', 'Empty', 'Add')]);
  assert.match(html, /<div class="mock">Mock: <a href="source-files\/my%20card%20%26%20%221%22\.png">my card &amp; &quot;1&quot;\.png<\/a><\/div>/);
  assert.ok(!/<img|<iframe|<object|<embed/.test(html));
});

test('hostile sketch text is escaped on the page and the page has no script or event attribute', () => {
  const evil = ['title: <script>alert(1)</script>', 'button: "onmouseover="x | </figure>', 'text: </figure><img src=x onerror=alert(1)>'];
  const html = sketched(CARD({ sketch: evil }), [mini('S-1', 'Shopping list', 'Empty', 'Add')]);
  assert.ok(!html.includes('<script'));
  assert.ok(!html.includes('<img'));
  assert.ok(!/<[^>]*\son\w+=/.test(html.replace(/<style>.*?<\/style>/s, '')));
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;\/figure&gt;/);
  assert.equal(count(html, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">/g), 1);
});
