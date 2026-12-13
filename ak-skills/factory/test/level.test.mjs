import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { tmpRepo, factory, seedRun, startedRun, task, tasksFile, S1, S2, SPEC, BASE_PROFILE } from './helpers.mjs';
import { loadProfile, checkerLevel, ProfileError } from '../lib/profile.mjs';
import { validateSpec, scenarioStanding } from '../lib/spec.mjs';
import { checkTask } from '../lib/check.mjs';
import { readJson } from '../lib/fsx.mjs';
import { writeRun } from './sample-run.mjs';
import { renderPage } from '../lib/render.mjs';

const def = (level) => ({ cmd: '{ref}', env: null, timeout_s: 30, alone: false, ...(level === undefined ? {} : { level }) });
const withCheckers = (checkers) => ({ ...BASE_PROFILE, checkers });

// ---- the profile ----

test('a checker level of e2e or unit is read; absent is unstated; anything else is refused by name', () => {
  const repo = tmpRepo({ 'a.txt': 'x' }, withCheckers({ a: def('e2e'), b: def('unit'), c: def() }));
  const p = loadProfile(repo);
  assert.deepEqual(['a', 'b', 'c', 'nope'].map((n) => checkerLevel(p, n)), ['e2e', 'unit', 'unstated', 'unstated']);
  assert.equal(checkerLevel(null, 'a'), 'unstated');
  for (const bad of ['integration', '', 5, null, 'E2E']) {
    const r = tmpRepo({ 'a.txt': 'x' }, withCheckers({ good: def('unit'), shaky: def(bad) }));
    assert.throws(() => loadProfile(r), (e) => e instanceof ProfileError && /"shaky"/.test(e.message) && /level/.test(e.message), String(bad));
  }
});

// ---- the spec ----

const repo = tmpRepo({ 'a.txt': 'x' });
const PROFILE = withCheckers({ cmd: def('unit'), end: def('e2e') });
const codes = (scenarios) => validateSpec(seedRun(repo, { spec: SPEC, scenarios }), PROFILE).filter((f) => f.code === 'scenario-level-invalid').map((f) => f.id);

test('scenario-level-invalid: level must be "unit" with a reason; a reason alone is a finding', () => {
  assert.deepEqual(codes([S1, S2]), []);
  assert.deepEqual(codes([{ ...S1, level: 'unit', why: 'A pure rounding rule.' }, S2]), []);
  assert.deepEqual(codes([{ ...S1, level: 'e2e', why: 'x' }, S2]), ['S-1']);
  assert.deepEqual(codes([{ ...S1, level: 'unit' }, S2]), ['S-1']);
  assert.deepEqual(codes([{ ...S1, level: 'unit', why: '  ' }, S2]), ['S-1']);
  assert.deepEqual(codes([{ ...S1, level: 'unit', why: 5 }, S2]), ['S-1']);
  assert.deepEqual(codes([{ ...S1, why: 'A reason with no level.' }, S2]), ['S-1']);
  // Any spec format.
  const old = seedRun(repo, { spec: SPEC, scenarios: [{ ...S1, why: 'x' }, S2], format1: true });
  assert.deepEqual(validateSpec(old, PROFILE).filter((f) => f.code === 'scenario-level-invalid').map((f) => f.id), ['S-1']);
});

test('a unit checker is never a finding by itself', () => {
  assert.deepEqual(validateSpec(seedRun(repo, { spec: SPEC, scenarios: [S1, S2] }), PROFILE).map((f) => f.code).filter((c) => /level|e2e/.test(c)), []);
});

