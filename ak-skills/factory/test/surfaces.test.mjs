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

test('an empty cell (no scenario, not listed as not possible) is not a finding', () => {
  // Request card: "No phone on file" x "Press Edit" has neither.
  assert.deepEqual(codes(run()), []);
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

test('format 2 without sketches still validates; api and job surfaces never need one', () => {
  const bare = edit((x) => { for (const st of x[0].states) delete st.sketch; });
  assert.deepEqual(codes(run({ surfaces: bare, format2: true })), []);
  assert.deepEqual(codes(run({ surfaces: bare, format1: true })), []);
  assert.deepEqual(codes(run({ surfaces: bare })), [['surface-sketch-missing', 'Request card']]);
  const job = edit((x) => { x[1].kind = 'job'; });
  assert.deepEqual(codes(run({ surfaces: job })), []);
  assert.deepEqual(codes(run({ surfaces: edit((x) => { x[1].kind = 'other'; }) })), []);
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

test('the surfaces section sits between at-a-glance and the requirements, with a nav entry', () => {
  const html = page(sampleRun(6, { surfaces: true }));
  const at = ['id="glance"', 'id="surfaces"', 'id="requirements"'].map((x) => html.indexOf(x));
  assert.ok(at.every((n) => n > 0));
  assert.deepEqual([...at].sort((a, b) => a - b), at);
  assert.match(html, /<nav>.*<a href="#surfaces">Behaviour<\/a>.*<\/nav>/);
  assert.match(block(html, 'surfaces'), /<h2>Behaviour by surface<\/h2>/);
});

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

const flowPage = () => page(writeRun({ spec: '# T\n\n## R-1 One\n*s.*\n\n#### Acceptance criteria\n\n- a\n', surfaces: SURFACES_EXAMPLE, scenarios: [...surfaceScenarios(), { ...surfaceScenarios()[1], id: 'S-107', state: 'No phone on file', action: 'Press Edit', next: 'Pending' }] }));
test('the state diagram has one edge per state change, labelled with the action', () => {
  const html = flowPage();
  const card = block(html, 'surf-1');
  assert.match(card, /<svg[^>]*aria-label="State diagram"/);
  assert.match(card, />Press Withdraw</);
  // A surface whose scenarios change no state has no diagram.
  const flat = writeRun({ spec: '# T\n\n## R-1 One\n*s.*\n\n#### Acceptance criteria\n\n- a\n', scenarios: [{ ...surfaceScenarios()[1], id: 'S-1' }], surfaces: [SURFACES_EXAMPLE[0]] });
  assert.doesNotMatch(block(page(flat), 'surf-1'), /<svg/);
});

test('a scenario on a surface is rendered in full once, in its surface block', () => {
  const html = page(sampleRun(6, { surfaces: true }));
  assert.equal(count(html, /id="S-101"/g), 1);
  assert.equal(count(html, /<span class="kw">Scenario:<\/span> S-101 /g), 1);
  assert.ok(block(block(html, 'surfaces'), 'S-101'));
  const r1 = block(html, 'R-1');
  assert.doesNotMatch(r1, /Scenario:<\/span> S-10/);
  assert.match(r1, /Also: .*<a href="#S-101">S-101<\/a>.* in Request card/);
  assert.match(r1, /Scenarios \(2\)/);
  const glance = block(html, 'glance');
  assert.match(glance, /<a href="#S-101">S-101<\/a>/);
});

test('a requirement whose scenarios all sit on surfaces shows a line of links, not the fold', () => {
  const dir = writeRun({
    spec: '# T\n\n## R-1 One\n*s.*\n\n#### Acceptance criteria\n\n- a\n',
    scenarios: surfaceScenarios().filter((s) => s.surface === 'Request card'), surfaces: SURFACES_EXAMPLE,
  });
  const r1 = block(page(dir), 'R-1');
  assert.match(r1, /<p>Scenarios: <a href="#S-101">S-101<\/a>, <a href="#S-102">S-102<\/a>, <a href="#S-103">S-103<\/a> in Request card<\/p>/);
  assert.doesNotMatch(r1, /<details class="scn"/);
  assert.doesNotMatch(r1, /No scenario covers/);
});

test('scenarios are grouped by action, open, starting with the state and ending with the next state', () => {
  const card = block(page(sampleRun(6, { surfaces: true })), 'surf-1');
  assert.ok(card.indexOf('<h4>Press Withdraw</h4>') < card.indexOf('<h4>Press Edit</h4>'));
  const sf1 = block(card, 'S-101');
  assert.match(sf1, /Given<\/span> Request card is &quot;Pending&quot;.*And<\/span> the buyer is signed in.*When<\/span> Press Withdraw.*Then<\/span>.*And<\/span> Request card is now &quot;Withdrawn&quot;/);
  assert.doesNotMatch(block(card, 'S-102'), /is now/);
  const api = block(block(page(sampleRun(6, { surfaces: true })), 'surf-2'), 'S-104');
  assert.match(api, /Given<\/span> the state is &quot;Pending request, owner calls&quot;.*And<\/span> the state is now &quot;Already withdrawn&quot;/);
  assert.doesNotMatch(api, /POST/);
  assert.doesNotMatch(card.replace(/<details.*?<\/details>/s, ''), /<details[^>]*>(?!<summary>How each)/);
});

test('builder data is out of the reading path and inside the fold', () => {
  const html = page(sampleRun(6, { surfaces: true }));
  const card = block(html, 'surf-1');
  const fold = block(card, 'surf-1-checks');
  assert.ok(fold);
  assert.match(fold, /<summary>How each is checked \(for the builder\)<\/summary>/);
  assert.doesNotMatch(fold.split('<summary>')[0], /open/);
  assert.match(fold, /npm test -- S-101/);
  assert.match(fold, /<td>S-101<\/td><td>cmd<\/td><td>npm test -- S-101<\/td><td>yes<\/td>/);
  const reading = card.replace(fold, '');
  for (const word of ['npm test', 'evidence/SF', 'Check:', 'red_first', 'Red first']) assert.ok(!reading.includes(word), word);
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

test('ids stay unique in the full sample with surfaces', () => {
  const html = page(sampleRun(6, { surfaces: true }));
  const ids = [...html.matchAll(/ id="([^"]*)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(!html.includes('<script'));
});

test('a run without surfaces renders without the section and keeps its scenarios in the cards', () => {
  const html = page(sampleRun(6));
  assert.ok(!html.includes('id="surfaces"'));
  assert.ok(!html.includes('Behaviour'));
  assert.ok(!html.includes('surf-1'));
  assert.match(block(html, 'R-1'), /Scenarios \(2\)/);
  // A surfaces.json that names nothing the scenarios use still draws the blocks, but old runs never have one.
  const unknown = writeRun({ spec: '# T\n\n## R-1 One\n*s.*\n\n#### Acceptance criteria\n\n- a\n', scenarios: [{ ...surfaceScenarios()[0], covers: ['R-1'], surface: 'Elsewhere' }] });
  const h = page(unknown);
  assert.ok(!h.includes('id="surfaces"'));
  assert.match(block(h, 'R-1'), /Scenarios \(1\)/);
});

const MINI = '# T\n\n## R-1 One\n*s.*\n\n#### Acceptance criteria\n\n- a\n';

test('a transition the diagram cannot draw is listed under it; every declared state is a box', () => {
  const surfaces = [{ name: 'Form', kind: 'ui', states: [{ name: 'Pending', when: 'w' }, { name: 'Editing', when: 'w' }, { name: 'Idle', when: 'w' }], actions: ['Press Edit', 'Press Cancel'] }];
  const sc = (id, state, action, next) => ({ ...surfaceScenarios()[0], id, surface: 'Form', state, action, next });
  const html = page(writeRun({ spec: MINI, scenarios: [sc('S-1', 'Pending', 'Press Edit', 'Editing'), sc('S-2', 'Editing', 'Press Cancel', 'Pending')], surfaces }));
  const card = block(html, 'surf-1');
  assert.equal(count(card, /<path class="ar"/g), 1);
  assert.equal(count(card, /Editing → Pending on Press Cancel|Pending → Editing on Press Edit/g), 1);
  assert.match(card, /<div>Also:<\/div>/);
  // "Idle" has no transition and is still a box.
  assert.match(card, /data-id="Idle"/);
});

test('no diagram at all when no scenario changes state, even with declared states', () => {
  const flat = writeRun({ spec: MINI, scenarios: [{ ...surfaceScenarios()[1], id: 'S-1' }], surfaces: [SURFACES_EXAMPLE[0]] });
  assert.doesNotMatch(block(page(flat), 'surf-1'), /<svg|Also:/);
});

test('the example diagram draws every state of a flow', () => {
  assert.match(block(flowPage(), 'surf-1'), /data-id="No phone on file"/);
});

// ---- sketches on the page ----

const sketched = (surfaces, scenarios, dir = {}) => page(writeRun({ spec: MINI, scenarios, surfaces, ...dir }));
const mini = (id, surface, state, action, next, kind = 'happy') => ({ ...surfaceScenarios()[0], id, kind, surface, state, action, next });
const CARD = (extra = {}) => [{ name: 'Shopping list', kind: 'ui', states: [
  { name: 'Empty', when: 'w', sketch: ['title: Shopping list', 'note: Nothing here yet', 'button: Add item*'], ...extra },
  { name: 'Filled', when: 'w', sketch: ['title: Shopping list', 'list: Milk* | Eggs (off)'] },
  { name: 'Bare', when: 'w' },
], actions: ['Add', 'Clear'] }];

test('a ui surface shows one figure per state, a caption, No sketch and the design-system line', () => {
  const html = sketched(CARD(), [mini('S-1', 'Shopping list', 'Empty', 'Add', 'Filled')]);
  const card = block(html, 'surf-1');
  const strip = /<div class="wfs">(.*?)<\/div><p class="muted">A sketch shows/s.exec(card);
  assert.ok(strip);
  assert.equal(count(strip[1], /<figure>/g), 3);
  for (const n of ['Empty', 'Filled', 'Bare']) assert.match(strip[1], new RegExp(`<figcaption>${n}</figcaption>`));
  assert.equal(count(strip[1], /No sketch/g), 1);
  assert.match(strip[1], /class="wf-li wf-on">Milk</);
  assert.match(strip[1], /class="wf-li wf-off">Eggs</);
  assert.match(card, /A sketch shows layout and wording only\. Colours, spacing and components come from the design system when it is built\./);
  assert.ok(html.includes('.wfs{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr))'));
});

test('an api surface without sketches has no strip; one with a sketch has', () => {
  const api = [{ name: 'POST /x', kind: 'api', states: [{ name: 'Ok', when: 'w' }], actions: ['Call'] }];
  assert.doesNotMatch(block(sketched(api, [mini('S-1', 'POST /x', 'Ok', 'Call')]), 'surf-1'), /class="wfs"|No sketch/);
  api[0].states[0].sketch = ['text: Hello'];
  assert.match(block(sketched(api, [mini('S-1', 'POST /x', 'Ok', 'Call')]), 'surf-1'), /class="wfs"/);
});

test('an invalid sketch or an unsafe mock is dropped silently by the page', () => {
  const html = sketched(CARD({ sketch: ['paragraph: x'], mock: '../evil.png' }), [mini('S-1', 'Shopping list', 'Empty', 'Add')]);
  const card = block(html, 'surf-1');
  assert.equal(count(card, /No sketch/g), 2);
  assert.doesNotMatch(card, /Mock:|evil/);
});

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

test('the diagram needs a flow of two steps; one edge, or two edges into one state, draw none', () => {
  const job = [{ name: 'Nightly', kind: 'job', states: [{ name: 'A', when: 'w' }, { name: 'B', when: 'w' }, { name: 'End', when: 'w' }], actions: ['Run'] }];
  const star = sketched(job, [mini('S-1', 'Nightly', 'A', 'Run', 'End'), mini('S-2', 'Nightly', 'B', 'Run', 'End')]);
  assert.doesNotMatch(block(star, 'surf-1'), /<svg/);
  assert.match(block(star, 'surf-1'), /<span class="gn">→ End<\/span>/);
  const out = sketched(job, [mini('S-1', 'Nightly', 'A', 'Run', 'B'), mini('S-2', 'Nightly', 'A', 'Run', 'End')]);
  assert.doesNotMatch(block(out, 'surf-1'), /<svg/);
  const chain = sketched(job, [mini('S-1', 'Nightly', 'A', 'Run', 'B'), mini('S-2', 'Nightly', 'B', 'Run', 'End')]);
  assert.match(block(chain, 'surf-1'), /<figure><svg/);
  const one = sketched(CARD(), [mini('S-1', 'Shopping list', 'Empty', 'Add', 'Filled')]);
  assert.doesNotMatch(block(one, 'surf-1'), /<svg|State diagram/);
  const loop = sketched(CARD(), [mini('S-1', 'Shopping list', 'Empty', 'Add', 'Filled'), mini('S-2', 'Shopping list', 'Empty', 'Clear', 'Filled')]);
  assert.doesNotMatch(block(loop, 'surf-1'), /<svg/);
});

test('on a ui surface with a chain A to B to C the diagram is folded', () => {
  const ui = CARD();
  const html = sketched(ui, [mini('S-1', 'Shopping list', 'Empty', 'Add', 'Filled'), mini('S-2', 'Shopping list', 'Filled', 'Clear', 'Bare')]);
  assert.match(block(html, 'surf-1-diagram'), /<svg/);
});

test('on a ui surface with two edges the diagram is folded, closed, under "State diagram"', () => {
  const html = sketched(CARD(), [mini('S-1', 'Shopping list', 'Empty', 'Add', 'Filled'), mini('S-2', 'Shopping list', 'Filled', 'Clear', 'Empty')]);
  const fold = block(html, 'surf-1-diagram');
  assert.ok(fold);
  assert.match(fold, /^<details id="surf-1-diagram"><summary>State diagram<\/summary>/);
  assert.doesNotMatch(fold.split('<summary>')[0], /open/);
  assert.match(fold, /<svg/);
  assert.equal(count(block(html, 'surf-1'), /<svg/g), 1);
});

test('on an api surface with two edges the diagram is shown as before, not folded', () => {
  const api = [{ name: 'POST /x', kind: 'api', states: [{ name: 'A', when: 'w' }, { name: 'B', when: 'w' }], actions: ['Call'] }];
  const html = sketched(api, [mini('S-1', 'POST /x', 'A', 'Call', 'B'), mini('S-2', 'POST /x', 'B', 'Call', 'A')]);
  const card = block(html, 'surf-1');
  assert.match(card, /<figure><svg/);
  assert.ok(!card.includes('surf-1-diagram'));
  assert.ok(!card.includes('State diagram</summary>'));
});

test('a grid cell shows where a scenario ends, only when it differs from where it starts', () => {
  const html = sketched(CARD(), [mini('S-1', 'Shopping list', 'Empty', 'Add', 'Filled'), mini('S-2', 'Shopping list', 'Filled', 'Clear', 'Filled', 'edge'), mini('S-3', 'Shopping list', 'Bare', 'Add')]);
  const card = block(html, 'surf-1');
  assert.equal(count(card, /<span class="gn">→ Filled<\/span>/g), 1);
  assert.match(card, /S-1<\/a> <span class="mk" title="happy path">✔ happy<\/span> <span class="gn">→ Filled<\/span>/);
});

test('the page CSS lets headings break a long unbroken word', () => {
  assert.match(page(sampleRun()), /h1,h2,h3,h4\{overflow-wrap:anywhere\}/);
});
