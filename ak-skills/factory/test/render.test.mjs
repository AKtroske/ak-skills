import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpRepo, factory, seedRun, task, tasksFile, LOCKED, S1, S2, openPlannerDispatch } from './helpers.mjs';
import { mdToHtml } from '../lib/md.mjs';
import { sequenceSvg, graphSvg } from '../lib/diagram.mjs';
import { renderPage } from '../lib/render.mjs';

const repo = tmpRepo({ 'a.txt': 'x' });
const page = (runDir) => readFileSync(renderPage(runDir), 'utf8');
const scenarioData = (html) => {
  const m = /<script type="application\/json" id="scenario-data">([\s\S]*?)<\/script>/.exec(html);
  return m ? JSON.parse(m[1]) : null;
};
const section = (html, name) => {
  const m = new RegExp(`<section id="${name}">([\\s\\S]*?)</section>`).exec(html);
  return m ? m[1] : null;
};
const GAP = (o) => ({ perspective: 'experience', about: 'R-2', missing: 'what an empty list says', default: 'show "No requests"', blocks: false, ...o });

test('S-22: a gap closed by default is listed under Assumptions with the default used', () => {
  const run = seedRun(repo, { ...LOCKED, gaps: [GAP()] });
  const s = section(page(run), 'assumptions');
  assert.match(s, /G-1/);
  assert.match(s, /show &quot;No requests&quot;/);
  assert.doesNotMatch(section(page(run), 'gaps'), /G-1/);
});

test('an open blocking gap is marked as blocking approval', () => {
  const run = seedRun(repo, { ...LOCKED, lock: false, gaps: [GAP({ blocks: true })] });
  const s = section(page(run), 'gaps');
  assert.match(s, /G-1/);
  assert.match(s, /open: blocks approval/);
});

test('a gap closed another way lists how it closed', () => {
  const run = seedRun(repo, { ...LOCKED, lock: false, gaps: [GAP({ blocks: true })] });
  factory(['gap', 'close', 'G-1', '--by', 'out-of-scope', '--reason', 'later', '--run', run]);
  const s = section(page(run), 'gaps');
  assert.match(s, /out-of-scope/);
  assert.match(s, /later/);
});

