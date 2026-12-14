import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { writeRun, sampleRun } from './sample-run.mjs';
import { renderPage } from '../lib/render.mjs';
import { mdToHtml } from '../lib/md.mjs';

const page = (dir) => readFileSync(renderPage(dir), 'utf8');
const block = (html, id) => {
  const m = new RegExp(`<(section|details|article|div) [^>]*id="${id}"`).exec(html);
  if (!m) return null;
  const re = new RegExp(`<${m[1]}[\\s>]|</${m[1]}>`, 'g');
  re.lastIndex = m.index;
  let depth = 0;
  for (let t = re.exec(html); t; t = re.exec(html)) {
    depth += t[0].startsWith('</') ? -1 : 1;
    if (depth === 0) return html.slice(m.index, re.lastIndex);
  }
  return null;
};
const count = (s, re) => (s.match(re) || []).length;
const gap = (o) => ({ id: 'G-1', perspective: 'x', about: 'R-1', missing: 'm', default: 'd', blocks: false, state: 'open', closed_by: null, reason: '', ...o });
const sc = (o) => ({ id: 'S-1', title: 't', kind: 'happy', given: 'g', when: 'w', then: ['t'], check: { checker: 'cmd', ref: 'true' }, ...o });
const SPEC = `# T

Overview line.

## R-1 First
*Summary one.*

#### Acceptance criteria

- a

## R-2 Second
*Summary two.*

#### Acceptance criteria

- b
`;

test('sections come in the brief order', () => {
  const html = page(sampleRun());
  const order = ['id="overview"', 'id="needs-you"', 'id="glance"', 'id="requirements"', 'id="scenarios"', 'id="reference"'];
  const at = order.map((o) => html.indexOf(o));
  assert.ok(at.every((n) => n > 0), JSON.stringify(at));
  assert.deepEqual([...at].sort((a, b) => a - b), at);
  const ref = block(html, 'reference');
  const refOrder = ['id="design"', 'id="settled-for-you"', 'id="tasks"', 'id="decisions"'].map((o) => ref.indexOf(o));
  assert.ok(refOrder.every((n) => n > 0));
  assert.deepEqual([...refOrder].sort((a, b) => a - b), refOrder);
});

test('decisions block: blocking first and marked, with the default; counts line links', () => {
  const html = page(writeRun({ spec: SPEC, scenarios: [sc({ covers: ['R-1'] })], gaps: [
    gap({ id: 'G-1', missing: 'soft one', default: 'soft default' }),
    gap({ id: 'G-2', missing: 'hard one', default: 'hard default', blocks: true }),
    gap({ id: 'G-3', state: 'closed', closed_by: 'default', impact: 'detail', settled: true }),
  ] }));
  const b = block(html, 'needs-you');
  assert.ok(b.indexOf('G-2') < b.indexOf('G-1'));
  assert.equal(count(b, /blocks approval/g), 1);
  assert.match(b, /Proposed default: hard default/);
  assert.match(b, /Proposed default: soft default/);
  assert.match(b, /<a href="#requirements">2 requirements<\/a> · <a href="#glance">1 scenario<\/a><\/p><\/section>/);
  assert.doesNotMatch(b, /settled for you/);
  assert.match(b, /<strong class="k">G-2<\/strong>/);
});

test('decisions block: nothing waiting says so when something was decided, and one line when nothing was', () => {
  const decided = gap({ state: 'closed', closed_by: 'default' });
  const b = block(page(writeRun({ spec: SPEC, gaps: [decided] })), 'needs-you');
  assert.match(b, /Waiting on you \(0\)/);
  assert.match(b, /Nothing is waiting on you\./);
  assert.match(b, /Decided with you \(1\)/);
  assert.doesNotMatch(b, /blocks approval|no decisions from you/);
  for (const gaps of [undefined, []]) {
    const e = block(page(writeRun({ spec: SPEC, gaps })), 'needs-you');
    assert.match(e, /<h2>Decisions<\/h2>/);
    assert.match(e, /This spec needed no decisions from you\./);
    assert.doesNotMatch(e, /Waiting on you|Decided with you/);
  }
});

