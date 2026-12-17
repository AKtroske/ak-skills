import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

// Output folders can hold narration in a cloned voice: make git ignore everything in them.
export function ensureIgnored(dir) {
  mkdirSync(dir, { recursive: true });
  const f = join(dir, '.gitignore');
  if (!existsSync(f)) writeFileSync(f, '*\n');
}
