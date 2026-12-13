import { readFileSync, writeFileSync, renameSync, appendFileSync, mkdirSync, existsSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';

// One single-quoted shell word, whatever the text holds.
export const shellQuote = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;

export function readJson(path) {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function writeTextAtomic(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

export function writeJsonAtomic(path, value) {
  writeTextAtomic(path, JSON.stringify(value, null, 2) + '\n');
}

export function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

// A prose file is complete only if its last non-empty line starts with `status:`.
export function proseComplete(path) {
  if (!existsSync(path)) return false;
  const lines = readFileSync(path, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.length > 0 && lines[lines.length - 1].startsWith('status:');
}

// Every record of a JSON-lines file. A last line that does not parse is a write that was cut
// short: it is removed from the file (atomic rewrite) and left out of the result, so no later
// reader meets it. A bad line anywhere else is damage, not a cut-short write, and is an error.
export function readJsonLines(path) {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, 'utf8');
  const lines = text.split('\n');
  const last = lines.findLastIndex((l) => l.trim());
  const out = [];
  for (let i = 0; i <= last; i++) {
    if (!lines[i].trim()) continue;
    try { out.push(JSON.parse(lines[i])); } catch (e) {
      if (i !== last) throw new Error(`${path} line ${i + 1} is not valid JSON: ${e.message}`);
      writeTextAtomic(path, lines.slice(0, last).map((l) => `${l}\n`).join(''));
    }
  }
  return out;
}

export function appendLine(path, line) {
  mkdirSync(dirname(path), { recursive: true });
  // A last line that is complete JSON but lacks its newline is kept and gets the newline. One
  // that does not parse is a write cut short: it is dropped, with an atomic rewrite, so the new
  // line does not become a bad line in the middle of the file.
  if (existsSync(path) && statSync(path).size > 0) {
    const text = readFileSync(path, 'utf8');
    if (!text.endsWith('\n')) {
      const cut = text.lastIndexOf('\n') + 1;
      let whole = true;
      try { JSON.parse(text.slice(cut)); } catch { whole = false; }
      if (whole) appendFileSync(path, '\n');
      else writeTextAtomic(path, text.slice(0, cut));
    }
  }
  appendFileSync(path, line.endsWith('\n') ? line : line + '\n');
}

// Candidate tokens in Markdown: each code span whole (it may hold spaces), and each
// whitespace-separated word outside code spans, also without surrounding punctuation.
export function markdownTokens(text) {
  const out = [];
  const rest = text.replace(/`([^`\n]+)`/g, (_, span) => { out.push(span); return ' '; });
  for (const w of rest.split(/\s+/).filter(Boolean)) out.push(w, w.replace(/^[(["']+|[)\]"',;.]+$/g, ''));
  return out;
}
