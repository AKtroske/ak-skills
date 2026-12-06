import { readFileSync, writeFileSync, renameSync, appendFileSync, mkdirSync, existsSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';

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
  // A file whose last write was cut short ends mid-line. That partial line is dropped, so the
  // new line does not become a bad line in the middle of the file.
  if (existsSync(path) && statSync(path).size > 0) {
    const text = readFileSync(path, 'utf8');
    if (!text.endsWith('\n')) writeFileSync(path, text.slice(0, text.lastIndexOf('\n') + 1));
  }
  appendFileSync(path, line.endsWith('\n') ? line : line + '\n');
}