test('Decided with you comes before the first requirement and Settled for you after the last', () => {
  const html = page(writeRun({ spec: SPEC, scenarios: [sc({ covers: ['R-1'] })], gaps: [
    gap({ id: 'G-1', state: 'closed', closed_by: 'default' }),
    gap({ id: 'G-2', state: 'closed', closed_by: 'default', impact: 'detail', settled: true }),
  ] }));
  const decidedAt = html.indexOf('Decided with you (1)');
  const firstReq = html.indexOf('id="R-1"');
  const lastReq = html.lastIndexOf('id="R-2"');
  const settledAt = html.indexOf('Settled for you (1)');
  assert.ok(decidedAt > 0 && decidedAt < firstReq, 'decided before the first requirement');
  assert.ok(settledAt > lastReq, 'settled after the last requirement');
  const b = block(html, 'needs-you');
  assert.match(b, /<a href="#settled">1 smaller question was settled with its proposed default\.<\/a>/);
  assert.ok(b.indexOf('Waiting on you') < b.indexOf('Decided with you'));
  assert.equal(block(block(html, 'reference'), 'decided'), null);
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(ids.includes('decided') && ids.includes('settled'));
  assert.deepEqual(ids.filter((x, i) => ids.indexOf(x) !== i && !/^A-\d+$/.test(x)), []);
});

test('the at-a-glance table links to cards and scenarios, with summary and empty summary', () => {
  const spec = `${SPEC}\n## R-3 Old shape\nno italic line here\n`;
  const html = page(writeRun({ spec, scenarios: [sc({ id: 'S-1', covers: ['R-1'] }), sc({ id: 'S-2', covers: ['R-1', 'R-2'] })] }));
  const g = block(html, 'glance');
  assert.match(g, /<td class="k"><a href="#R-1">R-1<\/a><\/td><td>First<\/td><td>Summary one\.<\/td><td><a href="#S-1">S-1<\/a>, <a href="#S-2">S-2<\/a><\/td>/);
  assert.match(g, /<a href="#R-2">R-2<\/a><\/td><td>Second<\/td><td>Summary two\.<\/td><td><a href="#R-2-S-2">S-2<\/a><\/td>/);
  assert.match(g, /<a href="#R-3">R-3<\/a><\/td><td>Old shape<\/td><td><\/td><td><\/td>/);
  assert.ok(block(html, 'R-1') && block(html, 'S-1') && block(html, 'R-2-S-2'));
});

test('a requirement card renders markdown, a lead summary, and its scenarios folded under it', () => {
  const html = page(writeRun({ spec: SPEC, scenarios: [sc({ id: 'S-1', covers: ['R-1'] }), sc({ id: 'S-2', covers: ['R-2'] })] }));
  const card = block(html, 'R-1');
  assert.match(card, /<h3>R-1 First<\/h3>/);
  assert.match(card, /<p class="lead"><em>Summary one\.<\/em><\/p>/);
  assert.match(card, /<h4>Acceptance criteria<\/h4>\n<ul><li>a<\/li><\/ul>/);
  assert.match(card, /<details class="scn"><summary>Scenarios \(1\)<\/summary>/);
  assert.match(card, /id="S-1"/);
  assert.doesNotMatch(card, /S-2/);
});

test('Gherkin form: string and array given/when, multi-line then, check line', () => {
  const html = page(writeRun({ spec: SPEC, scenarios: [
    sc({ id: 'S-1', title: 'Str', covers: ['R-1'], given: 'one given', when: 'one when', then: ['first', 'second', 'third'] }),
    sc({ id: 'S-2', title: 'Arr', covers: ['R-1'], given: ['g1', 'g2'], when: ['w1', 'w2'], then: ['t1'] }),
  ] }));
  const a = block(html, 'S-1');
  assert.match(a, /<span class="kw">Scenario:<\/span> S-1 Str <span class="tag">happy<\/span>/);
  assert.match(a, /<span class="kw">Given<\/span> one given/);
  assert.match(a, /<span class="kw">When<\/span> one when/);
  assert.match(a, /<span class="kw">Then<\/span> first/);
  assert.equal(count(a, /<span class="kw">And<\/span>/g), 2);
  assert.match(a, /<span class="kw">Check:<\/span> <code>cmd: true<\/code>/);
  const b = block(html, 'S-2');
  assert.match(b, /Given<\/span> g1.*And<\/span> g2.*When<\/span> w1.*And<\/span> w2.*Then<\/span> t1/);
  assert.doesNotMatch(b, /<pre/);
});

