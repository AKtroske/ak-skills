#!/bin/sh
# Starting files for the gap-experience eval case: a draft spec, its grounding and the experience checklist.
# Self-contained: it writes into the current directory and reads nothing else.
set -eu

mkdir -p 'checklists' 'run' 'src/app' 'src/items'

cat > 'checklists/experience.md' <<'FACTORY_EOF'
# Experience

- Does every behaviour have a stated way for a person to reach it?
- Are the empty, loading, error, partial and done states each stated?
- Is it stated what each other role sees?
- Does every action give the person feedback?
- Is there a way to cancel or undo each action, or is it stated that there is none?
- Is it stated what a person without permission sees?
- Does anything disagree with an existing screen named in the grounding?
- Is all user-visible text stated?
- Does each sketch agree with the spec: every message it shows is the exact wording, and it shows nothing the requirements do not give?
- Are small screens and keyboard use covered?
- Do the summary and the problem say what is being built, for whom, and what is wrong today, in words the owner used, with nothing the request does not support?
- Does the spec leave out or change anything the source document asks for without saying why?

- When you propose a default, does it end with one line saying where it belongs: an acceptance bullet, a named group, or a scenario?

## Return shape

```json
{"gaps": [{"about": "S-1", "missing": "One sentence on what the spec does not say.", "default": "The answer to take if nobody replies.", "blocks": false, "impact": "detail"}]}
```

## Impact

Set `impact` on each gap as the reviewer rules say. Wording a user reads and states a user sees are `owner` only when no existing pattern in the product decides them; otherwise they are `detail`.
FACTORY_EOF

cat > 'run/grounding.md' <<'FACTORY_EOF'
`src/app/nav.js:3-12` The side menu: Items, Shared with me, Settings.
`src/app/routes.js:5-14` The route table; each screen is listed here.
`src/items/list.js:8-40` The main Items list and its Archive action.
FACTORY_EOF

cat > 'run/scenarios.json' <<'FACTORY_EOF'
[
  {
    "id": "S-1",
    "title": "archived items are listed newest first",
    "kind": "happy",
    "given": "a person archived \"Tax forms\" on 2 May and \"Old drafts\" on 9 May",
    "when": "they open the Archived items screen",
    "then": [
      "\"Old drafts\" is the first row",
      "each row shows its title and the date it was archived"
    ],
    "check": {
      "checker": "browser",
      "ref": "npx playwright test e2e/archived.spec.js"
    },
    "red_first": true,
    "artifact": "evidence/S-1.json"
  },
  {
    "id": "S-2",
    "title": "restore an item",
    "kind": "happy",
    "given": "the Archived items screen shows \"Tax forms\"",
    "when": "the person presses Restore on it",
    "then": [
      "the row is gone",
      "\"Tax forms\" is in the main list"
    ],
    "check": {
      "checker": "browser",
      "ref": "npx playwright test e2e/archived.spec.js"
    },
    "red_first": true,
    "artifact": "evidence/S-2.json"
  }
]
FACTORY_EOF

cat > 'run/spec.md' <<'FACTORY_EOF'
# Spec

## R-1 Archived items screen
The Archived items screen lists the person's archived items, newest first. Each row shows the item's title and the date it was archived.

## R-2 Restore an item
Each row on the Archived items screen has a Restore button. Pressing it moves the item back to the person's main list and removes the row.
FACTORY_EOF

cat > 'src/app/nav.js' <<'FACTORY_EOF'
// The side menu every screen shows.
export const NAV = [
  { label: 'Items', path: '/items' },
  { label: 'Shared with me', path: '/shared' },
  { label: 'Settings', path: '/settings' },
];
FACTORY_EOF

cat > 'src/app/routes.js' <<'FACTORY_EOF'
import { ItemsScreen } from '../items/list.js';
import { SharedScreen } from '../shared/list.js';
import { SettingsScreen } from '../settings/screen.js';

export const ROUTES = {
  '/items': ItemsScreen,
  '/shared': SharedScreen,
  '/settings': SettingsScreen,
};
FACTORY_EOF

cat > 'src/items/list.js' <<'FACTORY_EOF'
// The main list of a person's items. Each row has an Archive action.
export function ItemsScreen({ items, archive }) {
  if (items.length === 0) return '<p>No items yet. Press New to add one.</p>';
  return items.map((i) => `<li>${i.title} <button data-id="${i.id}">Archive</button></li>`).join('');
}
FACTORY_EOF
