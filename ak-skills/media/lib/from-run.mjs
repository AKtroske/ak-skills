import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// Everything read here is untrusted text; it is carried as plain strings and escaped by the renderers.
const read = (p) => (existsSync(p) ? readFileSync(p, 'utf8') : '');
const readJson = (p, fallback) => (existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : fallback);

const paragraphs = (text) => text.split(/\r?\n\s*\r?\n/).map((p) => p.trim()).filter(Boolean);

// A first line that stands alone (followed by a blank line) is a title line, as in "Feature X: PRD".
function splitRequest(text) {
  const paras = paragraphs(text);
  if (!paras.length) return { title: '', body: '' };
  const first = paras[0];
  if (!first.includes('\n') && paras.length > 1) {
    return { title: first.replace(/^#+\s*/, '').replace(/:\s*PRD\s*$/i, '').trim(), body: paras[1] };
  }
  return { title: '', body: first };
}

function sectionBody(spec, heading) {
  const re = new RegExp(`^##\\s+${heading}\\s*$`, 'im');
  const m = re.exec(spec);
  if (!m) return '';
  const rest = spec.slice(m.index + m[0].length);
  const next = rest.search(/^##\s/m);
  return paragraphs(next === -1 ? rest : rest.slice(0, next))[0] || '';
}

function firstSentence(s) {
  const flat = s.replace(/\s+/g, ' ').trim();
  const m = /^(.*?[.!?])(?=\s|$)/.exec(flat);
  return m ? m[1] : flat;
}

// Remove ids, backticked code, braces and paths; the demo skill's model rewrites the rest in plain words.
export function plainSentence(raw) {
  let s = firstSentence(raw)
    .replace(/`[^`]*`/g, ' ')
    .replace(/\{[^}]*\}/g, ' ')
    .replace(/[{}]/g, ' ')
    .replace(/(?:^|\s)[^\s]*\/[^\s]*/g, ' ')
    .replace(/(?:^|\s)[\w.-]+\.(?:mjs|js|jsx|ts|tsx|json|md|go|py|sql|css|html|yml|yaml)\b[^\s]*/g, ' ')
    .replace(/\b[STRDA]-\d+\b/g, ' ')
    .replace(/\s+([.,;:!?])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (s && !/[.!?]$/.test(s)) s += '.';
  return s;
}

export function prDataFromRun(runDir) {
  const { title: reqTitle, body } = splitRequest(read(join(runDir, 'request.md')));
  const spec = read(join(runDir, 'spec.md'));

  const requirements = [...spec.matchAll(/^##\s+(R-\d+)\s+(.+?)\s*$/gm)]
    .map((m) => ({ id: m[1], text: m[2], source: 'spec.md' }));

  const specH1 = /^#\s+(.+?)\s*$/m.exec(spec);
  const title = reqTitle || (specH1 && specH1[1]) || firstSentence(body);
  const intent = [body, sectionBody(spec, 'Summary')].filter(Boolean).join('\n\n');

  const scenarios = readJson(join(runDir, 'scenarios.json'), []);
  const evDir = join(runDir, 'evidence');
  const finals = new Map();
  if (existsSync(evDir)) {
    for (const f of readdirSync(evDir).sort()) {
      if (!f.endsWith('.json')) continue;
      const e = readJson(join(evDir, f), null);
      if (e && e.final === true && e.scenario) finals.set(e.scenario, e);
    }
  }

  const covering = (rid) => scenarios.filter((s) => (s.covers || []).includes(rid));
  const checkOf = (s) => ({
    id: s.id,
    title: s.title || '',
    checker: (s.check && s.check.checker) || '',
    result: finals.has(s.id) ? String(finals.get(s.id).result) : 'not tested',
  });

  let passed = 0; let failed = 0;
  for (const s of scenarios) {
    const e = finals.get(s.id);
    if (!e) continue;
    if (e.result === 'pass') passed++;
    else if (e.result === 'fail') failed++;
  }

  const rows = requirements.map((r) => {
    const checks = covering(r.id).map(checkOf);
    const counted = checks.filter((c) => finals.has(c.id));
    let result;
    if (!checks.length || !counted.length) result = 'not tested';
    else if (counted.some((c) => c.result === 'fail')) result = 'fail';
    else if (counted.length < checks.length || counted.some((c) => c.result !== 'pass')) result = 'partial';
    else result = 'pass';
    return { requirement: r.id, how: [...new Set(checks.map((c) => c.checker).filter(Boolean))].join('; '), result, checks };
  });
  const not_tested = requirements.filter((r) => !covering(r.id).length).length;

  const decisions = [...read(join(runDir, 'decisions.md')).matchAll(/^##\s+D-\d+[^\n]*\n+([\s\S]*?)(?=^##\s|(?![\s\S]))/gm)]
    .map((m) => paragraphs(m[1])[0]).filter(Boolean);
  const outstanding = readJson(join(runDir, 'final', 'outstanding.json'), []);
  const needs_human = [...decisions, ...outstanding.map((o) => o.text).filter(Boolean)]
    .map(plainSentence).filter(Boolean);

  return {
    title,
    intent,
    requirements,
    spec_link: null,
    verification: { recorded: finals.size > 0, counts: { passed, failed, not_tested }, rows },
    needs_human,
    implementation: null,
    architecture: null,
    demo: null,
  };
}