test('a scenario covering two requirements appears under each, with distinct ids', () => {
  const html = page(writeRun({ spec: SPEC, scenarios: [sc({ id: 'S-7', covers: ['R-1', 'R-2'] })] }));
  assert.match(block(html, 'R-1'), /S-7/);
  assert.match(block(html, 'R-2'), /S-7/);
  assert.equal(count(html, /id="S-7"/g), 1);
  assert.equal(count(html, /id="R-2-S-7"/g), 1);
  assert.equal(block(html, 'other-scenarios'), null);
});

test('other scenarios: no covers, or an unknown requirement', () => {
  const html = page(writeRun({ spec: SPEC, scenarios: [
    sc({ id: 'S-1', covers: ['R-1'] }), sc({ id: 'S-2' }), sc({ id: 'S-3', covers: ['R-9'] })] }));
  const o = block(html, 'other-scenarios');
  assert.match(o, /Other scenarios \(2\)/);
  assert.match(o, /S-2/);
  assert.match(o, /S-3/);
  assert.doesNotMatch(o, /S-1/);
});

test('old format: no covers, free-form requirements, no Detail marker, gaps closed by default', () => {
  const html = page(writeRun({
    spec: '# Old\n\n## R-1 Thing\nA buyer can do it.\n- x\n', scenarios: [sc({ id: 'S-1' }), sc({ id: 'S-2' })],
    design: '# Design\n\n## A-1 Part\nServes: R-1\nFiles: a.ts\n\nSome text.\n\nstatus: locked\n', gaps: [gap({ state: 'closed', closed_by: 'default' })],
  }));
  const o = block(html, 'other-scenarios');
  assert.match(o, /<summary>Scenarios \(2\)<\/summary>/);
  assert.match(o, /S-1/);
  assert.match(o, /S-2/);
  assert.match(block(html, 'R-1'), /A buyer can do it\./);
  assert.match(block(html, 'decided'), /Decided with you \(1\)/);
  assert.doesNotMatch(html, /status: locked/);
});

test('design: sentences and files above the fold, full text inside; with and without the marker', () => {
  const html = page(sampleRun());
  const d = block(html, 'design');
  const full = block(d, 'design-full');
  const outside = d.replace(full, '');
  assert.match(outside, /<svg\b/, 'diagram before the first section stays outside');
  assert.match(outside, /<td class="k">A-1<\/td><td>Item page<\/td><td><p>The page asks the service for the item\. It shows it with a confirm button\.<\/p><\/td>/);
  assert.match(outside, /<code>src\/item\/page\.ts<\/code>/);
  assert.match(outside, /<code>src\/service\/item\.ts<\/code>/);
  assert.doesNotMatch(outside, /worker-level/);
  assert.doesNotMatch(outside, /Serves/);
  assert.match(full, /worker-level text/);
  assert.match(full, /Full technical design \(2 sections\)/);
  assert.doesNotMatch(full, /status: locked/);
  // No marker: the sentences above Serves are the summary; none above Serves means no summary.
  const h2 = page(writeRun({ design: '## A-1 One\nIt does one thing.\nServes: R-1\nFiles: x.ts\n\nlots of detail\n\n## A-2 Two\nServes: R-1\nFiles: y.ts\n\ndetail only\n' }));
  const o2 = block(h2, 'design').replace(block(block(h2, 'design'), 'design-full'), '');
  assert.match(o2, /<td class="k">A-1<\/td><td>One<\/td><td><p>It does one thing\.<\/p><\/td>/);
  assert.match(o2, /<td class="k">A-2<\/td><td>Two<\/td><td><\/td>/);
  assert.doesNotMatch(o2, /lots of detail|detail only/);
});

test('settled gaps are folded with a count; the folds are closed by default', () => {
  const html = page(sampleRun());
  assert.match(block(html, 'settled'), /Settled for you \(1\)/);
  assert.equal(count(html, /<details[^>]*\sopen/g), 0);
  for (const id of ['settled', 'tasks', 'decisions', 'design-full', 'other-scenarios']) assert.match(html, new RegExp(`<details id="${id}">`), id);
  assert.match(html, /@media print\{[^}]*details/);
});

