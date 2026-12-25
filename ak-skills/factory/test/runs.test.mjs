import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdtempSync, mkdirSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { tmpRepo, factory, BASE_PROFILE, seedRun, LOCKED } from './helpers.mjs';
import { readJson, writeJsonAtomic, proseComplete } from '../lib/fsx.mjs';
import { git, head } from '../lib/git.mjs';
import { loadProfile, loadRunProfile, ProfileError, profilePath } from '../lib/profile.mjs';
import { createRun, resolveRun, loadRun, saveRun, factoryHome } from '../lib/runs.mjs';
import { parseArgs } from '../cli.mjs';

test('init refuses a repository with no profile and names every required section', () => {
  const repo = tmpRepo({ 'a.txt': 'x' }, null);
  const r = factory(['init', '--request', 'add a thing'], { cwd: repo });
  assert.equal(r.code, 1);
  for (const s of ['branch', 'ladder', 'limits', 'checkers', 'standing', 'environments', 'protected', 'pull_request'])
    assert.match(r.stderr, new RegExp(s));
});

test('init creates the run folder outside the repository and records the base', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const r = factory(['init', '--request', 'Add a withdraw button'], { cwd: repo });
  assert.equal(r.code, 0);
  const run = readJson(join(r.json.run_dir, 'run.json'));
  assert.equal(run.stage, 'spec');
  assert.equal(run.base_commit, head(repo));
  assert.equal(run.end_state, null);
  assert.ok(r.json.run_dir.startsWith(process.env.FACTORY_HOME));
  assert.match(readFileSync(join(r.json.run_dir, 'request.md'), 'utf8'), /Add a withdraw button/);
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.match(r.json.run_id, /^\d{8}-\d{6}-add-a-withdraw-button$/);
});

test('two inits in the same second get different run ids', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const now = new Date('2026-01-02T03:04:05Z');
  const a = createRun({ cwd: repo, request: 'same request here', now });
  const b = createRun({ cwd: repo, request: 'same request here', now });
  const c = createRun({ cwd: repo, request: 'same request here', now });
  assert.equal(a.runId, '20260102-030405-same-request-here');
  assert.equal(b.runId, `${a.runId}-2`);
  assert.equal(c.runId, `${a.runId}-3`);
  assert.notEqual(a.runDir, b.runDir);
});

test('slug takes the first four words, then drops empties', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const r = createRun({ cwd: repo, request: 'add - a thing now', now: new Date('2026-01-02T03:04:05Z') });
  assert.equal(r.runId, '20260102-030405-add-a-thing');
});

test('parseArgs: a value flag takes the next argument even when it starts with --', () => {
  const { flags, positionals } = parseArgs(['x', '--reason', '--force was used', '--run', 'r1', '--tail']);
  assert.deepEqual(positionals, ['x']);
  assert.deepEqual(flags, { reason: '--force was used', run: 'r1', tail: true });
});

test('resolveRun finds a run by id, by path, by FACTORY_RUN, and reports not found', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const { runId, runDir } = createRun({ cwd: repo, request: 'resolve me' });
  assert.equal(resolveRun(runId), runDir);
  assert.equal(resolveRun(runDir), runDir);
  const prev = process.env.FACTORY_RUN;
  process.env.FACTORY_RUN = runId;
  try { assert.equal(resolveRun(undefined), runDir); } finally {
    if (prev === undefined) delete process.env.FACTORY_RUN; else process.env.FACTORY_RUN = prev;
  }
  assert.throws(() => resolveRun('no-such-run'), /run not found/);
  assert.throws(() => resolveRun(join(factoryHome(), 'nowhere/x')), /no run at/);
});

test('loadRun and saveRun round trip', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const { runDir } = createRun({ cwd: repo, request: 'round trip' });
  const run = loadRun(runDir);
  saveRun(runDir, { ...run, stage: 'locked', extra: { a: 1 } });
  const back = loadRun(runDir);
  assert.equal(back.stage, 'locked');
  assert.deepEqual(back.extra, { a: 1 });
  assert.equal(back.run_id, run.run_id);
});

