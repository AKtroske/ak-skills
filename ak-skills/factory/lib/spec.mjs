import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveCommand } from './check.mjs';
import { readJson, writeJsonAtomic, proseComplete } from './fsx.mjs';
import { specFormat } from './runs.mjs';
import { checkerLevel } from './profile.mjs';
import { sketchProblems, SKETCH_KINDS } from './sketch.mjs';
import { parsePrd, traceEntryProblem } from './prd.mjs';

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

// A scenario may say it is a unit-level rule: `level: "unit"` and `why`, one sentence on why an
// end-to-end check is not needed. Shape only; a checker that is not end to end is never a finding.
function levelProblem(s) {
  if (!s || typeof s !== 'object') return null;
  const has = (k) => s[k] !== undefined;
  if (has('level') && s.level !== 'unit') return `"level" must be exactly "unit" when present; got ${JSON.stringify(s.level)}`;
  if (has('level') && (typeof s.why !== 'string' || !s.why.trim())) return '"level": "unit" needs a non-empty "why", one sentence on why an end-to-end check is not needed';
  if (!has('level') && has('why')) return '"why" is only meaningful with "level": "unit"; add the level or remove "why"';
  return null;
}

// Where a scenario stands on being checked the way a user or caller would:
// `e2e` (its checker is end to end), `unit-stated` (a unit-level rule with a reason) or
// `unit-unstated` (everything else). Advice for the page and for status, never a finding.
export function scenarioStanding(scenario, profile) {
  if (checkerLevel(profile, scenario?.check?.checker) === 'e2e') return 'e2e';
  const why = scenario?.why;
  return scenario?.level === 'unit' && typeof why === 'string' && why.trim() ? 'unit-stated' : 'unit-unstated';
}

// ---- Format 2: the shape of a requirement ----

// The fence names the page turns into diagrams. One list: the checks and the page read it.
export const DIAGRAM_FENCES = ['flow', 'sequence'];

// A paragraph inside a requirement may not be longer than this many words.
export const MAX_PARAGRAPH_WORDS = 60;

// The spec opens with a short summary, then the problem. Words shared by the checks, the page and the tests.
export const MAX_SUMMARY_WORDS = 100;
export const SUMMARY_HEADING = 'Summary';
export const PROBLEM_HEADING = 'Problem';

export const CRITERIA_HEADING = 'Acceptance criteria';

const ABBREVIATIONS = /\b(e\.g|i\.e|etc|vs|cf|approx|viz)\./gi;

