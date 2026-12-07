import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendLine, readJsonLines } from '../lib/fsx.mjs';

const dir = () => mkdtempSync(join(tmpdir(), 'factory-fsx-'));

test('appendLine keeps a complete last line that lacks its newline', () => {
  const d = dir(); const p = join(d, 'a.jsonl');
  writeFileSync(p, '{"a":1}\n{"b":2}');
  appendLine(p, '{"c":3}');
  assert.equal(readFileSync(p, 'utf8'), '{"a":1}\n{"b":2}\n{"c":3}\n');
});

test('appendLine drops a last line that does not parse, and rewrites atomically', () => {
  const d = dir(); const p = join(d, 'a.jsonl');
  writeFileSync(p, '{"a":1}\n{"b":');
  const inode = statSync(p).ino;
  appendLine(p, '{"c":3}');
  assert.equal(readFileSync(p, 'utf8'), '{"a":1}\n{"c":3}\n');
  assert.deepEqual(readdirSync(d), ['a.jsonl']);
  // A rename leaves a new file behind; the old one was not truncated in place.
  assert.notEqual(statSync(p).ino, inode);
});

test('appendLine leaves a file that ends in a newline alone', () => {
  const d = dir(); const p = join(d, 'a.jsonl');
  writeFileSync(p, '{"a":1}\n');
  appendLine(p, '{"b":2}');
  assert.equal(readFileSync(p, 'utf8'), '{"a":1}\n{"b":2}\n');
});

test('readJsonLines returns every record and removes a last line that does not parse', () => {
  const p = join(mkdtempSync(join(tmpdir(), 'fsx-')), 'log.jsonl');
  writeFileSync(p, '{"a":1}\n{"b":2}\n{"c":');
  assert.deepEqual(readJsonLines(p), [{ a: 1 }, { b: 2 }]);
  assert.equal(readFileSync(p, 'utf8'), '{"a":1}\n{"b":2}\n', 'the cut-short line is gone from the file');
});

test('readJsonLines keeps a complete last line that lacks its newline', () => {
  const p = join(mkdtempSync(join(tmpdir(), 'fsx-')), 'log.jsonl');
  writeFileSync(p, '{"a":1}\n{"b":2}');
  assert.deepEqual(readJsonLines(p), [{ a: 1 }, { b: 2 }]);
  assert.equal(readFileSync(p, 'utf8'), '{"a":1}\n{"b":2}');
});

test('readJsonLines throws on a bad line that is not the last, and leaves the file alone', () => {
  const p = join(mkdtempSync(join(tmpdir(), 'fsx-')), 'log.jsonl');
  const text = '{"a":1}\nnot json\n{"b":2}\n';
  writeFileSync(p, text);
  assert.throws(() => readJsonLines(p), /line 2 is not valid JSON/);
  assert.equal(readFileSync(p, 'utf8'), text);
});

test('readJsonLines gives an empty list for a missing file', () => {
  assert.deepEqual(readJsonLines(join(mkdtempSync(join(tmpdir(), 'fsx-')), 'none.jsonl')), []);
});
