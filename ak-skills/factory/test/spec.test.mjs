import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpRepo, factory, seedRun, SPEC, S1, S2, DESIGN, LOCKED, BASE_PROFILE } from './helpers.mjs';
import { parseSections, designServes, designFiles, validateSpec, loadGaps, addGaps, closeGap, openBlocking, openGaps, countSentences, hasDiagram, DIAGRAM_FENCES, MAX_PARAGRAPH_WORDS, MAX_SUMMARY_WORDS, SUMMARY_HEADING, PROBLEM_HEADING, overviewSections } from '../lib/spec.mjs';
import { lockRun, verifyLock, LockRefused } from '../lib/lock.mjs';
import { loadRun, specFormat, createRun } from '../lib/runs.mjs';
import { readJson } from '../lib/fsx.mjs';

const repo = tmpRepo({ 'a.txt': 'x' });

test('S-4: a scenario with no check fails validate and lock refuses', () => {
  const run = seedRun(repo, { spec: SPEC, scenarios: [{ ...S1, check: undefined }], design: DESIGN });
  const v = factory(['validate', 'spec', '--run', run]);
  assert.equal(v.code, 1);
  assert.deepEqual(v.json.findings.map((f) => [f.code, f.id]), [['scenario-missing-field', 'S-1']]);
  assert.equal(factory(['lock', '--run', run]).code, 1);
  assert.equal(existsSync(join(run, 'lock.json')), false);
});

test('validate spec passes on a good run', () => {
  const run = seedRun(repo, { spec: SPEC, scenarios: [S1, S2], design: DESIGN });
  const v = factory(['validate', 'spec', '--run', run]);
  assert.equal(v.code, 0);
  assert.deepEqual(v.json, { ok: true, findings: [] });
});

test('S-17: a scenario no design section serves is named', () => {
  const design = DESIGN.replace('Serves: S-1, S-2', 'Serves: S-1');
  const run = seedRun(repo, { spec: SPEC, scenarios: [S1, S2], design });
  const v = factory(['validate', 'spec', '--run', run]);
  assert.equal(v.code, 1);
  assert.deepEqual(v.json.findings.map((f) => [f.code, f.id]), [['scenario-not-in-design', 'S-2']]);
  assert.equal(factory(['lock', '--run', run]).code, 1);
});

test('duplicate ids, unknown checkers, unfinished and missing design are reported', () => {
  const dup = seedRun(repo, { spec: SPEC, scenarios: [S1, { ...S2, id: 'S-1' }], design: DESIGN });
  assert.deepEqual(validateSpec(dup, BASE_PROFILE).map((f) => [f.code, f.id]), [['duplicate-id', 'S-1']]);
  const unk = seedRun(repo, { spec: SPEC, scenarios: [{ ...S1, check: { checker: 'nope', ref: 'x' } }], design: DESIGN });
  assert.deepEqual(validateSpec(unk, BASE_PROFILE).map((f) => [f.code, f.id]), [['unknown-checker', 'S-1']]);
  const unfinished = seedRun(repo, { spec: SPEC, scenarios: [S1], design: '```flow\nA -> B\n```\n## A-1 X\nServes: S-1\n' });
  assert.deepEqual(validateSpec(unfinished, BASE_PROFILE).map((f) => f.code), ['design-unfinished']);
  const none = seedRun(repo, { spec: SPEC, scenarios: [S1] });
  assert.deepEqual(validateSpec(none, BASE_PROFILE).map((f) => f.code), ['design-missing']);
  assert.deepEqual(validateSpec(none, { ...BASE_PROFILE, plan: { design: false } }), []);
});

test('S-21: lock refuses while a blocking gap is open, then succeeds once closed', () => {
  const run = seedRun(repo, {
    spec: SPEC, scenarios: [S1], design: DESIGN,
    gaps: [{ perspective: 'experience', about: 'R-1', missing: 'no empty state', default: 'show "No requests"', blocks: true }],
  });
  const a = factory(['lock', '--run', run]);
  assert.equal(a.code, 1);
  assert.match(a.stderr, /G-1/);
  assert.equal(factory(['gap', 'close', 'G-1', '--by', 'spec-changed', '--reason', 'added S-2', '--run', run]).code, 0);
  const b = factory(['lock', '--run', run]);
  assert.equal(b.code, 0);
  assert.equal(loadRun(run).stage, 'locked');
});