test('scenarioStanding: e2e, unit-stated and unit-unstated', () => {
  const on = (checker, extra = {}) => ({ ...S1, check: { checker, ref: 'x' }, ...extra });
  assert.equal(scenarioStanding(on('end'), PROFILE), 'e2e');
  assert.equal(scenarioStanding(on('end', { level: 'unit', why: 'Pure rule.' }), PROFILE), 'e2e');
  assert.equal(scenarioStanding(on('cmd', { level: 'unit', why: 'Pure rule.' }), PROFILE), 'unit-stated');
  assert.equal(scenarioStanding(on('cmd'), PROFILE), 'unit-unstated');
  assert.equal(scenarioStanding(on('cmd', { level: 'unit' }), PROFILE), 'unit-unstated');
  assert.equal(scenarioStanding(on('cmd', { level: 'unit', why: ' ' }), PROFILE), 'unit-unstated');
  assert.equal(scenarioStanding(on('missing'), PROFILE), 'unit-unstated');
  assert.equal(scenarioStanding(on('x', { level: 'unit', why: 'ok' }), withCheckers({ x: def() })), 'unit-stated');
});

// ---- the page ----

const MINI = '# T\n\n## R-1 One\n*s.*\n\n#### Acceptance criteria\n\n- a\n';
const sc = (id, checker, extra = {}) => ({ ...S1, id, title: `Title ${id}`, covers: ['R-1'], check: { checker, ref: 'x' }, ...extra });
// A run folder for the page: spec stage, so the page reads the repository's profile.
function pageRun(profile, scenarios, { repoRoot } = {}) {
  const dir = writeRun({ spec: MINI, scenarios });
  const root = repoRoot ?? tmpRepo({ 'a.txt': 'x' }, profile);
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ run_id: 'r', stage: 'spec', repo_root: root }));
  return dir;
}
const page = (dir) => readFileSync(renderPage(dir), 'utf8');
const MIXED = [sc('S-1', 'end'), sc('S-2', 'end'), sc('S-3', 'cmd', { level: 'unit', why: 'A pure rounding rule.' }), sc('S-4', 'cmd'), sc('S-5', 'cmd')];

test('page: each scenario carries its mark, and a stated reason sits on its own muted line', () => {
  const html = page(pageRun(PROFILE, MIXED));
  const of = (id) => html.slice(html.indexOf(`id="${id}"`)).split('</div></div>')[0];
  assert.match(of('S-1'), /<span class="mk"[^>]*>end to end<\/span>/);
  assert.match(of('S-3'), /<span class="mk"[^>]*>unit<\/span><\/div><div class="muted">A pure rounding rule\.<\/div>/);
  assert.match(of('S-4'), /<span class="tag blocks gap"[^>]*>⚠ not end to end<\/span><\/div>/);
  assert.doesNotMatch(of('S-4'), /class="muted"/);
});

test('page: the counts line lists the scenarios that need a look, as links', () => {
  const html = page(pageRun(PROFILE, MIXED));
  assert.match(html, /Checked end to end: 2\. Unit by choice: 1\. Not end to end, no reason given: 2\./);
  assert.match(html, /<a href="#S-4">S-4<\/a>, <a href="#S-5">S-5<\/a>/);
  assert.match(html, /These describe behaviour but are checked by a unit-level checker\. Check them end to end, or give each a reason\./);
  const all = page(pageRun(PROFILE, [sc('S-1', 'end'), sc('S-2', 'cmd', { level: 'unit', why: 'Pure.' })]));
  assert.match(all, /Not end to end, no reason given: 0\./);
  assert.doesNotMatch(all, /These describe behaviour/);
});

test('page: with no end-to-end checker one sentence says so and no id is listed', () => {
  const html = page(pageRun(withCheckers({ cmd: def('unit') }), MIXED));
  assert.match(html, /The profile marks no checker as end to end/);
  assert.doesNotMatch(html, /Not end to end, no reason given:|These describe behaviour/);
});