test('a profile that is invalid JSON, or has only some sections, raises ProfileError', () => {
  const bad = tmpRepo({}, null);
  mkdirSync(join(bad, '.factory'), { recursive: true });
  writeFileSync(profilePath(bad), '{ not json');
  assert.throws(() => loadProfile(bad), (e) => e instanceof ProfileError && /not valid JSON/.test(e.message));
  const partial = tmpRepo({}, { branch: BASE_PROFILE.branch, ladder: BASE_PROFILE.ladder });
  assert.throws(() => loadProfile(partial), (e) => e instanceof ProfileError && e.missing.includes('checkers') && !e.missing.includes('branch'));
});

test('writeJsonAtomic leaves no temp file; proseComplete needs a final status line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fsx-'));
  const target = join(dir, 'x.json');
  writeJsonAtomic(target, { a: 1 });
  assert.deepEqual(readdirSync(dir), ['x.json']);
  assert.deepEqual(readJson(target), { a: 1 });
  const p = join(dir, 'design.md');
  writeFileSync(p, 'a\nstatus: done\n');
  assert.equal(proseComplete(p), true);
  writeFileSync(p, 'a\n');
  assert.equal(proseComplete(p), false);
  assert.equal(proseComplete(join(dir, 'missing.md')), false);
});

test('loadProfile fills default limits', () => {
  const repo = tmpRepo({}, { ...BASE_PROFILE, limits: {}, plan: undefined });
  const p = loadProfile(repo);
  assert.deepEqual(p.limits, { decisions: 3, repeats: 2, repair_rounds: 2, files_per_task: 8, tasks_at_once: 1, replans: 2, revivals: 1, reconcile: 1, strong_review_dependents: 3 });
  assert.equal(p.plan.design, true);
});

test('loadProfile rejects a protected path that is absolute or contains ..', () => {
  for (const bad of ['/etc', '../x', 'a/../b']) {
    const repo = tmpRepo({}, { ...BASE_PROFILE, protected: { paths: ['.github/', bad], commands: [] } });
    assert.throws(() => loadProfile(repo), (e) => e instanceof ProfileError && e.message.includes(bad));
  }
});

test('loadProfile rejects a protected.paths that is not an array', () => {
  const repo = tmpRepo({}, { ...BASE_PROFILE, protected: { paths: '.github/', commands: [] } });
  assert.throws(() => loadProfile(repo), (e) => e instanceof ProfileError && /protected\.paths/.test(e.message));
});

test('a pull_request template with a placeholder that is not a whole shell word is rejected, naming it', () => {
  for (const [tpl, name] of [
    ['gh pr create --title "{title}" --body-file {body}', '{title}'],
    ["gh pr create --title '{title}'", '{title}'],
    ['git push origin x{branch}', '{branch}'],
    ['gh pr create --body-file {body}.md', '{body}'],
    ['gh pr create {draft_flag};', '{draft_flag}'],
    ['gh pr create --base={base}', '{base}'],
  ]) {
    const repo = tmpRepo({ 'a.txt': 'x' }, { ...BASE_PROFILE, pull_request: tpl });
    assert.throws(() => loadProfile(tmpRepo({ 'a.txt': 'x' }, { ...BASE_PROFILE, pull_request: { command: tpl, base: 'main' } })), (e) => e instanceof ProfileError && e.message.includes(name), tpl);
    assert.throws(() => loadProfile(repo), (e) => e instanceof ProfileError && e.message.includes(name), tpl);
  }
  const ok = tmpRepo({ 'a.txt': 'x' }, { ...BASE_PROFILE, pull_request: '{title}' });
  assert.doesNotThrow(() => loadProfile(ok));
});

test('pull_request.skill names a plugin skill; a string profile has none; a bad name is rejected', () => {
  const load = (pr) => loadProfile(tmpRepo({ 'a.txt': 'x' }, { ...BASE_PROFILE, pull_request: pr }));
  assert.equal(load({ command: 'x', skill: 'ak-skills:open-pr' }).pull_request.skill, 'ak-skills:open-pr');
  assert.equal(load('x').pull_request.skill, null);
  assert.equal(load({ command: 'x' }).pull_request.skill, null);
  for (const bad of ['open pr', 'open-pr', 'A:b', '', 7]) {
    assert.throws(() => load({ command: 'x', skill: bad }), (e) => e instanceof ProfileError && e.message === 'profile pull_request.skill must name a plugin skill, as in plugin:skill', String(bad));
  }
});

