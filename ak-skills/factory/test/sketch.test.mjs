import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sketchProblems, sketchHtml } from '../lib/sketch.mjs';

test('each kind renders with its own class', () => {
  const lines = {
    title: 'title: Shopping list', text: 'text: Two items', note: 'note: Saved', error: 'error: Name is needed', input: 'input: Item name', image: 'image: Photo',
    button: 'button: Add', chips: 'chips: All | Open', list: 'list: Milk | Eggs', row: 'row: Milk | 2', badge: 'badge: New', link: 'link: Help',
  };
  for (const [kind, line] of Object.entries(lines)) {
    assert.deepEqual(sketchProblems([line]), [], kind);
    assert.match(sketchHtml([line]), new RegExp(`class="wf-${kind === 'chips' ? 'chips' : kind}s?[ "]`), kind);
  }
  assert.match(sketchHtml(['input: Item name']), /<div class="wf-input">Item name<\/div>/);
  assert.match(sketchHtml(['image: Photo']), /<div class="wf-image">Photo<\/div>/);
  assert.equal((sketchHtml(['list: Milk | Eggs | Tea']).match(/<li /g) || []).length, 3);
  assert.equal((sketchHtml(['row: a | b']).match(/wf-cell/g) || []).length, 2);
  assert.match(sketchHtml(['divider']), /<hr class="wf-divider">/);
});

test('hostile text only ever appears escaped', () => {
  const evil = ['<script>alert(1)</script>', '"onmouseover="x', '</figure>', "'><img src=x onerror=y>"];
  for (const e of evil) {
    const lines = [`title: ${e}`, `button: ${e} | ${e}*`, `list: ${e}`, `input: ${e}`, `text: ${e}`];
    assert.deepEqual(sketchProblems(lines), []);
    const html = sketchHtml(lines);
    assert.ok(!html.includes('<script'));
    assert.ok(!html.includes('</figure>'));
    assert.ok(!html.includes('<img'));
    assert.ok(!/<[^>]*[ ]on\w+=/.test(html), html);
    assert.ok(!/=\s*"[^"]*"onmouseover/.test(html));
    assert.ok(!html.includes(e));
  }
  assert.match(sketchHtml(['text: "onmouseover="x']), /&quot;onmouseover=&quot;x/);
});

test('sketchProblems rules', () => {
  assert.deepEqual(sketchProblems(['title: A', 'divider', 'badge: A | B']), []);
  const bad = {
    'not an array': 'title: A',
    'no lines': [],
    'thirteen lines': Array.from({ length: 13 }, () => 'text: a'),
    'not a string': [5],
    'too long': [`text: ${'x'.repeat(140)}`],
    'unknown kind': ['paragraph: hi'],
    'no colon': ['hello'],
    'empty text': ['text:   '],
    'no text after kind': ['button:'],
    'divider with text': ['divider: x'],
    'nine items': ['chips: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9'],
    'empty item': ['button: A |  | B'],
    'trailing empty item': ['link: A |'],
    'item that is only a marker': ['button: A | *'],
  };
  for (const [why, sketch] of Object.entries(bad)) assert.ok(sketchProblems(sketch).length > 0, why);
  assert.deepEqual(sketchProblems(Array.from({ length: 12 }, () => 'text: a')), []);
  assert.deepEqual(sketchProblems([`text: ${'x'.repeat(134)}`]), []);
  assert.deepEqual(sketchProblems(['chips: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8']), []);
  assert.match(sketchProblems(['paragraph: hi'])[0], /title, text/);
});
