import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensureIgnored } from './fsutil.mjs';
import { escHtml as h, escCell, escMdText, slug, isHttpUrl, encodeMdUrl } from './esc.mjs';

const INLINE_LIMIT = 8 * 1024 * 1024;
const GIF_LIMIT = 4 * 1024 * 1024;
const LABEL = { pass: 'Pass', fail: 'Fail', partial: 'Partial', 'not tested': 'Not tested' };
const MARK = { pass: '✓', fail: '✗', partial: '◐', 'not tested': '–' };
const cls = (r) => (LABEL[r] ? r.replace(' ', '-') : 'not-tested');
const badge = (r) => `<span class="badge ${cls(r)}">${MARK[r] || MARK['not tested']} ${h(LABEL[r] || r)}</span>`;

const CSS = `
:root{color-scheme:light dark;--fg:#1f2328;--bg:#fff;--mut:#59636e;--line:#d1d9e0;--card:#f6f8fa;
--pass:#1a7f37;--fail:#cf222e;--partial:#9a6700;--nt:#59636e}
@media(prefers-color-scheme:dark){:root{--fg:#e6edf3;--bg:#0d1117;--mut:#9198a1;--line:#3d444d;--card:#151b23;
--pass:#3fb950;--fail:#ff7b72;--partial:#d29922;--nt:#9198a1}}
body{font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--fg);background:var(--bg);max-width:50rem;margin:0 auto;padding:1.5rem 1rem 4rem}
h1{font-size:1.7rem;margin:.2rem 0 .5rem}h2{font-size:1.15rem;margin:2rem 0 .6rem;border-bottom:1px solid var(--line);padding-bottom:.3rem}
.mut{color:var(--mut)}.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:.8rem 1rem;margin:.6rem 0}
.review{border-color:var(--partial);border-width:2px}
.badge{display:inline-block;font-size:.8rem;font-weight:600;border:1px solid currentColor;border-radius:99px;padding:0 .55rem;white-space:nowrap}
.pass{color:var(--pass)}.fail{color:var(--fail)}.partial{color:var(--partial)}.not-tested{color:var(--nt)}
details{border:1px solid var(--line);border-radius:8px;margin:.5rem 0;padding:.1rem .8rem}
summary{cursor:pointer;padding:.5rem 0;display:flex;gap:.6rem;align-items:baseline;flex-wrap:wrap}
summary .rid{font-weight:700}summary .rtext{flex:1 1 14rem}
table{border-collapse:collapse;width:100%;font-size:.92rem}td,th{border-top:1px solid var(--line);padding:.3rem .5rem;text-align:left;vertical-align:top}
video{width:100%;border-radius:8px;background:#000}svg{max-width:100%;height:auto}
.box{fill:var(--card);stroke:var(--line);stroke-width:1.5}svg text{fill:var(--fg);font:13px system-ui,sans-serif}
svg .lbl{fill:var(--mut);font-size:11px}svg line{stroke:var(--mut);stroke-width:1.5}svg marker path{fill:var(--mut)}
a{color:inherit}
`;

