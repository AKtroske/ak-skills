import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { writeTextAtomic } from './fsx.mjs';
import { mdToHtml } from './md.mjs';
import { esc, graphSvg, undrawnEdges } from './diagram.mjs';
import { VALIDATED_TASKS } from './tasks.mjs';
import { SUMMARY_HEADING, PROBLEM_HEADING, isPlainName, scenarioStanding, impactOf } from './spec.mjs';
import { loadRun } from './runs.mjs';
import { loadRunProfile, checkerLevel } from './profile.mjs';
import { sketchProblems, sketchHtml, SKETCH_CSS } from './sketch.mjs';
import { parsePrd, sourceTitle, traceEntryProblem } from './prd.mjs';

// Everything on the page comes from files agents or the user wrote, so it is all untrusted
// text: markdown goes through mdToHtml, other text through esc. The page has no script and
// loads nothing; its Content-Security-Policy says so.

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
h1,h2,h3,h4{overflow-wrap:anywhere}
h1{font-size:28px;font-weight:600;margin:0 0 4px}
h2{font-size:20px;font-weight:600;margin:48px 0 10px;padding-top:14px;border-top:1px solid var(--line)}
h3{font-size:16px;font-weight:600;margin:26px 0 6px}
h4{font-size:14px;font-weight:600;margin:18px 0 4px}
p{margin:8px 0}
.lead{font-size:17px;margin:2px 0 10px}
.summary p{font-size:17px;margin:2px 0 10px}
.lead em{font-style:normal;font-weight:500}
nav{font-size:14px;color:var(--muted);margin:16px 0 0;display:flex;flex-wrap:wrap;gap:4px 12px}
nav a{color:inherit;white-space:nowrap}
td a,td.k{white-space:nowrap}
a{color:var(--mod-s)}
code,pre{font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--code);border-radius:4px}
code{padding:1px 5px;overflow-wrap:anywhere}
pre{padding:12px 14px;overflow-x:auto;max-width:100%}
pre code{padding:0;background:none;overflow-wrap:normal;white-space:pre}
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
.k{white-space:nowrap}
.el{font-size:12px;stroke:var(--card);stroke-width:4px;paint-order:stroke}
.req{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:4px 18px 14px;margin:18px 0}
.req>h3{margin:12px 0 4px;font-size:18px}
.need{margin:10px 0;padding:10px 14px;border:1px solid var(--line);border-left:4px solid var(--warn);border-radius:6px;background:var(--card)}
.need.blocking{border-left-color:var(--bad)}
.need .d{color:var(--muted);margin-top:4px}
.counts{color:var(--muted);font-size:14px}
.need.soft{border-left-color:var(--line);color:var(--muted)}
.advice{margin:10px 0;padding:8px 12px;border:1px solid var(--line);border-radius:6px;background:var(--card)}
.gapbox td{overflow-wrap:anywhere}
details{margin:12px 0}
details>summary{cursor:pointer;font-weight:600;padding:4px 0}
.sc{margin:12px 0;padding:8px 12px;border-left:3px solid var(--line);font-size:14px}
.sc .sh{font-weight:600;margin-bottom:4px}
.sc .gl{margin:1px 0 1px 16px}
.kw{color:var(--mod-s);font-weight:600}
.sc .chk{margin:6px 0 0 16px;color:var(--muted)}
.mk{font-size:12px;white-space:nowrap}
.mk.odd{font-style:italic}
.gap{white-space:nowrap}
.sf{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:4px 18px 14px;margin:18px 0}
.sf>h3{margin:12px 0 4px;font-size:18px}
.sf .reqs{font-size:14px;color:var(--muted)}
.sf th[scope=row]{font-weight:600;color:var(--fg);font-size:14px;min-width:140px}
.sf th[scope=row] .muted{display:block;font-weight:400;color:var(--muted);font-size:13px}
.muted{color:var(--muted)}
.sf td .muted{display:block;font-size:13px}
.fl{margin:0;padding-left:18px;font-size:13px}
details.mini{margin:0}
details.mini>summary{font-weight:400;font-size:13px}
details:target::details-content{content-visibility:visible}
@media print{details>summary~*{display:block!important}details:not([open])::details-content{content-visibility:visible}nav{display:none}}
.gn{color:var(--muted);font-size:12px}
${SKETCH_CSS}`;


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
// A folded block. `id` is a fixed word from this file, never from input.
const fold = (id, summary, html) => `<details id="${id}"><summary>${esc(summary)}</summary>${html}</details>`;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
// Ids taken from input are used as an anchor only when they are plain words.
const SAFE_ID = /^[A-Za-z0-9][\w.-]*$/;
const NL = (text) => String(text).replace(/\r\n?/g, '\n');
const str = (v) => (v == null ? '' : String(v));

// ---- spec ----

const REQ_HEAD = /^#{2,3}\s+(R-\d+)\b[:.\s—–-]*(.*?)\s*#*\s*$/;

function parseSpec(text) {
  const lines = NL(text).split('\n');
  // Fenced code can hold a line that looks like a heading, so walk the fences.
  const heads = [];
  let fence = null;
  lines.forEach((l, i) => {
    const f = /^(`{3,})([^`]*)$/.exec(l);
    if (fence) { if (/^`+\s*$/.test(l) && l.trim().length >= fence) fence = null; return; }
    if (f) { fence = f[1].length; return; }
    if (REQ_HEAD.test(l)) heads.push(i);
  });
  const pre = lines.slice(0, heads.length ? heads[0] : lines.length);
  let title = null;
  const h1 = pre.findIndex((l) => /^#\s+\S/.test(l));
  if (h1 >= 0) { title = pre[h1].replace(/^#\s+/, '').trim(); pre.splice(h1, 1); }
  const reqs = heads.map((at, k) => {
    const m = REQ_HEAD.exec(lines[at]);
    const body = lines.slice(at + 1, k + 1 < heads.length ? heads[k + 1] : lines.length);
    const firstLine = body.find((l) => l.trim());
    const sm = firstLine && /^\s*\*(?!\*)([^*].*)\*\s*$/.exec(firstLine);
    return { id: m[1], title: m[2], body: body.join('\n'), summary: sm ? sm[1].trim() : '' };
  });
  return { title, overview: pre.join('\n'), reqs };
}

// Takes the Summary and Problem sections out of the overview (level-2 headings outside fences).
// Returns their text and what is left, so the page can open with them and not repeat them.
function splitOpening(overview) {
  const lines = overview.split('\n');
  const rest = [];
  const found = {};
  let fence = null;
  let into = null;
  for (const l of lines) {
    const f = /^(`{3,})([^`]*)$/.exec(l);
    if (fence) { if (/^`+\s*$/.test(l) && l.trim().length >= fence) fence = null; } else if (f) fence = f[1].length;
    if (!fence && !f) {
      const h = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(l);
      if (h) {
        const word = h[1].length === 2 ? h[2].trim().toLowerCase() : null;
        const key = word === SUMMARY_HEADING.toLowerCase() ? 'summary' : word === PROBLEM_HEADING.toLowerCase() ? 'problem' : null;
        into = key && !(key in found) ? key : null;
        if (into) { found[into] = []; continue; }
      }
    }
    (into ? found[into] : rest).push(l);
  }
  const text = (k) => (found[k] ?? []).join('\n');
  return { summary: text('summary').trim() ? text('summary') : '', problem: text('problem').trim() ? text('problem') : '', rest: rest.join('\n') };
}

// ---- scenarios ----

const arr = (v) => (Array.isArray(v) ? v : v == null || v === '' ? [] : [v]).map(str).filter((x) => x.trim());

function gherkin(sc, anchor, mark = () => ({ head: '', line: '' })) {
  const idText = str(sc.id);
  const head = `<div class="sh"><span class="kw">Scenario:</span> ${esc([idText, str(sc.title)].filter(Boolean).join(' '))}${sc.kind ? ` <span class="tag">${esc(sc.kind)}</span>` : ''}${mark(sc).head}</div>${mark(sc).line}`;
  const step = (word, items) => items.map((t, i) => `<div class="gl"><span class="kw">${i === 0 ? word : 'And'}</span> ${esc(t)}</div>`).join('');
  const c = sc.check && typeof sc.check === 'object' ? [sc.check.checker, sc.check.ref].filter(Boolean).map(str).join(': ') : '';
  const chk = c ? `<details class="mini chk"><summary>For the builder</summary><div><span class="kw">Check:</span> <code>${esc(c)}</code></div></details>` : '';
  return `<div class="sc"${anchor ? ` id="${anchor}"` : ''}>${head}${step('Given', arr(sc.given))}${step('When', arr(sc.when))}${step('Then', arr(sc.then))}${chk}</div>`;
}

// ---- surfaces ----

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const objs = (v) => (Array.isArray(v) ? v.filter(isObj) : []);

// What the page reads from surfaces.json. Tolerant: the checks, not the page, refuse a bad file.
function surfacesFrom(data) {
  if (!data || data.broken || !Array.isArray(data.value)) return [];
  const seen = new Set();
  const out = [];
  for (const sf of data.value.filter(isObj)) {
    const name = str(sf.name);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const states = objs(sf.states).filter((x) => str(x.name)).map((x) => ({
      name: str(x.name), when: str(x.when), shows: str(x.shows),
      sketch: Array.isArray(x.sketch) && sketchProblems(x.sketch).length === 0 ? x.sketch : null,
      mock: isPlainName(x.mock) ? x.mock : null,
    }));
    const actions = (Array.isArray(sf.actions) ? sf.actions : []).map(str).filter(Boolean);
    const notPossible = objs(sf.not_possible).map((x) => ({ state: str(x.state), action: str(x.action), why: str(x.why) }));
    out.push({ name, kind: str(sf.kind), states, actions: [...new Set(actions)], notPossible });
  }
  return out;
}

const isHappy = (sc) => sc.kind === 'happy';
const kindMark = (sc) => (isHappy(sc)
  ? '<span class="mk" title="happy path">✔ happy</span>'
  : `<span class="mk odd" title="not the happy path">▲ ${esc(str(sc.kind) || 'other')}</span>`);

// One scenario inside a surface block: the state it starts in leads, builder data is left out.
function surfaceGherkin(sc, anchor, sf, mark = () => ({ head: '', line: '' })) {
  const idText = str(sc.id);
  const head = `<div class="sh"><span class="kw">Scenario:</span> ${esc([idText, str(sc.title)].filter(Boolean).join(' '))} ${kindMark(sc)}${mark(sc).head}</div>${mark(sc).line}`;
  const line = (word, t) => `<div class="gl"><span class="kw">${word}</span> ${esc(t)}</div>`;
  const steps = (word, items) => items.map((t, i) => line(i === 0 ? word : 'And', t)).join('');
  const given = arr(sc.given);
  const ui = sf.kind === 'ui';
  const isNow = (v) => (ui ? `${sf.name} is now "${v}"` : `the state is now "${v}"`);
  const lead = str(sc.state) ? [line('Given', ui ? `${sf.name} is "${str(sc.state)}"` : `the state is "${str(sc.state)}"`), ...given.map((t) => line('And', t))].join('') : steps('Given', given);
  const next = str(sc.next) ? line('And', isNow(str(sc.next))) : '';
  const then = arr(sc.then);
  const end = then.length ? steps('Then', then) + next : (next ? line('Then', isNow(str(sc.next))) : '');
  return `<div class="sc"${anchor ? ` id="${anchor}"` : ''}>${head}${lead}${steps('When', arr(sc.when))}${end}</div>`;
}

function surfaceBlock(sf, n, mine, ctx) {
  const { anchors, linkable, counter } = ctx;
  const link = (sc) => (anchors.get(sc) ? `<a href="#${anchors.get(sc)}">${esc(str(sc.id))}</a>` : esc(str(sc.id)));
  const reqIds = [];
  for (const sc of mine) for (const c of (Array.isArray(sc.covers) ? sc.covers : []).map(str)) if (ctx.reqIds.has(c) && !reqIds.includes(c)) reqIds.push(c);
  const reqLinks = reqIds.map((c) => (linkable.has(c) ? `<a href="#${c}">${esc(c)}</a>` : esc(c))).join(', ');
  const head = `<h3>${esc(sf.name)} <span class="tag">${esc(sf.kind || 'other')}</span></h3>${reqLinks ? `<p class="reqs">Covers ${reqLinks}</p>` : ''}`;

  // State diagram: one edge per distinct state -> next, labelled with the action. It is drawn
  // only when the edges form a flow of two or more steps: some state ends one edge and begins
  // another. A star adds nothing the grid's "→ next" does not already show.
  const edges = new Map();
  for (const sc of mine) {
    const a = str(sc.state); const b = str(sc.next);
    if (!a || !b || a === b) continue;
    const key = `${a}\u0000${b}`;
    const e = edges.get(key) ?? [a, b, []];
    if (str(sc.action) && !e[2].includes(str(sc.action))) e[2].push(str(sc.action));
    edges.set(key, e);
  }
  const showSketches = sf.kind === 'ui' || sf.states.some((x) => x.sketch);
  let diagram = '';
  const isFlow = [...edges.values()].some(([, b]) => [...edges.values()].some(([a2]) => a2 === b));
  if (isFlow) {
    // Every declared state is a box, then any state the scenarios name that is not declared.
    const names = [...new Set([...sf.states.map((x) => x.name), ...[...edges.values()].flatMap(([a, b]) => [a, b])])];
    const nodes = names.map((x) => ({ id: x, label: x, cls: 'mod' }));
    const list = [...edges.values()].map(([a, b, acts]) => [a, b, acts.join(', ')]);
    const svg = graphSvg(nodes, list, counter.n++).replace('aria-label="Dependency graph"', 'aria-label="State diagram"');
    const dropped = new Set(undrawnEdges(nodes, list).map(([a, b]) => `${a}\u0000${b}`));
    const lost = list.filter(([a, b]) => dropped.has(`${a}\u0000${b}`));
    const also = lost.length ? `<div class="muted"><div>Also:</div>${lost.map(([a, b, acts]) => `<div>${esc(a)} → ${esc(b)}${acts ? ` on ${esc(acts)}` : ''}</div>`).join('')}</div>` : '';
    const drawn = `<figure>${svg}</figure>${also}`;
    diagram = showSketches ? fold(`surf-${n}-diagram`, 'State diagram', drawn) : drawn;
  }

  // Sketch strip: one wireframe per declared state.
  let strip = '';
  if (showSketches) {
    const figs = sf.states.map((st) => {
      const body = st.sketch ? sketchHtml(st.sketch) : '<div class="none">No sketch</div>';
      const mock = st.mock ? `<div class="mock">Mock: <a href="source-files/${encodeURIComponent(st.mock)}">${esc(st.mock)}</a></div>` : '';
      return `<figure><figcaption>${esc(st.name)}</figcaption>${body}${mock}</figure>`;
    }).join('');
    strip = `<div class="wfs">${figs}</div><p class="muted">A sketch shows layout and wording only. Colours, spacing and components come from the design system when it is built.</p>`;
  }

  // Coverage grid.
  const cellOf = (st, ac) => {
    const here = mine.filter((sc) => str(sc.state) === st.name && str(sc.action) === ac);
    const ends = (sc) => (str(sc.next) && str(sc.next) !== str(sc.state) ? ` <span class="gn">→ ${esc(str(sc.next))}</span>` : '');
    if (here.length) return `<td>${here.map((sc) => `${link(sc)} ${kindMark(sc)}${ends(sc)}`).join('<br>')}</td>`;
    const np = sf.notPossible.find((x) => x.state === st.name && x.action === ac);
    if (np) return `<td><span class="muted">Not possible${np.why ? `: ${esc(np.why)}` : ''}</span></td>`;
    return '<td><span class="tag blocks gap">⚠ No scenario</span></td>';
  };
  const rows = sf.states.map((st) => `<tr><th scope="row">${esc(st.name)}${st.when ? `<span class="muted">${esc(st.when)}</span>` : ''}${st.shows ? `<span class="muted">Shows: ${esc(st.shows)}</span>` : ''}</th>${sf.actions.map((ac) => cellOf(st, ac)).join('')}</tr>`).join('');
  const grid = `<div class="tw"><table><thead><tr><th>State</th>${sf.actions.map((a) => `<th>${esc(a)}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div>`;

  // Scenarios, grouped by action.
  const actions = [...sf.actions];
  for (const sc of mine) if (!actions.includes(str(sc.action))) actions.push(str(sc.action));
  const groups = actions.map((ac) => {
    const these = mine.filter((sc) => str(sc.action) === ac);
    if (!these.length) return '';
    return `<h4>${esc(ac || 'No action named')}</h4>${these.map((sc) => surfaceGherkin(sc, anchors.get(sc), sf, ctx.mark)).join('')}`;
  }).join('');

  const builder = fold(`surf-${n}-checks`, 'How each is checked (for the builder)', table(['Scenario', 'Checker', 'Ref', 'Red first'], mine.map((sc) => {
    const c = isObj(sc.check) ? sc.check : {};
    return [td(sc.id), td(c.checker), td(c.ref), td(sc.red_first === true ? 'yes' : sc.red_first === false ? 'no' : '')];
  })));
  return `<article class="sf" id="surf-${n}">${head}${strip}${diagram}${grid}<h4>Scenarios, by action</h4>${groups || '<p class="note">No scenario is on this surface yet.</p>'}${builder}</article>`;
}

// ---- the source document ----

const DOC_FILE = /\.(md|markdown|txt)$/i;

// What the page reads from source.md and prd-trace.json. Null when the run has neither a source
// document nor a folder of documents.
function prdFrom(runDir) {
  const text = readText(join(runDir, 'source.md'));
  if (text === null) {
    const run = readData(runDir, 'run.json');
    if (!run?.value || run.value.source?.kind !== 'documents') return null;
    const dir = join(runDir, 'source-files');
    const n = existsSync(dir) ? readdirSync(dir).filter((f) => DOC_FILE.test(f)).length : 0;
    return { prd: { title: null, state: null, priority: null, behaviours: [] }, documents: n, trace: new Map(), traced: false };
  }
  const prd = parsePrd(text);
  prd.title = sourceTitle(text, prd);
  const data = readData(runDir, 'prd-trace.json');
  const raw = data && !data.broken && isObj(data.value) ? data.value : null;
  const trace = new Map();
  for (const b of prd.behaviours) {
    const e = raw && Object.hasOwn(raw, b.id) ? raw[b.id] : undefined;
    if (e !== undefined && !traceEntryProblem(e)) trace.set(b.id, e);
  }
  return { prd, trace, traced: raw !== null };
}

function prdHeader(p) {
  if (!p) return '';
  const { title, state, priority } = p.prd;
  const bits = [title ? `Started from "${esc(title)}"` : `Started from ${plural(p.documents ?? 0, 'document')}`];
  if (state) bits.push(`<span class="tag">${esc(state)}</span>`);
  if (priority) bits.push(`Priority: ${esc(priority)}`);
  return `<p class="counts">${bits.join(' · ')}</p>\n`;
}

function prdSection(p, cardIds) {
  if (!p || !p.prd.behaviours.length) return '';
  const rows = p.prd.behaviours.map((b) => {
    const e = p.trace.get(b.id);
    let cell;
    if (!e) cell = '<td><span class="tag blocks gap">⚠ Not traced</span></td>';
    else if (e.left_out !== undefined) cell = `<td>Left out: ${esc(e.left_out)}</td>`;
    else cell = `<td>${e.requirements.map((r) => (cardIds.has(r) ? `<a href="#${r}">${esc(r)}</a>` : esc(r))).join(', ')}</td>`;
    return [`<td><strong>${esc(b.id)}</strong> ${esc(b.title)}</td>`, cell];
  });
  const note = p.traced ? '' : '<p class="note">prd-trace.json is missing or could not be read, so no behaviour is traced yet.</p>';
  return section('prd', 'From the PRD', `${note}${table(['PRD behaviour', 'Became'], rows)}`);
}

// ---- gaps ----

function gapsData(runDir) {
  const none = { broken: null, open: [], openOwner: [], openDetail: [], decided: [], settled: [], ownerTotal: 0, present: false };
  const d = readData(runDir, 'gaps.json');
  if (!d) return none;
  if (d.broken) return { ...none, broken: d.broken, present: true };
  const all = Array.isArray(d.value) ? d.value.filter((g) => g && typeof g === 'object') : [];
  const open = all.filter((g) => g.state === 'open');
  // Owner gaps first, blocking ones first among them. A gap with no impact is the owner's.
  const blockingFirst = (a, b) => Number(Boolean(b.blocks)) - Number(Boolean(a.blocks));
  const openOwner = open.filter((g) => impactOf(g) === 'owner').sort(blockingFirst);
  const openDetail = open.filter((g) => impactOf(g) === 'detail');
  const closed = all.filter((g) => g.state === 'closed');
  const settled = closed.filter((g) => g.settled === true);
  // Everything closed that was not settled without asking went through a person or the spec.
  const decided = closed.filter((g) => g.settled !== true);
  const ownerTotal = all.filter((g) => g.settled !== true && impactOf(g) === 'owner').length;
  return { broken: null, open: [...openOwner, ...openDetail], openOwner, openDetail, decided, settled, ownerTotal, present: true };
}

const what = (g) => [g.about, g.missing].filter(Boolean).map(str).join(': ');
const OWNER_LIMIT = 10;

function needsHtml(gaps, counts, decidedPart) {
  let body;
  const card = (g, detail) => `<div class="need${g.blocks ? ' blocking' : ''}${detail ? ' soft' : ''}"><div>${
    g.blocks ? '<span class="tag blocks">blocks approval</span> ' : ''}<span class="tag">${detail ? 'smaller question' : 'your decision'}</span> <strong class="k">${esc(g.id ?? '')}</strong> ${esc(what(g))}</div>${
    g.default ? `<div class="d">Proposed default: ${esc(g.default)}</div>` : ''}</div>`;
  if (gaps.broken) body = `<p class="note">${esc(gaps.broken)} could not be read, so open questions may be missing here.</p>`;
  else {
    body = gaps.openOwner.length ? gaps.openOwner.map((g) => card(g, false)).join('') : '<p>Nothing is waiting on you.</p>';
    if (gaps.openDetail.length) {
      body += `<p class="note">${plural(gaps.openDetail.length, 'smaller question')} below will be settled with their proposed defaults, without asking.</p>${gaps.openDetail.map((g) => card(g, true)).join('')}`;
    }
  }
  const advice = !gaps.broken && gaps.ownerTotal > OWNER_LIMIT
    ? `<p class="advice">This spec needed ${gaps.ownerTotal} decisions from you. A spec that needs more than ${OWNER_LIMIT} is usually two specs.</p>` : '';
  const link = (id, text, show) => (show ? `<a href="#${id}">${esc(text)}</a>` : esc(text));
  const line = [
    link('requirements', plural(counts.reqs, 'requirement'), counts.reqs > 0),
    link('glance', plural(counts.scenarios, 'scenario'), counts.reqs > 0),
  ].join(' · ');
  const settledLine = counts.settled > 0
    ? `<p><a href="#settled">${counts.settled === 1 ? '1 smaller question was' : `${counts.settled} smaller questions were`} settled with ${counts.settled === 1 ? 'its' : 'their'} proposed ${counts.settled === 1 ? 'default' : 'defaults'}.</a></p>` : '';
  const nothing = !gaps.broken && !gaps.open.length && !gaps.decided.length;
  if (nothing) return section('needs-you', 'Decisions', `${advice}<p>This spec needed no decisions from you.</p>${settledLine}<p class="counts">${line}</p>`);
  const waiting = `<h3>${esc(`Waiting on you (${gaps.broken ? 0 : gaps.open.length})`)}</h3>${body}`;
  return section('needs-you', 'Decisions', `${advice}${waiting}${decidedPart}${settledLine}<p class="counts">${line}</p>`);
}

// An id cell: a gap id stays on one line.
const tdk = (v) => `<td class="k">${esc(v ?? '')}</td>`;
const HOW_CLOSED = { default: 'took the proposed default', 'spec-changed': 'changed the spec', 'out-of-scope': 'left out of scope' };

// Closed gaps that went through the owner or the spec, shown open: what was missing, the
// answer taken, and how it closed.
function decidedHtml(gaps) {
  if (gaps.broken || !gaps.decided.length) return '';
  const answer = (g) => (g.closed_by === 'default' ? g.default : g.reason);
  const how = (g) => HOW_CLOSED[g.closed_by] ?? `closed by ${g.closed_by ?? 'unknown'}`;
  return `<div id="decided" class="gapbox"><h3>${esc(`Decided with you (${gaps.decided.length})`)}</h3>${
    table(['Id', 'What was missing', 'Answer taken', 'How it closed'], gaps.decided.map((g) => [tdk(g.id), td(what(g)), td(answer(g)), td(how(g))]))}</div>`;
}

// R- ids first, then S-, then A-, then anything else; by number inside each.
function aboutRank(about) {
  const m = /^([RSA])-(\d+)$/.exec(about);
  return m ? [('RSA').indexOf(m[1]), Number(m[2])] : [3, 0];
}

function settledHtml(gaps) {
  if (!gaps.settled.length) return '';
  const n = gaps.settled.length;
  const groups = new Map();
  for (const g of gaps.settled) {
    const key = typeof g.about === 'string' && g.about ? g.about : '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(g);
  }
  const keys = [...groups.keys()].sort((x, y) => {
    const [a, b] = [aboutRank(x), aboutRank(y)];
    return a[0] - b[0] || a[1] - b[1] || x.localeCompare(y);
  });
  const inner = keys.map((k) => `<h4>${esc(k || 'Not about one requirement, scenario or design section')}</h4>${
    table(['Id', 'What was missing', 'Default used'], groups.get(k).map((g) => [tdk(g.id), td(g.missing), td(g.default)]))}`).join('');
  return `<div id="settled-for-you" class="gapbox"><p>${n === 1 ? '1 smaller question was' : `${n} smaller questions were`} answered with the proposed default. Open the list to check ${n === 1 ? 'it' : 'any of them'}.</p>${
    fold('settled', `Settled for you (${n})`, inner)}</div>`;
}

// ---- tasks ----

function tasksHtml(runDir, counter) {
  const d = readData(runDir, VALIDATED_TASKS);
  if (!d) return '';
  if (d.broken) return fold('tasks', 'Tasks', brokenLine(d.broken));
  const raw = d.value && typeof d.value === 'object' ? d.value : {};
  const tasks = (Array.isArray(raw.tasks) ? raw.tasks : []).filter((t) => t && typeof t.id === 'string');
  const nodes = tasks.map((t) => ({ id: t.id, label: `${t.id} ${t.title ?? ''}`.trim(), cls: t.role === 'check' ? 'you' : 'mod' }));
  const edges = tasks.flatMap((t) => (Array.isArray(t.after) ? t.after : []).map((a) => [a, t.id]));
  const rows = tasks.map((t) => [td(t.id), td(t.title), td(list(t.cites)), td(list(t.touches)), td(list(t.checks)), td(list(t.after)), td(t.role)]);
  return fold('tasks', `Tasks (${tasks.length})`, `<figure>${graphSvg(nodes, edges, counter.n++)}</figure>${table(['Id', 'Title', 'Cites', 'Touches', 'Checks', 'After', 'Role'], rows)}`);
}

// ---- design ----

const DESIGN_HEAD = /^#{2,3}\s+(A-\d+)\b[:.\s—–-]*(.*?)\s*#*\s*$/;

// Diagram fences in `lines`, as markdown text.
function diagramFences(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const f = /^(`{3,})([^`]*)$/.exec(lines[i]);
    if (!f) { i++; continue; }
    const tag = f[2].trim().split(/\s+/)[0];
    const start = i++;
    while (i < lines.length && !(/^`+\s*$/.test(lines[i]) && lines[i].trim().length >= f[1].length)) i++;
    if (tag === 'flow' || tag === 'sequence') out.push(lines.slice(start, Math.min(i + 1, lines.length)).join('\n'));
    i++;
  }
  return out;
}

function parseDesign(text) {
  const lines = NL(text).split('\n');
  const heads = [];
  let fence = null;
  lines.forEach((l, i) => {
    const f = /^(`{3,})([^`]*)$/.exec(l);
    if (fence) { if (/^`+\s*$/.test(l) && l.trim().length >= fence) fence = null; return; }
    if (f) { fence = f[1].length; return; }
    if (DESIGN_HEAD.test(l)) heads.push(i);
  });
  const pre = lines.slice(0, heads.length ? heads[0] : lines.length);
  const secs = heads.map((at, k) => {
    const m = DESIGN_HEAD.exec(lines[at]);
    const body = lines.slice(at + 1, k + 1 < heads.length ? heads[k + 1] : lines.length);
    const marker = body.findIndex((l) => /^#{4}\s+Detail\s*$/i.test(l));
    const serves = body.findIndex((l) => /^\s*(?:[-*]\s+)?\**Serves:/i.test(l));
    const cutoff = marker >= 0 ? marker : serves;
    // Files: the rest of the line, plus the list items that follow it.
    const files = [];
    const skip = new Set();
    body.forEach((l, i) => {
      if (/^\s*(?:[-*]\s+)?\**Serves:/i.test(l)) skip.add(i);
      const fm = /^\s*(?:[-*]\s+)?\**Files:\**\s*(.*)$/i.exec(l);
      if (!fm) return;
      skip.add(i);
      const take = (t) => { for (const f of t.split(',')) { const v = f.trim().replace(/^`+|`+$/g, '').trim(); if (v) files.push(v); } };
      take(fm[1]);
      for (let j = i + 1; j < body.length && /^\s*[-*]\s+\S/.test(body[j]); j++) { skip.add(j); take(body[j].replace(/^\s*[-*]\s+/, '')); }
    });
    const summary = cutoff < 0 ? '' : body.slice(0, cutoff).filter((_, i) => !skip.has(i)).join('\n').trim();
    return { id: m[1], title: m[2], summary, files };
  });
  return { diagrams: diagramFences(pre), secs };
}

function designHtml(text, counter) {
  const body = NL(text).replace(/\n\s*status:[^\n]*\s*$/, '\n');
  const { diagrams, secs } = parseDesign(body);
  const figs = diagrams.length ? mdToHtml(diagrams.join('\n\n'), counter) : '';
  const anySummary = secs.some((x) => x.summary);
  const filesCell = (files) => {
    if (!files.length) return '<td></td>';
    const items = `<ul class="fl">${files.map((f) => `<li><code>${esc(f)}</code></li>`).join('')}</ul>`;
    return `<td>${files.length <= 2 ? items : `<details class="mini"><summary>${files.length} files</summary>${items}</details>`}</td>`;
  };
  const rows = secs.length ? table(anySummary ? ['Part', 'Title', 'What it does', 'Files'] : ['Part', 'Title', 'Files'], secs.map((x) => [
    `<td class="k">${esc(x.id)}</td>`, td(x.title), ...(anySummary ? [`<td>${x.summary ? mdToHtml(x.summary, counter) : ''}</td>`] : []),
    filesCell(x.files)])) : '';
  const label = secs.length ? `Full technical design (${plural(secs.length, 'section')})` : 'Full technical design';
  return `<section id="design"><h2>Technical design</h2>${figs}${rows}${fold('design-full', label, mdToHtml(body, counter))}</section>`;
}

// ---- page ----

export function renderPage(runDir) {
  const counter = { n: 0 };
  const spec = readText(join(runDir, 'spec.md'));
  const request = (readText(join(runDir, 'request.md')) ?? '').split('\n').find((l) => l.trim()) ?? 'Run';
  let title = request.trim();
  let overview = '';
  let opening = '';
  let hasSummary = false;
  let hasProblem = false;
  let reqs = [];
  if (spec !== null) {
    const p = parseSpec(spec);
    if (p.title) title = p.title;
    const o = splitOpening(p.overview);
    opening = (o.summary ? `<section id="summary" class="summary"><h2>${esc(SUMMARY_HEADING)}</h2>${mdToHtml(o.summary, counter)}</section>` : '')
      + (o.problem ? `<section id="problem"><h2>The problem</h2>${mdToHtml(o.problem, counter)}</section>` : '');
    hasSummary = Boolean(o.summary);
    hasProblem = Boolean(o.problem);
    overview = mdToHtml(o.rest, counter);
    reqs = p.reqs;
  }
  const reqIds = new Set(reqs.map((r) => r.id));

  // Scenarios, grouped under the requirements they cover.
  const scen = readData(runDir, 'scenarios.json');
  const scenarios = scen && Array.isArray(scen.value) ? scen.value.filter((s) => s && typeof s === 'object') : [];
  const under = new Map(reqs.map((r) => [r.id, []]));
  const loose = [];
  for (const sc of scenarios) {
    const covers = [...new Set((Array.isArray(sc.covers) ? sc.covers : []).map(str))].filter((c) => reqIds.has(c));
    if (!covers.length) loose.push(sc);
    for (const c of covers) under.get(c).push(sc);
  }
  const surfaces = scen && !scen.broken ? surfacesFrom(readData(runDir, 'surfaces.json')) : [];
  const surfaceOf = new Map(surfaces.map((sf) => [sf.name, sf]));
  const onSurface = (sc) => typeof sc.surface === 'string' && surfaceOf.has(sc.surface);
  const linkable = new Set();
  for (const r of reqs) if (SAFE_ID.test(r.id)) linkable.add(r.id);
  const usedIds = new Set();
  const anchorFor = (sc, reqId) => {
    const id = str(sc.id);
    if (!SAFE_ID.test(id)) return null;
    const plain = id;
    const a = usedIds.has(plain) ? `${reqId}-${id}` : plain;
    if (usedIds.has(a)) return null;
    usedIds.add(a);
    return a;
  };

  // How each scenario is checked, as advice. Without a readable profile there are no marks and no counts.
  let profile = null;
  try { profile = loadRunProfile(runDir, loadRun(runDir)); } catch { profile = null; }
  const standingOf = (sc) => (profile ? scenarioStanding(sc, profile) : null);
  const mark = (sc) => {
    const st = standingOf(sc);
    if (st === 'e2e') return { head: ' <span class="mk" title="checked end to end">end to end</span>', line: '' };
    if (st === 'unit-stated') return { head: ' <span class="mk" title="a unit-level rule, by choice">unit</span>', line: `<div class="muted">${esc(str(sc.why))}</div>` };
    if (st === 'unit-unstated') return { head: ' <span class="tag blocks gap" title="not checked end to end, no reason given">⚠ not end to end</span>', line: '' };
    return { head: '', line: '' };
  };
  const firstAnchor = new Map();

  // A scenario on a surface is shown in full once, in its surface block; everywhere else it is a link.
  const surfAnchors = new Map();
  for (const sc of scenarios) if (onSurface(sc)) { surfAnchors.set(sc, anchorFor(sc, 'surface')); firstAnchor.set(sc, surfAnchors.get(sc)); }
  const surfaceHtml = surfaces.map((sf, i) => ({ sf, i })).map(({ sf, i }) => {
    const mine = scenarios.filter((sc) => onSurface(sc) && sc.surface === sf.name);
    return surfaceBlock(sf, i + 1, mine, { anchors: surfAnchors, linkable, reqIds, counter, mark });
  });
  const surfaceSection = surfaces.length ? section('surfaces', 'Behaviour by surface', surfaceHtml.join('\n')) : '';

  const cards = [];
  const glance = [];
  const cardIds = new Set();
  for (const r of reqs) {
    const all = under.get(r.id);
    const mine = all.filter((sc) => !onSurface(sc));
    const surfaced = all.filter(onSurface);
    const rendered = mine.map((sc) => { const a = anchorFor(sc, r.id); if (a && !firstAnchor.has(sc)) firstAnchor.set(sc, a); return { sc, a, html: gherkin(sc, a, mark) }; });
    const sLink = (sc) => (surfAnchors.get(sc) ? `<a href="#${surfAnchors.get(sc)}">${esc(str(sc.id))}</a>` : esc(str(sc.id)));
    const bySurface = [...new Set(surfaced.map((sc) => sc.surface))].map((name) => `${surfaced.filter((sc) => sc.surface === name).map(sLink).join(', ')} in ${esc(name)}`);
    const surfLine = bySurface.length ? `<p>${rendered.length ? 'Also' : 'Scenarios'}: ${bySurface.join('; ')}</p>` : '';
    const own = !cardIds.has(r.id) && SAFE_ID.test(r.id);
    if (own) cardIds.add(r.id);
    const scBlock = (rendered.length
      ? `<details class="scn"><summary>Scenarios (${rendered.length})</summary>${rendered.map((x) => x.html).join('')}</details>`
      : surfaced.length ? '' : '<p class="note">No scenario covers this requirement.</p>') + surfLine;
    cards.push(`<article class="req"${own ? ` id="${r.id}"` : ''}><h3>${esc(`${r.id} ${r.title}`.trim())}</h3>${mdToHtml(r.body, counter, { lead: true, ids: false })}${scBlock}</article>`);
    const links = [...rendered.map((x) => (x.a ? `<a href="#${x.a}">${esc(str(x.sc.id))}</a>` : esc(str(x.sc.id)))), ...surfaced.map(sLink)].join(', ');
    glance.push([`<td class="k">${own ? `<a href="#${r.id}">${esc(r.id)}</a>` : esc(r.id)}</td>`, td(r.title), td(r.summary), `<td>${links}</td>`]);
  }

  let otherScen = '';
  if (scen?.broken) otherScen = fold('other-scenarios', 'Scenarios', brokenLine(scen.broken));
  else if (loose.filter((sc) => !onSurface(sc)).length) {
    const looseHere = loose.filter((sc) => !onSurface(sc));
    const t = looseHere.length === scenarios.length ? 'Scenarios' : 'Other scenarios';
    otherScen = fold('other-scenarios', `${t} (${looseHere.length})`, looseHere.map((sc) => { const a = anchorFor(sc, 'other'); if (a && !firstAnchor.has(sc)) firstAnchor.set(sc, a); return gherkin(sc, a, mark); }).join(''));
  }

  const prd = prdFrom(runDir);
  const gaps = gapsData(runDir);
  const design = readText(join(runDir, 'design.md'));
  const decisions = readText(join(runDir, 'decisions.md'));
  const decCount = decisions === null ? 0 : (NL(decisions).match(/^#{2,3}\s+D-\d+\b/gm) ?? []).length;

  const tasks = tasksHtml(runDir, counter);
  const decided = decidedHtml(gaps);
  const settledPart = settledHtml(gaps);
  const designPart = design === null ? '' : designHtml(design, counter);
  const decisionsPart = decisions === null ? '' : fold('decisions', decCount ? `Decisions (${decCount})` : 'Decisions', mdToHtml(decisions, counter));
  const reference = [designPart, settledPart, tasks, decisionsPart].filter(Boolean).join('\n');

  // The levels line of the "At a glance" part: three counts, and the scenarios that need a look.
  let levels = '';
  if (profile && scenarios.length) {
    const by = { e2e: [], 'unit-stated': [], 'unit-unstated': [] };
    for (const sc of scenarios) by[standingOf(sc)].push(sc);
    if (!Object.keys(profile.checkers ?? {}).some((n) => checkerLevel(profile, n) === 'e2e')) {
      levels = '<p class="muted">The profile marks no checker as end to end, so no scenario is checked end to end.</p>';
    } else {
      const unstated = by['unit-unstated'];
      const idLink = (sc) => (firstAnchor.get(sc) ? `<a href="#${firstAnchor.get(sc)}">${esc(str(sc.id))}</a>` : esc(str(sc.id)));
      const groups = new Map();
      for (const sc of unstated) {
        const name = str(sc.check?.checker);
        if (!groups.has(name)) groups.set(name, []);
        groups.get(name).push(sc);
      }
      const lines = [...groups.entries()].sort((x, y) => y[1].length - x[1].length)
        .map(([name, list]) => `<div>${esc(name || 'no checker')} (${list.length}): ${list.map(idLink).join(', ')}</div>`).join('');
      const listing = unstated.length > 12 ? fold('levels-unstated', `Show the ${unstated.length} scenarios`, lines) : lines;
      levels = `<p>Checked end to end: ${by.e2e.length}. Unit by choice: ${by['unit-stated'].length}. Not end to end, no reason given: ${unstated.length}.</p>`
        + (unstated.length ? `<div class="muted">${listing}<p>These describe behaviour but are checked by a unit-level checker. Check them end to end, or give each a reason.</p></div>` : '');
    }
  }

  const prdPart = prdSection(prd, cardIds);
  const parts = [
    needsHtml(gaps, { reqs: reqs.length, scenarios: scenarios.length, settled: gaps.settled.length }, decided),
    reqs.length ? section('glance', 'Requirements at a glance', levels + table(['Id', 'Title', 'Summary', 'Scenarios'], glance)) : '',
    prdPart,
    surfaceSection,
    reqs.length ? section('requirements', 'Requirements', cards.join('\n')) : '',
    otherScen ? `<section id="scenarios">${otherScen}</section>` : '',
    reference ? `<section id="reference"><h2>Reference</h2>${reference}</section>` : '',
  ].filter(Boolean);

  const navItems = [
    ['summary', 'Summary', hasSummary], ['problem', 'Problem', hasProblem],
    ['needs-you', 'Decisions', true], ['glance', 'At a glance', reqs.length > 0], ['prd', 'PRD', Boolean(prdPart)], ['surfaces', 'Behaviour', Boolean(surfaceSection)], ['requirements', 'Requirements', reqs.length > 0],
    ['other-scenarios', 'Scenarios', Boolean(otherScen)], ['design', 'Design', Boolean(designPart)], ['settled', 'Settled for you', Boolean(settledPart)], ['tasks', 'Tasks', Boolean(tasks)], ['decisions', 'Decisions', Boolean(decisionsPart)],
  ];
  const nav = navItems.filter(([, , on]) => on).map(([id, name]) => `<a href="#${id}">${name}</a>`).join('');

  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${esc(title)}</title>
<style>${CSS}</style></head>
<body><main>
<h1>${esc(title)}</h1>
${prdHeader(prd)}${opening}
<nav>${nav}</nav>
<section id="overview">${overview}</section>
${parts.join('\n')}
</main>
</body></html>
`;
  const path = join(runDir, 'spec.html');
  writeTextAtomic(path, html);
  return path;
}