test('every details and section the sample page opens is closed', () => {
  const html = page(sampleRun(8));
  for (const tag of ['details', 'section', 'article', 'figure', 'table', 'svg']) {
    assert.equal(count(html, new RegExp(`<${tag}[\\s>]`, 'g')), count(html, new RegExp(`</${tag}>`, 'g')), tag);
  }
  assert.equal(count(html, /<script/gi), 0);
  assert.equal(count(html, /id="R-\d+"/g), 8);
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  const dup = ids.filter((x, i) => ids.indexOf(x) !== i);
  assert.deepEqual([...new Set(dup)].filter((x) => !/^A-\d+$/.test(x)), []);
});

test('navigation lists only the sections that exist', () => {
  const full = page(sampleRun());
  const nav = /<nav>(.*?)<\/nav>/.exec(full)[1];
  for (const h of ['#needs-you', '#glance', '#requirements', '#other-scenarios', '#design', '#settled', '#tasks', '#decisions']) assert.ok(nav.includes(`href="${h}"`), h);
  const bare = /<nav>(.*?)<\/nav>/.exec(page(writeRun({ spec: SPEC })))[1];
  assert.doesNotMatch(bare, /#design|#tasks|#decided|#settled/);
});

test('untrusted text is escaped in every new place', () => {
  const bad = '<script>alert("x")</script>\'';
  const html = page(writeRun({
    spec: `# ${bad}\n\n## R-1 ${bad}\n*${bad}*\n\n#### Acceptance criteria\n\n- ${bad}\n`,
    scenarios: [{ id: 'S-1', title: bad, kind: bad, covers: ['R-1', bad], given: [bad, bad], when: bad, then: [bad], check: { checker: bad, ref: bad } },
      { id: bad, title: bad, covers: [bad], given: bad, when: bad, then: [bad] }],
    gaps: [gap({ id: bad, about: bad, missing: bad, default: bad, blocks: true }), gap({ id: 'G-2', state: 'closed', closed_by: 'default', about: bad, missing: bad, default: bad }),
      gap({ id: 'G-3', state: 'closed', closed_by: 'out-of-scope', reason: bad, about: bad })],
    design: `\`\`\`flow\n${bad} -> B: ${bad}\n\`\`\`\n\n## A-1 ${bad}\n${bad}\nServes: R-1\nFiles: ${bad}, a/${bad}.ts\n\n#### Detail\n${bad}\n`,
    tasks: { tasks: [{ id: 'T-001', title: bad, cites: [bad], touches: [bad], role: bad }] },
    decisions: `## D-1 ${bad}\n${bad}\n`, request: bad,
  }));
  assert.equal(count(html, /<script/gi), 0);
  assert.doesNotMatch(html, /alert\("x"\)/);
  assert.ok(count(html, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;&#39;/g) >= 20);
  for (const m of html.matchAll(/\sid="([^"]*)"/g)) assert.match(m[1], /^[\w.-]+$/);
  for (const m of html.matchAll(/\shref="#([^"]*)"/g)) assert.match(m[1], /^[\w.-]*$/);
});

test('mdToHtml lead option marks only a first italic paragraph', () => {
  assert.equal(mdToHtml('*One.*\n\ntext', { n: 0 }, { lead: true }), '<p class="lead"><em>One.</em></p>\n<p>text</p>');
  assert.equal(mdToHtml('*One.*'), '<p><em>One.</em></p>');
  assert.equal(mdToHtml('text\n\n*Two.*', { n: 0 }, { lead: true }), '<p>text</p>\n<p><em>Two.</em></p>');
  assert.equal(mdToHtml('**bold**', { n: 0 }, { lead: true }), '<p><strong>bold</strong></p>');
});

test('design table: no empty summary column; many files fold into a count; few stay inline', () => {
  const d = '## A-1 One\nFiles: a.ts, b.ts, c.ts, d.ts\n\ntext\n\n## A-2 Two\nFiles: x.ts, y.ts\n';
  const html = page(writeRun({ design: d }));
  const outside = block(html, 'design').replace(block(html, 'design-full'), '');
  assert.doesNotMatch(outside, /What it does/);
  assert.match(outside, /<details class="mini"><summary>4 files<\/summary>/);
  assert.equal(count(outside, /class="mini"/g), 1);
  assert.match(outside, /<code>x\.ts<\/code>/);
  assert.equal(count(outside, /<th>/g), 3);
});

test('phone width CSS: nav wraps, pre scrolls inside itself, code breaks, ids stay on one line', () => {
  const css = /<style>([\s\S]*?)<\/style>/.exec(page(writeRun({ spec: SPEC })))[1];
  assert.match(css, /nav\{[^}]*display:flex;flex-wrap:wrap/);
  assert.match(css, /pre\{[^}]*overflow-x:auto;max-width:100%/);
  assert.match(css, /code\{[^}]*overflow-wrap:anywhere/);
  assert.match(css, /td a,td\.k\{white-space:nowrap\}/);
});

test('headings inside a requirement card get no id; the card keeps its own', () => {
  const html = page(writeRun({ spec: '## R-1 One\n*s*\n\n#### R-1 inner\n\n#### A-2 other\n' }));
  assert.equal(count(html, /id="R-1"/g), 1);
  assert.doesNotMatch(block(html, 'R-1'), /<h4 id=/);
  assert.match(block(html, 'R-1'), /<h4>R-1 inner<\/h4>/);
});

const OPENING = `# T

## Summary

Buyers can withdraw a request.

## Problem

Buyers cannot take back a request.

## Scope

- In: withdrawing.

${SPEC.split('\n').slice(4).join('\n')}`;

test('the page opens with the summary, then the problem, then the rest of the overview', () => {
  const html = page(writeRun({ spec: OPENING }));
  const at = ['<h1>', 'id="summary"', 'id="problem"', 'id="overview"'].map((o) => html.indexOf(o));
  assert.ok(at.every((n) => n > 0), JSON.stringify(at));
  assert.deepEqual([...at].sort((a, b) => a - b), at);
  assert.ok(html.indexOf('id="summary"') < html.indexOf('<nav>'));
  assert.match(block(html, 'summary'), /Buyers can withdraw a request\./);
  assert.match(block(html, 'problem'), /<h2>The problem<\/h2>/);
  assert.match(block(html, 'problem'), /Buyers cannot take back a request\./);
  assert.match(block(html, 'overview'), /In: withdrawing/);
  assert.match(html, /<nav><a href="#summary">Summary<\/a> <a href="#problem">Problem<\/a>|<nav><a href="#summary">Summary<\/a><a href="#problem">Problem<\/a>/);
  // Nothing is shown twice.
  assert.equal(count(html, /Buyers can withdraw a request\./g), 1);
  assert.equal(count(html, /Buyers cannot take back a request\./g), 1);
  assert.doesNotMatch(block(html, 'overview'), /Summary|Problem/);
  assert.equal(count(html, /id="summary"/g), 1);
  assert.equal(count(html, /id="problem"/g), 1);
});

test('summary and problem nav entries appear only when the section is there', () => {
  const onlySummary = page(writeRun({ spec: OPENING.replace(/## Problem\n\n[^\n]*\n\n/, '') }));
  assert.match(onlySummary, /href="#summary"/);
  assert.doesNotMatch(onlySummary, /href="#problem"|id="problem"/);
  const none = page(writeRun({ spec: SPEC }));
  assert.doesNotMatch(none, /href="#summary"|href="#problem"|id="summary"|id="problem"/);
  assert.match(block(none, 'overview'), /Overview line\./);
  // A heading with no text under it adds nothing.
  const empty = page(writeRun({ spec: OPENING.replace(/(## Problem\n\n)[^\n]*\n/, '$1') }));
  assert.doesNotMatch(empty, /id="problem"|href="#problem"/);
});

test('an unusual summary or problem is escaped and a fenced "## Summary" is left alone', () => {
  const spec = OPENING.replace('Buyers can withdraw a request.', '<script>alert(1)</script>')
    .replace('- In: withdrawing.', '```text\n## Problem\nfenced\n```');
  const html = page(writeRun({ spec }));
  assert.doesNotMatch(html, /<script>/);
  assert.match(block(html, 'overview'), /fenced/);
  assert.equal(count(html, /id="problem"/g), 1);
});
