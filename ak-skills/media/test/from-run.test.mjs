import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prDataFromRun } from '../lib/from-run.mjs';
import { validatePrData } from '../lib/prdata.mjs';

const fixture = fileURLToPath(new URL('./fixtures/run-small/', import.meta.url));

test('requirements come from the spec headings', () => {
  const d = prDataFromRun(fixture);
  assert.deepEqual(d.requirements.map((r) => r.id), ['R-1', 'R-2']);
  assert.equal(d.requirements[0].text, 'A person can save the current search under a name');
  assert.match(d.title, /Saved searches/);
  assert.match(d.intent, /save/i);
  assert.match(d.intent, /reopen/i);
  assert.equal(d.implementation, null);
  assert.equal(d.architecture, null);
  assert.equal(d.demo, null);
});

test('verification counts and rows', () => {
  const v = prDataFromRun(fixture).verification;
  assert.equal(v.recorded, true);
  assert.deepEqual(v.counts, { passed: 1, failed: 1, not_tested: 0 });
  const r1 = v.rows.find((r) => r.requirement === 'R-1');
  const r2 = v.rows.find((r) => r.requirement === 'R-2');
  assert.equal(r1.result, 'pass');
  assert.equal(r2.result, 'fail');
  assert.deepEqual(r2.checks.filter((c) => c.result === 'fail').map((c) => c.id), ['S-3']);
  assert.equal(r2.checks[0].checker, 'playwright: list count');
});

test('needs_human is plain sentences without ids or braces', () => {
  const nh = prDataFromRun(fixture).needs_human;
  assert.equal(nh.length, 2);
  for (const s of nh) {
    assert.equal(typeof s, 'string');
    assert.doesNotMatch(s, /\bS-\d+|\bT-\d+|\bR-\d+|\bD-\d+|\{|\}|`|\//);
  }
});

test('validatePrData names missing fields', () => {
  const r = validatePrData({});
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('title')));
  assert.ok(r.errors.some((e) => e.includes('intent')));
});

test('a run result validates', () => {
  assert.deepEqual(validatePrData(prDataFromRun(fixture)), { ok: true, errors: [] });
});

function makeRun(files) {
  const d = mkdtempSync(join(tmpdir(), 'run-'));
  for (const [name, body] of Object.entries(files)) {
    const p = join(d, name);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, typeof body === 'string' ? body : JSON.stringify(body));
  }
  return d;
}
const spec2 = '# X\n\n## Summary\n\nSums.\n\n## R-1 One\n\n## R-2 Two\n';
const sc = (id, covers) => ({ id, title: id, covers, check: { checker: 'c' } });

test('a plain first paragraph stays in the intent; real title signals are removed', () => {
  const a = prDataFromRun(makeRun({ 'request.md': 'Let people save searches.\n\nMore detail.\n', 'spec.md': spec2 }));
  assert.match(a.intent, /^Let people save searches\./);
  const b = prDataFromRun(makeRun({ 'request.md': '# Saved searches\n\nBody text.\n', 'spec.md': spec2 }));
  assert.equal(b.title, 'Saved searches');
  assert.match(b.intent, /^Body text\./);
});

test('a request that is only a title line gives the title and leaves the intent to the spec summary', () => {
  const d = prDataFromRun(makeRun({ 'request.md': 'Saved searches: PRD\n', 'spec.md': spec2 }));
  assert.equal(d.title, 'Saved searches');
  assert.equal(d.intent, 'Sums.');
});

test('needs_human keeps the words inside backticks', () => {
  const d = prDataFromRun(makeRun({
    'request.md': 'T: PRD\n', 'spec.md': spec2,
    'decisions.md': '## D-1 T-004\n\nThe open round becomes `closed` when the bounce arrives. More.\n',
  }));
  assert.deepEqual(d.needs_human, ['The open round becomes closed when the bounce arrives.']);
});

test('counts are requirement units; non-final evidence and partial coverage are not tested', () => {
  const d = prDataFromRun(makeRun({
    'request.md': 'T: PRD\n\nBody.\n', 'spec.md': spec2,
    'scenarios.json': [sc('S-1', ['R-1']), sc('S-2', ['R-1']), sc('S-3', ['R-2'])],
    'evidence/S-1.json': { scenario: 'S-1', result: 'pass', final: true },
    'evidence/S-3.json': { scenario: 'S-3', result: 'pass', final: false },
  }));
  const row = (id) => d.verification.rows.find((r) => r.requirement === id).result;
  assert.equal(row('R-1'), 'partial');
  assert.equal(row('R-2'), 'not tested');
  assert.deepEqual(d.verification.counts, { passed: 0, failed: 0, not_tested: 2 });
});

test('malformed input fails with a clear error', () => {
  assert.throws(() => prDataFromRun(join(tmpdir(), 'no-such-run-dir')), /not a Factory run folder/);
  assert.throws(() => prDataFromRun(makeRun({ 'x.txt': 'hi' })), /not a Factory run folder/);
  const bad = makeRun({ 'request.md': 'a\n', 'spec.md': spec2, 'scenarios.json': { not: 'array' } });
  assert.throws(() => prDataFromRun(bad), /scenarios\.json.*array/);
  const junk = makeRun({ 'request.md': 'a\n', 'spec.md': spec2, 'scenarios.json': '{oops' });
  assert.throws(() => prDataFromRun(junk), /scenarios\.json.*not valid JSON/);
});

test('one unreadable evidence file is skipped', () => {
  const d = prDataFromRun(makeRun({
    'request.md': 'a\n', 'spec.md': spec2, 'scenarios.json': [sc('S-1', ['R-1'])],
    'evidence/S-1.json': { scenario: 'S-1', result: 'pass', final: true }, 'evidence/S-2.json': '{broken',
  }));
  assert.equal(d.verification.counts.passed, 1);
});
