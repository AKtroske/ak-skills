import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeTextAtomic } from './fsx.mjs';
import { mdToHtml } from './md.mjs';
import { esc, graphSvg } from './diagram.mjs';
import { VALIDATED_TASKS } from './tasks.mjs';

// Everything on the page comes from files agents or the user wrote, so it is all untrusted
// text: markdown goes through mdToHtml, other text through esc, and the one data block is
// written so that its content cannot close the script element.

const CSS = `
:root{--bg:#fbfaf7;--fg:#1f1e1b;--muted:#6b6962;--line:#dcd9d0;--card:#fff;--code:#f1efe8;
--you-f:#faece7;--you-s:#993c1d;--you-t:#712b13;--mod-f:#eeedfe;--mod-s:#534ab7;--mod-t:#3c3489;
--scr-f:#f1efe8;--scr-s:#5f5e5a;--scr-t:#2c2c2a;--ok:#3b6d11;--warn:#854f0b;--bad:#a32d2d}
@media (prefers-color-scheme:dark){:root{--bg:#1b1a18;--fg:#ece9e1;--muted:#a09d94;--line:#3a3833;--card:#232220;--code:#2a2926;
--you-f:#4a1b0c;--you-s:#f0997b;--you-t:#f5c4b3;--mod-f:#26215c;--mod-s:#afa9ec;--mod-t:#cecbf6;
--scr-f:#2c2c2a;--scr-s:#b4b2a9;--scr-t:#d3d1c7;--ok:#97c459;--warn:#ef9f27;--bad:#f09595}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif}
main{max-width:900px;margin:0 auto;padding:40px 24px 80px}
h1{font-size:28px;font-weight:600;margin:0 0 4px}
h2{font-size:20px;font-weight:600;margin:48px 0 10px;padding-top:14px;border-top:1px solid var(--line)}
h3{font-size:16px;font-weight:600;margin:26px 0 6px}
h4{font-size:14px;font-weight:600;margin:18px 0 4px}
p{margin:8px 0}
.lede{color:var(--muted);margin-bottom:20px}
nav{font-size:14px;color:var(--muted);margin:16px 0 0}
nav a{color:inherit;margin-right:12px;white-space:nowrap}
a{color:var(--mod-s)}
code,pre{font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--code);border-radius:4px}
code{padding:1px 5px}
pre{padding:12px 14px;overflow-x:auto}
pre code{padding:0;background:none}
.tw{overflow-x:auto;margin:12px 0}
table{border-collapse:collapse;width:100%;font-size:14px}
th,td{text-align:left;vertical-align:top;padding:7px 10px;border-bottom:1px solid var(--line)}
th{font-weight:600;color:var(--muted);font-size:13px}
ul,ol{padding-left:22px;margin:8px 0}
li{margin:4px 0}
figure{margin:16px 0;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px;overflow-x:auto}
svg{display:block;height:auto;color:var(--muted)}
svg text{font:13px -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;fill:var(--fg)}
svg .hd{font-weight:600}
.you rect{fill:var(--you-f);stroke:var(--you-s)}.you text{fill:var(--you-t)}
.mod rect{fill:var(--mod-f);stroke:var(--mod-s)}.mod text{fill:var(--mod-t)}
.scr rect{fill:var(--scr-f);stroke:var(--scr-s)}.scr text{fill:var(--scr-t)}
.ar{stroke:var(--muted);stroke-width:1.3;fill:none}
.ret{stroke-dasharray:5 4}
.life{stroke:var(--line);stroke-width:1}
.tag{display:inline-block;font-size:12px;padding:1px 8px;border-radius:10px;border:1px solid var(--line);color:var(--muted);white-space:nowrap}
.blocks{color:var(--bad);border-color:var(--bad)}
.note{color:var(--muted);font-style:italic}
.k{white-space:nowrap}`;

const SCRIPT = `
const data = JSON.parse(document.getElementById('scenario-data').textContent);
const body = document.getElementById('scenario-body');
const cell = (tr, value) => {
  const td = document.createElement('td');
  if (Array.isArray(value)) {
    const ul = document.createElement('ul');
    for (const v of value) { const li = document.createElement('li'); li.textContent = String(v); ul.appendChild(li); }
    td.appendChild(ul);
  } else td.textContent = value == null ? '' : String(value);
  tr.appendChild(td);
};
for (const s of data) {
  const tr = document.createElement('tr');
  const check = s.check && typeof s.check === 'object' ? [s.check.checker, s.check.ref].filter(Boolean).join(': ') : '';
  for (const v of [s.id, s.kind, s.title, s.given, s.when, s.then, check]) cell(tr, v);
  body.appendChild(tr);
}`;

