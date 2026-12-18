import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { escHtml, escCell } from '../lib/esc.mjs';
import { walkthroughHtml, architectureHtml, reportMd } from '../lib/page.mjs';
import { prDataFromRun } from '../lib/from-run.mjs';
import { validatePrData } from '../lib/prdata.mjs';

const fixture = fileURLToPath(new URL('./fixtures/run-small/', import.meta.url));
const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const EVIL = '<script>alert(1)</script></details>';

const base = () => ({
  title: 'Saved searches', intent: 'People can save a search.',
  requirements: [{ id: 'R-1', text: EVIL, source: 'spec' }, { id: 'R-2', text: 'Reopen it', source: 'spec' }],
  spec_link: null,
  verification: {
    recorded: true, counts: { passed: 1, failed: 1, not_tested: 0 },
    rows: [
      { requirement: 'R-1', how: 'Ran the flow', result: 'pass', checks: [{ id: 'C-1', title: 'saves <b>it</b>', checker: 'browser', result: 'pass' }] },
      { requirement: 'R-2', how: 'Ran the flow', result: 'fail', checks: [] },
    ],
  },
  needs_human: [], implementation: { architecture: 'A small store.', details: ['one <i>detail</i>'] },
  architecture: {
    parts: [
      { id: 'Web UI!', name: 'Web <UI>', does: 'shows it', files: ['a.js'], requirements: ['R-1'] },
      { id: 'api', name: 'API', does: 'stores it', files: [], requirements: [] },
      { id: 'web-ui', name: 'Collides', does: 'x', files: [], requirements: [] },
    ],
    links: [{ from: 'Web UI!', to: 'api', label: 'calls "it"' }, { from: 'api', to: 'ghost', label: 'x' }],
  },
  demo: { mp4_url: 'https://example.com/demo.mp4', gif_url: null, seconds: 30, narrated: false },
});
const count = (s, re) => (s.match(re) || []).length;

test('escapes untrusted text and never emits a script element', () => {
  for (const embed of ['link', 'inline', 'markdown-attach']) {
    const html = walkthroughHtml(base(), { embed });
    assert.ok(html.includes('&lt;script&gt;'));
    assert.ok(!/<script/i.test(html));
    assert.equal(count(html, /<details/g), count(html, /<\/details>/g));
  }
  assert.ok(!/<script/i.test(architectureHtml(base())));
});

test('no src or href leaves the page except the demo url', () => {
  const html = walkthroughHtml(base(), { embed: 'link' });
  for (const m of html.matchAll(/\s(?:src|href)="([^"]*)"/g)) {
    assert.ok(m[1] === 'https://example.com/demo.mp4' || m[1].startsWith('#'), m[1]);
  }
  assert.match(html, /<video controls preload="metadata" src="https:\/\/example\.com\/demo\.mp4"/);
});

test('a non-http demo url is not linked', () => {
  const d = base(); d.demo.mp4_url = 'javascript:alert(1)';
  assert.ok(!/javascript:/.test(walkthroughHtml(d, { embed: 'link' })));
});

test('no demo', () => {
  const d = base(); d.demo = null;
  const html = walkthroughHtml(d, { embed: 'link' });
  assert.match(html, /No recording for this change\./);
  assert.ok(!html.includes('<video'));
});

test('gif embeds the GIF and points to the playable recording, with no video player', () => {
  const dir = mkdtempSync(join(tmpdir(), 'page-gif-'));
  const p = join(dir, 'demo.gif'); writeFileSync(p, 'GIF89a');
  const html = walkthroughHtml(base(), { embed: 'gif', gifPath: p });
  assert.ok(html.includes('src="data:image/gif;base64,' + Buffer.from('GIF89a').toString('base64')));
  assert.ok(html.includes('recording (30 s) plays in the PR description and in the report artifact'));
  assert.ok(!html.includes('<video'));
  const none = walkthroughHtml(base(), { embed: 'gif', gifPath: join(dir, 'none.gif') });
  assert.ok(!none.includes('<img') && !none.includes('<video') && none.includes('plays in the PR description'));
});

test('markdown-attach renders no video', () => {
  const html = walkthroughHtml(base(), { embed: 'markdown-attach' });
  assert.ok(!html.includes('<video'));
  assert.match(html, /Markdown artifact/);
  assert.ok(html.includes('https://example.com/demo.mp4'));
});

test('inline embeds a small mp4 and falls back to link when missing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pg-'));
  const p = join(dir, 'd.mp4'); writeFileSync(p, 'abc');
  const html = walkthroughHtml(base(), { embed: 'inline', mp4Path: p });
  assert.ok(html.includes('src="data:video/mp4;base64,' + Buffer.from('abc').toString('base64')));
  const miss = walkthroughHtml(base(), { embed: 'inline', mp4Path: join(dir, 'none.mp4') });
  assert.ok(miss.includes('src="https://example.com/demo.mp4"'));
});

test('needs human review comes first when set and is absent when empty', () => {
  const d = base(); d.needs_human = ['Check the <b>copy</b>.'];
  const html = walkthroughHtml(d, { embed: 'link' });
  assert.ok(html.indexOf('Needs human review') >= 0);
  assert.ok(html.indexOf('Needs human review') < html.indexOf('R-1'));
  assert.ok(html.includes('Check the &lt;b&gt;copy&lt;/b&gt;.'));
  assert.ok(!walkthroughHtml(base(), { embed: 'link' }).includes('Needs human review'));
});

