import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpRepo, factory, seedRun, SPEC, S1, S2, DESIGN, LOCKED, BASE_PROFILE } from './helpers.mjs';
import { validateSpec, loadGaps, addGaps, openBlocking, openGaps } from '../lib/spec.mjs';
import { lockRun, verifyLock } from '../lib/lock.mjs';
import { loadRun } from '../lib/runs.mjs';
import { readJson } from '../lib/fsx.mjs';

const repo = tmpRepo({ 'a.txt': 'x' });

test('S-4: a scenario with no check fails validate and lock refuses', () => {
  const run = seedRun(repo, { spec: SPEC, scenarios: [{ ...S1, check: undefined }], design: DESIGN });
  const v = factory(['validate', 'spec', '--run', run]);
  assert.equal(v.code, 1);
  assert.deepEqual(v.json.findings.map((f) => [f.code, f.id]), [['scenario-missing-field', 'S-1']]);
  assert.equal(factory(['lock', '--run', run]).code, 1);
  assert.equal(existsSync(join(run, 'lock.json')), false);
});

test('validate spec passes on a good run', () => {
  const run = seedRun(repo, { spec: SPEC, scenarios: [S1, S2], design: DESIGN });
  const v = factory(['validate', 'spec', '--run', run]);
  assert.equal(v.code, 0);
  assert.deepEqual(v.json, { ok: true, findings: [] });
});

test('S-17: a scenario no design section serves is named', () => {
  const design = DESIGN.replace('Serves: S-1, S-2', 'Serves: S-1');
  const run = seedRun(repo, { spec: SPEC, scenarios: [S1, S2], design });
  const v = factory(['validate', 'spec', '--run', run]);
  assert.equal(v.code, 1);
  assert.deepEqual(v.json.findings.map((f) => [f.code, f.id]), [['scenario-not-in-design', 'S-2']]);
  assert.equal(factory(['lock', '--run', run]).code, 1);
});

test('duplicate ids, unknown checkers, unfinished and missing design are reported', () => {
  const dup = seedRun(repo, { spec: SPEC, scenarios: [S1, { ...S2, id: 'S-1' }], design: DESIGN });
  assert.deepEqual(validateSpec(dup, BASE_PROFILE).map((f) => [f.code, f.id]), [['duplicate-id', 'S-1']]);
  const unk = seedRun(repo, { spec: SPEC, scenarios: [{ ...S1, check: { checker: 'nope', ref: 'x' } }], design: DESIGN });
  assert.deepEqual(validateSpec(unk, BASE_PROFILE).map((f) => [f.code, f.id]), [['unknown-checker', 'S-1']]);
  const unfinished = seedRun(repo, { spec: SPEC, scenarios: [S1], design: '```flow\nA -> B\n```\n## A-1 X\nServes: S-1\n' });
  assert.deepEqual(validateSpec(unfinished, BASE_PROFILE).map((f) => f.code), ['design-unfinished']);
  const none = seedRun(repo, { spec: SPEC, scenarios: [S1] });
  assert.deepEqual(validateSpec(none, BASE_PROFILE).map((f) => f.code), ['design-missing']);
  assert.deepEqual(validateSpec(none, { ...BASE_PROFILE, plan: { design: false } }), []);
});

test('S-21: lock refuses while a blocking gap is open, then succeeds once closed', () => {
  const run = seedRun(repo, {
    spec: SPEC, scenarios: [S1], design: DESIGN,
    gaps: [{ perspective: 'experience', about: 'R-1', missing: 'no empty state', default: 'show "No requests"', blocks: true }],
  });
  const a = factory(['lock', '--run', run]);
  assert.equal(a.code, 1);
  assert.match(a.stderr, /G-1/);
  assert.equal(factory(['gap', 'close', 'G-1', '--by', 'spec-changed', '--reason', 'added S-2', '--run', run]).code, 0);
  const b = factory(['lock', '--run', run]);
  assert.equal(b.code, 0);
  assert.equal(loadRun(run).stage, 'locked');
});

test('a non-blocking gap arrives open, closes by default, and lock refuses while it is open', () => {
  const run = seedRun(repo, { spec: SPEC, scenarios: [S1], design: DESIGN });
  const [id] = addGaps(run, 'experience', [{ about: 'R-1', missing: 'copy', default: 'use "Withdraw"', blocks: false }]);
  const g = loadGaps(run).find((x) => x.id === id);
  assert.equal(g.state, 'open');
  assert.equal(g.closed_by, null);
  assert.equal(g.blocks, false);
  assert.deepEqual(openBlocking(run), []);
  assert.deepEqual(openGaps(run).map((x) => x.id), [id]);
  const refused = factory(['lock', '--run', run]);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /G-1 open \(experience, not blocking/);
  assert.deepEqual(refused.json.gaps, ['G-1']);
  const closed = factory(['gap', 'close', 'G-1', '--by', 'default', '--reason', 'owner accepted', '--run', run]);
  assert.equal(closed.code, 0);
  assert.equal(factory(['lock', '--run', run]).code, 0);
});

