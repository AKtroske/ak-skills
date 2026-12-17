#!/usr/bin/env node
import { publish } from './lib/publish.mjs';

const pos = []; const opt = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--narrated') opt.narrated = true;
  else if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[++i];
  else pos.push(argv[i]);
}
const [prUrl, dir] = pos;
if (!prUrl || !dir || (opt.lead && !['html', 'markdown', 'comment'].includes(opt.lead))) {
  console.error('usage: open-pr-publish <pr-url> <dir> [--lead html|markdown|comment] [--narrated] [--seconds <n>]');
  process.exit(2);
}
try {
  const r = publish({ prUrl, dir, lead: opt.lead, narrated: !!opt.narrated, seconds: opt.seconds === undefined ? undefined : Number(opt.seconds) });
  console.log(JSON.stringify({ ok: true, ...r }));
} catch (e) {
  console.log(JSON.stringify({ ok: false, mode: 'comment', assets: [], warnings: [String(e.message || e)] }));
  process.exit(1);
}
