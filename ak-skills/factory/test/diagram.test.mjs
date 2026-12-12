import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wrap, flowSvg, sequenceSvg, graphSvg } from '../lib/diagram.mjs';
import { mdToHtml } from '../lib/md.mjs';

const LONG = 'Check the buyer account against the ledger first';
const texts = (svg) => [...svg.matchAll(/>([^<>]+)</g)].map((m) => m[1]);

test('wrap breaks at words, splits long words, and cuts only past three lines', () => {
  assert.deepEqual(wrap('short', 22), ['short']);
  assert.deepEqual(wrap('aaa bbb ccc', 7), ['aaa bbb', 'ccc']);
  assert.deepEqual(wrap('abcdefghij', 4), ['abcd', 'efgh', 'ij']);
  assert.deepEqual(wrap('aaaa bbbb cccc dddd', 4), ['aaaa', 'bbbb', 'ccc…']);
  assert.ok(wrap(LONG, 22).length <= 3);
  assert.equal(wrap(LONG, 22).join(' '), LONG, 'a label that fits in three lines is not cut');
});

test('a long flow label wraps onto lines and the box grows to hold it', () => {
  const short = flowSvg('A -> B');
  const long = flowSvg(`${LONG} -> B`);
  assert.doesNotMatch(long, /…/);
  assert.ok(texts(long).length > texts(short).length, 'several tspans');
  const h = (svg) => Number(/<rect [^>]*height="(\d+)"/.exec(svg)[1]);
  assert.ok(h(long) > h(short));
  assert.match(long, /<tspan [^>]*>Check the buyer<\/tspan>/);
});

test('a label that still does not fit after three lines is cut', () => {
  assert.match(flowSvg(`${'word '.repeat(60)} -> B`), /…/);
});

test('sequence participants and messages wrap, the header grows', () => {
  const svg = sequenceSvg(`The very long participant name -> API: ${LONG}`);
  assert.doesNotMatch(svg, /…/);
  assert.match(svg, /<tspan [^>]*>The very long<\/tspan>/);
  assert.ok(texts(svg).length >= 6);
  assert.match(svg, /<svg [^>]*viewBox="0 0 \d+ \d+"/);
  assert.match(sequenceSvg('A -> B: ok'), />ok</);
});

test('flow edge labels: A -> B: label', () => {
  const svg = flowSvg('A -> B: when paid\nB -> C');
  assert.match(svg, /<text x="\d+" y="\d+" class="el">when paid<\/text>/);
  assert.equal((svg.match(/class="el"/g) || []).length, 1);
  assert.equal((svg.match(/<path class="ar"/g) || []).length, 2);
});

test('flow: chains stay valid and unlabelled; a line without an arrow keeps its colon', () => {
  const chain = flowSvg('A -> B -> C');
  assert.equal((chain.match(/<path class="ar"/g) || []).length, 2);
  assert.doesNotMatch(chain, /class="el"/);
  assert.match(flowSvg('Note: thing'), />Note: thing</);
  const lab = flowSvg('A -> B -> C: last');
  assert.equal((lab.match(/class="el"/g) || []).length, 1);
});

test('an edge label that is too long is cut, and the width makes room for labels', () => {
  assert.match(flowSvg(`A -> B: ${'x'.repeat(80)}`), /…/);
  const two = flowSvg('A -> B: a label that needs two lines');
  assert.doesNotMatch(two, /…/);
  assert.match(two, /<text class="el"><tspan [^>]*>a label that needs<\/tspan><tspan [^>]*>two lines<\/tspan>/);
  const w = (s) => Number(/viewBox="0 0 (\d+)/.exec(s)[1]);
  assert.ok(w(flowSvg('A -> B: yes')) > w(flowSvg('A -> B')));
});

test('graph edge labels and node labels are escaped text', () => {
  const bad = '<script>"x"</script>';
  const svg = flowSvg(`${bad} -> B: ${bad}`);
  assert.doesNotMatch(svg, /<script/);
  assert.match(svg, /&lt;script&gt;/);
  assert.match(svg, /&quot;x&quot;/);
  const seq = sequenceSvg(`${bad} -> B: ${bad}`);
  assert.doesNotMatch(seq, /<script/);
  const g = graphSvg([{ id: 'a', label: bad }, { id: 'b', label: 'b' }], [['a', 'b', bad]]);
  assert.doesNotMatch(g, /<script/);
  assert.doesNotMatch(mdToHtml(`\`\`\`flow\n${bad} -> B: ${bad}\n\`\`\``), /<script/);
});

test('graphSvg rows are as tall as their tallest box and edges leave from the box bottom', () => {
  const svg = graphSvg([{ id: 'A', label: LONG }, { id: 'B', label: 'b' }], [['A', 'B']]);
  const rect = /<rect x="\d+" y="(\d+)" width="168" height="(\d+)"/.exec(svg);
  const bottom = Number(rect[1]) + Number(rect[2]);
  assert.match(svg, new RegExp(`<path class="ar" d="M\\d+ ${bottom} L`));
});
