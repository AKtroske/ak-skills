#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { assemble } from './lib/assemble.mjs';
import { voiceover, narrateOver } from './lib/voice.mjs';
import { prDataFromRun } from './lib/from-run.mjs';
import { validatePrData } from './lib/prdata.mjs';
import { renderBody } from './lib/body.mjs';
import { walkthroughHtml, architectureHtml, reportMd } from './lib/page.mjs';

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
  'from-run': {
    usage: 'from-run <runDir> <out.json>',
    run([runDir, outPath]) {
      if (!runDir || !outPath) throw new Error('usage: media from-run <runDir> <out.json>');
      const data = prDataFromRun(runDir);
      const v = validatePrData(data);
      if (!v.ok) throw new Error(`PrData is invalid: ${v.errors.join('; ')}`);
      writeFileSync(outPath, JSON.stringify(data, null, 2) + '\n');
      console.log(outPath);
    },
  },
  body: {
    usage: 'body <pr-data.json> <out.md>',
    run([dataPath, outPath]) {
      if (!dataPath || !outPath) throw new Error('usage: media body <pr-data.json> <out.md>');
      const d = JSON.parse(readFileSync(dataPath, 'utf8'));
      const v = validatePrData(d);
      if (!v.ok) throw new Error(`PrData is invalid: ${v.errors.join('; ')}`);
      const template = readFileSync(new URL('../skills/open-pr/assets/pr-body.md', import.meta.url), 'utf8');
      writeFileSync(outPath, renderBody(d, template));
      console.log(outPath);
    },
  },
  page: {
    usage: 'page <pr-data.json> <outDir> [--embed link|inline|markdown-attach] [--mp4 path]',
    run(argv) {
      const pos = []; const opt = {};
      for (let i = 0; i < argv.length; i++) {
        if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[++i];
        else pos.push(argv[i]);
      }
      const [dataPath, outDir] = pos;
      const embed = opt.embed || 'link';
      if (!dataPath || !outDir || !['link', 'inline', 'markdown-attach'].includes(embed)) {
        throw new Error('usage: media page <pr-data.json> <outDir> [--embed link|inline|markdown-attach] [--mp4 path]');
      }
      const d = JSON.parse(readFileSync(dataPath, 'utf8'));
      const v = validatePrData(d);
      if (!v.ok) throw new Error(`PrData is invalid: ${v.errors.join('; ')}`);
      mkdirSync(outDir, { recursive: true });
      const files = ['walkthrough.html', 'report.md'];
      writeFileSync(join(outDir, 'walkthrough.html'), walkthroughHtml(d, { embed, mp4Path: opt.mp4 }));
      const arch = architectureHtml(d);
      if (arch) { writeFileSync(join(outDir, 'architecture.html'), arch); files.splice(1, 0, 'architecture.html'); }
      writeFileSync(join(outDir, 'report.md'), reportMd(d));
      console.log(files.map((f) => join(outDir, f)).join('\n'));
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