test('verifyLock names a file changed after the lock', () => {
  const run = seedRun(repo, { ...LOCKED, scenarios: [S1] });
  assert.deepEqual(verifyLock(run), { ok: true, changed: [] });
  appendFileSync(join(run, 'scenarios.json'), ' ');
  assert.deepEqual(verifyLock(run), { ok: false, changed: ['scenarios.json'] });
  const run2 = seedRun(repo, LOCKED);
  appendFileSync(join(run2, 'design.md'), '\n');
  assert.deepEqual(verifyLock(run2), { ok: false, changed: ['design.md'] });
  assert.deepEqual(Object.keys(readJson(join(run2, 'lock.json')).files).sort(), ['design.md', 'scenarios.json', 'spec.md']);
});

test('with plan.design false, lock succeeds with no design.md', () => {
  const repo2 = tmpRepo({}, { ...BASE_PROFILE, plan: { design: false } });
  const run = seedRun(repo2, { spec: SPEC, scenarios: [S1], lock: true });
  assert.deepEqual(Object.keys(readJson(join(run, 'lock.json')).files).sort(), ['scenarios.json', 'spec.md']);
  assert.equal(verifyLock(run).ok, true);
});

test('lock refuses a second time unless --relock is passed', () => {
  const run = seedRun(repo, LOCKED);
  appendFileSync(join(run, 'spec.md'), '\nedited after the lock\n');
  const again = factory(['lock', '--run', run]);
  assert.equal(again.code, 1);
  assert.match(again.stderr, /already locked/);
  assert.equal(verifyLock(run).ok, false);
  const re = factory(['lock', '--run', run, '--relock']);
  assert.equal(re.code, 0);
  assert.equal(verifyLock(run).ok, true);
  assert.throws(() => lockRun(run, BASE_PROFILE), /already locked/);
  assert.doesNotThrow(() => lockRun(run, BASE_PROFILE, { relock: true }));
});

// ---- Format 2 ----

const good = (over = {}) => seedRun(repo, { spec: SPEC, scenarios: [S1, S2], design: DESIGN, ...over });
const codes = (run, profile = BASE_PROFILE) => validateSpec(run, profile).map((f) => [f.code, f.id]);
const req = (body) => `${SPEC.split('## R-1')[0]}## R-1 Thing\n\n${body}\n\n## R-2 Empty state\n\n*With no requests the list says so.*\n\n#### Acceptance criteria\n\n- It says "No requests".\n`;

test('requirement-no-criteria fires without the heading or without a bullet', () => {
  assert.deepEqual(codes(good({ spec: req('*A summary.*\n\nSome text.') })), [['requirement-no-criteria', 'R-1']]);
  assert.deepEqual(codes(good({ spec: req('*A summary.*\n\n#### Acceptance criteria\n\nNo bullets.\n\n#### Failure handling\n\n- A bullet in the wrong group.') })), [['requirement-no-criteria', 'R-1']]);
});

test('covers findings: missing, unknown, and a requirement no scenario covers', () => {
  const missing = good({ scenarios: [{ ...S1, covers: undefined }, S2] });
  assert.deepEqual(codes(missing), [['scenario-covers-missing', 'S-1'], ['requirement-no-scenario', 'R-1']]);
  assert.deepEqual(codes(good({ scenarios: [{ ...S1, covers: [] }, S2] })).map(([c]) => c), ['scenario-covers-missing', 'requirement-no-scenario']);
  assert.deepEqual(codes(good({ scenarios: [{ ...S1, covers: 'R-1' }, S2] })).map(([c]) => c), ['scenario-covers-missing', 'requirement-no-scenario']);
  assert.deepEqual(codes(good({ scenarios: [{ ...S1, covers: ['R-1', 'R-9'] }, S2] })), [['scenario-covers-unknown', 'S-1']]);
  assert.deepEqual(codes(good({ scenarios: [{ ...S1, covers: ['R-1'] }, { ...S2, covers: ['R-1'] }] })), [['requirement-no-scenario', 'R-2']]);
});
