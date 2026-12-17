import { test } from 'node:test';
import assert from 'node:assert/strict';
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
  assert.deepEqual(v.counts, { passed: 2, failed: 1, not_tested: 0 });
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
