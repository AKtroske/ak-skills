import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, writeJsonAtomic, proseComplete } from './fsx.mjs';

// ---- Markdown sections ----

// A section starts at a level 2 or 3 heading whose text begins with `<letter>-<n>` and
// runs to the next heading of the same or higher level.
export function parseSections(markdown, letter) {
  const lines = markdown.split('\n');
  const idRe = new RegExp(`^${letter}-\\d+\\b`);
  const headings = [];
  let fenced = false;
  lines.forEach((line, i) => {
    if (/^\s*```/.test(line)) { fenced = !fenced; return; }
    if (fenced) return;
    const m = /^(#{1,6})\s+(.*?)\s*$/.exec(line);
    if (m) headings.push({ line: i, level: m[1].length, text: m[2] });
  });
  const sections = new Map();
  headings.forEach((h, idx) => {
    if (h.level < 2 || h.level > 3) return;
    const m = idRe.exec(h.text);
    if (!m) return;
    const next = headings.slice(idx + 1).find((n) => n.level <= h.level);
    const end = next ? next.line : lines.length;
    const id = m[0];
    sections.set(id, {
      id,
      title: h.text.slice(id.length).trim(),
      text: lines.slice(h.line, end).join('\n').replace(/\s+$/, ''),
    });
  });
  return sections;
}

function lineList(text, label) {
  const out = [];
  let fenced = false;
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    const m = new RegExp(`^\\s*${label}:\\s*(.*)$`, 'i').exec(line);
    if (m) out.push(...m[1].split(',').map((x) => x.trim()).filter(Boolean));
  }
  return out;
}

export function designServes(text) {
  return lineList(text, 'Serves').filter((x) => /^S-\d+$/.test(x));
}

export function designFiles(text) {
  return lineList(text, 'Files');
}

// ---- Scenarios ----

export function loadScenarios(runDir) {
  return readJson(join(runDir, 'scenarios.json')) ?? [];
}

function missingFields(s) {
  const missing = [];
  if (!s || typeof s.id !== 'string' || !s.id) missing.push('id');
  if (!Array.isArray(s?.then) || s.then.length === 0) missing.push('then');
  if (!s?.check || typeof s.check.checker !== 'string' || !s.check.checker) missing.push('check.checker');
  if (typeof s?.artifact !== 'string' || !s.artifact) missing.push('artifact');
  return missing;
}

export function validateSpec(runDir, profile) {
  const findings = [];
  const scenarios = loadScenarios(runDir);
  if (!Array.isArray(scenarios)) {
    return [{ code: 'scenario-missing-field', id: 'scenarios.json', message: 'scenarios.json must contain a JSON array of scenarios' }];
  }
  const seen = new Map();
  for (const s of scenarios) {
    const id = s?.id ?? null;
    const missing = missingFields(s);
    if (missing.length) {
      findings.push({ code: 'scenario-missing-field', id, message: `${id ?? '(no id)'} is missing: ${missing.join(', ')}` });
    } else if (!Object.hasOwn(profile.checkers || {}, s.check.checker)) {
      findings.push({ code: 'unknown-checker', id, message: `${id} names checker "${s.check.checker}", which the profile does not define` });
    }
    if (id) seen.set(id, (seen.get(id) || 0) + 1);
  }
  for (const [id, n] of seen) {
    if (n > 1) findings.push({ code: 'duplicate-id', id, message: `${id} appears ${n} times` });
  }
  const designPath = join(runDir, 'design.md');
  if (existsSync(designPath)) {
    if (!proseComplete(designPath)) {
      findings.push({ code: 'design-unfinished', id: null, message: 'design.md has no final "status:" line' });
    }
    const served = new Set();
    for (const sec of parseSections(readFileSync(designPath, 'utf8'), 'A').values()) {
      for (const id of designServes(sec.text)) served.add(id);
    }
    for (const s of scenarios) {
      if (s?.id && !served.has(s.id)) {
        findings.push({ code: 'scenario-not-in-design', id: s.id, message: `no design section serves ${s.id}` });
      }
    }
  } else if (profile.plan?.design) {
    findings.push({ code: 'design-missing', id: null, message: 'the profile requires a design and design.md does not exist' });
  }
  return findings;
}

// ---- Gaps ----

export const GAP_CLOSERS = ['spec-changed', 'default', 'out-of-scope'];

export function loadGaps(runDir) {
  return readJson(join(runDir, 'gaps.json')) ?? [];
}

// Returns the new ids. Ids are G-1, G-2, ... in order of addition and are never reused.
export function addGaps(runDir, perspective, gaps) {
  const all = loadGaps(runDir);
  let n = all.reduce((m, g) => Math.max(m, Number(/^G-(\d+)$/.exec(g.id)?.[1] ?? 0)), 0);
  const ids = [];
  for (const g of gaps) {
    const blocks = g.blocks !== false;
    const id = `G-${++n}`;
    all.push({
      id, perspective, about: g.about ?? null, missing: g.missing ?? '', default: g.default ?? '', blocks,
      state: blocks ? 'open' : 'closed',
      closed_by: blocks ? null : 'default',
      reason: null,
    });
    ids.push(id);
  }
  writeJsonAtomic(join(runDir, 'gaps.json'), all);
  return ids;
}

export function closeGap(runDir, id, by, reason) {
  if (!GAP_CLOSERS.includes(by)) throw new Error(`--by must be one of ${GAP_CLOSERS.join(', ')}`);
  if (typeof reason !== 'string' || !reason.trim()) throw new Error('--reason is required');
  const all = loadGaps(runDir);
  const gap = all.find((g) => g.id === id);
  if (!gap) throw new Error(`no gap ${id}`);
  if (gap.state === 'closed') throw new Error(`${id} is already closed (by ${gap.closed_by})`);
  gap.state = 'closed';
  gap.closed_by = by;
  gap.reason = reason;
  writeJsonAtomic(join(runDir, 'gaps.json'), all);
}

export function openBlocking(runDir) {
  return loadGaps(runDir).filter((g) => g.state === 'open' && g.blocks);
}
