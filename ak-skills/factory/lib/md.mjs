import { esc, sequenceSvg, flowSvg } from './diagram.mjs';

// A small Markdown to HTML converter. Everything it does not turn into a tag itself is
// escaped, so raw HTML in the input is shown as text. It emits no tag that loads a resource:
// an image renders as its alt text, and only http, https, mailto and same-page links get an
// anchor.

const SAFE_URL = /^(?:https?:|mailto:)[^\s]*$|^#[\w-]*$/i;

function inline(text) {
  const stash = [];
  const source = [];
  const hold = (html, raw = null) => { source.push(raw); return `\u0000${stash.push(html) - 1}\u0000`; };
  let s = String(text).replace(/\u0000/g, '');
  s = s.replace(/`([^`]+)`/g, (_, c) => hold(`<code>${esc(c)}</code>`, `\`${c}\``));
  s = s.replace(/(!?)\[([^\]]*)\]\(((?:[^()\s]|\([^()\s]*\))*)\)/g, (_, bang, label, held) => {
    // The target is taken literally: a code span inside it is put back as its source text.
    const url = held.replace(/\u0000(\d+)\u0000/g, (m, i) => source[Number(i)] ?? '');
    const body = emphasis(esc(label));
    if (bang || !SAFE_URL.test(url)) return hold(body);
    const external = /^#/.test(url) ? '' : ' rel="noopener noreferrer"';
    return hold(`<a href="${esc(url)}"${external}>${body}</a>`);
  });
  s = emphasis(esc(s));
  while (/\u0000\d+\u0000/.test(s)) s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => stash[Number(i)]);
  return s;
}

function emphasis(s) {
  return s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/\*([^*\s][^*]*)\*/g, '<em>$1</em>');
}

const cells = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
const isSeparator = (line) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line) && line.includes('-');
const LIST = /^(\s*)([-*]|\d+\.)\s+(.*)$/;

function list(lines) {
  const parse = (items) => {
    const top = [];
    for (const it of items) {
      if (it.indent >= 2 && top.length) (top[top.length - 1].kids ??= []).push(it);
      else top.push({ ...it });
    }
    return top;
  };
  const tagFor = (items) => (/^\d/.test(items[0].marker) ? 'ol' : 'ul');
  const render = (items) => `<${tagFor(items)}>${items.map((it) => {
    const kids = it.kids ? `<${tagFor(it.kids)}>${it.kids.map((k) => `<li>${inline(k.text)}</li>`).join('')}</${tagFor(it.kids)}>` : '';
    return `<li>${inline(it.text)}${kids}</li>`;
  }).join('')}</${tagFor(items)}>`;
  const items = lines.map((l) => { const m = LIST.exec(l); return { indent: m[1].length, marker: m[2], text: m[3] }; });
  // Split into runs of the same top-level marker kind so a bullet list and a numbered list stay apart.
  const out = [];
  let run = [];
  for (const it of parse(items)) {
    if (run.length && /^\d/.test(run[0].marker) !== /^\d/.test(it.marker)) { out.push(render(run)); run = []; }
    run.push(it);
  }
  if (run.length) out.push(render(run));
  return out.join('');
}

const FENCE = /^(`{3,})([^`]*)$/;

// A paragraph that is one italic sentence, `*like this*`.
const LEAD = /^\*(?!\*)[^*].*\*$/;

// `counter` numbers the diagrams so that arrow markers get ids unique across one page.
// `opts.lead`: when the first block is a paragraph that is one italic sentence, it gets
// class="lead" (a fixed class, nothing taken from the input). `opts.ids: false` gives
// headings no id.
export function mdToHtml(markdown, counter = { n: 0 }, opts = {}) {
  const lines = String(markdown).replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const first = out.length === 0;
    const fence = FENCE.exec(line);
    if (fence) {
      const body = [];
      const tag = fence[2].trim().split(/\s+/)[0];
      i++;
      // A fence of N backticks closes on a line of N or more and nothing else; one never closed runs to the end.
      while (i < lines.length && !(/^`+\s*$/.test(lines[i]) && lines[i].trim().length >= fence[1].length)) body.push(lines[i++]);
      i++;
      const src = body.join('\n');
      if (tag === 'sequence') out.push(`<figure>${sequenceSvg(src, counter.n++)}</figure>`);
      else if (tag === 'flow') out.push(`<figure>${flowSvg(src, counter.n++)}</figure>`);
      else out.push(`<pre><code>${esc(src ? `${src}\n` : '')}</code></pre>`);
      continue;
    }
    if (!line.trim()) { i++; continue; }
    const h = /^(#{1,4})\s+(.*?)\s*#*\s*$/.exec(line);
    if (h) {
      const id = opts.ids === false ? null : /^((?:R|A)-\d+)\b/.exec(h[2]);
      out.push(`<h${h[1].length}${id ? ` id="${id[1]}"` : ''}>${inline(h[2])}</h${h[1].length}>`);
      i++;
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && isSeparator(lines[i + 1])) {
      const head = cells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) rows.push(cells(lines[i++]));
      out.push(`<div class="tw"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${
        rows.map((r) => `<tr>${head.map((_, k) => `<td>${inline(r[k] ?? '')}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
      continue;
    }
    if (LIST.test(line)) {
      const items = [];
      while (i < lines.length && LIST.test(lines[i])) items.push(lines[i++]);
      out.push(list(items));
      continue;
    }
    const para = [];
    // The first line is always taken, so every pass of the block loop consumes at least one line.
    para.push(lines[i++].trim());
    while (i < lines.length && lines[i].trim() && !FENCE.test(lines[i]) && !/^#{1,4}\s/.test(lines[i]) && !LIST.test(lines[i])) para.push(lines[i++].trim());
    const text = para.join(' ');
    out.push(`<p${opts.lead && first && LEAD.test(text) ? ' class="lead"' : ''}>${inline(text)}</p>`);
  }
  return out.join('\n');
}
