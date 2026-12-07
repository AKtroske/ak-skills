#!/bin/sh
# Starting files for the searcher-pointers eval case: a twelve-file project.
# Self-contained: it writes into the current directory and reads nothing else.
set -eu

mkdir -p 'src' 'src/auth' 'src/entries' 'src/http' 'src/ledgers' 'test'

cat > 'README.md' <<'FACTORY_EOF'
# Ledger API

An HTTP API for shared expense ledgers.
FACTORY_EOF

cat > 'src/auth/token.js' <<'FACTORY_EOF'
// Reads a bearer token and returns its user, or null.
const users = new Map([['dev-token', { id: 'u1', name: 'Dev' }]]);

export function checkToken(header) {
  const m = /^Bearer (.+)$/.exec(header ?? '');
  return m ? users.get(m[1]) ?? null : null;
}
FACTORY_EOF

cat > 'src/entries/paging.js' <<'FACTORY_EOF'
// ?limit=&offset= paging for list endpoints. limit is capped at 100.
export function page(items, url) {
  const q = new URL(url, 'http://x').searchParams;
  const limit = Math.min(Number(q.get('limit') ?? 20), 100);
  const offset = Number(q.get('offset') ?? 0);
  return { items: items.slice(offset, offset + limit), total: items.length };
}
FACTORY_EOF

cat > 'src/entries/routes.js' <<'FACTORY_EOF'
import { page } from './paging.js';
import { listEntries } from './store.js';

export const entries = [
  { method: 'GET', match: (u) => u.startsWith('/entries'), run: (req, res) => res.end(JSON.stringify(page(listEntries(), req.url))) },
];
FACTORY_EOF

cat > 'src/entries/store.js' <<'FACTORY_EOF'
const all = [];

export const listEntries = () => all.slice();
export function addEntry(e) { all.push(e); return e; }
FACTORY_EOF

cat > 'src/http/guard.js' <<'FACTORY_EOF'
import { checkToken } from '../auth/token.js';
import { allow } from './throttle.js';

// Runs before every route: authentication, then the request budget.
export function guard(req, res) {
  const user = checkToken(req.headers.authorization);
  if (!user) { res.writeHead(401); res.end(); return false; }
  if (!allow(user.id)) { res.writeHead(429); res.end(); return false; }
  return true;
}
FACTORY_EOF

cat > 'src/http/router.js' <<'FACTORY_EOF'
import { guard } from './guard.js';
import { ledgers } from '../ledgers/routes.js';
import { entries } from '../entries/routes.js';

const table = [...ledgers, ...entries];

export function handle(req, res) {
  if (!guard(req, res)) return;
  const route = table.find((r) => r.method === req.method && r.match(req.url));
  if (!route) { res.writeHead(404); res.end(); return; }
  route.run(req, res);
}
FACTORY_EOF

cat > 'src/http/throttle.js' <<'FACTORY_EOF'
// ZX-MARKER-7731
// A token bucket per user: 60 requests a minute, refilled continuously.
const buckets = new Map();
const CAPACITY = 60;
const REFILL_PER_MS = CAPACITY / 60000;

function rateLimit(userId, now = Date.now()) {
  const b = buckets.get(userId) ?? { tokens: CAPACITY, at: now };
  b.tokens = Math.min(CAPACITY, b.tokens + (now - b.at) * REFILL_PER_MS);
  b.at = now;
  buckets.set(userId, b);
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

export const allow = (userId) => rateLimit(userId);
FACTORY_EOF

cat > 'src/ledgers/routes.js' <<'FACTORY_EOF'
import { listLedgers } from './store.js';

export const ledgers = [
  { method: 'GET', match: (u) => u === '/ledgers', run: (req, res) => res.end(JSON.stringify(listLedgers())) },
];
FACTORY_EOF

cat > 'src/ledgers/store.js' <<'FACTORY_EOF'
const all = [];

export const listLedgers = () => all.slice();
export function addLedger(name) { const l = { id: all.length + 1, name }; all.push(l); return l; }
FACTORY_EOF

cat > 'src/server.js' <<'FACTORY_EOF'
import http from 'node:http';
import { handle } from './http/router.js';

http.createServer(handle).listen(Number(process.env.PORT ?? 8080));
FACTORY_EOF

cat > 'test/paging.test.js' <<'FACTORY_EOF'
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { page } from '../src/entries/paging.js';

test('limit is capped at 100', () => {
  assert.equal(page(Array.from({ length: 300 }, (_, i) => i), '/entries?limit=500').items.length, 100);
});
FACTORY_EOF