// JSON for a script element: no character that could end the element or start a comment.
export function jsonForScript(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function readText(path) { return existsSync(path) ? readFileSync(path, 'utf8') : null; }

// Parses a JSON file; null when absent, { broken } when it does not parse.
function readData(runDir, name) {
  const text = readText(join(runDir, name));
  if (text === null) return null;
  try { return { value: JSON.parse(text) }; } catch { return { broken: name }; }
}

const brokenLine = (name) => `<p class="note">${esc(name)} could not be read, so this section is left out.</p>`;
const table = (head, rows) => `<div class="tw"><table><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.join('')}</tr>`).join('')}</tbody></table></div>`;
const td = (v) => `<td>${esc(v ?? '')}</td>`;
const list = (v) => (Array.isArray(v) ? v.join(', ') : v);
const section = (id, title, html) => `<section id="${id}"><h2>${esc(title)}</h2>${html}</section>`;

function gapsHtml(runDir) {
  const d = readData(runDir, 'gaps.json');
  if (!d) return { assumptions: '', gaps: '' };
  if (d.broken) return { assumptions: '', gaps: section('gaps', 'Gaps and assumptions', brokenLine(d.broken)) };
  const all = Array.isArray(d.value) ? d.value.filter((g) => g && typeof g === 'object') : [];
  const assumed = all.filter((g) => g.state === 'closed' && g.closed_by === 'default');
  const rest = all.filter((g) => !assumed.includes(g));
  const what = (g) => [g.about, g.missing].filter(Boolean).join(': ');
  const assumptions = section('assumptions', 'Assumptions', assumed.length
    ? table(['Id', 'What was missing', 'Default used'], assumed.map((g) => [td(g.id), td(what(g)), td(g.default)]))
    : '<p class="note">None.</p>');
  const status = (g) => (g.state === 'open' ? (g.blocks ? '<td><span class="tag blocks">open: blocks approval</span></td>' : '<td>open</td>')
    : td(`closed by ${g.closed_by ?? 'unknown'}${g.reason ? `: ${g.reason}` : ''}`));
  const gaps = section('gaps', 'Gaps', rest.length
    ? table(['Id', 'What is missing', 'Status'], rest.map((g) => [td(g.id), td(what(g)), status(g)]))
    : '<p class="note">None.</p>');
  return { assumptions, gaps };
}

function tasksHtml(runDir, counter) {
  const d = readData(runDir, VALIDATED_TASKS);
  if (!d) return '';
  if (d.broken) return section('tasks', 'Tasks', brokenLine(d.broken));
  const raw = d.value && typeof d.value === 'object' ? d.value : {};
  const tasks = (Array.isArray(raw.tasks) ? raw.tasks : []).filter((t) => t && typeof t.id === 'string');
  const nodes = tasks.map((t) => ({ id: t.id, label: `${t.id} ${t.title ?? ''}`.trim(), cls: t.role === 'check' ? 'you' : 'mod' }));
  const edges = tasks.flatMap((t) => (Array.isArray(t.after) ? t.after : []).map((a) => [a, t.id]));
  const rows = tasks.map((t) => [td(t.id), td(t.title), td(list(t.cites)), td(list(t.touches)), td(list(t.checks)), td(list(t.after)), td(t.role)]);
  return section('tasks', 'Tasks', `<figure>${graphSvg(nodes, edges, counter.n++)}</figure>${table(['Id', 'Title', 'Cites', 'Touches', 'Checks', 'After', 'Role'], rows)}`);
}

export function renderPage(runDir) {
  const counter = { n: 0 };
  const spec = readText(join(runDir, 'spec.md'));
  const request = (readText(join(runDir, 'request.md')) ?? '').split('\n').find((l) => l.trim()) ?? 'Run';
  let title = request.trim();
  let summary = '';
  let behaviour = '';
  if (spec !== null) {
    const lines = spec.replace(/\r\n?/g, '\n').split('\n');
    let firstR = lines.findIndex((l) => /^#{2,3}\s+R-\d+\b/.test(l));
    if (firstR < 0) firstR = lines.length;
    const pre = lines.slice(0, firstR);
    const h1 = pre.findIndex((l) => /^#\s+\S/.test(l));
    if (h1 >= 0) { title = pre[h1].replace(/^#\s+/, '').trim(); pre.splice(h1, 1); }
    summary = mdToHtml(pre.join('\n'), counter);
    behaviour = mdToHtml(lines.slice(firstR).join('\n'), counter);
  }

  const scen = readData(runDir, 'scenarios.json');
  let scenarios = '';
  if (scen?.broken) scenarios = section('scenarios', 'Scenarios', brokenLine(scen.broken));
  else if (scen && Array.isArray(scen.value)) {
    scenarios = section('scenarios', 'Scenarios', `<div class="tw"><table><thead><tr>${
      ['Id', 'Kind', 'Title', 'Given', 'When', 'Then', 'Check'].map((h) => `<th>${h}</th>`).join('')
    }</tr></thead><tbody id="scenario-body"></tbody></table></div>
<noscript><p class="note">The scenario table needs scripts. The same data is in scenarios.json.</p></noscript>
<script type="application/json" id="scenario-data">${jsonForScript(scen.value)}</script>`);
  }

  const { assumptions, gaps } = gapsHtml(runDir);
  const design = readText(join(runDir, 'design.md'));
  const decisions = readText(join(runDir, 'decisions.md'));
  const designBody = design === null ? null : design.replace(/\n\s*status:[^\n]*\s*$/, '\n');

  const parts = [
    spec === null ? '' : section('behaviour', 'Behaviour', behaviour),
    scenarios,
    gaps ? assumptions + gaps : '',
    designBody === null ? '' : section('design', 'Technical design', mdToHtml(designBody, counter)),
    tasksHtml(runDir, counter),
    decisions === null ? '' : section('decisions', 'Decisions', mdToHtml(decisions, counter)),
  ].filter(Boolean);
  const present = [['behaviour', 'Behaviour'], ['scenarios', 'Scenarios'], ['assumptions', 'Assumptions'], ['gaps', 'Gaps'], ['design', 'Design'], ['tasks', 'Tasks'], ['decisions', 'Decisions']]
    .filter(([id]) => parts.some((p) => p.includes(`<section id="${id}">`)));
  const nav = present.map(([id, name]) => `<a href="#${id}">${name}</a>`).join('');

  const hasScript = scenarios.includes('scenario-data') && !scen?.broken;
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>${CSS}</style></head>
<body><main>
<h1>${esc(title)}</h1>
<div class="lede">${summary}</div>
<nav>${nav}</nav>
${parts.join('\n')}
</main>
${hasScript ? `<script>${SCRIPT}</script>` : ''}
</body></html>
`;
  const path = join(runDir, 'spec.html');
  writeTextAtomic(path, html);
  return path;
}
