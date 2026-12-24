import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handle } from '../src/server.js';
import { createStore } from '../src/orders/store.js';

test('a placed order is listed', () => {
  const store = createStore();
  handle(store, 'POST', '/orders', { customer: 'Ada', items: ['tea'] });
  assert.equal(handle(store, 'GET', '/orders').body.length, 1);
});
