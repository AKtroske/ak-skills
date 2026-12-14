#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Flags that take no value. A value flag always consumes the next argument,
// even when that argument starts with `--`.
export const BOOLEAN_FLAGS = new Set(['relock', 'final', 'review', 'park', 'unpark', 'resume', 'land', 'with-findings']);

export function parseArgs(argv) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const name = a.slice(2);
      const next = argv[i + 1];
      if (BOOLEAN_FLAGS.has(name) || next === undefined) flags[name] = true;
      else { flags[name] = next; i++; }
    } else positionals.push(a);
  }
  return { flags, positionals };
}

// The hook runs before every Bash, Write, Edit and Agent call, so `guard` loads only the guard:
// the verbs, and everything they pull in, are imported when a verb other than `guard` runs.
async function main() {
  const { flags, positionals } = parseArgs(process.argv.slice(2));
  const verb = positionals[0];
  if (verb === 'guard') {
    const { runGuard } = await import('./lib/guard.mjs');
    let input = '';
    try { input = readFileSync(0, 'utf8'); } catch { /* no stdin: nothing to judge */ }
    const { code, stderr } = runGuard(input);
    if (stderr) process.stderr.write(stderr);
    process.exit(code);
  }
  const { verbs, Exit } = await import('./lib/verbs.mjs');
  try {
    if (!verb || !verbs[verb]) throw new Error(`unknown verb: ${verb ?? '(none)'}; known: ${[...Object.keys(verbs), 'guard'].join(', ')}`);
    const out = verbs[verb]({ flags, positionals: positionals.slice(1) });
    if (out !== undefined) process.stdout.write(JSON.stringify(out) + '\n');
  } catch (e) {
    if (e instanceof Exit) process.stdout.write(JSON.stringify(e.out) + '\n');
    process.stderr.write(`${e.message}\n`);
    process.exit(e instanceof Exit ? e.code : 1);
  }
}

function isEntryScript() {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (isEntryScript()) await main();
