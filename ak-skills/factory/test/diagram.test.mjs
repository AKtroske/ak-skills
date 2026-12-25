import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flowSvg, sequenceSvg, graphSvg } from '../lib/diagram.mjs';
import { mdToHtml } from '../lib/md.mjs';

test('flow edge labels: A -> B: label', () => {
  const svg = flowSvg('A -> B: when paid\nB -> C');
  assert.match(svg, /<text x="\d+" y="\d+" class="el">when paid<\/text>/);
  assert.equal((svg.match(/class="el"/g) || []).length, 1);
  assert.equal((svg.match(/<path class="ar"/g) || []).length, 2);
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
