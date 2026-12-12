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

// ---- Reading a source for `factory init --from` ----

export const DOC_EXTENSIONS = ['.md', '.markdown', '.txt'];
export const MAX_DOCS = 20;
const MAX_TITLE = 100;

// A title for a document with no "# " heading: its first non-empty line, without markdown
// marks, cut at a word boundary.
export function firstLineTitle(text) {
  const line = String(text).split(/\r?\n/).find((l) => l.trim()) ?? '';
  let t = line.trim();
  for (let prev = null; prev !== t;) { prev = t; t = t.replace(/^(?:[#>*-]+|\d+\.)\s*/, ''); }
  t = t.replace(/^[*_`]+|[*_`]+$/g, '').trim();
  if (t.length <= MAX_TITLE) return t;
  const cut = t.slice(0, MAX_TITLE + 1);
  const at = cut.lastIndexOf(' ');
  return (at > 0 ? cut.slice(0, at) : cut.slice(0, MAX_TITLE)).trim();
}

// The title of a document: its "# " heading, else its first line.
export function sourceTitle(text, parsed = parsePrd(text)) {
  return parsed.title || firstLineTitle(text) || null;
}

// Text means no NUL byte. Returns the text, or null for a file that is not text.
function readText(path) {
  const buf = readFileSync(path);
  return buf.includes(0) ? null : buf.toString('utf8');
}

// Text documents sit directly in the folder. Regular files only, each within the size limit.
function folderDocs(dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    const st = lstatSync(p);
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_PRD_BYTES) continue;
    if (!DOC_EXTENSIONS.includes(extname(name).toLowerCase())) continue;
    const text = readText(p);
    if (text === null || !text.trim()) continue;
    out.push({ name, path: p, size: st.size, text });
    if (out.length >= MAX_DOCS) break;
  }
  return out;
}

// Reads the document or folder the owner pointed at. Any text is accepted: the spec agent
// judges whether it is enough. Throws one-line errors for the few refusals.
export function readSource(from) {
  if (typeof from !== 'string' || !from.trim()) throw new Error('--from needs the path of a document or of a folder');
  const path = resolve(from);
  if (!existsSync(path)) throw new Error(`--from ${from}: no such file or folder`);
  if (statSync(path).isDirectory()) {
    const docs = folderDocs(path);
    if (!docs.length) throw new Error(`--from ${from}: the folder has no .md or .txt file`);
    const main = docs.find((d) => d.name.toLowerCase() === 'prd.md') ?? (docs.length === 1 ? docs[0] : null);
    return { path, dir: path, main, docs: docs.filter((d) => d !== main), parsed: main ? parsePrd(main.text) : null };
  }
  if (!statSync(path).isFile()) throw new Error(`--from ${from}: not a file`);
  if (statSync(path).size > MAX_PRD_BYTES) throw new Error(`--from ${from}: the file is larger than 1 MB`);
  const text = readText(path);
  if (text === null) throw new Error(`--from ${from}: not a text file; save its text to a file and pass that`);
  if (!text.trim()) throw new Error(`--from ${from}: the file is empty`);
  return { path, dir: null, main: { name: path, text }, docs: [], parsed: parsePrd(text) };
}

// Mock files that sit directly in the folder or in its mocks/ folder. Only regular files with a
// known extension; nothing nested, no links. Names are base names, so none can leave source-files/.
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

// Copies the main document into the run folder as source.md, and the other documents and the
// mocks into source-files/. Returns the facts the run records and the owner is shown.
export function copySource(runDir, src) {
  let sha256 = null;
  if (src.main) {
    const dest = join(runDir, 'source.md');
    writeTextAtomic(dest, src.main.text);
    sha256 = sha256File(dest);
  }
  const files = [];
  const documents = [];
  if (src.dir) {
    let total = 0;
    const all = [...src.docs.map((d) => ({ ...d, doc: true })), ...mockFiles(src.dir)];
    for (const f of all) {
      if (files.length >= MAX_MOCK_FILES || total + f.size > MAX_MOCK_BYTES) continue;
      writeTextAtomic(join(runDir, 'source-files', f.name), f.doc ? f.text : readFileSync(f.path));
      total += f.size;
      files.push(f.name);
      if (f.doc) documents.push(f.name);
    }
  }
  return { path: src.path, sha256, files: files.length, documents };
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
