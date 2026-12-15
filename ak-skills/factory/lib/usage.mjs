import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { appendLine } from './fsx.mjs';

// What the session reported about its agents: one line per agent return, in the run folder. Only
// the CLI writes it. The numbers are the harness's own; nothing here is ever estimated.
export const USAGE_FILE = 'usage.jsonl';

// Every report in the file. Usage never breaks a run and reading it never changes the run
// folder, so a line that is damaged or cut short is left out, not repaired and not an error.
function readUsage(runDir) {
  const path = join(runDir, USAGE_FILE);
  let text;
  try { text = existsSync(path) ? readFileSync(path, 'utf8') : ''; } catch { return []; }
  const out = [];
  for (const l of text.split('\n')) {
    if (!l.trim()) continue;
    let o;
    try { o = JSON.parse(l); } catch { continue; }
    if (o !== null && typeof o === 'object' && !Array.isArray(o) && Number.isSafeInteger(o.tokens) && o.tokens >= 0) out.push(o);
  }
  return out;
}

const whole = (v) => typeof v === 'string' && /^\d+$/.test(v) && Number.isSafeInteger(Number(v));

// The usage a command was given by flags. `usage` is null when there is none to record; `notes`
// say, in plain words, what was dropped and why.
export function usageFromFlags(flags) {
  const notes = [];
  const given = (name) => flags[name] !== undefined;
  const none = (note) => ({ usage: null, notes: [...notes, note] });
  if (!given('tokens')) {
    if (given('tool-uses') || given('duration-ms')) return none('usage not recorded: --tokens is missing');
    return { usage: null, notes };
  }
  if (!whole(flags.tokens)) return none('usage not recorded: --tokens must be a whole number');
  const optional = (name) => {
    if (!given(name)) return null;
    if (whole(flags[name])) return Number(flags[name]);
    notes.push(`--${name} dropped: it must be a whole number`);
    return null;
  };
  const tool_uses = optional('tool-uses');
  const duration_ms = optional('duration-ms');
  return { usage: { tokens: Number(flags.tokens), tool_uses, duration_ms }, notes };
}

const same = (a, b) => a.kind === b.kind && a.role === b.role && (a.task ?? null) === (b.task ?? null) && (a.attempt ?? null) === (b.attempt ?? null);

// Appends one report. The same report for the same dispatch is kept once, so a command that is
// run again does not count twice. Returns whether a line was written.
export function recordUsage(runDir, who, usage) {
  const path = join(runDir, USAGE_FILE);
  const line = {
    at: new Date().toISOString(), kind: who.kind, role: who.role, model: who.model ?? null,
    task: who.task ?? null, attempt: who.attempt ?? null,
    tokens: usage.tokens, tool_uses: usage.tool_uses ?? null, duration_ms: usage.duration_ms ?? null,
  };
  const last = readUsage(runDir).findLast((o) => same(o, line));
  if (last && last.tokens === line.tokens && (last.tool_uses ?? null) === line.tool_uses && (last.duration_ms ?? null) === line.duration_ms) return false;
  appendLine(path, JSON.stringify(line));
  return true;
}

// The tokens reported for a task's agents so far; null when none were.
export function taskTokens(runDir, taskId) {
  const mine = readUsage(runDir).filter((o) => o.task === taskId);
  return mine.length ? mine.reduce((n, o) => n + o.tokens, 0) : null;
}

// A map of name to { tokens, reports }, biggest first.
function grouped(lines, key) {
  const sums = new Map();
  for (const o of lines) {
    const name = o[key] ?? 'unknown';
    const s = sums.get(name) ?? { tokens: 0, reports: 0 };
    s.tokens += o.tokens;
    s.reports++;
    sums.set(name, s);
  }
  return Object.fromEntries([...sums].sort((a, b) => b[1].tokens - a[1].tokens));
}

// Totals over everything reported; null when nothing was.
export function usageTotals(runDir) {
  const lines = readUsage(runDir);
  if (!lines.length) return null;
  const sum = (k) => lines.reduce((n, o) => n + (Number.isSafeInteger(o[k]) ? o[k] : 0), 0);
  return {
    tokens: sum('tokens'), reports: lines.length, tool_uses: sum('tool_uses'), duration_ms: sum('duration_ms'),
    by_role: grouped(lines, 'role'), by_model: grouped(lines, 'model'),
  };
}

// A name from the run or the profile, shown as data: short, and only plain characters.
const safe = (s) => String(s).slice(0, 40).replace(/[^A-Za-z0-9._:-]/g, '?');
const count = (n) => n.toLocaleString('en-US');
const breakdown = (map) => Object.entries(map).map(([name, v]) => `${safe(name)} ${count(v.tokens)}`).join('; ');

// The plain lines people read, for `factory status` and the pull-request body.
export function usageSentences(totals) {
  return [
    `${count(totals.tokens)} tokens reported by ${totals.reports} agent return${totals.reports === 1 ? '' : 's'}.`,
    `By role: ${breakdown(totals.by_role)}.`,
    `By model: ${breakdown(totals.by_model)}.`,
  ];
}
