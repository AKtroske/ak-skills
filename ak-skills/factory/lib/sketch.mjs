import { esc } from './diagram.mjs';

// A state sketch is a few short lines of data that the approval page draws as a wireframe.
// The agent writes the lines; this file owns every piece of markup. All text is escaped.

const ONE_TEXT = ['title', 'text', 'note', 'error', 'input', 'image'];
const ITEMS = ['button', 'chips', 'list', 'row', 'badge', 'link'];
export const SKETCH_KINDS = [...ONE_TEXT, ...ITEMS, 'divider'];

const MAX_LINES = 12;
const MAX_CHARS = 140;
const MAX_ITEMS = 8;

// "kind: text" -> { kind, text }; kind is null when the line starts with no known kind.
function parseLine(line) {
  const s = line.trim();
  if (s === 'divider') return { kind: 'divider', text: '' };
  const at = s.indexOf(':');
  const kind = at > 0 ? s.slice(0, at).trim() : '';
  if (!SKETCH_KINDS.includes(kind)) return { kind: null, text: s };
  return { kind, text: s.slice(at + 1).trim() };
}

// The items of an item kind, each with its markers read off. A missing item is `null`.
function itemsOf(text) {
  const t = text.trim();
  if (t === '') return [];
  const raw = ` ${t} `.split(/ \|(?= )/);
  return raw.map((p) => {
    let s = p.trim();
    let off = false;
    let on = false;
    if (s.endsWith(' (off)') || s === '(off)') { off = true; s = s.slice(0, -5).trim(); }
    if (s.endsWith('*')) { on = true; s = s.slice(0, -1).trim(); }
    return s === '' ? null : { text: s, on, off };
  });
}

export function sketchProblems(sketch) {
  if (!Array.isArray(sketch)) return ['a sketch must be an array of strings, one per line'];
  const out = [];
  if (sketch.length < 1 || sketch.length > MAX_LINES) out.push(`a sketch needs 1 to ${MAX_LINES} lines, not ${sketch.length}`);
  sketch.forEach((line, i) => {
    const at = `sketch line ${i + 1}`;
    if (typeof line !== 'string') { out.push(`${at} must be a string`); return; }
    if (line.length > MAX_CHARS) out.push(`${at} is ${line.length} characters; keep it to ${MAX_CHARS}`);
    const { kind, text } = parseLine(line);
    if (!kind) { out.push(`${at} must start with a kind (${SKETCH_KINDS.join(', ')}) and a colon`); return; }
    if (kind === 'divider') {
      if (line.trim() !== 'divider') out.push(`${at}: divider is written alone, with no text`);
      return;
    }
    if (text === '') { out.push(`${at}: "${kind}" needs text after the colon`); return; }
    if (ITEMS.includes(kind)) {
      const items = itemsOf(text);
      if (items.some((x) => x === null)) out.push(`${at}: "${kind}" has an empty item`);
      if (items.length > MAX_ITEMS) out.push(`${at}: "${kind}" has ${items.length} items; at most ${MAX_ITEMS}`);
    }
  });
  return out;
}

const itemHtml = (tag, cls, it) => `<${tag} class="${cls}${it.on ? ' wf-on' : ''}${it.off ? ' wf-off' : ''}">${esc(it.text)}</${tag}>`;

function lineHtml(line) {
  const { kind, text } = parseLine(line);
  if (kind === 'divider') return '<hr class="wf-divider">';
  if (ONE_TEXT.includes(kind)) return `<div class="wf-${kind}">${esc(text)}</div>`;
  const items = itemsOf(text).filter(Boolean);
  if (kind === 'list') return `<ul class="wf-list">${items.map((it) => itemHtml('li', 'wf-li', it)).join('')}</ul>`;
  const single = { button: 'wf-button', chips: 'wf-chip', badge: 'wf-badge', link: 'wf-link', row: 'wf-cell' }[kind];
  return `<div class="wf-${{ button: 'buttons', chips: 'chips', badge: 'badges', link: 'links', row: 'rows' }[kind]}">${items.map((it) => itemHtml('span', single, it)).join('')}</div>`;
}

// The wireframe for a well-formed sketch (see sketchProblems).
export function sketchHtml(sketch) {
  return `<div class="wf">${sketch.map(lineHtml).join('')}</div>`;
}

export const SKETCH_CSS = `
.wfs{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:12px;margin:12px 0}
.wfs figure{margin:0;padding:10px;min-width:0;overflow:hidden;break-inside:avoid;page-break-inside:avoid}
.wfs figcaption{font-size:13px;font-weight:600;color:var(--muted);margin:0 0 8px}
.wfs .mock{font-size:12px;margin-top:8px;overflow-wrap:anywhere}
.wfs .none{font-size:13px;color:var(--muted);font-style:italic}
.wf{display:flex;flex-direction:column;gap:7px;font-size:13px;line-height:1.4;overflow-wrap:anywhere;word-break:break-word}
.wf>*{min-width:0;margin:0}
.wf-title{font-size:15px;font-weight:600}
.wf-note{font-size:12px;color:var(--muted)}
.wf-error{color:var(--bad)}
.wf-input,.wf-image{border:1px solid var(--line);border-radius:6px;padding:6px 8px;color:var(--muted)}
.wf-image{border-style:dashed;min-height:56px;display:flex;align-items:center;justify-content:center;text-align:center}
.wf-buttons,.wf-chips,.wf-badges,.wf-links,.wf-rows{display:flex;flex-wrap:wrap;gap:6px}
.wf-rows{justify-content:space-between;gap:6px 10px}
.wf-button,.wf-chip,.wf-badge,.wf-li,.wf-cell{border:1px solid var(--line);color:var(--fg);padding:3px 10px;max-width:100%}
.wf-button{border-radius:6px}
.wf-chip,.wf-badge{border-radius:12px;padding:1px 9px;font-size:12px}
.wf-cell{border-color:transparent;padding:0}
.wf-link{color:var(--fg);text-decoration:underline}
.wf-list{list-style:none;padding:0;margin:0;display:flex;flex-direction:column;border:1px solid var(--line);border-radius:6px}
.wf-li{border:0;border-bottom:1px solid var(--line);border-radius:0;margin:0}
.wf-li:last-child{border-bottom:0}
.wf-divider{border:0;border-top:1px solid var(--line);margin:2px 0;width:100%}
.wf .wf-on{background:var(--mod-f);border-color:var(--mod-s);color:var(--mod-t);font-weight:600}
.wf-cell.wf-on{padding:0 6px;border-color:var(--mod-s)}
.wf-link.wf-on{background:none;border:0}
.wf .wf-off{border-style:dashed;opacity:.5}
.wf-link.wf-off{border:0}`;
