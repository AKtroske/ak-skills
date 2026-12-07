import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../src/notes/store.js';

test('a note that was added is listed', () => {
  const store = createStore();
  const note = store.add('buy milk');
  assert.deepEqual(store.list().map((n) => n.id), [note.id]);
});
