import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { writeRun, sampleRun } from './sample-run.mjs';
import { renderPage } from '../lib/render.mjs';

const page = (dir) => readFileSync(renderPage(dir), 'utf8');
const count = (s, re) => (s.match(re) || []).length;
const gap = (o) => ({ id: 'G-1', perspective: 'x', about: 'R-1', missing: 'm', default: 'd', blocks: false, state: 'open', closed_by: null, reason: '', ...o });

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