test('page: hostile text in a reason is escaped; no script and the CSP is unchanged', () => {
  const evil = '<script>alert(1)</script> "onmouseover="x </div>';
  const html = page(pageRun(PROFILE, [sc('S-1', 'end'), sc('S-2', 'cmd', { level: 'unit', why: evil })]));
  assert.ok(!html.includes('<script'));
  assert.ok(!html.includes(evil));
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt; &quot;onmouseover=&quot;x &lt;\/div&gt;/);
  assert.equal((html.match(/<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">/g) || []).length, 1);
});

test('page: an unreadable profile shows no marks and no counts and does not fail', () => {
  const none = page(pageRun(PROFILE, MIXED, { repoRoot: join(tmpdir(), 'factory-no-such-repo') }));
  const bare = page(writeRun({ spec: MINI, scenarios: MIXED }));
  for (const html of [none, bare]) {
    assert.match(html, /Title S-4/);
    assert.doesNotMatch(html, /end to end|Checked end to end|not end to end/);
  }
  const bad = page(pageRun(withCheckers({ cmd: def('wat') }), MIXED));
  assert.doesNotMatch(bad, /Checked end to end|⚠ not end to end/);
});

// ---- standing checks ----

test('a standing check with no paths never runs after one task, only in the final round', () => {
  const profile = { ...BASE_PROFILE, standing: [{ id: 'smoke', checker: 'cmd', ref: 'true' }, { id: 'lint', checker: 'cmd', ref: 'true', paths: ['src/'] }] };
  const r = tmpRepo({ 'a.txt': 'x' }, profile);
  const tasks = tasksFile([task('T-001', { touches: ['src/'], checks: ['S-1'] })]);
  const { runDir, worktree } = startedRun(r, { scenarios: [S1], tasks });
  mkdirSync(join(worktree, 'src', 't-001'), { recursive: true });
  writeFileSync(join(worktree, 'src', 't-001', 'x.js'), 'x');
  assert.deepEqual(checkTask(runDir, 'T-001', 1).standing.map((s) => s.id), ['lint']);
  const fin = factory(['check', '--final', '--run', runDir]);
  assert.equal(fin.code, 0, fin.stderr);
  assert.deepEqual(readJson(join(runDir, 'final', 'round-1.json')).standing.map((s) => s.id).sort(), ['lint', 'smoke']);
});

test('page: the list of scenarios with no reason is grouped by checker and folded above 12', () => {
  const many = (n, checker, from = 1) => Array.from({ length: n }, (_, i) => sc(`S-${from + i}`, checker));
  const prof = withCheckers({ end: def('e2e'), cmd: def('unit'), other: def('unit') });
  const twelve = page(pageRun(prof, [sc('S-100', 'end'), ...many(12, 'cmd')]));
  assert.doesNotMatch(twelve, /Show the \d+ scenarios/);
  assert.match(twelve, /cmd \(12\): <a href="#S-1">S-1<\/a>/);
  const html = page(pageRun(prof, [sc('S-100', 'end'), ...many(2, 'other', 50), ...many(11, 'cmd')]));
  assert.match(html, /<details id="levels-unstated"><summary>Show the 13 scenarios<\/summary>/);
  const fold = html.slice(html.indexOf('id="levels-unstated"'), html.indexOf('</details>', html.indexOf('id="levels-unstated"')));
  assert.ok(fold.indexOf('cmd (11)') > 0 && fold.indexOf('cmd (11)') < fold.indexOf('other (2)'));
  assert.match(fold, /other \(2\): <a href="#S-50">S-50<\/a>, <a href="#S-51">S-51<\/a>/);
  // The counts line and the sentence stay outside the fold.
  assert.ok(html.indexOf('Not end to end, no reason given: 13.') < html.indexOf('id="levels-unstated"'));
  assert.ok(html.indexOf('These describe behaviour') > html.indexOf('</details>', html.indexOf('id="levels-unstated"')));
  // Print opens every fold.
  assert.match(html, /@media print\{details>summary~\*\{display:block!important\}/);
});

test('page: a hostile checker name is escaped in the grouped list', () => {
  const evil = '<img src=x onerror=alert(1)>';
  const html = page(pageRun(withCheckers({ end: def('e2e'), [evil]: def('unit') }), [sc('S-1', 'end'), sc('S-2', evil)]));
  assert.ok(!html.includes('<img'));
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt; \(1\): <a href="#S-2">S-2<\/a>/);
});