test('gap ids run G-1, G-2 across perspectives and are never reused', () => {
  const run = seedRun(repo, { spec: SPEC });
  const a = addGaps(run, 'experience', [{ about: 'R-1', missing: 'm', default: 'd', blocks: true }]);
  const b = addGaps(run, 'checks', [{ about: 'R-2', missing: 'm', default: 'd', blocks: true }, { about: 'R-2', missing: 'n', default: 'e', blocks: true }]);
  assert.deepEqual(a, ['G-1']);
  assert.deepEqual(b, ['G-2', 'G-3']);
  closeGap(run, 'G-3', 'out-of-scope', 'not needed');
  assert.deepEqual(addGaps(run, 'technical', [{ about: 'R-1', missing: 'm', default: 'd', blocks: true }]), ['G-4']);
});

test('a non-blocking gap arrives open, closes by default, and lock refuses while it is open', () => {
  const run = seedRun(repo, { spec: SPEC, scenarios: [S1], design: DESIGN });
  const [id] = addGaps(run, 'experience', [{ about: 'R-1', missing: 'copy', default: 'use "Withdraw"', blocks: false }]);
  const g = loadGaps(run).find((x) => x.id === id);
  assert.equal(g.state, 'open');
  assert.equal(g.closed_by, null);
  assert.equal(g.blocks, false);
  assert.deepEqual(openBlocking(run), []);
  assert.deepEqual(openGaps(run).map((x) => x.id), [id]);
  const refused = factory(['lock', '--run', run]);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /G-1 open \(experience, not blocking/);
  assert.deepEqual(refused.json.gaps, ['G-1']);
  const closed = factory(['gap', 'close', 'G-1', '--by', 'default', '--reason', 'owner accepted', '--run', run]);
  assert.equal(closed.code, 0);
  assert.equal(factory(['lock', '--run', run]).code, 0);
});

test('closeGap rejects an unknown id and an unknown reason kind', () => {
  const run = seedRun(repo, { spec: SPEC });
  addGaps(run, 'experience', [{ about: 'R-1', missing: 'm', default: 'd', blocks: true }]);
  assert.throws(() => closeGap(run, 'G-9', 'spec-changed', 'x'), /G-9/);
  assert.throws(() => closeGap(run, 'G-1', 'because', 'x'), /spec-changed/);
  assert.equal(openBlocking(run).length, 1);
});

test('verifyLock names a file changed after the lock', () => {
  const run = seedRun(repo, { ...LOCKED, scenarios: [S1] });
  assert.deepEqual(verifyLock(run), { ok: true, changed: [] });
  appendFileSync(join(run, 'scenarios.json'), ' ');
  assert.deepEqual(verifyLock(run), { ok: false, changed: ['scenarios.json'] });
  const run2 = seedRun(repo, LOCKED);
  appendFileSync(join(run2, 'design.md'), '\n');
  assert.deepEqual(verifyLock(run2), { ok: false, changed: ['design.md'] });
  assert.deepEqual(Object.keys(readJson(join(run2, 'lock.json')).files).sort(), ['design.md', 'scenarios.json', 'spec.md']);
});

test('lockRun throws LockRefused carrying findings and gaps', () => {
  const run = seedRun(repo, { spec: SPEC, scenarios: [{ ...S1, then: [] }], design: DESIGN,
    gaps: [{ perspective: 'checks', about: 'R-1', missing: 'm', default: 'd', blocks: true }] });
  assert.throws(() => lockRun(run, BASE_PROFILE), (e) => e instanceof LockRefused && e.findings.length === 1 && e.gaps.length === 1);
});

