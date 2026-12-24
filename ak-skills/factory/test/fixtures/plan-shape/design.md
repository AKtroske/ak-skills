# Design

```flow
Server -> Handlers
Handlers -> Store
```

Each feature is a module of its own under `src/orders/`, with its handlers in it. The store hands out its orders themselves, so the features change them through `get` and `list` and `store.js` stays as it is.

## A-1 Cancelling
Serves: S-1, S-2
Files: src/orders/cancel.js, src/server.js
A handler sets the order's `status` to `cancelled` and answers 200 with the order, or 404. `POST /orders/:id/cancel` is registered in the server.

## A-2 Notes
Serves: S-3, S-4
Files: src/orders/notes.js, src/server.js
An order's `notes` is an array of strings, made on the first note. `POST /orders/:id/notes` with `{"text"}` appends the trimmed text (400 when empty, 404 when unknown). `GET /orders/:id/notes` answers with the notes.

## A-3 Search
Serves: S-5, S-6
Files: src/orders/search.js, src/server.js
`GET /orders/search?customer=` answers the orders whose customer matches without regard to case, or 400 with no name.

## A-4 Tests
Serves: S-1, S-2, S-3, S-4, S-5, S-6
Files: test/
One test per scenario, named as its check names it. The existing test keeps passing.

status: complete
