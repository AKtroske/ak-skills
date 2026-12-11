// SVG for sequence and flow diagrams. Every label is an escaped text node.

export function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// Wraps `text` at word breaks into at most `maxLines` lines of at most `n` characters. A word
// longer than a line is split; only what still does not fit after `maxLines` lines is cut.
export function wrap(text, n, maxLines = 3) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = '';
  for (let w of words) {
    while (w.length > n) {
      if (cur) { lines.push(cur); cur = ''; }
      lines.push(w.slice(0, n));
      w = w.slice(n);
    }
    if (!cur) cur = w;
    else if (cur.length + 1 + w.length <= n) cur += ` ${w}`;
    else { lines.push(cur); cur = w; }
  }
  if (cur) lines.push(cur);
  if (!lines.length) return [''];
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  const last = kept[maxLines - 1];
  kept[maxLines - 1] = last.length >= n ? `${last.slice(0, n - 1)}…` : `${last}…`;
  return kept;
}

const LH = 16;

// One <text> element; several lines become tspans placed by absolute position.
function textBlock(lines, x, y, attrs = '') {
  if (lines.length === 1) return `<text x="${x}" y="${y}"${attrs}>${esc(lines[0])}</text>`;
  return `<text${attrs}>${lines.map((l, i) => `<tspan x="${x}" y="${y + i * LH}">${esc(l)}</tspan>`).join('')}</text>`;
}

const arrow = (uid) => `<defs><marker id="ah${uid}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor" class="head"/></marker></defs>`;

// Splits on the first arrow and the first colon after it, so a long line costs one pass.
function parseMessage(line) {
  const at = line.indexOf('->');
  if (at < 0) return null;
  const dashed = line[at - 1] === '-';
  const from = line.slice(0, dashed ? at - 1 : at).trim();
  const rest = line.slice(at + 2);
  const colon = rest.indexOf(':');
  const to = (colon < 0 ? rest : rest.slice(0, colon)).trim();
  if (!from || !to) return null;
  return { from, to, dashed, text: colon < 0 ? '' : rest.slice(colon + 1).trim() };
}

// Lines `A -> B: message` (solid) and `A --> B: message` (dashed return).
export function sequenceSvg(source, uid = 0) {
  const parts = [];
  const msgs = [];
  for (const line of String(source).split('\n')) {
    const m = parseMessage(line);
    if (!m) continue;
    for (const p of [m.from, m.to]) if (!parts.includes(p)) parts.push(p);
    msgs.push(m);
  }
  const colW = 170;
  const width = Math.max(parts.length, 1) * colW + 20;
  const x = (p) => 10 + parts.indexOf(p) * colW + colW / 2;
  const heads = new Map(parts.map((p) => [p, wrap(p, 16, 3)]));
  const headLines = Math.max(1, ...[...heads.values()].map((l) => l.length));
  const headH = Math.max(34, 16 + headLines * LH);
  const laid = [];
  let cursor = headH + 10 + 36;
  for (const m of msgs) {
    const self = m.from === m.to;
    const span = Math.max(1, Math.abs(parts.indexOf(m.from) - parts.indexOf(m.to)));
    const lines = m.text ? wrap(m.text, self ? 20 : Math.max(22, span * 22), 3) : [];
    const above = Math.max(0, lines.length - 1) * LH;
    const y = cursor + above;
    laid.push({ m, self, lines, y });
    cursor = y + 44;
  }
  const height = cursor + 10;
  const out = [`<svg viewBox="0 0 ${width} ${height}" width="100%" style="max-width:${width}px" role="img" aria-label="Sequence diagram">`, arrow(uid)];
  for (const p of parts) {
    out.push(`<line class="life" x1="${x(p)}" y1="${10 + headH}" x2="${x(p)}" y2="${height - 10}"/>`);
    const hl = heads.get(p);
    const y0 = 10 + headH / 2 - (hl.length - 1) * (LH / 2) + 5;
    out.push(`<g class="scr"><rect x="${x(p) - 60}" y="10" width="120" height="${headH}" rx="6"/>${textBlock(hl, x(p), y0, ' class="hd" text-anchor="middle"')}</g>`);
  }
  for (const { m, self, lines, y } of laid) {
    const cls = m.dashed ? 'ar ret' : 'ar';
    if (self) {
      const a = x(m.from);
      out.push(`<path class="${cls}" d="M${a} ${y - 6} h40 v18 h-40" marker-end="url(#ah${uid})"/>`);
      if (lines.length) out.push(textBlock(lines, a + 46, y + 4 - (lines.length - 1) * LH / 2));
      continue;
    }
    const a = x(m.from);
    const b = x(m.to);
    out.push(`<line class="${cls}" x1="${a}" y1="${y}" x2="${b}" y2="${y}" marker-end="url(#ah${uid})"/>`);
    if (lines.length) out.push(textBlock(lines, (a + b) / 2, y - 7 - (lines.length - 1) * LH, ' text-anchor="middle"'));
  }
  out.push('</svg>');
  return out.join('');
}