test('init names the plugin checklist directory by absolute path', () => {
  const repo = tmpRepo({ 'a.txt': 'x' });
  const r = factory(['init', '--request', 'Checklists'], { cwd: repo });
  assert.equal(r.code, 0, r.stderr);
  const expected = join(dirname(fileURLToPath(import.meta.url)), '..', 'checklists');
  assert.equal(r.json.checklists, expected);
  assert.ok(isAbsolute(r.json.checklists));
  for (const n of ['experience', 'checks', 'technical']) assert.ok(existsSync(join(r.json.checklists, `${n}.md`)), n);
});

test('lock snapshots the profile into the run; after lock the repository profile no longer matters', async () => {
  const { seedRun, LOCKED, task, tasksFile } = await import('./helpers.mjs');
  const { sha256File } = await import('../lib/fsx.mjs');
  const { rmSync } = await import('node:fs');
  const repo = tmpRepo({ 'a.txt': 'x' });
  const runDir = seedRun(repo, { ...LOCKED, tasks: tasksFile([task('T-001')]) });
  const snap = join(runDir, 'profile.json');
  assert.deepEqual(readJson(snap), readJson(profilePath(repo)));
  assert.equal(loadRun(runDir).profile_digest, sha256File(snap));
  const before = factory(['next', '--run', runDir]);
  assert.equal(before.code, 0, before.stderr);
  // Editing, then deleting, the repository's profile changes nothing for the run.
  writeFileSync(profilePath(repo), JSON.stringify({ ...BASE_PROFILE, branch: { pattern: 'other/{run}', never_commit: [] }, protected: { paths: [], commands: [] } }));
  const edited = factory(['start', '--run', runDir]);
  assert.equal(edited.code, 0, edited.stderr);
  assert.match(edited.json.branch, /^factory\//);
  rmSync(profilePath(repo));
  const gone = factory(['next', '--run', runDir]);
  assert.equal(gone.code, 0, gone.stderr);
  assert.equal(before.json.action, 'exec');
  assert.equal(gone.json.agent, 'worker');
  // A missing or changed snapshot is an error that names it.
  writeFileSync(snap, JSON.stringify({ ...BASE_PROFILE, protected: { paths: [], commands: [] } }));
  const changed = factory(['next', '--run', runDir]);
  assert.notEqual(changed.code, 0);
  assert.match(changed.stderr, /profile\.json/);
  rmSync(snap);
  const missing = factory(['next', '--run', runDir]);
  assert.notEqual(missing.code, 0);
  assert.match(missing.stderr, /profile\.json/);
});

test('review.tasks defaults to "every", accepts "final", and refuses any other value', () => {
  assert.equal(loadProfile(tmpRepo({}, BASE_PROFILE)).review.tasks, 'every');
  assert.equal(loadProfile(tmpRepo({}, { ...BASE_PROFILE, review: { perspectives: [] } })).review.tasks, 'every');
  assert.equal(loadProfile(tmpRepo({}, { ...BASE_PROFILE, review: { tasks: 'final' } })).review.tasks, 'final');
  for (const bad of ['sometimes', 'Final', null, 1]) {
    assert.throws(() => loadProfile(tmpRepo({}, { ...BASE_PROFILE, review: { tasks: bad } })), (e) => e instanceof ProfileError && /review\.tasks must be "every" or "final"/.test(e.message));
  }
});

test('the profile a run reads after the lock carries the review.tasks default too', () => {
  const repo = tmpRepo({}, { ...BASE_PROFILE, review: { perspectives: [] } });
  const runDir = seedRun(repo, LOCKED);
  assert.equal(loadRunProfile(runDir, loadRun(runDir)).review.tasks, 'every');
});
