import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { renderBody, DEMO_START, DEMO_END } from '../lib/body.mjs';

const template = readFileSync(new URL('../../skills/open-pr/assets/pr-body.md', import.meta.url), 'utf8');
const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));

const base = () => ({
  title: 'Saved searches', intent: 'People can save a search.\n\nThey can reopen it.',
  requirements: [{ id: 'R-1', text: 'Save a search', source: 'spec' }, { id: 'R-2', text: 'Reopen it', source: 'spec' }, { id: 'R-3', text: 'Delete it', source: 'spec' }],
  spec_link: null,
  verification: {
    recorded: true, counts: { passed: 2, failed: 1, not_tested: 0 },
    rows: [
      { requirement: 'R-1', how: 'Ran the flow', result: 'pass', checks: [] },
      { requirement: 'R-2', how: 'Ran the flow', result: 'pass', checks: [] },
      { requirement: 'R-3', how: 'Ran the flow', result: 'fail', checks: [] },
    ],
  },
  needs_human: ['Check the empty state on a phone.'],
  implementation: { architecture: 'A small store.', details: ['one detail', 'two detail'] },
  architecture: null, demo: null,
});
const demo = (o = {}) => ({ narrated: true, seconds: 93, gif_url: 'https://x.test/a(1).gif', mp4_url: 'https://x.test/v(1).mp4', ...o });

test('sections appear in template order, implementation collapsed last', () => {
  const out = renderBody(base(), template);
  const idx = ['## Intent', '## Requirements', '## Verification', '## Needs human review', '<details><summary>Implementation</summary>'].map((h) => out.indexOf(h));
  assert.ok(idx.every((i) => i >= 0));
  assert.deepEqual([...idx].sort((a, b) => a - b), idx);
  assert.ok(out.includes('People can save a search.\n\nThey can reopen it.'));
  assert.ok(out.includes('</details>'));
  assert.ok(!out.includes('{{'));
});

test('empty needs_human and null implementation drop their sections', () => {
  const d = base(); d.needs_human = []; d.implementation = null;
  const out = renderBody(d, template);
  assert.ok(!out.includes('## Needs human review'));
  assert.ok(!out.includes('<details>'));
  assert.ok(out.trimEnd().endsWith('|'));
  assert.ok(!/\n{3,}/.test(out));
});

test('counts line and table', () => {
  const out = renderBody(base(), template);
  assert.ok(out.includes('✅ 2 passed · ❌ 1 failed · ⚠️ 0 not tested\n\n| Requirement | How it was checked | Result |'));
  assert.ok(out.includes('| R-1 Save a search | Ran the flow | ✅ pass |'));
  assert.ok(out.includes('| R-3 Delete it | Ran the flow | ❌ fail |'));
});

test('unrecorded verification has no table', () => {
  const d = base(); d.verification = { recorded: false, counts: { passed: 0, failed: 0, not_tested: 3 }, rows: [] };
  const out = renderBody(d, template);
  assert.ok(out.includes("Verification wasn't recorded for this change."));
  assert.ok(!out.includes('| Requirement'));
});

test('no demo means no markers and no play link', () => {
  const out = renderBody(base(), template);
  assert.ok(!out.includes(DEMO_START) && !out.includes('▶'));
});

test('demo block: gif, narrated link, artifacts note, encoded urls', () => {
  const out = renderBody({ ...base(), demo: demo() }, template);
  assert.equal(out.split(DEMO_START).length - 1, 1);
  assert.equal(out.split(DEMO_END).length - 1, 1);
  const block = out.slice(out.indexOf(DEMO_START), out.indexOf(DEMO_END));
  assert.ok(block.includes('![Demo](https://x.test/a%281%29.gif)'));
  assert.ok(block.includes('▶ [Narrated demo (93 s)](https://x.test/v%281%29.mp4)'));
  assert.ok(block.includes('Interactive pages: Artifacts tab'));
  assert.ok(renderBody({ ...base(), demo: demo({ narrated: false, gif_url: null }) }, template).includes('▶ [Demo recording (93 s)]'));
  assert.ok(!renderBody({ ...base(), demo: demo({ gif_url: null }) }, template).includes('![Demo]'));
});

