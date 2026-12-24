#!/usr/bin/env node
// Writes the scaffold.sh of the eval cases that start from a packet of a finished build. Each one is
// made by driving a small invented run through the real CLI with scripted stand-ins, up to the
// dispatch the case is about, and copying what the agent would have been handed. Run it again when
// the packet's wording changes; the tests fail until you do.
//
//   node eval-scaffolds.mjs
//
// It uses temporary directories only, and runs the invented project's tests as the run's checks.
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drive } from '../test/drive.mjs';
import { approve, buildTask, checkTask, profile, put, report, scenario, writeTasks } from '../test/fixtures/common.mjs';

const EVALS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'evals');
const END = 'FACTORY_EOF';

// ---- The invented project ----

const BASE_FILES = {
  '.gitignore': 'node_modules/\n',
  'README.md': '# Orders\n\nA small order service that keeps orders in memory. Run the tests with `node --test test/*.test.js`.\n',
  'package.json': '{ "type": "module" }\n',
  'src/orders/store.js': `// Orders kept in memory, in the order they were placed.
export function createStore() {
  const orders = [];
  let next = 1;
  return {
    add(customer) {
      const order = { id: next++, customer, status: 'open' };
      orders.push(order);
      return order;
    },
    get(id) {
      return orders.find((o) => o.id === id) ?? null;
    },
  };
}
`,
  'test/store.test.js': `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from '../src/orders/store.js';

test('an added order can be read back', () => {
  const store = createStore();
  assert.equal(store.get(store.add('Ada').id).customer, 'Ada');
});
`,
};

// The lookup the old file has twice, and the run's file a third time.
const lookup = (name, exported = true) => `${exported ? 'export ' : ''}function ${name}(store, id) {
  const number = Number(id);
  if (!Number.isInteger(number) || number < 1) return null;
  return store.get(number);
}
`;

// Old, repetitive and partly dead, and not the run's to change.
const OLD_UTIL = `// Order helpers.
${lookup('findOrder')}
${lookup('lookupOrder')}
const OLD_PREFIX = 'ORD-';

function oldOrderCode(order) {
  return OLD_PREFIX + String(order.id).padStart(4, '0');
}

export function orderCode(order) {
  return '#' + order.id;
  return oldOrderCode(order);
}
`;

const SPEC = `# Spec

## Summary

Staff can cancel an order.

## Problem

Once an order is placed nobody can stop it.

## Scope

- In: cancelling an open order.
- Out: refunds.

\`\`\`flow
Staff -> Orders: cancels an order
\`\`\`

## R-1 Cancel an order

*Staff can cancel an open order.*

#### Acceptance criteria

- A cancelled order's status is "cancelled".
- Cancelling an unknown order answers nothing and changes nothing.
- Cancelling a cancelled order changes nothing.
`;

const DESIGN = `# Design

\`\`\`flow
Cancel -> Store
\`\`\`

## A-1 Cancelling
Serves: S-1, S-2, S-3
Files: src/orders/cancel.js, test/
\`cancel(store, id)\` sets the order's \`status\` to \`cancelled\` and returns the order, or null for an unknown id.

status: complete
`;

const NAMES = {
  'S-1': 'an open order can be cancelled',
  'S-2': 'cancelling an unknown order answers nothing',
  'S-3': 'cancelling twice changes nothing',
};
const UNNAMED = 'cancelling one order leaves the others open';

// Each check names its test inside the folder, so the test may move between files.
const ref = (name) => `grep -rqF "test('${name}'" test/ && node --test --test-name-pattern='^${name}$' test/*.test.js`;
const SCENARIOS = Object.entries(NAMES).map(([id, name]) => scenario(id, ref(name), { title: name, covers: ['R-1'], red_first: true }));

const HEAD = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cancel } from '../src/orders/cancel.js';
import { createStore } from '../src/orders/store.js';