// Counts the sentences in a run of prose. Code spans and parenthesised text are ignored, and so
// are abbreviations (e.g., i.e., etc.), decimals and file extensions: a full stop ends a
// sentence only when whitespace follows it and the next word starts with a capital letter, a
// digit, a quote or an opening bracket.
export function countSentences(text) {
  let t = String(text);
  t = t.replace(/`[^`]*`/g, 'Code');
  t = t.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  for (let prev = null; prev !== t;) { prev = t; t = t.replace(/\([^()]*\)/g, ''); }
  t = t.replace(ABBREVIATIONS, (m) => m.replaceAll('.', '\u0000'));
  t = t.replace(/[*_]+/g, '').replace(/\s+/g, ' ').trim();
  if (!/[A-Za-z0-9]/.test(t)) return 0;
  const ends = t.match(/[.!?]+["'”’)\]]*\s+(?=["'“‘(\[]?[A-Z0-9])/g) ?? [];
  return ends.length + 1;
}

function bodyLines(sectionText) {
  return sectionText.split('\n').slice(1);
}

const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/;

// Walks a requirement's lines outside fenced blocks and returns what the rules look at.
function requirementParts(sectionText) {
  const lines = bodyLines(sectionText);
  let fenced = false;
  const outside = [];
  for (const line of lines) {
    if (/^\s*```/.test(line)) { fenced = !fenced; outside.push(null); continue; }
    outside.push(fenced ? null : line);
  }
  const firstIdx = outside.findIndex((l) => l !== null && l.trim() !== '');
  const summary = firstIdx >= 0 ? outside[firstIdx].trim() : null;
  let criteriaAt = -1;
  outside.forEach((l, i) => {
    if (criteriaAt < 0 && l !== null && new RegExp(`^####\\s+${CRITERIA_HEADING}\\s*$`, 'i').test(l.trim())) criteriaAt = i;
  });
  const bullets = [];
  if (criteriaAt >= 0) {
    for (let i = criteriaAt + 1; i < outside.length; i++) {
      const l = outside[i];
      if (l === null) { if (bullets.length) bullets[bullets.length - 1] += ' '; continue; }
      if (/^#{1,6}\s/.test(l)) break;
      if (LIST_ITEM.test(l)) bullets.push(l.replace(LIST_ITEM, ''));
      else if (l.trim() && bullets.length && /^\s/.test(l)) bullets[bullets.length - 1] += ` ${l.trim()}`;
    }
  }
  const paragraphs = [];
  let cur = [];
  let inList = false;
  const flush = () => { if (cur.length) paragraphs.push(cur.join(' ')); cur = []; };
  for (const l of outside) {
    if (l === null || l.trim() === '') { flush(); inList = false; continue; }
    if (/^#{1,6}\s/.test(l) || /^\s*\|/.test(l)) { flush(); inList = false; continue; }
    if (LIST_ITEM.test(l)) { flush(); inList = true; continue; }
    if (inList) continue;
    cur.push(l.trim());
  }
  flush();
  return { summary, bullets: bullets.map((b) => b.trim()).filter(Boolean), hasCriteriaHeading: criteriaAt >= 0, paragraphs };
}

function summarySentence(line) {
  const m = /^\*(?!\*)(.+?)\*$/.exec(line) ?? /^_(?!_)(.+?)_$/.exec(line);
  return m ? m[1] : null;
}

// The spec text above the first requirement heading.
function overviewOf(markdown) {
  const lines = markdown.split('\n');
  let fenced = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*```/.test(lines[i])) { fenced = !fenced; continue; }
    if (!fenced && /^#{2,3}\s+R-\d+\b/.test(lines[i])) return lines.slice(0, i).join('\n');
  }
  return markdown;
}

// The level-2 headings of the overview (outside code fences), in order, each with the prose lines
// (outside fences) that sit under it up to the next heading of any level.
export function overviewSections(markdown) {
  const lines = overviewOf(markdown).split('\n');
  const sections = [];
  let fenced = false;
  let cur = null;
  for (const line of lines) {
    if (/^\s*```/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    const m = /^(#{1,6})\s+(.*?)\s*$/.exec(line);
    if (m) {
      cur = m[1].length === 2 ? { heading: m[2], lines: [] } : null;
      if (cur) sections.push(cur);
      continue;
    }
    if (cur) cur.lines.push(line);
  }
  return sections.map((s) => ({ heading: s.heading, text: s.lines.join('\n').trim() }));
}

const sameWord = (a, b) => a.trim().toLowerCase() === b.toLowerCase();

export function hasDiagram(markdown) {
  let fenced = false;
  for (const line of markdown.split('\n')) {
    const m = /^\s*```\s*([A-Za-z0-9_-]*)/.exec(line);
    if (!m) continue;
    if (!fenced && DIAGRAM_FENCES.includes(m[1].toLowerCase())) return true;
    fenced = !fenced;
  }
  return false;
}

function specFindings(runDir, scenarios) {
  const findings = [];
  const specPath = join(runDir, 'spec.md');
  const markdown = existsSync(specPath) ? readFileSync(specPath, 'utf8') : '';
  const reqs = parseSections(markdown, 'R');
  if (reqs.size === 0) {
    findings.push({ code: 'spec-no-requirements', id: null, message: 'spec.md has no "## R-n" requirement section' });
  }
  if (!hasDiagram(overviewOf(markdown))) {
    findings.push({ code: 'overview-no-diagram', id: null, message: `spec.md has no diagram before its first requirement; add a fenced block named ${DIAGRAM_FENCES.join(' or ')}` });
  }
  const top = overviewSections(markdown);
  const summaryAt = top.findIndex((s) => sameWord(s.heading, SUMMARY_HEADING));
  if (top.length === 0 || summaryAt !== 0 || top[0].text === '') {
    findings.push({ code: 'overview-no-summary', id: null, message: `spec.md must open with a "## ${SUMMARY_HEADING}" section (the first level-2 heading) holding two to four sentences: what is being built, for whom, and what changes for them` });
  }
  if (summaryAt >= 0 && top[summaryAt].text !== '') {
    const words = top[summaryAt].text.split(/\s+/).filter(Boolean).length;
    if (words > MAX_SUMMARY_WORDS) {
      findings.push({ code: 'summary-too-long', id: null, message: `The ${SUMMARY_HEADING} section has ${words} words (limit ${MAX_SUMMARY_WORDS}); cut it to two to four sentences` });
    }
  }
  const problemAt = top.findIndex((s, i) => i > summaryAt && sameWord(s.heading, PROBLEM_HEADING));
  if (problemAt < 0 || top[problemAt].text === '') {
    findings.push({ code: 'overview-no-problem', id: null, message: `spec.md needs a "## ${PROBLEM_HEADING}" section after the summary and before the first requirement: what is wrong or missing today, who has it, and why it matters now` });
  }
  for (const r of reqs.values()) {
    const parts = requirementParts(r.text);
    const sentence = parts.summary === null ? null : summarySentence(parts.summary);
    if (sentence === null || countSentences(sentence) !== 1) {
      findings.push({ code: 'requirement-no-summary', id: r.id, message: `${r.id} must open with one sentence in italics (*like this.*) right after its heading` });
    }
    if (!parts.hasCriteriaHeading || parts.bullets.length === 0) {
      findings.push({ code: 'requirement-no-criteria', id: r.id, message: `${r.id} needs a "#### ${CRITERIA_HEADING}" heading followed by at least one bullet` });
    }
    parts.bullets.forEach((b, i) => {
      if (countSentences(b) > 1) {
        findings.push({ code: 'criterion-not-one-sentence', id: r.id, message: `${r.id} acceptance criterion ${i + 1} holds more than one sentence: ${b.length > 70 ? `${b.slice(0, 67)}...` : b}` });
      }
    });
    for (const p of parts.paragraphs) {
      const words = p.split(/\s+/).filter(Boolean).length;
      if (words > MAX_PARAGRAPH_WORDS) {
        findings.push({ code: 'requirement-long-paragraph', id: r.id, message: `${r.id} has a paragraph of ${words} words (limit ${MAX_PARAGRAPH_WORDS}): ${p.slice(0, 50)}...` });
      }
    }
  }
  const covered = new Set();
  for (const s of scenarios) {
    if (!s || typeof s !== 'object') continue;
    const id = typeof s.id === 'string' && s.id ? s.id : null;
    if (!Array.isArray(s.covers) || s.covers.length === 0) {
      findings.push({ code: 'scenario-covers-missing', id, message: `${id ?? '(no id)'} needs "covers": a non-empty array of the requirement ids it proves` });
      continue;
    }
    for (const c of s.covers) {
      if (typeof c === 'string' && reqs.has(c)) covered.add(c);
      else findings.push({ code: 'scenario-covers-unknown', id, message: `${id ?? '(no id)'} covers ${JSON.stringify(c)}, which is not a requirement in spec.md` });
    }
  }
  for (const r of reqs.values()) {
    if (!covered.has(r.id)) findings.push({ code: 'requirement-no-scenario', id: r.id, message: `no scenario covers ${r.id}` });
  }
  return findings;
}

// ---- Format 2: surfaces ----

// A surface is one thing a person or a caller touches. Its states and actions are written down
// in surfaces.json so the page can show every state x action cell.
export const SURFACE_KINDS = ['ui', 'api', 'job', 'other'];

// Null when the file is absent. Throws when it is not valid JSON; validateSpec reports that.
export function loadSurfaces(runDir) {
  return readJson(join(runDir, 'surfaces.json'));
}

const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';

// What is wrong with one surface entry, as sentences. Empty when the entry is well formed.
function surfaceShapeProblems(sf) {
  if (!sf || typeof sf !== 'object' || Array.isArray(sf)) return ['the entry must be an object'];
  const out = [];
  if (!nonEmpty(sf.name)) out.push('"name" must be a non-empty string');
  if (!SURFACE_KINDS.includes(sf.kind)) out.push(`"kind" must be one of ${SURFACE_KINDS.join(', ')}`);
  const states = new Set();
  if (!Array.isArray(sf.states) || sf.states.length === 0) out.push('"states" must be a non-empty array');
  else {
    sf.states.forEach((st, i) => {
      if (!st || typeof st !== 'object' || !nonEmpty(st.name)) { out.push(`state ${i + 1} needs a non-empty "name"`); return; }
      if (states.has(st.name)) out.push(`state "${st.name}" is declared twice`);
      states.add(st.name);
      if (!nonEmpty(st.when)) out.push(`state "${st.name}" needs a non-empty "when" (one sentence on what puts the surface in this state)`);
      if (st.shows !== undefined && !nonEmpty(st.shows)) out.push(`state "${st.name}" has an empty "shows"; leave it out or fill it`);
    });
  }
  const actions = new Set();
  if (!Array.isArray(sf.actions) || sf.actions.length === 0) out.push('"actions" must be a non-empty array of strings');
  else {
    for (const a of sf.actions) {
      if (!nonEmpty(a)) { out.push('every action must be a non-empty string'); continue; }
      if (actions.has(a)) out.push(`action "${a}" is listed twice`);
      actions.add(a);
    }
  }
  if (sf.not_possible !== undefined) {
    if (!Array.isArray(sf.not_possible)) out.push('"not_possible" must be an array');
    else {
      sf.not_possible.forEach((np, i) => {
        if (!np || typeof np !== 'object') { out.push(`not_possible ${i + 1} must be an object with state, action and why`); return; }
        if (!states.has(np.state)) out.push(`not_possible ${i + 1} names state ${JSON.stringify(np.state)}, which is not declared`);
        if (!actions.has(np.action)) out.push(`not_possible ${i + 1} names action ${JSON.stringify(np.action)}, which is not declared`);
        if (!nonEmpty(np.why)) out.push(`not_possible ${i + 1} needs a non-empty "why"`);
      });
    }
  }
  return out;
}

// A mock named by a state is a plain base name of a file in the run's source-files folder.
export const isPlainName = (v) => typeof v === 'string' && v !== '' && !/[\\/]/.test(v) && !v.startsWith('.');

export function mockExists(runDir, name) {
  try { return isPlainName(name) && statSync(join(runDir, 'source-files', name)).isFile(); } catch { return false; }
}

// Sketch and mock findings of one well-formed surface.
function sketchFindings(runDir, name, sf, format) {
  const out = [];
  const lacking = [];
  for (const st of sf.states) {
    if (st.sketch !== undefined) {
      const problems = sketchProblems(st.sketch);
      if (problems.length) out.push({ code: 'surface-sketch-invalid', id: name, message: `state "${st.name}" of "${name}" has a sketch that is not well formed: ${problems.join('; ')}. The kinds are ${SKETCH_KINDS.join(', ')}` });
    } else if (format >= 3 && sf.kind === 'ui') lacking.push(st.name);
    if (st.mock !== undefined && !mockExists(runDir, st.mock)) {
      out.push({ code: 'surface-mock-unknown', id: name, message: `state "${st.name}" of "${name}" names mock ${JSON.stringify(st.mock)}, which is not a file in source-files/; use a plain file name with no folder` });
    }
  }
  if (lacking.length) out.push({ code: 'surface-sketch-missing', id: name, message: `"${name}" is a ui surface, so each state needs a "sketch" (about four to eight lines); missing for: ${lacking.map((n) => `"${n}"`).join(', ')}` });
  return out;
}

function surfaceFindings(runDir, scenarios, format = 2) {
  const findings = [];
  let raw;
  try { raw = loadSurfaces(runDir); } catch (e) {
    return [{ code: 'surfaces-invalid', id: 'surfaces.json', message: `surfaces.json is not valid JSON: ${e.message}` }];
  }
  if (raw !== null && !Array.isArray(raw)) {
    return [{ code: 'surfaces-invalid', id: 'surfaces.json', message: 'surfaces.json must contain a JSON array of surfaces' }];
  }
  const declared = new Map(); // name -> surface, only the well-formed ones
  const names = new Set();
  for (const sf of raw ?? []) {
    const problems = surfaceShapeProblems(sf);
    const name = sf && typeof sf === 'object' && nonEmpty(sf.name) ? sf.name : null;
    if (name && names.has(name)) {
      findings.push({ code: 'surface-duplicate', id: name, message: `two surfaces are named "${name}"; give each a unique name` });
      continue;
    }
    if (name) names.add(name);
    if (problems.length) {
      findings.push({ code: 'surfaces-invalid', id: name ?? 'surfaces.json', message: `${name ? `surface "${name}"` : 'a surface'}: ${problems.join('; ')}` });
      continue;
    }
    declared.set(name, sf);
    findings.push(...sketchFindings(runDir, name, sf, format));
  }
  const used = new Map([...declared.keys()].map((n) => [n, { states: new Set(), actions: new Set(), kinds: [] }]));
  for (const s of scenarios) {
    if (!s || typeof s !== 'object') continue;
    const id = typeof s.id === 'string' && s.id ? s.id : null;
    const label = id ?? '(no id)';
    const has = (k) => s[k] !== undefined && s[k] !== null;
    if (!has('surface')) {
      if (has('state') || has('action') || has('next')) {
        findings.push({ code: 'scenario-surface-incomplete', id, message: `${label} has "state", "action" or "next" but no "surface"; name the surface or remove them` });
      }
      continue;
    }
    if (!names.has(s.surface)) {
      findings.push({ code: 'scenario-surface-unknown', id, message: `${label} names surface ${JSON.stringify(s.surface)}, which surfaces.json does not declare${raw === null ? ' (there is no surfaces.json)' : ''}` });
      continue;
    }
    if (!has('state') || !has('action')) {
      findings.push({ code: 'scenario-surface-incomplete', id, message: `${label} has a "surface" but lacks ${[!has('state') && '"state"', !has('action') && '"action"'].filter(Boolean).join(' and ')}` });
      continue;
    }
    const sf = declared.get(s.surface);
    if (!sf) continue;
    const u = used.get(s.surface);
    u.kinds.push(s.kind);
    const stateNames = sf.states.map((x) => x.name);
    for (const [field, value] of [['state', s.state], ...(has('next') ? [['next', s.next]] : [])]) {
      if (!stateNames.includes(value)) {
        findings.push({ code: 'scenario-state-unknown', id, message: `${label} ${field} ${JSON.stringify(value)} is not a state of "${s.surface}" (declared: ${stateNames.join(', ')})` });
      }
    }
    if (!sf.actions.includes(s.action)) {
      findings.push({ code: 'scenario-action-unknown', id, message: `${label} action ${JSON.stringify(s.action)} is not an action of "${s.surface}" (declared: ${sf.actions.join(', ')})` });
    }
    if (stateNames.includes(s.state)) u.states.add(s.state);
    if (sf.actions.includes(s.action)) u.actions.add(s.action);
    if ((sf.not_possible ?? []).some((np) => np.state === s.state && np.action === s.action)) {
      findings.push({ code: 'scenario-not-possible', id, message: `${label} sits in "${s.state}" x "${s.action}" of "${s.surface}", which surfaces.json lists as not possible; remove the scenario or the not_possible entry` });
    }
  }
  for (const [name, sf] of declared) {
    const u = used.get(name);
    if (!u.kinds.includes('happy')) findings.push({ code: 'surface-no-happy-path', id: name, message: `no scenario of kind "happy" is on "${name}"` });
    if (!u.kinds.some((k) => k !== 'happy')) findings.push({ code: 'surface-no-unhappy-path', id: name, message: `no scenario other than "happy" is on "${name}"; add a sad, edge or state scenario` });
    for (const st of sf.states) {
      const blocked = sf.actions.every((a) => (sf.not_possible ?? []).some((np) => np.state === st.name && np.action === a));
      if (!u.states.has(st.name) && !blocked) findings.push({ code: 'surface-state-unused', id: name, message: `state "${st.name}" of "${name}" starts no scenario; add one, or list its actions under not_possible` });
    }
    for (const a of sf.actions) {
      if (!u.actions.has(a)) findings.push({ code: 'surface-action-unused', id: name, message: `action "${a}" of "${name}" appears in no scenario` });
    }
  }
  return findings;
}

// ---- Format 2: the trace from the PRD to the spec ----

// A run started from a document with behaviours holds source.md; the spec agent traces each
// behaviour to the requirements it became, or says why it was left out. A document without
// behaviours needs no trace.
function prdFindings(runDir) {
  const prdPath = join(runDir, 'source.md');
  if (!existsSync(prdPath)) return [];
  const behaviours = parsePrd(readFileSync(prdPath, 'utf8')).behaviours.map((b) => b.id);
  if (!behaviours.length) return [];
  const tracePath = join(runDir, 'prd-trace.json');
  if (!existsSync(tracePath)) {
    return [{ code: 'prd-trace-missing', id: null, message: 'source.md has behaviours but prd-trace.json does not; write it so each PRD behaviour names the requirements it became, or why it was left out' }];
  }
  let trace;
  try { trace = JSON.parse(readFileSync(tracePath, 'utf8')); } catch (e) {
    return [{ code: 'prd-trace-invalid', id: 'prd-trace.json', message: `prd-trace.json is not valid JSON: ${e.message}` }];
  }
  if (!trace || typeof trace !== 'object' || Array.isArray(trace)) {
    return [{ code: 'prd-trace-invalid', id: 'prd-trace.json', message: 'prd-trace.json must be a JSON object with one entry per PRD behaviour' }];
  }
  const findings = [];
  const specPath = join(runDir, 'spec.md');
  const reqs = parseSections(existsSync(specPath) ? readFileSync(specPath, 'utf8') : '', 'R');
  const known = new Set(behaviours);
  for (const [key, entry] of Object.entries(trace)) {
    if (!known.has(key)) {
      findings.push({ code: 'prd-trace-unknown-behaviour', id: key, message: `prd-trace.json has an entry for ${key}, which is not a behaviour in source.md` });
    }
    const problem = traceEntryProblem(entry);
    if (problem) {
      findings.push({ code: 'prd-trace-invalid', id: key, message: `prd-trace.json entry ${key}: ${problem}` });
      continue;
    }
    for (const r of entry.requirements ?? []) {
      if (!reqs.has(r)) findings.push({ code: 'prd-trace-unknown-requirement', id: key, message: `prd-trace.json says ${key} became ${r}, which is not a requirement in spec.md` });
    }
  }
  for (const b of behaviours) {
    if (!Object.hasOwn(trace, b)) findings.push({ code: 'prd-behaviour-untraced', id: b, message: `Behaviour ${b} of source.md has no entry in prd-trace.json; name the requirements it became, or why it was left out` });
  }
  return findings;
}

function runFormat(runDir) {
  const run = readJson(join(runDir, 'run.json'));
  return run ? specFormat(run) : 1;
}

// ---- A check command that cannot start ----

// The shell's own complaint about `command`, found by parsing it with `sh -n` and never running
// it; null when it parses, or when there is no `sh` to ask.
function shellSyntaxError(command) {
  const r = spawnSync('sh', ['-n', '-c', command], { encoding: 'utf8', timeout: 10000 });
  if (r.error || r.status === null || r.status === 0) return null;
  return String(r.stderr || `sh exited ${r.status}`).replace(/\s+/g, ' ').trim().slice(0, 300);
}

// A command that does not parse would fail every time it runs, for no reason the build can fix.
// Each scenario's command is composed as a check run composes it, and so is each standing check's.
function commandFindings(scenarios, profile) {
  const findings = [];
  const where = { worktree: '/factory-syntax-check/worktree', artifactsDir: '/factory-syntax-check/artifacts' };
  const test = (kind, id, check) => {
    const command = resolveCommand(profile, check, where);
    if (command === null) return;
    const problem = shellSyntaxError(command);
    if (problem) findings.push({ code: 'check-command-syntax', id, message: `${kind} ${id}: the check command does not parse, so it could never run (${problem}). Command: ${command.replace(/\s+/g, ' ').slice(0, 200)}` });
  };
  for (const s of scenarios) {
    if (s?.id && typeof s.check?.checker === 'string') test('scenario', s.id, { id: s.id, checker: s.check.checker, ref: s.check.ref });
  }
  for (const c of profile.standing ?? []) {
    if (c?.id && typeof c.checker === 'string') test('standing check', c.id, { id: c.id, checker: c.checker, ref: c.ref });
  }
  return findings;
}

export function validateSpec(runDir, profile) {
  const findings = [];
  const scenarios = loadScenarios(runDir);
  if (!Array.isArray(scenarios)) {
    return [{ code: 'scenario-missing-field', id: 'scenarios.json', message: 'scenarios.json must contain a JSON array of scenarios' }];
  }
  const format = runFormat(runDir);
  const seen = new Map();
  for (const s of scenarios) {
    const id = s?.id ?? null;
    const missing = missingFields(s);
    if (missing.length) {
      findings.push({ code: 'scenario-missing-field', id, message: `${id ?? '(no id)'} is missing: ${missing.join(', ')}` });
    } else if (!Object.hasOwn(profile.checkers || {}, s.check.checker)) {
      findings.push({ code: 'unknown-checker', id, message: `${id} names checker "${s.check.checker}", which the profile does not define` });
    }
    const lp = levelProblem(s);
    if (lp) findings.push({ code: 'scenario-level-invalid', id, message: `${id ?? '(no id)'}: ${lp}` });
    if (id) seen.set(id, (seen.get(id) || 0) + 1);
  }
  for (const [id, n] of seen) {
    if (n > 1) findings.push({ code: 'duplicate-id', id, message: `${id} appears ${n} times` });
  }
  // A command that cannot parse is caught here, not after a whole build, in any build mode.
  findings.push(...commandFindings(scenarios, profile));
  if (format >= 2) findings.push(...specFindings(runDir, scenarios), ...surfaceFindings(runDir, scenarios, format), ...prdFindings(runDir));
  const designPath = join(runDir, 'design.md');
  if (existsSync(designPath)) {
    if (format >= 2 && !hasDiagram(readFileSync(designPath, 'utf8'))) {
      findings.push({ code: 'design-no-diagram', id: null, message: `design.md has no diagram; add a fenced block named ${DIAGRAM_FENCES.join(' or ')}` });
    }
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
// Whose answer a gap is. A gap with no impact (recorded before the field existed, or by a
// reviewer that left it out) is the owner's: the safe side is to ask.
export const GAP_IMPACTS = ['owner', 'detail'];
export const impactOf = (g) => (g?.impact === 'detail' ? 'detail' : 'owner');
export const SETTLED_PREFIX = 'settled without asking: ';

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
    const impact = g.impact === undefined || g.impact === null ? 'owner' : g.impact;
    if (!GAP_IMPACTS.includes(impact)) throw new Error(`impact must be one of ${GAP_IMPACTS.join(', ')}; got ${JSON.stringify(g.impact)}`);
    if (blocks && impact === 'detail') throw new Error('a blocking gap cannot have impact detail: a blocking gap is the owner\'s');
    const id = `G-${++n}`;
    all.push({
      id, perspective, about: g.about ?? null, missing: g.missing ?? '', default: g.default ?? '', blocks, impact,
      state: 'open',
      closed_by: null,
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

// Closes every open gap whose impact is detail with its own default, and says so on the gap
// (`settled: true`), so the page and later tools need not read the reason. A detail gap with
// no default has nothing to settle with and stays open.
export function settleGaps(runDir) {
  const all = loadGaps(runDir);
  const settled = [];
  const leftOpen = [];
  for (const g of all) {
    if (g.state !== 'open' || impactOf(g) !== 'detail') continue;
    if (typeof g.default !== 'string' || !g.default.trim()) {
      leftOpen.push({ id: g.id, why: 'its default is empty, so there is nothing to settle it with; put it to the owner or close it by hand' });
      continue;
    }
    g.state = 'closed';
    g.closed_by = 'default';
    g.reason = `${SETTLED_PREFIX}${g.default}`;
    g.settled = true;
    settled.push({ id: g.id, about: g.about ?? null, default: g.default });
  }
  if (settled.length) writeJsonAtomic(join(runDir, 'gaps.json'), all);
  const ownerOpen = all.filter((g) => g.state === 'open' && impactOf(g) === 'owner').map((g) => g.id);
  return { settled, left_open: leftOpen, owner_open: ownerOpen };
}

export function openBlocking(runDir) {
  return openGaps(runDir).filter((g) => g.blocks);
}

// Every open gap, blocking or not: a default nobody has answered is still open.
export function openGaps(runDir) {
  return loadGaps(runDir).filter((g) => g.state === 'open');
}