function page(title, body) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${h(title)}</title><style>${CSS}</style></head>
<body>
${body}
</body></html>
`;
}

function videoBlock(demo, opts) {
  if (!demo) return '<p class="mut">No recording for this change.</p>';
  const url = isHttpUrl(demo.mp4_url) ? demo.mp4_url : null;
  const link = url ? `<p><a href="${h(url)}">Open the recording</a>${demo.seconds ? ` <span class="mut">(${h(Math.round(demo.seconds))} s${demo.narrated ? ', narrated' : ''})</span>` : ''}</p>` : '';
  let embed = opts.embed || 'link';
  if (embed === 'gif') {
    const where = `<p class="mut">The ${demo.narrated ? 'narrated ' : ''}recording${demo.seconds ? ` (${h(Math.round(demo.seconds))} s)` : ''} plays in the PR description and in the report artifact.</p>`;
    try {
      if (opts.gifPath && statSync(opts.gifPath).size < GIF_LIMIT) {
        const b64 = readFileSync(opts.gifPath).toString('base64');
        return `<img alt="Demo, without sound" style="max-width:100%;height:auto;border-radius:8px" src="data:image/gif;base64,${b64}">${where}`;
      }
    } catch { /* no GIF: the pointer alone */ }
    return where;
  }
  if (embed === 'markdown-attach') {
    return `<p>The playable recording is in the Markdown artifact (report.md).</p>${link}`;
  }
  if (embed === 'inline' && opts.mp4Path) {
    try {
      if (statSync(opts.mp4Path).size < INLINE_LIMIT) {
        const b64 = readFileSync(opts.mp4Path).toString('base64');
        return `<video controls preload="metadata" src="data:video/mp4;base64,${b64}"></video>${link}`;
      }
    } catch { /* fall back to link */ }
  }
  if (!url) return '<p class="mut">No recording for this change.</p>';
  return `<video controls preload="metadata" src="${h(url)}"></video>${link}`;
}

function counts(c) {
  return `${c.passed} passed, ${c.failed} failed, ${c.not_tested} not tested`;
}

export function walkthroughHtml(d, opts = {}) {
  const v = d.verification;
  const rowFor = (id) => v.rows.find((r) => r.requirement === id);
  const review = d.needs_human.length
    ? `<section class="card review"><h2 style="margin-top:0;border:0">Needs human review</h2>${d.needs_human.map((s) => `<p>${h(s)}</p>`).join('')}</section>`
    : '';
  const reqs = d.requirements.map((r) => {
    const row = rowFor(r.id);
    const res = row ? row.result : 'not tested';
    const checks = row && row.checks.length
      ? `<table><tr><th>Check</th><th>Title</th><th>Run by</th><th>Result</th></tr>${row.checks.map((k) =>
        `<tr><td>${h(k.id)}</td><td>${h(k.title)}</td><td>${h(k.checker)}</td><td>${h(k.result)}</td></tr>`).join('')}</table>`
      : '<p class="mut">No checks were recorded for this requirement.</p>';
    return `<details><summary>${badge(res)} <span class="rid">${h(r.id)}</span> <span class="rtext">${h(r.text)}</span></summary>`
      + `<p>${row ? `<strong>How it was verified:</strong> ${h(row.how)}` : '<span class="mut">Not verified.</span>'}</p>${checks}</details>`;
  }).join('');
  const impl = d.implementation
    ? `<h2>How it was built</h2><p>${h(d.implementation.architecture)}</p>${d.implementation.details.length ? `<ul>${d.implementation.details.map((s) => `<li>${h(s)}</li>`).join('')}</ul>` : ''}${d.architecture ? '<p class="mut">The Architecture page shows the parts and how they connect.</p>' : ''}`
    : '';
  const spec = d.spec_link ? `<p class="mut">Spec: ${h(d.spec_link)}</p>` : '';
  const body = `${review}<h1>${h(d.title)}</h1><p>${h(d.intent)}</p>${spec}
