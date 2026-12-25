import { createServer } from 'node:http';
import { listOrders, placeOrder } from './orders/handlers.js';
import { createStore } from './orders/store.js';

// Every route is registered here: method, path pattern, handler.
export const ROUTES = [
  ['GET', /^\/orders$/, listOrders],
  ['POST', /^\/orders$/, placeOrder],
];

export function handle(store, method, url, body) {
  const { pathname, searchParams } = new URL(url, 'http://localhost');
  for (const [verb, pattern, handler] of ROUTES) {
    const match = verb === method && pattern.exec(pathname);
    if (match) return handler(store, { params: match.slice(1), query: searchParams, body });
  }
  return { status: 404, body: { error: 'not found' } };
}

export function serve(port, store = createStore()) {
  return createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const reply = handle(store, req.method, req.url, raw ? JSON.parse(raw) : undefined);
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.body));
    });
  }).listen(port);
}

if (process.env.PORT) serve(Number(process.env.PORT));
