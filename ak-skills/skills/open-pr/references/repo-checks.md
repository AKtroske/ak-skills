# `.claude/open-pr.md`

A repo tells `open-pr` about itself in this file. Without it, `open-pr` runs no checks, follows only the rules in the repo's own docs, and cannot record a fresh demo (it uses clips that already exist).

It has three sections. Keep each short.

## Checks

The commands to run before opening a PR, one per line, each with when it runs. `open-pr` runs them and stops on the first failure.

```
- `make test-api` when backend files changed
- `make lint-api` when backend files changed
- `npm run test` when frontend files changed
```

## Rules

Repo rules the PR must respect. `open-pr` reads them and follows them while it commits and writes the description.

```
- Update docs in the same PR as the code they describe.
- Redact personal data in logs and analytics.
```

## Demo

How `demo` records a fresh flow when no clip exists:

- how to start the app, and how to know it is up
- how to sign in and which seeded or invented accounts to use
- the base URLs for each part of the app

Seeded or invented people only.
