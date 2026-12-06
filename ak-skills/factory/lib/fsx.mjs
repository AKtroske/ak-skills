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