test('demo block: a GitHub upload is a bare line, so the description plays it; anything else stays a link', () => {
  const up = 'https://github.com/user-attachments/assets/3e14ed61-aeec-45d4-a053-c8591a1cb9cb';
  const out = renderBody({ ...base(), demo: demo({ mp4_url: up }) }, template);
  const lines = out.slice(out.indexOf(DEMO_START), out.indexOf(DEMO_END)).split('\n');
  const i = lines.indexOf(up);
  assert.ok(i > 0, 'upload on a line of its own');
  assert.equal(lines[i - 1], '');
  assert.equal(lines[i + 1], '');
  assert.ok(lines.includes('Narrated demo (93 s):'));
  assert.ok(!out.includes(`](${up})`));
  // A look-alike with more after the id is not trusted as an upload.
  const odd = renderBody({ ...base(), demo: demo({ mp4_url: `${up}/../x` }) }, template);
  assert.ok(odd.includes('▶ [Narrated demo (93 s)]('));
});

test('more than 12 requirements with a spec link collapse to the 12 shortest', () => {
  const d = base();
  d.requirements = Array.from({ length: 14 }, (_, i) => ({ id: `R-${i + 1}`, text: i < 2 ? 'a very long requirement text that is the longest of all' : `t${i}`, source: 'spec' }));
  d.spec_link = 'https://x.test/spec';
  const reqs = renderBody(d, template).split('## Requirements')[1].split('## Verification')[0];
  assert.ok(reqs.includes('Spec: <https://x.test/spec>'));
  assert.equal(reqs.split('\n- ').length - 1, 12);
  assert.ok(!reqs.includes('very long'));
  d.spec_link = null;
  assert.equal(renderBody(d, template).split('## Requirements')[1].split('## Verification')[0].split('\n- ').length - 1, 14);
});

test('untrusted text is escaped', () => {
  const d = base();
  d.intent = '<script>x</script> [a](http://e)';
  d.requirements[0].text = '<img src=x>';
  d.needs_human = ['</details><b>'];
  d.verification.rows[0].how = 'a | b <i>';
  d.implementation.architecture = '<b>arch</b>';
  const out = renderBody(d, template);
  assert.ok(!/<script|<img|<b>|<i>/.test(out));
  assert.ok(!out.includes('[a](http'));
  assert.equal(out.split('</details>').length - 1, 1);
  assert.ok(out.includes('a \\| b'));
});

test('body subcommand writes the file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'body-'));
  writeFileSync(join(dir, 'd.json'), JSON.stringify(base()));
  const r = spawnSync(process.execPath, [cli, 'body', join(dir, 'd.json'), join(dir, 'o.md')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(readFileSync(join(dir, 'o.md'), 'utf8').startsWith('## Intent'));
});

test('placeholders inside untrusted text are not expanded', () => {
  const d = base();
  d.intent = 'see {{requirements}} and {{needs_human}} and {{verification}}';
  d.requirements[0].text = 'x {{needs_human}} {{verification}}';
  d.needs_human = [];
  const out = renderBody(d, template);
  assert.ok(!out.includes('## Needs human review'));
  assert.equal(out.split('## Intent')[1].split('## Requirements')[0].trim(), 'see {{requirements}} and {{needs\\_human}} and {{verification}}');
  assert.ok(out.includes('- R-1 x {{needs\\_human}} {{verification}}'));
  assert.equal(out.split('## Verification').length, 2);
  assert.equal(out.split('| Requirement |').length, 2);
  const clean = renderBody({ ...base(), needs_human: [] }, template);
  assert.ok(!clean.includes('{{') && !clean.includes('## Needs human review'));
});

test('unknown result label falls back to the raw string', () => {
  const d = base(); d.verification.rows[0].result = 'weird';
  const out = renderBody(d, template);
  assert.ok(out.includes('| weird |') && !out.includes('undefined'));
});

test('GitHub syntax in text is neutralised', () => {
  const d = base();
  d.intent = 'ping @octocat about #12 and snake_case ~~x~~';
  d.needs_human = ['# big', '> quote', '1. first', '- dash', 'plain'];
  const out = renderBody(d, template);
  assert.ok(!/@octocat/.test(out) && out.includes('&#64;octocat'));
  assert.ok(!/#12/.test(out) && out.includes('&#35;12'));
  assert.ok(out.includes('snake\\_case \\~\\~x\\~\\~'));
  assert.ok(out.includes('- \\# big'));
  assert.ok(out.includes('- &gt; quote'));
  assert.ok(out.includes('- 1\\. first'));
  assert.ok(out.includes('- \\- dash'));
});