// Assigns each node a layer: one more than its deepest parent. An edge that closes a cycle
// is left out of the layering (found by a depth-first walk), so nodes in a cycle land after
// their deepest parent outside it. Iterative, so a long chain cannot overflow the stack.
function layersOf(ids, edges) {
  const kids = new Map(ids.map((id) => [id, []]));
  for (const [a, b] of edges) kids.get(a).push(b);
  const state = new Map();
  const back = new Set();
  for (const root of ids) {
    if (state.has(root)) continue;
    const stack = [[root, 0]];
    state.set(root, 1);
    while (stack.length) {
      const top = stack[stack.length - 1];
      const [node, i] = top;
      const next = kids.get(node);
      if (i >= next.length) { state.set(node, 2); stack.pop(); continue; }
      top[1]++;
      const k = next[i];
      if (state.get(k) === 1) back.add(`${node}\u0000${k}`);
      else if (!state.has(k)) { state.set(k, 1); stack.push([k, 0]); }
    }
  }
  const dag = edges.filter(([a, b]) => !back.has(`${a}\u0000${b}`));
  const indeg = new Map(ids.map((id) => [id, 0]));
  for (const [, b] of dag) indeg.set(b, indeg.get(b) + 1);
  const layer = new Map(ids.map((id) => [id, 0]));
  const queue = ids.filter((id) => indeg.get(id) === 0);
  while (queue.length) {
    const n = queue.shift();
    for (const [a, b] of dag) {
      if (a !== n) continue;
      layer.set(b, Math.max(layer.get(b), layer.get(n) + 1));
      indeg.set(b, indeg.get(b) - 1);
      if (indeg.get(b) === 0) queue.push(b);
    }
  }
  return { layer, drawn: dag };
}

// The [from, to] pairs graphSvg leaves out because they close a cycle, in edge order. It asks
// the same layering graphSvg draws from, so the two cannot disagree.
export function undrawnEdges(nodes, edges) {
  const seen = new Set();
  const ids = nodes.filter((n) => n && typeof n.id === 'string' && !seen.has(n.id) && seen.add(n.id)).map((n) => n.id);
  const pairs = new Map();
  for (const [a, b] of edges) if (seen.has(a) && seen.has(b) && a !== b) pairs.set(`${a}\u0000${b}`, [a, b]);
  const { drawn } = layersOf(ids, [...pairs.values()]);
  const kept = new Set(drawn.map(([a, b]) => `${a}\u0000${b}`));
  return [...pairs.entries()].filter(([k]) => !kept.has(k)).map(([, v]) => v);
}

