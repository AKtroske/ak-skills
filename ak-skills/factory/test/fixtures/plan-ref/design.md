# Design

```flow
Routes -> Store
```

## A-1 Archived state in the store
Serves: S-1, S-2, S-3
Files: src/notes/store.js
Each note gains `archived` (null or an ISO time). `archive(id)` sets it once and returns the note, or null for an unknown id. `list()` returns notes whose `archived` is null; `archived()` returns the others.

## A-2 Archive routes
Serves: S-1, S-2, S-3
Files: src/notes/routes.js
`POST /notes/:id/archive` calls `archive` and answers 200 with the note or 404. `GET /notes/archived` answers with `archived()`.

## A-3 Tests
Serves: S-1, S-2, S-3
Files: test/
New tests for the store and the routes; the existing test keeps passing.

status: complete