test('parseSections returns full text for cited ids only', () => {
  const m = parseSections('## R-1 A\na\n### R-2 B\nb\n## R-3 C\nc', 'R');
  assert.deepEqual([...m.keys()], ['R-1', 'R-2', 'R-3']);
  assert.match(m.get('R-1').text, /^## R-1 A\na\n### R-2 B\nb$/);
  assert.equal(m.get('R-2').text, '### R-2 B\nb');
  assert.equal(m.get('R-3').text, '## R-3 C\nc');
  assert.equal(m.get('R-3').title, 'C');
  assert.equal(parseSections('## A-1 x\n', 'R').size, 0);
});

test('designServes and designFiles read their lines', () => {
  const t = '## A-1 X\nServes: S-1, S-3\nFiles: a/b.js, c/\n';
  assert.deepEqual(designServes(t), ['S-1', 'S-3']);
  assert.deepEqual(designFiles(t), ['a/b.js', 'c/']);
  assert.deepEqual(designServes('nothing'), []);
});

test('with plan.design false, lock succeeds with no design.md', () => {
  const repo2 = tmpRepo({}, { ...BASE_PROFILE, plan: { design: false } });
  const run = seedRun(repo2, { spec: SPEC, scenarios: [S1], lock: true });
  assert.deepEqual(Object.keys(readJson(join(run, 'lock.json')).files).sort(), ['scenarios.json', 'spec.md']);
  assert.equal(verifyLock(run).ok, true);
});

test('lock refuses a second time unless --relock is passed', () => {
  const run = seedRun(repo, LOCKED);
  appendFileSync(join(run, 'spec.md'), '\nedited after the lock\n');
  const again = factory(['lock', '--run', run]);
  assert.equal(again.code, 1);
  assert.match(again.stderr, /already locked/);
  assert.equal(verifyLock(run).ok, false);
  const re = factory(['lock', '--run', run, '--relock']);
  assert.equal(re.code, 0);
  assert.equal(verifyLock(run).ok, true);
  assert.throws(() => lockRun(run, BASE_PROFILE), /already locked/);
  assert.doesNotThrow(() => lockRun(run, BASE_PROFILE, { relock: true }));
});

test('closeGap refuses a gap that is already closed and names how', () => {
  const run = seedRun(repo, { spec: SPEC });
  addGaps(run, 'experience', [{ about: 'R-1', missing: 'm', default: 'd', blocks: true }]);
  closeGap(run, 'G-1', 'spec-changed', 'first');
  assert.throws(() => closeGap(run, 'G-1', 'out-of-scope', 'second'), /G-1.*already closed.*spec-changed/);
  const g = loadGaps(run)[0];
  assert.equal(g.closed_by, 'spec-changed');
  assert.equal(g.reason, 'first');
});

test('a scenarios.json that is not an array is one finding, not a crash', () => {
  const run = seedRun(repo, { spec: SPEC, scenarios: { id: 'S-1' }, design: DESIGN });
  const f = validateSpec(run, BASE_PROFILE);
  assert.equal(f.length, 1);
  assert.equal(f[0].code, 'scenario-missing-field');
  assert.equal(f[0].id, 'scenarios.json');
  assert.match(f[0].message, /array/);
  assert.equal(factory(['validate', 'spec', '--run', run]).code, 1);
});

test('designServes and designFiles ignore lines inside fenced code blocks', () => {
  const t = '## A-1 X\nServes: S-1\n```\nServes: S-9\nFiles: nope.js\n```\nFiles: a.js\n';
  assert.deepEqual(designServes(t), ['S-1']);
  assert.deepEqual(designFiles(t), ['a.js']);
});

// ---- Format 2 ----

const good = (over = {}) => seedRun(repo, { spec: SPEC, scenarios: [S1, S2], design: DESIGN, ...over });
const codes = (run, profile = BASE_PROFILE) => validateSpec(run, profile).map((f) => [f.code, f.id]);
const req = (body) => `${SPEC.split('## R-1')[0]}## R-1 Thing\n\n${body}\n\n## R-2 Empty state\n\n*With no requests the list says so.*\n\n#### Acceptance criteria\n\n- It says "No requests".\n`;

test('new runs carry spec_format 2 and a run without the field is format 1', () => {
  const run = good();
  assert.equal(readJson(join(run, 'run.json')).spec_format, 2);
  assert.equal(specFormat(loadRun(run)), 2);
  assert.equal(specFormat({}), 1);
  assert.equal(specFormat({ spec_format: 'x' }), 1);
});

test('a well-shaped spec produces no finding, with the summary and criteria shape', () => {
  assert.deepEqual(codes(good()), []);
});

test('a format 1 run is not held to the format 2 rules', () => {
  const old = seedRun(repo, { spec: '## R-1 Withdraw\nA buyer can withdraw. It is gone. Really.\n', scenarios: [{ ...S1, covers: undefined }], design: '## A-1 X\nServes: S-1\n\nstatus: complete\n' });
  const run = readJson(join(old, 'run.json'));
  delete run.spec_format;
  writeFileSync(join(old, 'run.json'), JSON.stringify(run));
  assert.deepEqual(codes(old), []);
  assert.equal(factory(['lock', '--run', old]).code, 0);
});

test('requirement-no-summary fires when the first line is not one italic sentence', () => {
  const body = '#### Acceptance criteria\n\n- It works.';
  assert.deepEqual(codes(good({ spec: req(body) })), [['requirement-no-summary', 'R-1']]);
  const plain = req('A plain sentence.\n\n#### Acceptance criteria\n\n- It works.');
  assert.deepEqual(codes(good({ spec: plain })), [['requirement-no-summary', 'R-1']]);
  const two = req('*One thing. Another thing.*\n\n#### Acceptance criteria\n\n- It works.');
  assert.deepEqual(codes(good({ spec: two })), [['requirement-no-summary', 'R-1']]);
  assert.deepEqual(codes(good({ spec: req('_Underscores work too._\n\n#### Acceptance criteria\n\n- It works.') })), []);
});

test('requirement-no-criteria fires without the heading or without a bullet', () => {
  assert.deepEqual(codes(good({ spec: req('*A summary.*\n\nSome text.') })), [['requirement-no-criteria', 'R-1']]);
  assert.deepEqual(codes(good({ spec: req('*A summary.*\n\n#### Acceptance criteria\n\nNo bullets.\n\n#### Failure handling\n\n- A bullet in the wrong group.') })), [['requirement-no-criteria', 'R-1']]);
});

test('criterion-not-one-sentence fires on a two-sentence bullet only', () => {
  const run = good({ spec: req('*A summary.*\n\n#### Acceptance criteria\n\n- It works. It also stays fast.\n- One only.') });
  assert.deepEqual(codes(run), [['criterion-not-one-sentence', 'R-1']]);
  assert.match(validateSpec(run, BASE_PROFILE)[0].message, /criterion 1/);
});

test('requirement-long-paragraph fires past the limit, but not for lists, tables or code', () => {
  const long = Array.from({ length: MAX_PARAGRAPH_WORDS + 1 }, () => 'word').join(' ');
  const ok = Array.from({ length: MAX_PARAGRAPH_WORDS }, () => 'word').join(' ');
  const tail = '#### Acceptance criteria\n\n- It works.\n\n#### Data\n\n';
  assert.deepEqual(codes(good({ spec: req(`*A summary.*\n\n${tail}${long}`) })), [['requirement-long-paragraph', 'R-1']]);
  assert.deepEqual(codes(good({ spec: req(`*A summary.*\n\n${tail}${ok}`) })), []);
  assert.deepEqual(codes(good({ spec: req(`*A summary.*\n\n${tail}- ${long}\n\n| a | b |\n|---|---|\n| ${long} | x |\n\n\`\`\`\n${long}\n\`\`\``) })), []);
});

test('spec-no-requirements fires when spec.md has no R section', () => {
  const run = good({ spec: '# Spec\n\n```flow\nA -> B\n```\n\nNothing here.\n' });
  assert.deepEqual(codes(run).map(([c]) => c).slice(0, 1), ['spec-no-requirements']);
});

test('countSentences handles abbreviations, decimals, extensions, code spans and parentheses', () => {
  assert.equal(countSentences('A buyer can withdraw a request.'), 1);
  assert.equal(countSentences('A buyer can withdraw. The list updates.'), 2);
  assert.equal(countSentences('Shows a message, e.g. "No requests", when empty.'), 1);
  assert.equal(countSentences('Lists items, i.e. Rows and so on, etc. Then stops.'), 1);
  assert.equal(countSentences('Shows 3.5 hours and loads config.json first.'), 1);
  assert.equal(countSentences('Reads `a. B. C` as code.'), 1);
  assert.equal(countSentences('Saves the file (it is kept. Then it is read) at once.'), 1);
  assert.equal(countSentences('Is it saved? Yes it is!'), 2);
  assert.equal(countSentences('Says "Done." Then closes.'), 2);
  assert.equal(countSentences(''), 0);
});

test('covers findings: missing, unknown, and a requirement no scenario covers', () => {
  const missing = good({ scenarios: [{ ...S1, covers: undefined }, S2] });
  assert.deepEqual(codes(missing), [['scenario-covers-missing', 'S-1'], ['requirement-no-scenario', 'R-1']]);
  assert.deepEqual(codes(good({ scenarios: [{ ...S1, covers: [] }, S2] })).map(([c]) => c), ['scenario-covers-missing', 'requirement-no-scenario']);
  assert.deepEqual(codes(good({ scenarios: [{ ...S1, covers: 'R-1' }, S2] })).map(([c]) => c), ['scenario-covers-missing', 'requirement-no-scenario']);
  assert.deepEqual(codes(good({ scenarios: [{ ...S1, covers: ['R-1', 'R-9'] }, S2] })), [['scenario-covers-unknown', 'S-1']]);
  assert.deepEqual(codes(good({ scenarios: [{ ...S1, covers: ['R-1'] }, { ...S2, covers: ['R-1'] }] })), [['requirement-no-scenario', 'R-2']]);
});

test('diagram findings: the overview and the design each need one; the fence names are one constant', () => {
  assert.deepEqual(DIAGRAM_FENCES, ['flow', 'sequence']);
  const noOverview = SPEC.replace(/```flow[\s\S]*?```/, '');
  assert.deepEqual(codes(good({ spec: noOverview })), [['overview-no-diagram', null]]);
  // A diagram inside a requirement does not count as the overview's.
  const inReq = noOverview.replace('- A pending request has a Withdraw action.', '- A pending request has a Withdraw action.\n\n```flow\nA -> B\n```');
  assert.deepEqual(codes(good({ spec: inReq })), [['overview-no-diagram', null]]);
  assert.deepEqual(codes(good({ spec: SPEC.replace('```flow', '```sequence') })), []);
  assert.deepEqual(codes(good({ design: DESIGN.replace(/```flow[\s\S]*?```\n/, '') })), [['design-no-diagram', null]]);
  assert.equal(hasDiagram('```js\nflow\n```'), false);
  assert.equal(hasDiagram('```sequence\nA -> B\n```'), true);
});

test('an old design without a "#### Detail" heading is accepted', () => {
  assert.ok(!DESIGN.includes('#### Detail'));
  assert.deepEqual(codes(good()), []);
});

test('summary and problem findings: the spec opens with a short summary, then the problem', () => {
  assert.equal(SUMMARY_HEADING, 'Summary');
  assert.equal(PROBLEM_HEADING, 'Problem');
  assert.equal(MAX_SUMMARY_WORDS, 100);
  const noSummary = SPEC.replace(/## Summary\n\n[^\n]*\n\n/, '');
  assert.deepEqual(codes(good({ spec: noSummary })), [['overview-no-summary', null]]);
  // Summary exists but another level 2 heading comes first.
  const notFirst = SPEC.replace('## Summary', '## Scope\n\n- In: all.\n\n## Summary');
  assert.deepEqual(codes(good({ spec: notFirst })), [['overview-no-summary', null]]);
  // A heading with empty text under it.
  const empty = SPEC.replace(/(## Summary\n\n)[^\n]*\n/, '$1');
  assert.deepEqual(codes(good({ spec: empty })), [['overview-no-summary', null]]);
  const long = SPEC.replace(/(## Summary\n\n)[^\n]*/, `$1${'word '.repeat(101).trim()}`);
  assert.deepEqual(codes(good({ spec: long })), [['summary-too-long', null]]);
  const exact = SPEC.replace(/(## Summary\n\n)[^\n]*/, `$1${'word '.repeat(100).trim()}`);
  assert.deepEqual(codes(good({ spec: exact })), []);
  const noProblem = SPEC.replace(/## Problem\n\n[^\n]*\n\n/, '');
  assert.deepEqual(codes(good({ spec: noProblem })), [['overview-no-problem', null]]);
  const emptyProblem = SPEC.replace(/(## Problem\n\n)[^\n]*\n/, '$1');
  assert.deepEqual(codes(good({ spec: emptyProblem })), [['overview-no-problem', null]]);
  // A Problem heading after the first requirement does not count.
  const late = noProblem.replace('#### Acceptance criteria\n\n- The empty list', '#### Acceptance criteria\n\n- The empty list').replace(/\n$/, '\n\n## Problem\n\nToo late.\n');
  assert.deepEqual(codes(good({ spec: late })), [['overview-no-problem', null]]);
  // Case does not matter.
  assert.deepEqual(codes(good({ spec: SPEC.replace('## Summary', '## summary').replace('## Problem', '## PROBLEM') })), []);
});

test('the new overview headings are not requirements, and no requirement swallows them', () => {
  const sections = parseSections(SPEC, 'R');
  assert.deepEqual([...sections.keys()], ['R-1', 'R-2']);
  for (const r of sections.values()) {
    assert.ok(!/## (Summary|Problem|Scope)/.test(r.text), r.id);
    assert.ok(!r.text.includes('Buyers cannot take back'), r.id);
  }
  assert.ok(overviewSections(SPEC).map((s) => s.heading).join() === 'Summary,Problem,Scope');
  assert.ok(!overviewSections(SPEC).some((s) => /R-1/.test(s.text)));
});

test('a format 1 run needs no summary or problem', () => {
  const old = '# Spec\n\n## R-1 Thing\nA buyer can do the thing.\n\n## R-2 Other\nA buyer can do the other.\n';
  const run = seedRun(repo, { spec: old, scenarios: [S1, S2], design: DESIGN, format1: true });
  assert.equal(specFormat(loadRun(run)), 1);
  assert.deepEqual(codes(run), []);
});