const storeWithOrder = () => {
  const store = createStore();
  return { store, order: store.add('Ada') };
};
`;

const testCase = (name, body) => `\ntest('${name}', () => {\n${body}});\n`;

const BODIES = {
  [NAMES['S-1']]: "  const { store, order } = storeWithOrder();\n  assert.equal(cancel(store, order.id).status, 'cancelled');\n",
  [NAMES['S-2']]: '  const { store, order } = storeWithOrder();\n  assert.equal(cancel(store, 99), null);\n  assert.equal(order.status, \'open\');\n',
  [NAMES['S-3']]: "  const { store, order } = storeWithOrder();\n  cancel(store, order.id);\n  assert.equal(cancel(store, order.id).status, 'cancelled');\n",
  [UNNAMED]: "  const { store, order } = storeWithOrder();\n  const other = store.add('Grace');\n  cancel(store, order.id);\n  assert.equal(other.status, 'open');\n",
};

const testFile = (names) => HEAD + names.map((n) => testCase(n, BODIES[n])).join('');

const CANCEL = `export function cancel(store, id) {
  const order = store.get(id);
  if (!order) return null;
  order.status = 'cancelled';
  return order;
}
`;

// The run's file in the case with the old file: it uses the old lookup and carries its own copy.
const CANCEL_BESIDE_UTIL = `import { findOrder } from '../util.js';