// Layered top to bottom. `nodes` is [{id, label, cls?}], `edges` is [[from, to, label?]].
// A label is wrapped onto up to three lines and the box grows to hold it.
export function graphSvg(nodes, edges, uid = 0) {
  const seen = new Set();
  const list = nodes.filter((n) => n && typeof n.id === 'string' && !seen.has(n.id) && seen.add(n.id));
  const ids = list.map((n) => n.id);
  const uniq = new Map();
  for (const [a, b, label] of edges) {
    if (!(seen.has(a) && seen.has(b) && a !== b)) continue;
    const key = `${a}\u0000${b}`;
    if (!uniq.has(key)) uniq.set(key, [a, b, '']);
    if (label && !uniq.get(key)[2]) uniq.get(key)[2] = String(label);
  }
  const clean = [...uniq.values()];
  const { layer, drawn } = layersOf(ids, clean.map(([a, b]) => [a, b]));
  const drawnSet = new Set(drawn.map(([a, b]) => `${a}\u0000${b}`));
  const labelOf = new Map(clean.map(([a, b, l]) => [`${a}\u0000${b}`, l]));
  const hasLabels = [...drawnSet].some((k) => labelOf.get(k));
  const w = 168; const gapX = 20; const gapY = 36;
  const lines = new Map(list.map((n) => [n.id, wrap(n.label ?? n.id, 22, 3)]));
  const hOf = (id) => Math.max(40, 18 + lines.get(id).length * LH);
  const rows = [];
  for (const n of list) (rows[layer.get(n.id)] ??= []).push(n);
  const widest = Math.max(1, ...rows.map((r) => (r ? r.length : 0)));
  const layoutW = widest * (w + gapX) + gapX;
  const width = layoutW + (hasLabels ? 150 : 0);
  const pos = new Map();
  let y = 14;
  rows.forEach((row) => {
    if (!row) return;
    const span = layoutW / row.length;
    const rowH = Math.max(...row.map((n) => hOf(n.id)));
    row.forEach((n, i) => pos.set(n.id, { x: span * i + (span - w) / 2, y, h: hOf(n.id) }));
    y += rowH + gapY;
  });
  const height = Math.max(y - gapY + 14, 40);
  const out = [`<svg viewBox="0 0 ${Math.round(width)} ${height}" width="100%" style="max-width:${Math.round(width)}px" role="img" aria-label="Dependency graph">`, arrow(uid)];
  for (const [a, b] of drawn) {
    const p = pos.get(a); const q = pos.get(b);
    const x1 = Math.round(p.x + w / 2); const y1 = p.y + p.h; const x2 = Math.round(q.x + w / 2);
    out.push(`<path class="ar" d="M${x1} ${y1} L${x2} ${q.y}" marker-end="url(#ah${uid})"/>`);
    const label = labelOf.get(`${a}\u0000${b}`);
    if (label) {
      const ll = wrap(label, 20, 2);
      out.push(textBlock(ll, Math.round((x1 + x2) / 2) + 6, Math.round((y1 + q.y) / 2) + 4 - (ll.length - 1) * (LH / 2), ' class="el"'));
    }
  }
  for (const n of list) {
    const p = pos.get(n.id);
    const cls = typeof n.cls === 'string' && /^[\w-]+$/.test(n.cls) ? n.cls : 'scr';
    const ls = lines.get(n.id);
    const y0 = Math.round(p.y + p.h / 2 - (ls.length - 1) * (LH / 2) + 5);
    out.push(`<g class="${cls}" data-id="${esc(n.id)}"><rect x="${Math.round(p.x)}" y="${p.y}" width="${w}" height="${p.h}" rx="6"/>${textBlock(ls, Math.round(p.x + w / 2), y0, ' text-anchor="middle"')}</g>`);
  }
  out.push('</svg>');
  return out.join('');
}

// Source of a `flow` block: lines `A -> B`, `A -> B -> C`, a lone `A`, or `A -> B: label`
// (the label goes on the last arrow of the line).
export function flowSvg(source, uid = 0) {
  const nodes = [];
  const edges = [];
  const add = (id) => { if (!nodes.some((n) => n.id === id)) nodes.push({ id, label: id }); };
  for (const raw of String(source).split('\n')) {
    const arrowAt = raw.indexOf('->');
    const colon = arrowAt < 0 ? -1 : raw.indexOf(':', arrowAt);
    const line = colon < 0 ? raw : raw.slice(0, colon);
    const label = colon < 0 ? '' : raw.slice(colon + 1).trim();
    const parts = line.split('->').map((s) => s.trim()).filter(Boolean);
    parts.forEach(add);
    for (let i = 0; i + 1 < parts.length; i++) edges.push([parts[i], parts[i + 1], i + 2 === parts.length ? label : '']);
  }
  return graphSvg(nodes, edges, uid);
}
