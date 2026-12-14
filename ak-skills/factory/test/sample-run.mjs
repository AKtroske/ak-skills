import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Writes the files of a run folder (only those given) into a fresh temporary directory.
export function writeRun(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'factory-render-'));
  const put = (name, v) => { if (v !== undefined) writeFileSync(join(dir, name), typeof v === 'string' ? v : `${JSON.stringify(v, null, 2)}\n`); };
  put('request.md', files.request ?? 'Sample request\n');
  put('spec.md', files.spec);
  put('scenarios.json', files.scenarios);
  put('design.md', files.design);
  put('surfaces.json', files.surfaces);
  put('source.md', files.source);
  put('prd-trace.json', files.prdTrace);
  put('gaps.json', files.gaps);
  put('tasks-validated.json', files.tasks);
  put('decisions.md', files.decisions);
  return dir;
}

// Two surfaces: a card a person touches and an endpoint a caller touches.
export const SURFACES_EXAMPLE = [
  {
    name: 'Request card',
    kind: 'ui',
    states: [
      { name: 'Pending', when: 'The request has no reply yet.', shows: 'Withdraw and Edit buttons.',
        sketch: ['title: Request', 'text: Waiting for a reply', 'row: Withdraw* | Edit', 'note: Sent today'] },
      { name: 'Withdrawn', when: 'The buyer took the request back.', shows: "A grey 'Withdrawn' label and no buttons.",
        sketch: ['title: Request', 'badge: Withdrawn', 'note: You took this request back'] },
      { name: 'No phone on file', when: "The request is pending and the buyer's profile has no phone number.", shows: "The buttons, and an 'Add a phone number' banner.",
        sketch: ['title: Request', 'error: Add a phone number', 'button: Withdraw* | Edit (off)'] },
    ],
    actions: ['Press Withdraw', 'Press Edit'],
    not_possible: [
      { state: 'Withdrawn', action: 'Press Withdraw', why: 'The button is not shown.' },
      { state: 'Withdrawn', action: 'Press Edit', why: 'The button is not shown.' },
    ],
  },
  {
    name: 'POST /requests/:id/withdraw',
    kind: 'api',
    states: [
      { name: 'Pending request, owner calls', when: 'The request is pending and the caller owns it.' },
      { name: 'Already withdrawn', when: 'The request was withdrawn before.' },
      { name: 'Caller is not the owner', when: 'Another signed-in user calls.' },
    ],
    actions: ['Call it'],
  },
];

const surfaceScenario = (id, title, kind, surface, state, action, next, extra = {}) => ({
  id, title, kind, covers: ['R-1'], surface, state, action, ...(next ? { next } : {}),
  given: ['the buyer is signed in'], when: [action], then: [`${title} holds`],
  check: { checker: 'cmd', ref: `npm test -- ${id}` }, red_first: true, artifact: `evidence/${id}.json`, ...extra,
});

// Scenarios that fill the grid of SURFACES_EXAMPLE: one cell is left empty on purpose
// (Request card: "No phone on file" x "Press Edit") and two are not possible.
export function surfaceScenarios() {
  return [
    surfaceScenario('S-101', 'The buyer withdraws a pending request', 'happy', 'Request card', 'Pending', 'Press Withdraw', 'Withdrawn'),
    surfaceScenario('S-102', 'The buyer edits a pending request', 'happy', 'Request card', 'Pending', 'Press Edit'),
    surfaceScenario('S-103', 'The buyer withdraws with no phone on file', 'edge', 'Request card', 'No phone on file', 'Press Withdraw', 'Withdrawn'),
    surfaceScenario('S-104', 'The owner withdraws a pending request', 'happy', 'POST /requests/:id/withdraw', 'Pending request, owner calls', 'Call it', 'Already withdrawn'),
    surfaceScenario('S-105', 'A second withdraw is refused', 'sad', 'POST /requests/:id/withdraw', 'Already withdrawn', 'Call it'),
    surfaceScenario('S-106', 'Another user is refused', 'sad', 'POST /requests/:id/withdraw', 'Caller is not the owner', 'Call it'),
  ];
}

