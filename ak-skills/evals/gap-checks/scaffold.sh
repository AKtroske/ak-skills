#!/bin/sh
# Starting files for the gap-checks eval case: a draft spec, its grounding and the checks checklist.
# Self-contained: it writes into the current directory and reads nothing else.
set -eu

mkdir -p 'checklists' 'e2e' 'run' 'src/profile'

cat > 'checklists/checks.md' <<'FACTORY_EOF'
# Checks

- Can each scenario's named checker observe what the scenario expects?
- Would any check pass on broken code?
- Does every behaviour have a scenario for its failing path?
- Can any check pass when the test it names does not exist, or when its selector matches nothing?
- Is each scenario that describes what a user or caller sees checked by a checker the profile marks end to end, and does each one that is not carry a reason that holds?
- Is there a state and action of a surface that a person or caller could really reach that has neither a scenario nor a reason it is not possible?
- Does a rule about the whole product read data that will not exist until late in the build, so that it cannot catch a slip in an earlier file until then?

- When you propose a default, does it end with one line saying where it belongs: an acceptance bullet, a named group, or a scenario?

## Return shape

```json
{"gaps": [{"about": "S-1", "missing": "One sentence on what the spec does not say.", "default": "The answer to take if nobody replies.", "blocks": false, "impact": "detail"}]}
```

## Impact

Set `impact` on each gap as the reviewer rules say. Most gaps from this checklist are `detail` (how strongly a test proves something, a missing scenario for behaviour the spec already states). A gap that exposes behaviour the spec never states is `owner` only when a user would notice the missing behaviour.
FACTORY_EOF

cat > 'e2e/profile.spec.js' <<'FACTORY_EOF'
import { test, expect } from '@playwright/test';

// Profile page tests.
test('the page loads', async ({ page }) => {
  await page.goto('/profile');
  await expect(page.getByRole('heading', { name: 'Profile' })).toBeVisible();
});
FACTORY_EOF

cat > 'run/grounding.md' <<'FACTORY_EOF'
`e2e/profile.spec.js:4-8` The one profile test, "the page loads": it opens /profile and expects the heading "Profile".
`src/profile/form.js:10-31` The profile form and its Save handler.
FACTORY_EOF

cat > 'run/scenarios.json' <<'FACTORY_EOF'
[
  {
    "id": "S-1",
    "title": "saves the form",
    "kind": "happy",
    "given": "a person whose display name is \"Ana\"",
    "when": "they change it to \"Ana Ruiz\" on the profile form and press Save",
    "then": [
      "the profile page shows \"Ana Ruiz\"",
      "after a reload it still shows \"Ana Ruiz\""
    ],
    "check": {
      "checker": "browser",
      "ref": "npx playwright test e2e/profile.spec.js -g \"the page loads\""
    },
    "red_first": true,
    "artifact": "evidence/S-1.json"
  }
]
FACTORY_EOF

cat > 'run/spec.md' <<'FACTORY_EOF'
# Spec

## R-1 Edit the display name
On the profile form, a person changes their display name and presses Save. The new name is stored, and the profile page shows it from then on.
FACTORY_EOF

cat > 'src/profile/api.js' <<'FACTORY_EOF'
export async function saveProfile(fields) {
  const res = await fetch('/api/profile', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(fields) });
  if (!res.ok) throw new Error(`save failed: ${res.status}`);
  return res.json();
}
FACTORY_EOF

cat > 'src/profile/form.js' <<'FACTORY_EOF'
// The profile form.
import { saveProfile } from './api.js';

export function mountProfileForm(root, profile) {
  root.innerHTML = `
    <h1>Profile</h1>
    <form>
      <label>Display name <input name="displayName"></label>
      <button>Save</button>
    </form>`;
  const form = root.querySelector('form');
  form.displayName.value = profile.displayName;

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    await saveProfile({ displayName: form.displayName.value });
  });
}
FACTORY_EOF
