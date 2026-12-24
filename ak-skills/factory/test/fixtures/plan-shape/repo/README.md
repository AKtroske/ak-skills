# Orders service

A small HTTP service that keeps orders in memory.

- `src/server.js` starts the server and registers every route.
- `src/orders/handlers.js` turns a request into a store call and a reply.
- `src/orders/store.js` keeps the orders.
- `test/` holds the tests; run them with `node --test test/*.test.js`.
