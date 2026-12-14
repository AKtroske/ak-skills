#!/bin/sh
# Starting files for the gap-technical eval case: a draft spec with its design and grounding, and the technical checklist.
# Self-contained: it writes into the current directory and reads nothing else.
set -eu

mkdir -p 'checklists' 'db/migrations' 'run' 'src/customers'

cat > 'checklists/technical.md' <<'FACTORY_EOF'
# Technical

- Does the change account for the data that already exists?
- Is it stated who is allowed to do each thing?
- Is it stated what happens when two actions happen at once, and when the same action happens twice?
- Is it stated what happens when a dependency fails part-way?
- Are limits and volumes stated?
- Are rollout, switch-off and rollback stated?
- Is the privacy of anything stored or logged stated?
- Is it stated what must be observable in production?
- Is every scenario served by a design section?

- When you propose a default, does it end with one line saying where it belongs: an acceptance bullet, a named group, or a scenario?

## Return shape

```json
{"gaps": [{"about": "S-1", "missing": "One sentence on what the spec does not say.", "default": "The answer to take if nobody replies.", "blocks": false, "impact": "detail"}]}
```

## Impact

Set `impact` on each gap as the reviewer rules say. Most gaps from this checklist are `detail` (internal naming, an edge case with one sensible answer, error codes that follow an existing pattern). A gap that exposes behaviour the spec never states is `owner` only when a user would notice the missing behaviour; limits, retention, privacy and rollout are `owner` when they change what a user sees, pays or loses.
FACTORY_EOF

cat > 'db/migrations/001_customers.sql' <<'FACTORY_EOF'
create table customers (
  id bigserial primary key,
  name text not null,
  email text,
  created_at timestamptz not null default now()
);
FACTORY_EOF

cat > 'run/design.md' <<'FACTORY_EOF'
# Design

## A-1 Region column
Serves: S-1, S-2
Files: db/migrations/002_customer_region.sql, src/customers/validate.js
Add `region text not null` to `customers` with a check that it is one of north, south, east, west. validate() refuses a customer without a region.

## A-2 Region in the list
Serves: S-2
Files: src/customers/list.js
The list query selects region and the table gains a Region column.

status: complete
FACTORY_EOF

cat > 'run/grounding.md' <<'FACTORY_EOF'
`db/migrations/001_customers.sql:1-8` The customers table, created in production two years ago; about 18,000 rows.
`src/customers/validate.js:1-12` Field checks run on create and on edit.
`src/customers/list.js:3-20` The customer list query and table.
FACTORY_EOF

cat > 'run/scenarios.json' <<'FACTORY_EOF'
[
  {
    "id": "S-1",
    "title": "a new customer needs a region",
    "kind": "sad",
    "given": "the new customer form with no region chosen",
    "when": "the person presses Save",
    "then": [
      "the form says \"Choose a region\"",
      "no customer is created"
    ],
    "check": {
      "checker": "cmd",
      "ref": "node --test test/customers.test.js"
    },
    "red_first": true,
    "artifact": "evidence/S-1.json"
  },
  {
    "id": "S-2",
    "title": "the list shows the region",
    "kind": "happy",
    "given": "a customer \"Lund Bakery\" in region north",
    "when": "the customer list opens",
    "then": [
      "the row for \"Lund Bakery\" shows north in the Region column"
    ],
    "check": {
      "checker": "cmd",
      "ref": "node --test test/customers.test.js"
    },
    "red_first": true,
    "artifact": "evidence/S-2.json"
  }
]
FACTORY_EOF

cat > 'run/spec.md' <<'FACTORY_EOF'
# Spec

## R-1 Customer region
Every customer has a region: north, south, east or west. Creating or editing a customer requires a region, and the customer list shows it in a Region column.
FACTORY_EOF

cat > 'src/customers/list.js' <<'FACTORY_EOF'
// The customer list.
export async function listCustomers(db) {
  const { rows } = await db.query('select id, name, email from customers order by name');
  return rows;
}
FACTORY_EOF

cat > 'src/customers/validate.js' <<'FACTORY_EOF'
// Checks a customer before it is created or edited. Returns a list of messages.
export function validate(c) {
  const errors = [];
  if (!c.name || !c.name.trim()) errors.push('Enter a name');
  if (c.email && !c.email.includes('@')) errors.push('Enter a valid email');
  return errors;
}
FACTORY_EOF