test('each requirement is a details with id, text, result and checks', () => {
  const html = walkthroughHtml(base(), { embed: 'link' });
  const m = /<details[^>]*>\s*<summary>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/.exec(html);
  assert.ok(m);
  assert.match(m[1], /R-1/); assert.match(m[1], /pass/); assert.match(m[1], /&lt;script&gt;/);
  assert.match(m[2], /C-1/); assert.match(m[2], /saves &lt;b&gt;it&lt;\/b&gt;/);
});

test('architecture anchors all resolve and ids are unique fragments', () => {
  const html = architectureHtml(base());
  const targets = [...html.matchAll(/<a href="#([^"]+)"/g)].map((m) => m[1]);
  assert.equal(targets.length, 3);
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  for (const t of targets) { assert.match(t, /^part-[a-z0-9-]+$/); assert.ok(ids.includes(t), t); }
  assert.ok(html.includes('Web &lt;UI&gt;'));
  assert.equal(architectureHtml({ ...base(), architecture: null }), null);
});

test('reportMd escapes cells', () => {
  assert.equal(escCell('a|b\nc'), 'a\\|b<br>c');
  assert.equal(escHtml(`<&>"'`), '&lt;&amp;&gt;&quot;&#39;');
  const d = base(); d.verification.rows[0].how = 'a|b\nc'; d.needs_human = ['x'];
  const md = reportMd(d);
  assert.ok(md.includes('a\\|b<br>c'));
  assert.ok(md.includes('Needs human review'));
  assert.ok(!md.includes('<script'));
});

test('real run data renders and the cli writes the files', () => {
  const d = prDataFromRun(fixture);
  assert.ok(validatePrData(d).ok);
  assert.ok(walkthroughHtml(d, { embed: 'link' }).includes('<details'));
  const dir = mkdtempSync(join(tmpdir(), 'pgcli-'));
  const jp = join(dir, 'pr.json'); writeFileSync(jp, JSON.stringify(base()));
  const out = join(dir, 'out');
  const r = spawnSync('node', [cli, 'page', jp, out, '--embed', 'markdown-attach'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  for (const f of ['walkthrough.html', 'architecture.html', 'report.md']) assert.ok(existsSync(join(out, f)), f);
  assert.ok(readFileSync(join(out, 'walkthrough.html'), 'utf8').includes('Markdown artifact'));
  const bad = spawnSync('node', [cli, 'page', jp, out, '--embed', 'nope'], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
});

test('a hostile demo url cannot inject Markdown', () => {
  const d = base(); d.demo.mp4_url = 'https://a.com/x)![p](https://evil.example/t.png';
  const md = reportMd(d);
  assert.ok(md.includes('%29'));
  assert.ok(!md.includes('!['));
  assert.equal(count(md, /\]\(/g), 1);
});

test('empty architecture parts gives no page', () => {
  const d = base(); d.architecture.parts = [];
  assert.equal(architectureHtml(d), null);
});

test('markdown syntax in text stays literal and headings stay one line', () => {
  const d = base(); d.needs_human = ['see [x](https://evil) now']; d.title = 'A\nB `c`';
  const md = reportMd(d);
  assert.ok(md.includes('\\[x\\]\\(https://evil\\)'));
  assert.ok(!md.includes('[x](https://evil)'));
  assert.ok(md.startsWith('# A B \\`c\\`\n'));
});

test('reportMd links the attached recording as ./demo.mp4', () => {
  const md = reportMd(base(), { attached: true });
  assert.ok(md.includes('(./demo.mp4)'));
  assert.ok(!md.includes('example.com/demo.mp4'));
  assert.ok(reportMd(base()).includes('example.com/demo.mp4'));
});

test('a malformed architecture part does not crash and is rejected or defaulted', () => {
  const d = base();
  d.architecture.parts = [{ id: 'a', name: 'A', does: 'x' }];
  d.architecture.links = [];
  assert.equal(validatePrData(d).ok, true);
  assert.deepEqual([d.architecture.parts[0].files, d.architecture.parts[0].requirements], [[], []]);
  assert.ok(architectureHtml(d).includes('part-a'));
  const bad = base(); bad.architecture.parts = [{ id: 1, name: 'A' }, null];
  const r = validatePrData(bad);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /architecture\.parts\[0\]/.test(e)) && r.errors.some((e) => /architecture\.parts\[1\]/.test(e)));
  const badLink = base(); badLink.architecture.links = [{ from: 'a' }];
  assert.ok(validatePrData(badLink).errors.some((e) => /architecture\.links\[0\]/.test(e)));
  const crashy = base(); crashy.architecture.parts = [{ id: 'a', name: 'A' }];
  assert.ok(architectureHtml(crashy).includes('part-a'));
});

test('page cli ignores its output folder', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pgign-'));
  const jp = join(dir, 'pr.json'); writeFileSync(jp, JSON.stringify(base()));
  const out = join(dir, 'out');
  assert.equal(spawnSync('node', [cli, 'page', jp, out], { encoding: 'utf8' }).status, 0);
  assert.equal(readFileSync(join(out, '.gitignore'), 'utf8'), '*\n');
});
