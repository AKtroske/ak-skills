#!/usr/bin/env node
import { git } from './lib/git.mjs';
import { loadProfile } from './lib/profile.mjs';
import { createRun } from './lib/runs.mjs';

export function parseArgs(argv) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) flags[a.slice(2)] = true;
      else { flags[a.slice(2)] = next; i++; }
    } else positionals.push(a);
  }
  return { flags, positionals };
}

const verbs = {
  init({ flags }) {
    if (typeof flags.request !== 'string' || !flags.request.trim()) throw new Error('init needs --request <text>');
    const cwd = process.cwd();
    const root = git(cwd, 'rev-parse', '--show-toplevel');
    loadProfile(root);
    const { runId, runDir } = createRun({ cwd: root, request: flags.request });
    return { run_id: runId, run_dir: runDir };
  },
};

function main() {
  const { flags, positionals } = parseArgs(process.argv.slice(2));
  try {
    const verb = positionals[0];
    if (!verb || !verbs[verb]) throw new Error(`unknown verb: ${verb ?? '(none)'}; known: ${Object.keys(verbs).join(', ')}`);
    const out = verbs[verb]({ flags, positionals: positionals.slice(1) });
    if (out !== undefined) process.stdout.write(JSON.stringify(out) + '\n');
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
}

main();
