import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpRepo, factory, seedRun, SPEC, S1, S2, DESIGN, BASE_PROFILE } from './helpers.mjs';
import { writeRun, SURFACES_EXAMPLE, surfaceScenarios } from './sample-run.mjs';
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

test('scenario-surface-unknown, also when there is no surfaces.json', () => {
  assert.deepEqual(codes(run({ scenarios: [extra({ surface: 'Nope' })] })), [['scenario-surface-unknown', 'S-109']]);
  const none = seedRun(repo, { spec: SPEC, scenarios: [S1, S2, { ...S1, id: 'S-3', surface: 'Request card', state: 'Pending', action: 'Press Edit' }] });
  assert.deepEqual(codes(none), [['scenario-surface-unknown', 'S-3']]);
});

test('scenario-state-unknown for state and for next, scenario-action-unknown', () => {
  assert.deepEqual(codes(run({ scenarios: [extra({ state: 'Ghost' })] })), [['scenario-state-unknown', 'S-109']]);
  assert.deepEqual(codes(run({ scenarios: [extra({ state: 'Pending', action: 'Press Edit', next: 'Ghost' })] })), [['scenario-state-unknown', 'S-109']]);
  assert.deepEqual(codes(run({ scenarios: [extra({ action: 'Ghost' })] })), [['scenario-action-unknown', 'S-109']]);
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