test('the page makes no external request', () => {
  const run = seedRun(repo, { ...LOCKED, scenarios: [S1, S2], gaps: [GAP()], tasks: tasksFile([task('T-001')]) });
  writeFileSync(join(run, 'decisions.md'), '## D-1\nchose a thing\n');
  const html = page(run);
  assert.doesNotMatch(html, /https?:\/\//);
  assert.doesNotMatch(html, /<link\b/);
  assert.doesNotMatch(html, /\ssrc=/);
  assert.doesNotMatch(html, /url\(|@import/);
  assert.match(html, /prefers-color-scheme:\s*dark/);
});

test('no resource-loading tag is emitted whatever the input', () => {
  const evil = [
    '# T <link rel=stylesheet href=x>', '## R-1 x', '<img src=x onerror=alert(1)>', '![pic](https://e.invalid/p.png)',
    '<iframe src=x></iframe><script src=x></script>', '[a](https://e.invalid/)',
  ].join('\n');
  const run = seedRun(repo, { ...LOCKED, spec: evil });
  writeFileSync(join(run, 'design.md'), evil);
  writeFileSync(join(run, 'decisions.md'), evil);
  const html = page(run);
  assert.doesNotMatch(html, /<link\b/);
  assert.doesNotMatch(html, /<img\b/);
  assert.doesNotMatch(html, /<iframe\b/);
  assert.doesNotMatch(html, /<script[^>]*\ssrc=/);
  assert.doesNotMatch(html, /url\(|@import/);
  assert.match(html, /<a href="https:\/\/e\.invalid\/" rel="noopener noreferrer">a<\/a>/);
});

test('the scenario table data equals scenarios.json', () => {
  const run = seedRun(repo, { ...LOCKED, scenarios: [S1, S2] });
  assert.deepEqual(scenarioData(page(run)), [S1, S2]);
});

test('a scenario title that closes the script block stays data', () => {
  const bad = { ...S1, title: '</script><script>alert(1)</script>' };
  const run = seedRun(repo, { ...LOCKED, scenarios: [bad] });
  const html = page(run);
  assert.deepEqual(scenarioData(html), [bad]);
  assert.doesNotMatch(html, /<script>alert/);
  assert.equal((html.match(/<\/script>/g) || []).length, 2, 'only the page own two script blocks close');
  assert.doesNotMatch(html, /innerHTML/);
});

test('text is escaped', () => {
  assert.match(mdToHtml('a <script>x</script>'), /&lt;script&gt;/);
});

test('raw html in spec.md is shown as text', () => {
  const run = seedRun(repo, { ...LOCKED, spec: '# T\n\n## R-1 x\n<img src=x onerror=alert(1)>\n' });
  const html = page(run);
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('links: only http, https, mailto and same-page fragments become anchors', () => {
  assert.match(mdToHtml('[x](javascript:alert(1))'), /^<p>x<\/p>$/);
  assert.doesNotMatch(mdToHtml('[x](JaVaScRiPt:alert(1))'), /<a\b/);
  assert.doesNotMatch(mdToHtml('[x](data:text/html,hi)'), /<a\b/);
  assert.doesNotMatch(mdToHtml('[x](//e.invalid/)'), /<a\b/);
  assert.match(mdToHtml('[x](#R-1)'), /<a href="#R-1">x<\/a>/);
  assert.match(mdToHtml('[x](mailto:a@b.invalid)'), /<a href="mailto:a@b.invalid"/);
  assert.match(mdToHtml('[x](https://e.invalid/a?b=1&c=2)'), /href="https:\/\/e\.invalid\/a\?b=1&amp;c=2"/);
});

test('link text and attribute values are escaped', () => {
  const h = mdToHtml('[<b>x</b>](https://e.invalid/"onmouseover="x)');
  assert.doesNotMatch(h, /<b>/);
  assert.doesNotMatch(h, /"onmouseover="/);
});

test('an image renders as its alt text', () => {
  assert.equal(mdToHtml('![a cat](https://e.invalid/c.png)'), '<p>a cat</p>');
});

test('headings take an id only from a leading R- or A- number', () => {
  const h = mdToHtml('## R-3 Withdraw\n### A-2 Design\n## Free "text" id\n#### R-9x');
  assert.match(h, /<h2 id="R-3">R-3 Withdraw<\/h2>/);
  assert.match(h, /<h3 id="A-2">/);
  assert.match(h, /<h2>Free &quot;text&quot; id<\/h2>/);
  assert.doesNotMatch(h, /id="R-9x/);
});

test('lists, nesting, code, bold and italics', () => {
  const h = mdToHtml('- a\n  - b\n- c\n\n1. one\n2. two\n\n```js\nlet x = "<";\n```\n\nuse `a<b` and **bold** and *it*');
  assert.match(h, /<ul><li>a<ul><li>b<\/li><\/ul><\/li><li>c<\/li><\/ul>/);
  assert.match(h, /<ol><li>one<\/li><li>two<\/li><\/ol>/);
  assert.match(h, /<pre><code>let x = &quot;&lt;&quot;;\n<\/code><\/pre>/);
  assert.match(h, /<code>a&lt;b<\/code>/);
  assert.match(h, /<strong>bold<\/strong>/);
  assert.match(h, /<em>it<\/em>/);
});

test('a pipe table becomes a table with header cells', () => {
  const h = mdToHtml('| a | b |\n|---|---|\n| 1 | <x> |\n');
  assert.match(h, /<table>/);
  assert.equal((h.match(/<th>/g) || []).length, 2);
  assert.match(h, /<td>1<\/td><td>&lt;x&gt;<\/td>/);
});

test('a sequence block becomes an svg naming each participant once', () => {
  const h = mdToHtml('```sequence\nUser -> API: withdraw\nAPI --> User: 200\n```');
  assert.equal((h.match(/<svg\b/g) || []).length, 1);
  assert.doesNotMatch(h, /<pre>/);
  assert.equal((h.match(/>User</g) || []).length, 1);
  assert.equal((h.match(/>API</g) || []).length, 1);
  assert.match(h, />withdraw</);
  assert.match(h, />200</);
  assert.match(h, /class="ar ret"/);
});

test('sequence labels are escaped text', () => {
  const svg = sequenceSvg('A<b -> B&c: x</text><script>');
  assert.doesNotMatch(svg, /<script>/);
  assert.match(svg, /A&lt;b/);
  assert.match(svg, /B&amp;c/);
});

test('a flow block becomes a graph', () => {
  const h = mdToHtml('```flow\nA -> B\nB -> C\n```');
  assert.match(h, /<svg\b/);
  assert.match(h, />C</);
});

const yOf = (svg, id) => Number(new RegExp(`<g[^>]*data-id="${id}"[^>]*>\\s*<rect[^>]*\\sy="(\\d+(?:\\.\\d+)?)"`).exec(svg)[1]);

test('graphSvg puts a dependent task on a lower layer than its dependency', () => {
  const svg = graphSvg([{ id: 'T-001', label: 'one' }, { id: 'T-002', label: 'two' }], [['T-001', 'T-002']]);
  assert.ok(yOf(svg, 'T-002') > yOf(svg, 'T-001'));
});

test('graphSvg layers by the deepest parent and spreads a layer evenly', () => {
  const n = (id) => ({ id, label: id });
  const svg = graphSvg([n('A'), n('B'), n('C'), n('D')], [['A', 'B'], ['B', 'C'], ['A', 'C'], ['A', 'D']]);
  assert.ok(yOf(svg, 'C') > yOf(svg, 'B'));
  assert.equal(yOf(svg, 'B'), yOf(svg, 'D'));
});

test('graphSvg returns on a cycle', () => {
  const n = (id) => ({ id, label: id });
  const svg = graphSvg([n('A'), n('B')], [['A', 'B'], ['B', 'A']]);
  assert.match(svg, /<svg\b/);
  assert.ok(yOf(svg, 'B') > yOf(svg, 'A'));
  assert.match(mdToHtml('```flow\nA -> B\nB -> A\nC -> C\n```'), /<svg\b/);
});

test('a task title with markup renders as text in the graph', () => {
  const run = seedRun(repo, { ...LOCKED, tasks: tasksFile([task('T-001', { title: 'a < b & <script>x</script>' })]) });
  const html = page(run);
  assert.match(section(html, 'tasks'), /a &lt; b &amp; &lt;script&gt;x&lt;\/script&gt;/);
  assert.doesNotMatch(section(html, 'tasks'), /<script>/);
});

test('the design and tasks sections appear only when their files exist', () => {
  const bare = seedRun(repo, { spec: LOCKED.spec, scenarios: [S1] });
  const a = page(bare);
  assert.equal(section(a, 'design'), null);
  assert.equal(section(a, 'tasks'), null);
  assert.equal(section(a, 'decisions'), null);
  assert.equal(section(a, 'assumptions'), null);
  assert.ok(section(a, 'behaviour'));
  const full = seedRun(repo, { ...LOCKED, tasks: tasksFile([task('T-001'), task('T-002', { after: ['T-001'] })]) });
  writeFileSync(join(full, 'decisions.md'), '## D-1 Use a list\nbecause\n');
  const b = page(full);
  assert.match(section(b, 'design'), /Request list/);
  assert.match(section(b, 'tasks'), /<svg\b/);
  assert.match(section(b, 'tasks'), /T-002/);
  assert.match(section(b, 'decisions'), /Use a list/);
});

test('the title and summary come from spec.md before its first R- heading', () => {
  const run = seedRun(repo, { ...LOCKED, spec: '# Withdraw\n\nBuyers can take a request back.\n\n## R-1 One\ntext\n' });
  const html = page(run);
  assert.match(html, /<h1>Withdraw<\/h1>/);
  assert.match(html, /<p>Buyers can take a request back\.<\/p>/);
});

test('an unparsable gaps.json or tasks-validated.json is named in its section and the page still renders', () => {
  const run = seedRun(repo, LOCKED);
  writeFileSync(join(run, 'gaps.json'), '{nope');
  writeFileSync(join(run, 'tasks-validated.json'), '[[');
  const html = page(run);
  assert.match(section(html, 'gaps'), /gaps\.json/);
  assert.match(section(html, 'tasks'), /tasks-validated\.json/);
  assert.ok(section(html, 'behaviour'));
});

test('factory render prints the page and no next field, and writes only spec.html', () => {
  const run = seedRun(repo, LOCKED);
  const r = factory(['render', '--run', run]);
  assert.equal(r.code, 0);
  assert.deepEqual(Object.keys(r.json), ['page']);
  assert.equal(r.json.page, join(run, 'spec.html'));
  assert.ok(existsSync(r.json.page));
  assert.equal(existsSync(join(run, 'actions.jsonl')), false);
});

test('validate tasks renders the page, and a render failure does not fail it', () => {
  const run = seedRun(repo, { ...LOCKED, tasks: tasksFile([task('T-001')]), validated: false });
  const ok = factory(['validate', 'tasks', '--run', run]);
  assert.equal(ok.code, 0);
  assert.match(readFileSync(join(run, 'spec.html'), 'utf8'), /T-001/);
  assert.equal(ok.json.render_error, undefined);
  // A directory where the page goes makes the write fail.
  const run2 = seedRun(repo, { ...LOCKED, tasks: tasksFile([task('T-001')]), validated: false });
  factory(['validate', 'tasks', '--run', run2]);
  rmSync(join(run2, 'spec.html')); mkdirSync(join(run2, 'spec.html'));
  openPlannerDispatch(run2);
  const bad = factory(['validate', 'tasks', '--run', run2]);
  assert.equal(bad.code, 0);
  assert.equal(bad.json.ok, true);
  assert.equal(typeof bad.json.render_error, 'string');
});

// ---- fix round 1 ----

test('a fence with any info string, or more than three backticks, renders as code and returns', () => {
  for (const open of ['```js foo', '```c++', '```{.js}', '````']) {
    const h = mdToHtml(`before\n${open}\nlet x;\n${open.startsWith('````') ? '````' : '```'}\nafter`);
    assert.match(h, /<pre><code>let x;\n<\/code><\/pre>/, open);
    assert.match(h, /<p>after<\/p>/, open);
  }
});

test('a longer fence is closed only by a fence at least as long', () => {
  const h = mdToHtml('````\n```\ninner\n```\n````\nout');
  assert.match(h, /<pre><code>```\ninner\n```\n<\/code><\/pre>/);
  assert.match(h, /<p>out<\/p>/);
});

test('an unclosed fence runs to the end of the input as code', () => {
  assert.match(mdToHtml('```\na\nb'), /^<pre><code>a\nb\n<\/code><\/pre>$/);
});

test('a fence tag sequence or flow is decided by the first word', () => {
  assert.match(mdToHtml('```sequence extra\nA -> B: x\n```'), /<svg\b/);
  assert.match(mdToHtml('``` flow\nA -> B\n```'), /<svg\b/);
});

test('mdToHtml returns on random input built from markup characters', () => {
  let seed = 12345;
  const rnd = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const chars = ['`', '#', '|', '-', '*', '_', '[', ']', '(', ')', '<', '>', ':', '\n', ' ', 'a', 'b', 'R', '1', '`', '\n', '```'];
  for (let n = 0; n < 400; n++) {
    let s = '';
    const len = 1 + Math.floor(rnd() * 60);
    for (let k = 0; k < len; k++) s += chars[Math.floor(rnd() * chars.length)];
    assert.equal(typeof mdToHtml(s), 'string', JSON.stringify(s));
  }
});

test('a 50 KB sequence line is parsed in linear time', () => {
  const t0 = Date.now();
  sequenceSvg(`A -${'-'.repeat(50000)} B ${'x'.repeat(50000)}`);
  sequenceSvg(`${'a '.repeat(25000)}->${' b'.repeat(25000)}: ${'m '.repeat(25000)}`);
  assert.ok(Date.now() - t0 < 200, `took ${Date.now() - t0} ms`);
});

test('each diagram on a page has its own arrow marker id', () => {
  const run = seedRun(repo, { ...LOCKED, spec: '# T\n\n## R-1 x\n```flow\nA -> B\n```\n```sequence\nA -> B: m\n```\n', tasks: tasksFile([task('T-001'), task('T-002', { after: ['T-001'] })]) });
  const html = page(run);
  const ids = [...html.matchAll(/<marker id="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(ids.length >= 3);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) assert.match(html, new RegExp(`url\\(#${id}\\)`));
  assert.equal(page(run), html, 'output is the same for the same input');
});

test('a code span inside a link target is taken literally and escaped', () => {
  const h = mdToHtml('[x](http://a/`"onmouseover=1 x`)');
  assert.doesNotMatch(h, /<code>/);
  assert.doesNotMatch(h, /"onmouseover/);
  assert.doesNotMatch(h, /<a\b/, 'a target with a space is not a link');
  assert.match(mdToHtml('[x](http://a/`q"r`)'), /<a href="http:\/\/a\/`q&quot;r`" rel=/);
  assert.match(mdToHtml('[`c`](https://e.invalid/)'), /<a href="https:\/\/e\.invalid\/" rel="noopener noreferrer"><code>c<\/code><\/a>/);
});

test('every svg is capped at its own viewBox width', () => {
  const svgs = [graphSvg([{ id: 'A', label: 'A' }, { id: 'B', label: 'B' }], [['A', 'B']]), sequenceSvg('A -> B: x')];
  for (const svg of svgs) {
    const w = /viewBox="0 0 (\d+) \d+"/.exec(svg)[1];
    assert.match(svg, new RegExp(`<svg [^>]*width="100%" style="max-width:${w}px"`));
  }
});
