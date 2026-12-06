// SVG for sequence and flow diagrams. Every label is an escaped text node.

export function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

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
  const height = 70 + msgs.length * 44 + 20;
  const x = (p) => 10 + parts.indexOf(p) * colW + colW / 2;
  const out = [`<svg viewBox="0 0 ${width} ${height}" width="100%" style="max-width:${width}px" role="img" aria-label="Sequence diagram">`, arrow(uid)];
  for (const p of parts) {
    out.push(`<line class="life" x1="${x(p)}" y1="44" x2="${x(p)}" y2="${height - 10}"/>`);
    out.push(`<g class="scr"><rect x="${x(p) - 60}" y="10" width="120" height="34" rx="6"/><text class="hd" x="${x(p)}" y="32" text-anchor="middle">${esc(clip(p, 18))}</text></g>`);
  }
  msgs.forEach((m, i) => {
    const y = 80 + i * 44;
    const cls = m.dashed ? 'ar ret' : 'ar';
    if (m.from === m.to) {
      const a = x(m.from);
      out.push(`<path class="${cls}" d="M${a} ${y - 6} h40 v18 h-40" marker-end="url(#ah${uid})"/>`);
      out.push(`<text x="${a + 46}" y="${y + 4}">${esc(clip(m.text, 24))}</text>`);
      return;
    }
    const a = x(m.from);
    const b = x(m.to);
    out.push(`<line class="${cls}" x1="${a}" y1="${y}" x2="${b}" y2="${y}" marker-end="url(#ah${uid})"/>`);
    out.push(`<text x="${(a + b) / 2}" y="${y - 7}" text-anchor="middle">${esc(clip(m.text, 26))}</text>`);
  });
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

// Layered top to bottom. `nodes` is [{id, label, cls?}], `edges` is [[from, to]].
export function graphSvg(nodes, edges, uid = 0) {
  const seen = new Set();
  const list = nodes.filter((n) => n && typeof n.id === 'string' && !seen.has(n.id) && seen.add(n.id));
  const ids = list.map((n) => n.id);
  const uniq = new Set();
  const clean = edges.filter(([a, b]) => seen.has(a) && seen.has(b) && a !== b && !uniq.has(`${a}\u0000${b}`) && uniq.add(`${a}\u0000${b}`));
  const { layer, drawn } = layersOf(ids, clean);
  const rows = [];
  for (const n of list) (rows[layer.get(n.id)] ??= []).push(n);
  const w = 168; const h = 40; const gapX = 20; const gapY = 36;
  const widest = Math.max(1, ...rows.map((r) => (r ? r.length : 0)));
  const width = widest * (w + gapX) + gapX;
  const pos = new Map();
  rows.forEach((row, li) => {
    if (!row) return;
    const span = width / row.length;
    row.forEach((n, i) => pos.set(n.id, { x: span * i + (span - w) / 2, y: 14 + li * (h + gapY) }));
  });
  const height = 28 + rows.length * (h + gapY) - gapY;
  const out = [`<svg viewBox="0 0 ${Math.round(width)} ${Math.max(height, 40)}" width="100%" style="max-width:${Math.round(width)}px" role="img" aria-label="Dependency graph">`, arrow(uid)];
  for (const [a, b] of drawn) {
    const p = pos.get(a); const q = pos.get(b);
    out.push(`<path class="ar" d="M${Math.round(p.x + w / 2)} ${p.y + h} L${Math.round(q.x + w / 2)} ${q.y}" marker-end="url(#ah${uid})"/>`);
  }
  for (const n of list) {
    const p = pos.get(n.id);
    const cls = typeof n.cls === 'string' && /^[\w-]+$/.test(n.cls) ? n.cls : 'scr';
    out.push(`<g class="${cls}" data-id="${esc(n.id)}"><rect x="${Math.round(p.x)}" y="${p.y}" width="${w}" height="${h}" rx="6"/><text x="${Math.round(p.x + w / 2)}" y="${p.y + 25}" text-anchor="middle">${esc(clip(n.label ?? n.id, 26))}</text></g>`);
  }
  out.push('</svg>');
  return out.join('');
}

// Source of a `flow` block: lines `A -> B` (or a lone `A`).
export function flowSvg(source, uid = 0) {
  const nodes = [];
  const edges = [];
  const add = (id) => { if (!nodes.some((n) => n.id === id)) nodes.push({ id, label: id }); };
  for (const line of String(source).split('\n')) {
    const parts = line.split('->').map((s) => s.trim()).filter(Boolean);
    parts.forEach(add);
    for (let i = 0; i + 1 < parts.length; i++) edges.push([parts[i], parts[i + 1]]);
  }
  return graphSvg(nodes, edges, uid);
}
