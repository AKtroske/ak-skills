#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { assemble } from './lib/assemble.mjs';

// Subcommand table: later tasks register more entries here.
const commands = {
  assemble: {
    usage: 'assemble <plan.json> <outDir>',
    run([planPath, outDir]) {
      if (!planPath || !outDir) throw new Error('usage: media assemble <plan.json> <outDir>');
      const out = assemble(JSON.parse(readFileSync(planPath, 'utf8')), outDir);
      console.log(JSON.stringify(out, null, 2));
    },
  },
};

const [name, ...rest] = process.argv.slice(2);
const cmd = commands[name];
if (!cmd) {
  console.error(`usage: media <subcommand> [args]\n${Object.values(commands).map((c) => `  ${c.usage}`).join('\n')}`);
  process.exit(name ? 2 : 0);
}
try {
  await cmd.run(rest);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