<h2>Demo</h2>${videoBlock(d.demo, opts)}
<h2>Requirements and how they were verified</h2>
<p class="mut">${v.recorded ? h(counts(v.counts)) : 'Verification was not recorded for this change.'}</p>${reqs || '<p class="mut">No requirements were listed.</p>'}${impl}`;
  return page(d.title, body);
}

// Longest-path layering with cycle protection: a node's column is one past its deepest predecessor.
function layers(ids, links) {
  const depth = new Map(ids.map((i) => [i, 0]));
  for (let pass = 0; pass < ids.length; pass++) {
    let changed = false;
    for (const l of links) {
      const next = depth.get(l.from) + 1;
      if (next > depth.get(l.to) && next < ids.length) { depth.set(l.to, next); changed = true; }
    }
    if (!changed) break;
  }
  return depth;
}

export function architectureHtml(d) {
  if (!d.architecture || !d.architecture.parts.length) return null;
  const used = new Set();
  const parts = d.architecture.parts.map((raw, i) => {
    const p = { does: '', ...raw, files: raw.files ?? [], requirements: raw.requirements ?? [] };
    let frag = `part-${slug(p.id)}`; let n = 2;
    while (used.has(frag)) frag = `part-${slug(p.id)}-${n++}`;
    used.add(frag);
    return { ...p, frag, key: `${p.id}#${i}`, rawId: p.id };
  });
  const byId = new Map();
  for (const p of parts) if (!byId.has(p.rawId)) byId.set(p.rawId, p);
  const links = d.architecture.links.filter((l) => byId.has(l.from) && byId.has(l.to) && l.from !== l.to)
    .map((l) => ({ from: byId.get(l.from).key, to: byId.get(l.to).key, label: l.label }));
  const depth = layers(parts.map((p) => p.key), links);
  const cols = [];
  for (const p of parts) (cols[depth.get(p.key)] ||= []).push(p);
  const W = 170, H = 52, GX = 70, GY = 28, PAD = 16;
  const pos = new Map();
  cols.forEach((col, ci) => (col || []).forEach((p, ri) => pos.set(p.key, { x: PAD + ci * (W + GX), y: PAD + ri * (H + GY) })));
  const maxRows = Math.max(1, ...cols.map((c) => (c ? c.length : 0)));
  const width = PAD * 2 + cols.length * W + (cols.length - 1) * GX, height = PAD * 2 + maxRows * H + (maxRows - 1) * GY;
  const clip = (s) => (s.length > 24 ? `${s.slice(0, 23)}…` : s);
  const edges = links.map((l) => {
    const a = pos.get(l.from), b = pos.get(l.to);
    const fwd = b.x > a.x;
    const x1 = fwd ? a.x + W : a.x, x2 = fwd ? b.x : b.x + W;
    const y1 = a.y + H / 2, y2 = b.y + H / 2;
    return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" marker-end="url(#arr)"/><text class="lbl" x="${(x1 + x2) / 2}" y="${(y1 + y2) / 2 - 4}" text-anchor="middle">${h(clip(l.label || ''))}</text>`;
  }).join('');
  const boxes = parts.map((p) => {
    const { x, y } = pos.get(p.key);
    return `<a href="#${p.frag}"><rect class="box" x="${x}" y="${y}" width="${W}" height="${H}" rx="8"/><text x="${x + W / 2}" y="${y + H / 2 + 4}" text-anchor="middle">${h(clip(p.name))}</text></a>`;
  }).join('');
  const svg = `<svg role="img" aria-label="Parts of the change and how they connect" viewBox="0 0 ${width} ${height}" width="${width}"><defs><marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z"/></marker></defs>${edges}${boxes}</svg>`;
  const sections = parts.map((p) => `<section id="${p.frag}" class="card"><h2 style="margin-top:0;border:0">${h(p.name)}</h2><p>${h(p.does)}</p>`
    + (p.requirements.length ? `<p><strong>Requirements:</strong> ${p.requirements.map(h).join(', ')}</p>` : '')
    + (p.files.length ? `<p><strong>Files:</strong></p><ul>${p.files.map((f) => `<li><code>${h(f)}</code></li>`).join('')}</ul>` : '')
    + '</section>').join('');
  return page(`${d.title}: architecture`, `<h1>${h(d.title)}: architecture</h1><p class="mut">Select a box to jump to that part.</p>${svg}<h2>Parts</h2>${sections}`);
}

// `attached`: the recording travels with the report as ./demo.mp4, so the report links that.
export function reportMd(d, opts = {}) {
  const v = d.verification;
  const out = [`# ${escMdText(d.title, true)}`, '', escMdText(d.intent), ''];
  if (d.needs_human.length) {
    out.push('## Needs human review', '', ...d.needs_human.map((s) => `- ${escMdText(s, true)}`), '');
  }
  out.push('## Verification', '', v.recorded ? escMdText(counts(v.counts)) : 'Verification was not recorded for this change.', '');
  out.push('| Requirement | Result | How it was verified |', '| --- | --- | --- |');
  for (const r of d.requirements) {
    const row = v.rows.find((x) => x.requirement === r.id);
    out.push(`| ${escCell(r.id)}: ${escCell(r.text)} | ${escCell(row ? row.result : 'not tested')} | ${escCell(row ? row.how : '')} |`);
  }
  out.push('');
  if (d.implementation) {
    out.push('## How it was built', '', escMdText(d.implementation.architecture), '', ...d.implementation.details.map((s) => `- ${escMdText(s, true)}`), '');
  }
  out.push('## Demo', '');
  if (!d.demo) out.push('No recording for this change.');
  else if (opts.attached) out.push(`[Recording (${Math.round(d.demo.seconds || 0)} s)](./demo.mp4)`);
  else if (isHttpUrl(d.demo.mp4_url)) out.push(`[Recording (${Math.round(d.demo.seconds || 0)} s)](${encodeMdUrl(d.demo.mp4_url)})`);
  else out.push('The recording is not available.');
  return out.join('\n') + '\n';
}

// Writes the pages for validated PrData into outDir; returns the file names written.
export function writePages(d, outDir, { embed = 'link', mp4Path, gifPath, attached = false } = {}) {
  ensureIgnored(outDir);
  const files = ['walkthrough.html', 'report.md'];
  writeFileSync(join(outDir, 'walkthrough.html'), walkthroughHtml(d, { embed, mp4Path, gifPath }));
  const arch = architectureHtml(d);
  if (arch) { writeFileSync(join(outDir, 'architecture.html'), arch); files.splice(1, 0, 'architecture.html'); }
  writeFileSync(join(outDir, 'report.md'), reportMd(d, { attached }));
  return files;
}
