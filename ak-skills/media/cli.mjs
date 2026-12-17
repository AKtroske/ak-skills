#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assemble } from './lib/assemble.mjs';
import { voiceover, narrateOver } from './lib/voice.mjs';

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
  voiceover: {
    usage: 'voiceover <script.txt> <outDir> [--engine qwen-small|qwen-large|say] [--over video.mp4 --at times.json]',
    run(argv) {
      const pos = []; const opt = {};
      for (let i = 0; i < argv.length; i++) {
        if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[++i];
        else pos.push(argv[i]);
      }
      const [scriptPath, outDir] = pos;
      if (!scriptPath || !outDir || (opt.over && !opt.at)) {
        throw new Error('usage: media voiceover <script.txt> <outDir> [--engine E] [--over video.mp4 --at times.json]');
      }
      const result = voiceover({ scriptPath, outDir, cwd: process.cwd(), requested: opt.engine });
      if (opt.over) {
        result.video = narrateOver(result, opt.over, JSON.parse(readFileSync(opt.at, 'utf8')), join(outDir, 'over'));
      }
      console.log(JSON.stringify(result, null, 2));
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
