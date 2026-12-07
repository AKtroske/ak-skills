import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpRepo, factory, seedRun, SPEC, S1, S2, DESIGN, LOCKED, BASE_PROFILE } from './helpers.mjs';
import { parseSections, designServes, designFiles, validateSpec, loadGaps, addGaps, closeGap, openBlocking } from '../lib/spec.mjs';
import { lockRun, verifyLock, LockRefused } from '../lib/lock.mjs';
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
  const unfinished = seedRun(repo, { spec: SPEC, scenarios: [S1], design: '## A-1 X\nServes: S-1\n' });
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

test('gap ids run G-1, G-2 across perspectives and are never reused', () => {
  const run = seedRun(repo, { spec: SPEC });
  const a = addGaps(run, 'experience', [{ about: 'R-1', missing: 'm', default: 'd', blocks: true }]);
  const b = addGaps(run, 'checks', [{ about: 'R-2', missing: 'm', default: 'd', blocks: true }, { about: 'R-2', missing: 'n', default: 'e', blocks: true }]);
  assert.deepEqual(a, ['G-1']);
  assert.deepEqual(b, ['G-2', 'G-3']);
  closeGap(run, 'G-3', 'out-of-scope', 'not needed');
  assert.deepEqual(addGaps(run, 'technical', [{ about: 'R-1', missing: 'm', default: 'd', blocks: true }]), ['G-4']);
});

test('a non-blocking gap is stored closed by default', () => {
  const run = seedRun(repo, { spec: SPEC });
  const [id] = addGaps(run, 'experience', [{ about: 'R-1', missing: 'copy', default: 'use "Withdraw"', blocks: false }]);
  const g = loadGaps(run).find((x) => x.id === id);
  assert.equal(g.state, 'closed');
  assert.equal(g.closed_by, 'default');
  assert.deepEqual(openBlocking(run), []);
});

test('closeGap rejects an unknown id and an unknown reason kind', () => {
  const run = seedRun(repo, { spec: SPEC });
  addGaps(run, 'experience', [{ about: 'R-1', missing: 'm', default: 'd', blocks: true }]);
  assert.throws(() => closeGap(run, 'G-9', 'spec-changed', 'x'), /G-9/);
  assert.throws(() => closeGap(run, 'G-1', 'because', 'x'), /spec-changed/);
  assert.equal(openBlocking(run).length, 1);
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

test('lockRun throws LockRefused carrying findings and gaps', () => {
  const run = seedRun(repo, { spec: SPEC, scenarios: [{ ...S1, then: [] }], design: DESIGN,
    gaps: [{ perspective: 'checks', about: 'R-1', missing: 'm', default: 'd', blocks: true }] });
  assert.throws(() => lockRun(run, BASE_PROFILE), (e) => e instanceof LockRefused && e.findings.length === 1 && e.gaps.length === 1);
});

test('parseSections returns full text for cited ids only', () => {
  const m = parseSections('## R-1 A\na\n### R-2 B\nb\n## R-3 C\nc', 'R');
  assert.deepEqual([...m.keys()], ['R-1', 'R-2', 'R-3']);
  assert.match(m.get('R-1').text, /^## R-1 A\na\n### R-2 B\nb$/);
  assert.equal(m.get('R-2').text, '### R-2 B\nb');
  assert.equal(m.get('R-3').text, '## R-3 C\nc');
  assert.equal(m.get('R-3').title, 'C');
  assert.equal(parseSections('## A-1 x\n', 'R').size, 0);
});

test('designServes and designFiles read their lines', () => {
  const t = '## A-1 X\nServes: S-1, S-3\nFiles: a/b.js, c/\n';
  assert.deepEqual(designServes(t), ['S-1', 'S-3']);
  assert.deepEqual(designFiles(t), ['a/b.js', 'c/']);
  assert.deepEqual(designServes('nothing'), []);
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

test('closeGap refuses a gap that is already closed and names how', () => {
  const run = seedRun(repo, { spec: SPEC });
  addGaps(run, 'experience', [{ about: 'R-1', missing: 'm', default: 'd', blocks: true }]);
  closeGap(run, 'G-1', 'spec-changed', 'first');
  assert.throws(() => closeGap(run, 'G-1', 'out-of-scope', 'second'), /G-1.*already closed.*spec-changed/);
  const g = loadGaps(run)[0];
  assert.equal(g.closed_by, 'spec-changed');
  assert.equal(g.reason, 'first');
});

test('a scenarios.json that is not an array is one finding, not a crash', () => {
  const run = seedRun(repo, { spec: SPEC, scenarios: { id: 'S-1' }, design: DESIGN });
  const f = validateSpec(run, BASE_PROFILE);
  assert.equal(f.length, 1);
  assert.equal(f[0].code, 'scenario-missing-field');
  assert.equal(f[0].id, 'scenarios.json');
  assert.match(f[0].message, /array/);
  assert.equal(factory(['validate', 'spec', '--run', run]).code, 1);
});

test('designServes and designFiles ignore lines inside fenced code blocks', () => {
  const t = '## A-1 X\nServes: S-1\n```\nServes: S-9\nFiles: nope.js\n```\nFiles: a.js\n';
  assert.deepEqual(designServes(t), ['S-1']);
  assert.deepEqual(designFiles(t), ['a.js']);
});
