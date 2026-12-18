import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sceneLengths, PAD_S } from '../lib/timeline.mjs';

const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test('narration plus the pad wins over a shorter clip', () => {
  close(sceneLengths([{ narrationS: 5.2, clipS: 4 }])[0], 5.8);
});

test('a longer clip wins; narration is never sped up', () => {
  assert.deepEqual(sceneLengths([{ narrationS: 3, clipS: 7.5 }]), [7.5]);
});

test('a silent recording is as long as the clip', () => {
  assert.deepEqual(sceneLengths([{ narrationS: null, clipS: 6 }]), [6]);
});

test('a still takes its length from the narration', () => {
  close(sceneLengths([{ narrationS: 4, clipS: null, stillS: 2 }])[0], 4.6);
});

test('a still with no narration holds for stillS', () => {
  assert.deepEqual(sceneLengths([{ narrationS: null, clipS: null, stillS: 2 }]), [2]);
});

test('PAD_S is 0.6', () => assert.equal(PAD_S, 0.6));