// A realistic run in the new format: n requirements, about two scenarios each, a design
// with a Detail marker and two diagrams, and a mix of gaps.
export function sampleRun(n = 6, { surfaces = false, source, prdTrace } = {}) {
  const reqs = [];
  const scenarios = [];
  for (let i = 1; i <= n; i++) {
    reqs.push(`## R-${i} Feature number ${i}

*A buyer can do thing ${i} and sees the result at once.*

#### Acceptance criteria

- The buyer opens the page and sees item ${i}.
- Nothing changes until the buyer confirms.

#### Failure handling

- If the service is down, the page says "Try again later".
`);
    scenarios.push({
      id: `S-${2 * i - 1}`, title: `Happy path ${i}`, kind: 'happy', covers: [`R-${i}`],
      given: ['a signed-in buyer', `item ${i} exists`], when: `the buyer opens item ${i}`, then: ['the item shows', 'a confirm button is enabled'],
      check: { checker: 'cmd', ref: `npm test -- item${i}` }, red_first: true, artifact: `evidence/S-${2 * i - 1}.json`,
    });
    scenarios.push({
      id: `S-${2 * i}`, title: `Service down ${i}`, kind: 'failure', covers: i === 2 ? ['R-2', 'R-3'] : [`R-${i}`],
      given: 'the service is down', when: ['the buyer opens the page'], then: ['"Try again later" shows'],
      check: { checker: 'cmd', ref: 'true' }, red_first: false, artifact: `evidence/S-${2 * i}.json`,
    });
  }
  scenarios.push({ id: 'S-99', title: 'Spare', kind: 'edge', given: 'nothing', when: 'anything', then: ['fine'], check: { checker: 'cmd', ref: 'true' } });
  if (surfaces) scenarios.push(...surfaceScenarios());
  const spec = `# Sample feature

## Summary

Buyers can manage items. Nothing is charged here.

## Problem

Buyers have no page to see and manage their items.

## Scope

- In: managing items.
- Out: charging.

\`\`\`flow
Buyer -> Page: opens
Page -> Service: asks for the item and everything that belongs to it
Service -> Page
\`\`\`

${reqs.join('\n')}`;
  const design = `# Design

\`\`\`sequence
Buyer -> Page: open
Page -> Service: fetch the item together with its related records
Service --> Page: item
\`\`\`

## A-1 Item page
Serves: R-1, R-2
Files: src/item/page.ts, src/item/page.test.ts

The page asks the service for the item. It shows it with a confirm button.

#### Detail

Full worker-level text for the item page. It lists every field.

## A-2 Service
Serves: R-3
Files:
- src/service/item.ts

The service reads items from the store.

#### Detail

More detail.

status: locked
`;
  const gaps = [
    { id: 'G-1', perspective: 'experience', about: 'R-1', missing: 'what an empty list says', default: 'show "No items"', blocks: true, state: 'open', closed_by: null, reason: '' },
    { id: 'G-2', perspective: 'data', about: 'R-2', missing: 'sort order', default: 'newest first', blocks: false, state: 'open', closed_by: null, reason: '' },
    { id: 'G-3', perspective: 'data', about: 'R-3', missing: 'page size', default: '20', blocks: false, state: 'closed', closed_by: 'default', reason: '' },
    { id: 'G-4', perspective: 'data', about: 'R-4', missing: 'export format', default: 'csv', blocks: false, state: 'closed', closed_by: 'out-of-scope', reason: 'later' },
    { id: 'G-5', perspective: 'data', about: 'R-5', missing: 'locale', default: 'en', blocks: false, state: 'closed', closed_by: 'spec-changed', reason: 'R-5 now says' },
    { id: 'G-6', perspective: 'data', about: 'S-1', missing: 'error code for a bad id', default: 'use 404 like the other lookups', blocks: false, impact: 'detail', state: 'closed', closed_by: 'default', reason: 'settled without asking: use 404 like the other lookups', settled: true },
  ];
  const task = (id, after = []) => ({ id, title: `Task ${id}`, cites: ['R-1'], touches: [`src/${id}/`], checks: ['S-1'], after, start: 1, role: 'build', repairs: null, round: null });
  const tasks = { checks: [], tasks: [task('T-001'), task('T-002', ['T-001']), task('T-003', ['T-001'])], not_built: [] };
  return writeRun({ spec, scenarios, design, gaps, tasks, surfaces: surfaces ? SURFACES_EXAMPLE : undefined, source, prdTrace, decisions: '## D-1 Use a list\nbecause it is simple\n' });
}