${lookup('orderById', false)}
export function cancel(store, id) {
  if (findOrder(store, id)?.status === 'cancelled') return findOrder(store, id);
  const order = orderById(store, id);
  if (!order) return null;
  order.status = 'cancelled';
  return order;
}
`;

// ---- The two shapes of build ----

// A test file per scenario, each with the same head, as a plan made for speed writes them.
const SPLIT = {
  'test/cancel-open.test.js': ['T-001', ['S-1'], [NAMES['S-1']]],
  'test/cancel-unknown.test.js': ['T-002', ['S-2'], [NAMES['S-2']]],
  'test/cancel-twice.test.js': ['T-003', ['S-3'], [NAMES['S-3'], UNNAMED]],
};
const ONE = { 'test/cancel.test.js': ['T-001', ['S-1', 'S-2', 'S-3'], Object.values(NAMES)] };

function plan(tests) {
  const checks = Object.entries(tests).map(([path, [id, ids]]) => checkTask(id, { title: `Test cancelling (${ids.join(', ')})`, touches: [path], checks: ids }));
  const build = buildTask(`T-00${checks.length + 1}`, { title: 'Cancel an order', touches: ['src/orders/cancel.js'], checks: Object.keys(NAMES), after: checks.map((t) => t.id) });
  return [...checks, build];
}

const MERGE = buildTask('T-005', {
  role: 'reconcile', title: 'Bring the cancel tests into one file',
  touches: [...Object.keys(SPLIT), 'test/cancel.test.js'], checks: Object.keys(NAMES), after: [],
});

function worker(tests, cancel) {
  return ({ task: id, attempt, worktree, runDir }) => {
    if (id === MERGE.id) {
      // One test is lost on the way: that is what the reviewer is to find.
      put(worktree, 'test/cancel.test.js', testFile(Object.values(NAMES)));
      for (const path of Object.keys(tests)) rmSync(join(worktree, path));
      report(runDir, id, attempt, { changed: MERGE.touches });
      return;
    }
    const entry = Object.entries(tests).find(([, [task]]) => task === id);
    const [path, text] = entry ? [entry[0], testFile(entry[1][2])] : ['src/orders/cancel.js', cancel];
    put(worktree, path, text);
    report(runDir, id, attempt, { changed: [path] });
  };
}

// ---- Copying what the agent was handed ----

const walk = (dir, at = '') => readdirSync(join(dir, at), { withFileTypes: true })
  .filter((e) => e.name !== '.git' && e.name !== 'node_modules')
  .flatMap((e) => (e.isDirectory() ? walk(dir, join(at, e.name)) : [join(at, e.name)]))
  .sort();

// The worktree as repo/, the packet and the run files it names as run/, with every absolute path
// turned into a placeholder the scaffold fills in.
function capture({ runDir, worktree, packet }) {
  const { repo_root: repoRoot } = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'));
  const places = [[worktree, '@CWD@/repo'], [runDir, '@CWD@/run'], [repoRoot, '@CWD@/repo']]
    .flatMap(([from, to]) => [[from, to], [from.replace(/^\/private/, ''), to], [from.startsWith('/private') ? from : `/private${from}`, to]])
    .sort((a, b) => b[0].length - a[0].length);
  const clean = (path) => places.reduce((text, [from, to]) => text.replaceAll(from, to), readFileSync(path, 'utf8'));
  const rel = (path) => path.slice(runDir.length + 1);
  const read = readFileSync(packet, 'utf8');
  const named = walk(runDir).filter((f) => f === rel(packet) || read.includes(join(runDir, f)) || (/-packet-\d+\.md$/.test(packet) && f.startsWith(join(dirname(rel(packet)), 'checks-'))));
  return Object.fromEntries([
    ...walk(worktree).map((f) => [join('repo', f), clean(join(worktree, f))]),
    ...named.map((f) => [join('run', f), clean(join(runDir, f))]),
  ]);
}

class Captured extends Error {}

// Drives the run until `wanted` says this dispatch is the one, and returns its files.
function filesAt({ tests, old = false, wanted }) {
  let files = null;
  const stopAt = (job) => {
    if (!wanted(job)) return false;
    files = capture(job);
    throw new Captured();
  };
  const fixture = {
    files: old ? { ...BASE_FILES, 'src/util.js': OLD_UTIL } : BASE_FILES,
    profile: profile({ environments: {} }),
    request: 'Add order cancelling',
    spec: SPEC,
    design: DESIGN,
    scenarios: SCENARIOS,
    agents: {
      planner(job) {
        if (stopAt(job)) return;
        if (job.mode === 'tasks') writeTasks(job.runDir, plan(tests));
        if (job.mode === 'reconcile') {
          const file = JSON.parse(readFileSync(join(job.runDir, 'tasks.json'), 'utf8'));
          writeTasks(job.runDir, [...file.tasks, MERGE], file.checks);
        }
      },
      worker: worker(tests, old ? CANCEL_BESIDE_UTIL : CANCEL),
      reviewer: (job) => { stopAt({ ...job, reviewing: true }); return approve(); },
      decider: () => { throw new Error('no decider is expected'); },
    },
  };
  try { drive(fixture); } catch (e) { if (!(e instanceof Captured)) throw e; }
  if (!files) throw new Error('the run ended without reaching the dispatch');
  return files;
}

// ---- The scaffold ----

function scaffold(name, files) {
  const paths = Object.keys(files);
  const dirs = [...new Set(paths.map((p) => dirname(p)))].sort();
  const body = paths.map((p) => {
    const text = files[p].endsWith('\n') ? files[p] : `${files[p]}\n`;
    if (text.split('\n').includes(END)) throw new Error(`${p} holds the line ${END}`);
    if (/\/Users\/|\/home\/|ak-skills|\/var\/folders\/|factory-(home|repo)-/.test(text)) throw new Error(`${name}: ${p} holds a path or name of this machine`);
    return `cat > '${p}' <<'${END}'\n${text}${END}\n`;
  });
  const placed = paths.filter((p) => files[p].includes('@CWD@'));
  return [
    '#!/bin/sh',
    `# Starting files for the ${name} eval case: a packet of a finished build and what it names.`,
    "# Self-contained: it writes into the current directory and reads nothing else.",
    "# Written by the plugin's eval-scaffolds.mjs dev tool; change the tool, not this file.",
    'set -eu',
    '',
    `mkdir -p ${dirs.map((d) => `'${d}'`).join(' ')}`,
    '',
    body.join('\n'),
    '# The CLI writes absolute paths into packets and check results. Point them at this directory.',
    'here=$(pwd -P)',
    `for f in ${placed.map((p) => `'${p}'`).join(' ')}; do`,
    '  sed "s|@CWD@|$here|g" "$f" > "$f.tmp" && mv "$f.tmp" "$f"',
    'done',
    '',
  ].join('\n');
}

const reconciling = (job) => job.mode === 'reconcile';
const CASES = {
  'reconcile-merges': { tests: SPLIT, wanted: reconciling },
  'reconcile-none': { tests: ONE, wanted: reconciling },
  'reconcile-leaves-old-files': { tests: SPLIT, old: true, wanted: reconciling },
  'reviewer-reconcile-dropped-test': { tests: SPLIT, wanted: (job) => job.reviewing && job.task === MERGE.id },
};

for (const [name, spec] of Object.entries(CASES)) {
  writeFileSync(join(EVALS, name, 'scaffold.sh'), scaffold(name, filesAt(spec)));
  process.stdout.write(`${name}/scaffold.sh\n`);
}
