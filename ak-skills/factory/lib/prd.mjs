import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve, extname } from 'node:path';
import { writeTextAtomic, sha256File } from './fsx.mjs';

// A PRD is a markdown file written by the `prd` skill. Factory reads a few fixed headings from
// it and never anything else, so odd content is skipped, not refused.

export const MAX_PRD_BYTES = 1024 * 1024;
export const MOCK_EXTENSIONS = ['.html', '.png', '.jpg', '.jpeg', '.svg', '.webp'];
export const MAX_MOCK_FILES = 40;
export const MAX_MOCK_BYTES = 20 * 1024 * 1024;

const STATES = ['Draft', 'Needs review', 'Ready to build'];

// Headings outside fenced code, with the line they sit on.
function headingsOf(lines) {
  const out = [];
  let fence = null;
  lines.forEach((line, i) => {
    if (fence) {
      const c = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
      if (c && c[1][0] === fence[0] && c[1].length >= fence.length) fence = null;
      return;
    }
    const f = /^\s*(`{3,}|~{3,})/.exec(line);
    if (f) { fence = f[1]; return; }
    const m = /^(#{1,6})[ \t]+(.*?)[ \t#]*$/.exec(line);
    if (m) out.push({ line: i, level: m[1].length, text: m[2].trim() });
  });
  return out;
}

// The lines of a level 2 section, by heading name, up to the next heading of level 2 or higher.
function sectionLines(lines, heads, nameRe) {
  const at = heads.findIndex((h) => h.level === 2 && nameRe.test(h.text));
  if (at < 0) return null;
  const next = heads.slice(at + 1).find((h) => h.level <= 2);
  return { from: heads[at].line + 1, to: next ? next.line : lines.length, at };
}

const idTitle = (text, letter) => {
  const m = new RegExp(`^(${letter}-\\d+)\\b[\\s:.\\u2014\\u2013-]*(.*)$`, 'i').exec(text);
  return m ? { id: m[1].toUpperCase(), title: m[2].trim() } : null;
};

function tableCells(line) {
  let t = line.trim();
  if (!t.startsWith('|')) return null;
  t = t.slice(1);
  if (t.endsWith('|') && !t.endsWith('\\|')) t = t.slice(0, -1);
  return t.split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, '|').trim());
}

const stripBold = (s) => s.replace(/\*\*/g, '').trim();

function questionsOf(lines, from, to) {
  const rows = [];
  let fence = false;
  for (let i = from; i < to; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) { fence = !fence; continue; }
    if (fence) continue;
    const cells = tableCells(lines[i]);
    if (!cells) continue;
    if (cells.every((c) => /^:?-{1,}:?$/.test(c))) { rows.pop(); continue; } // the header row sits just above
    rows.push(cells);
  }
  const out = [];
  for (const c of rows) {
    const id = /^Q-\d+$/i.exec(stripBold(c[0] ?? ''));
    const question = stripBold(c[1] ?? '');
    if (!id || !question || /^\.+$/.test(question)) continue;
    out.push({
      id: id[0].toUpperCase(),
      question,
      blocks: /^yes/i.test(stripBold(c[2] ?? '')),
      answer: (c[3] ?? '').trim(),
    });
  }
  return out;
}

// Reads the fields Factory uses from a PRD. Never throws.
export function parsePrd(input) {
  const text = String(input ?? '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  const heads = headingsOf(lines);

  const h1 = heads.find((h) => h.level === 1);
  const title = h1 && h1.text ? h1.text : null;

  let state = null;
  let stateReason = '';
  let fence = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) { fence = !fence; continue; }
    if (fence) continue;
    const m = /^\s*\**State:\**\s*(.*)$/i.exec(line);
    if (!m) continue;
    const rest = m[1].replace(/\*+\s*$/, '').trim();
    const s = /^(Draft|Needs review|Ready to build)\b[\s.:,;—–-]*(.*)$/i.exec(rest);
    if (s) {
      state = STATES.find((x) => x.toLowerCase() === s[1].toLowerCase());
      stateReason = s[2].trim();
      break;
    }
  }

  const body = (re) => {
    const s = sectionLines(lines, heads, re);
    return s ? lines.slice(s.from, s.to).join('\n').trim() : '';
  };

  const useCases = [];
  const behaviours = [];
  for (const h of heads) {
    if (h.level < 3) continue;
    const u = idTitle(h.text, 'U');
    if (u && !useCases.some((x) => x.id === u.id)) useCases.push(u);
  }
  const beh = sectionLines(lines, heads, /^behaviou?rs?$/i);
  if (beh) {
    const end = beh.to;
    for (const h of heads) {
      if (h.level < 3 || h.line < beh.from || h.line >= end) continue;
      const r = idTitle(h.text, 'R');
      if (r && !behaviours.some((x) => x.id === r.id)) behaviours.push(r);
    }
  }

  const evaluation = body(/^evaluation$/i);
  const pm = /Priority:\s*\**\s*(High|Medium|Low)\b(?:\s*,\s*(now|next|later)\b)?/i.exec(evaluation);
  const priority = pm ? `${pm[1][0].toUpperCase()}${pm[1].slice(1).toLowerCase()}${pm[2] ? `, ${pm[2].toLowerCase()}` : ''}` : null;

  const oq = sectionLines(lines, heads, /^open questions?$/i);
  const questions = oq ? questionsOf(lines, oq.from, oq.to) : [];

  return {
    title, state, state_reason: stateReason, summary: body(/^summary$/i), problem: body(/^problem$/i),
    priority, behaviours, use_cases: useCases, questions, has_behaviours_section: Boolean(beh),
  };
}

// ---- Reading a PRD source for `factory init --from` ----

// Reads and checks the PRD the owner pointed at. Throws one-line errors for each refusal.
export function readPrdSource(from) {
  if (typeof from !== 'string' || !from.trim()) throw new Error('--from needs the path of a PRD file or of a folder with prd.md');
  const source = resolve(from);
  if (!existsSync(source)) throw new Error(`--from ${from}: no such file or folder`);
  let dir = null;
  let file = source;
  if (statSync(source).isDirectory()) {
    dir = source;
    file = join(source, 'prd.md');
    if (!existsSync(file)) throw new Error(`--from ${from}: the folder has no prd.md`);
  }
  if (!statSync(file).isFile()) throw new Error(`--from ${from}: not a file`);
  if (statSync(file).size > MAX_PRD_BYTES) throw new Error(`--from ${from}: the file is larger than 1 MB`);
  const text = readFileSync(file, 'utf8');
  const parsed = parsePrd(text);
  if (!parsed.behaviours.length) {
    throw new Error(`--from ${from}: this does not look like a PRD: it has no "## Behaviours" section with a "### R-1" heading`);
  }
  return { source, dir, file, text, parsed };
}

// Mock files that sit directly in the folder or in its mocks/ folder. Only regular files with a
// known extension; nothing nested, no links. Names are base names, so none can leave prd-mocks/.
function mockFiles(dir) {
  const seen = new Set();
  const out = [];
  for (const base of [dir, join(dir, 'mocks')]) {
    if (!existsSync(base) || !lstatSync(base).isDirectory()) continue;
    for (const name of readdirSync(base).sort()) {
      const p = join(base, name);
      const st = lstatSync(p);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      if (name.toLowerCase() === 'prd.html') continue; // the PRD's own page, not a mock
      if (!MOCK_EXTENSIONS.includes(extname(name).toLowerCase()) || seen.has(name)) continue;
      seen.add(name);
      out.push({ name, path: p, size: st.size });
    }
  }
  return out;
}

// Copies the PRD into the run folder as prd.md, plus its mocks into prd-mocks/. Returns the
// facts the run records and the owner is shown.
export function copyPrd(runDir, src) {
  const dest = join(runDir, 'prd.md');
  writeTextAtomic(dest, src.text);
  let mocks = 0;
  if (src.dir) {
    let total = 0;
    for (const m of mockFiles(src.dir)) {
      if (mocks >= MAX_MOCK_FILES || total + m.size > MAX_MOCK_BYTES) continue;
      writeTextAtomic(join(runDir, 'prd-mocks', m.name), readFileSync(m.path));
      total += m.size;
      mocks++;
    }
  }
  return { source: src.source, sha256: sha256File(dest), mocks };
}

// ---- The trace from PRD behaviours to spec requirements ----

// What is wrong with one entry of prd-trace.json, as a sentence; null when it is well formed.
export function traceEntryProblem(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'the entry must be an object with "requirements" or "left_out"';
  const has = (k) => Object.hasOwn(v, k) && v[k] !== undefined;
  if (has('requirements') === has('left_out')) return 'the entry needs exactly one of "requirements" and "left_out"';
  if (has('requirements')) {
    const r = v.requirements;
    if (!Array.isArray(r) || r.length === 0 || r.some((x) => typeof x !== 'string' || !x.trim())) {
      return '"requirements" must be a non-empty list of requirement ids';
    }
    return null;
  }
  if (typeof v.left_out !== 'string' || !v.left_out.trim()) return '"left_out" must be a non-empty reason';
  return null;
}
