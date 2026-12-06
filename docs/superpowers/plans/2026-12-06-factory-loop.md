# Factory Loop Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship `factory`, a dependency-free Node command-line tool plus two skills, six agents and one hook inside the `ak-skills` plugin, that takes an approved spec to a pull request with script-written evidence.

**Architecture:** One CLI (`ak-skills/factory/cli.mjs`) owns facts, counting and the order of work. Every verb is a small module under `factory/lib/`. All state is files in a run folder outside the repository; `next` derives where a run stands from which files exist. Skills and agents are thin: they call the tool and pass packet paths.

**Tech Stack:** Node 20+ (ESM `.mjs`, `node:test`, `node:assert/strict`, `node:child_process`, `node:crypto`), git, Claude Code plugin files (Markdown, JSON). No npm dependencies, no `package.json`.

**Spec:** `docs/superpowers/specs/2026-12-05-factory-loop-design.html` (read it first; section numbers below refer to it).

## Global Constraints

- No dependencies. Only Node built-ins. No `package.json`, no build step.
- Everything ships under `ak-skills/` (the plugin root). Tests live in `ak-skills/factory/test/`.
- Run all tests with `node --test ak-skills/factory/test/*.test.mjs`. One file with `node --test ak-skills/factory/test/<name>.test.mjs`.
- JSON files are written in one step: write `<path>.tmp-<pid>`, then rename. A JSON file that exists is complete.
- Prose files written by agents (`design.md`) are complete only if their last non-empty line starts with `status:`.
- The tool's home directory is `process.env.FACTORY_HOME`, else `~/.factory`. Tests always set `FACTORY_HOME` to a temp directory. Runs live in `<home>/runs/<repo>/<run-id>/`, worktrees in `<home>/worktrees/<repo>/<run-id>/`, session bindings in `<home>/sessions/<session_id>.json`.
- Ids are never reused or renumbered: `R-n` spec sections, `A-n` design sections, `S-n` scenarios, `G-n` gaps, `C-n` task-level checks, `T-nnn` tasks (three digits), `D-n` decisions.
- Check results are exactly `pass`, `fail`, `blocked`, `flaky`. A command checker signals blocked with exit code 75.
- End states are exactly `verified`, `needs-human`, `blocked`.
- The tool never edits any Claude Code settings file.
- This repository is public. No name, path or detail of any private repository appears in code, tests, fixtures or docs.
- Work on a feature branch (`factory-loop`), never on `main`. Commit after each task.
- Every state-changing verb prints one JSON object on stdout as its last line. Human-readable notes go to stderr.
- Unknown fields in scenarios, tasks and the profile are preserved and ignored, never rejected. The spec reserves fields for judged checks and mockups that a later build will use.
- The plugin's `bin/` directory is on the Bash tool's PATH while the plugin is enabled, so skills and printed commands call the tool as `factory`. Tests call `node ak-skills/factory/cli.mjs`.
- Plugin agents are dispatched as `ak-skills:<name>`. The Agent tool's `model` parameter takes an alias (`haiku`, `sonnet`, `opus`, `fable`) and overrides the agent file.

## Review Focus

1. **A check command hangs.** Expected: it is killed at the checker's `timeout_s`, its whole process group dies, and the result is `fail` with reason `timeout`. Test in Task 5.
2. **A changed file has a space in its name, or is a rename.** Expected: `audit` reports the real path(s), old and new, and judges each against `touches`. Test in Task 4.
3. **A task's `touches` contains `../x`, an absolute path or `./a/`.** Expected: `validate tasks` rejects escapes and absolute paths, and treats `./a/` as `a/`. Test in Task 3.
4. **An agent's result is JSON wrapped in prose, or malformed.** Expected: `record` extracts one JSON object if there is exactly one, otherwise exits 1 with a message naming the missing field, and writes no file. Test in Task 7.
5. **The process dies between `git commit` and writing `done.json`.** Expected: the next `commit` finds the existing commit by its `Factory-Task:` trailer and writes `done.json` without committing twice. Test in Task 7.

## File Structure

```
ak-skills/
  .claude-plugin/plugin.json        modify: description, version 1.1.0
  bin/factory                       launcher: exec node ../factory/cli.mjs "$@"
  factory/
    cli.mjs                         argv parsing, verb dispatch, exit codes
    lib/fsx.mjs                     atomic writes, hashing, prose status line
    lib/runs.mjs                    run folder, run.json, run resolution
    lib/profile.mjs                 load and validate .factory/profile.json
    lib/spec.mjs                    spec/design sections, scenarios, gaps, validate spec
    lib/lock.mjs                    lock and verify
    lib/tasks.mjs                   tasks.json, validate tasks
    lib/git.mjs                     worktree, changed files, commit, patch
    lib/audit.mjs                   changed files against touches and protected paths
    lib/check.mjs                   run checkers, evidence, fingerprint
    lib/packet.mjs                  worker, review, planner and decider packets
    lib/record.mjs                  typed agent results into files
    lib/commit.mjs                  approve or park a task
    lib/next.mjs                    the routing state machine
    lib/gate.mjs                    end state, outstanding.md, pr-body.md
    lib/status.mjs                  one-screen summary
    lib/md.mjs                      small Markdown to HTML converter
    lib/diagram.mjs                 sequence and graph SVG
    lib/render.mjs                  spec.html
    lib/guard.mjs                   pre-tool-use decision
    lib/permissions.mjs             allow rules to print
    checklists/experience.md  checks.md  technical.md
    test/helpers.mjs                temp repo, CLI runner, seeded runs
    test/*.test.mjs                 one file per lib module, plus runs.test.mjs
    test/fixtures/*.mjs             whole-run fixtures with scripted stand-in agents
    test/drive.mjs                  runs the next/dispatch loop with stand-ins
  agents/  searcher.md spec-reviewer.md planner.md worker.md reviewer.md decider.md
  skills/factory-spec/SKILL.md  skills/factory-run/SKILL.md
  hooks/hooks.json
  factory/tools/grade-run.mjs  grade-plan.mjs  plan-arms.mjs
  evals/                            plugin eval cases, one directory per case
.factory/profile.json               this repository's own lens, for dogfooding
```

## Shared shapes (used by several tasks)

```js
// run.json
{ run_id, repo, repo_root, base_commit, base_branch, profile_digest,
  stage: 'spec'|'locked'|'run'|'done', branch: null|string, worktree: null|string,
  end_state: null|'verified'|'needs-human'|'blocked', halt: null|{reason, detail}, created }

// .factory/profile.json  (required unless marked optional)
{ branch: { pattern: 'factory/{run}', never_commit: ['main'] },
  ladder: ['haiku', 'sonnet', 'opus'],                       // worker model per rung
  models: { strong: 'opus', small: 'haiku' },                // optional; planner, reviewer, decider use strong
  limits: { tasks_at_once: 1, decisions: 3, repeats: 2, repair_rounds: 2, files_per_task: 8 },
  plan: { design: true },                                    // optional, default true
  review: { perspectives: [] },                              // optional: [{name, checklist}]
  checkers: { cmd: { cmd: '{ref}', env: null, timeout_s: 600, alone: false } },
  standing: [ { id: 'tests', checker: 'cmd', ref: 'node --test', paths: ['src/'] } ],
  environments: { local: { start: '', stop: '', health: '', recover: '' } },
  protected: { paths: ['.github/'], commands: ['git push', 'gh pr merge'] },
  context: null,                                             // optional command
  pull_request: 'git push -u origin {branch} && gh pr create --title {title} --body-file {body} {draft_flag}' }

// scenarios.json: array of
{ id, title, kind: 'happy'|'sad'|'edge'|'state', given, when, then: [string],
  check: { checker, ref }, red_first: boolean, artifact: 'evidence/S-n.json' }

// tasks.json
{ checks: [ { id: 'C-1', checker, ref } ],
  tasks: [ { id, title, cites: [id], touches: [path], checks: [id], after: [id],
             start: 1, role: 'build'|'check', repairs: null|'S-n', round: null|n } ],
  not_built: [ { scenario: 'S-n', reason } ] }

// Finding (validate verbs)
{ code, id, message }

// Action (printed by next, and as the "next" field of every state-changing verb)
{ action: 'dispatch', agent, model, packet, task: null|id, attempt: null|n, after: string }
{ action: 'exec', command: string, timeout_s: number }
{ action: 'open_pr', draft: boolean, body: path, command: string }
{ action: 'done', state }
{ action: 'refuse', reason, files: [string] }               // exit code 1
```

Command checker template variables: `{id}` (scenario or check id), `{ref}`, `{artifacts}` (absolute directory), `{worktree}`. Pull request template variables: `{branch}`, `{title}` (shell-quoted, the first line of `request.md`), `{body}` (path to `pr-body.md`), `{draft_flag}` (`--draft` or empty).

---

### Task 1: Scaffold, file helpers, profile, `init`

**Files:**
- Create: `ak-skills/factory/cli.mjs`, `lib/fsx.mjs`, `lib/runs.mjs`, `lib/profile.mjs`, `lib/git.mjs` (first functions), `test/helpers.mjs`, `test/runs.test.mjs`, `ak-skills/bin/factory`

**Interfaces:**
- Produces:
  - `fsx`: `readJson(path): any|null`, `writeJsonAtomic(path, value): void`, `writeTextAtomic(path, text): void`, `sha256File(path): string`, `proseComplete(path): boolean`, `appendLine(path, line): void`
  - `git`: `git(cwd, ...args): string` (trimmed stdout, throws on non-zero), `head(cwd): string`
  - `runs`: `factoryHome(): string`, `createRun({cwd, request}): {runId, runDir}`, `resolveRun(flagOrEnv): string` (accepts a run id or a path; reads `--run`, else `FACTORY_RUN`), `loadRun(runDir)`, `saveRun(runDir, run)`
  - `profile`: `loadProfile(repoRoot): Profile` (fills optional sections and missing `limits` keys with the defaults above; throws `ProfileError` with `.missing: string[]`), `REQUIRED_SECTIONS`
  - `cli`: `factory init --request <text>` prints `{run_id, run_dir}`
  - `helpers`: `tmpHome()`, `tmpRepo(files, profile = BASE_PROFILE)` (git init, one commit; `profile === null` writes none), `factory(args, {cwd, input, env}) -> {code, stdout, stderr, json}` (json = last stdout line parsed), `BASE_PROFILE`, `seedRun(repo, parts)` (added to in later tasks)

- [ ] **Step 1: Write the failing tests** in `test/runs.test.mjs`

```js
test('init refuses a repository with no profile and names every required section', () => {
  const repo = tmpRepo({ 'a.txt': 'x' }, null);
  const r = factory(['init', '--request', 'add a thing'], { cwd: repo });
  assert.equal(r.code, 1);
  for (const s of ['branch','ladder','limits','checkers','standing','environments','protected','pull_request'])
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
});
test('two inits in the same second get different run ids', () => { /* call twice, assert run_id differs */ });
test('writeJsonAtomic leaves no temp file; proseComplete needs a final status line', () => {
  /* write, list dir -> only the target; 'a\nstatus: done\n' -> true; 'a\n' -> false; missing file -> false */
});
test('loadProfile fills default limits', () => {
  /* profile with limits: {} -> decisions 3, repeats 2, repair_rounds 2, files_per_task 8, tasks_at_once 1; plan.design true */
});
```

- [ ] **Step 2: Run** `node --test ak-skills/factory/test/runs.test.mjs`. Expected: FAIL, modules not found.
- [ ] **Step 3: Implement** the interfaces above. Run id is `YYYYMMDD-HHMMSS-<slug>` where slug is the first four words of the request, lower-cased, joined by `-`, non-alphanumerics dropped; if the directory exists append `-2`, `-3`. `repo` is the basename of the repository root. `profile_digest` is the sha256 of the profile file. `cli.mjs` parses `--flag value` pairs and positionals, dispatches on the first positional, catches errors, prints the message to stderr and exits 1. `bin/factory` is a two-line `#!/bin/sh` launcher, mode 755.
- [ ] **Step 4: Run** the test file. Expected: PASS.
- [ ] **Step 5: Commit** `feat(factory): scaffold, profile and init`.

### Task 2: Spec, scenarios, gaps, `validate spec`, `lock`

**Files:**
- Create: `lib/spec.mjs`, `lib/lock.mjs`, `test/spec.test.mjs`
- Modify: `cli.mjs`, `test/helpers.mjs`

**Interfaces:**
- Consumes: `fsx`, `runs`, `profile`.
- Produces:
  - `parseSections(markdown, letter: 'R'|'A'): Map<id, {id, title, text}>`. A section starts at a heading of level 2 or 3 whose text begins with the id (`## R-4 Withdraw`) and runs to the next heading of the same or higher level. `text` includes the heading line.
  - `designServes(text): string[]` and `designFiles(text): string[]`, from lines `Serves: S-1, S-3` and `Files: a/b.js, c/` inside a design section.
  - `loadScenarios(runDir): Scenario[]`
  - `validateSpec(runDir, profile): Finding[]`
  - `loadGaps(runDir): Gap[]`, `addGaps(runDir, perspective, gaps): string[]`, `closeGap(runDir, id, by, reason): void`, `openBlocking(runDir): Gap[]`. Gap: `{id, perspective, about, missing, default, blocks, state: 'open'|'closed', closed_by: null|'spec-changed'|'default'|'out-of-scope', reason}`. A gap added with `blocks: false` is stored closed with `closed_by: 'default'`.
  - `lockRun(runDir, profile): Lock` (throws `LockRefused` with `.findings` and `.gaps`), `verifyLock(runDir): {ok, changed: string[]}`. `lock.json` is `{files: {'spec.md': sha, 'scenarios.json': sha, 'design.md': sha}, locked_at}`; `design.md` is included only when it exists. Locking sets `run.stage = 'locked'`.
  - CLI: `factory validate spec --run R` (prints `{ok, findings}`; exit 1 when not ok), `factory gap close <G-id> --by <how> --reason <text> --run R`, `factory lock --run R`.
  - `helpers.seedRun(repo, {spec, scenarios, design, gaps, lock})` writes those files into a new run and optionally locks it; returns `runDir`. Also the constants `SPEC` (two sections, `R-1` and `R-2`), `S1` and `S2` (valid scenarios on checker `cmd`), `DESIGN` (one `A-1` section serving `S-1` and `S-2`, ending in a status line) and `LOCKED = {spec: SPEC, scenarios: [S1], design: DESIGN, lock: true}`.

Finding codes from `validateSpec`: `scenario-missing-field` (no id, empty `then`, no `check.checker`, no `artifact`), `duplicate-id`, `unknown-checker` (not a key of `profile.checkers`), `design-unfinished` (`design.md` exists without a status line), `scenario-not-in-design` (design exists and no section's `Serves:` names the scenario), `design-missing` (`profile.plan.design` is true and there is no `design.md`).

- [ ] **Step 1: Write the failing tests**

```js
test('S-4: a scenario with no check fails validate and lock refuses', () => {
  const run = seedRun(repo, { spec: SPEC, scenarios: [{ ...S1, check: undefined }], design: DESIGN });
  const v = factory(['validate', 'spec', '--run', run]);
  assert.equal(v.code, 1);
  assert.deepEqual(v.json.findings.map(f => [f.code, f.id]), [['scenario-missing-field', 'S-1']]);
  assert.equal(factory(['lock', '--run', run]).code, 1);
  assert.equal(existsSync(join(run, 'lock.json')), false);
});
test('S-17: a scenario no design section serves is named', () => {
  /* two scenarios, design Serves only S-1 -> finding ['scenario-not-in-design','S-2']; lock exits 1 */
});
test('S-21: lock refuses while a blocking gap is open, then succeeds once closed', () => {
  const run = seedRun(repo, { spec: SPEC, scenarios: [S1], design: DESIGN,
    gaps: [{ perspective: 'experience', about: 'R-1', missing: 'no empty state', default: 'show "No requests"', blocks: true }] });
  const a = factory(['lock', '--run', run]);
  assert.equal(a.code, 1); assert.match(a.stderr, /G-1/);
  assert.equal(factory(['gap', 'close', 'G-1', '--by', 'spec-changed', '--reason', 'added S-2', '--run', run]).code, 0);
  assert.equal(factory(['lock', '--run', run]).code, 0);
});
test('a non-blocking gap is stored closed by default', () => { /* addGaps with blocks:false -> state closed, closed_by default */ });
test('verifyLock names a file changed after the lock', () => {
  /* lock, append a byte to scenarios.json -> {ok:false, changed:['scenarios.json']}; same for design.md */
});
test('parseSections returns full text for cited ids only', () => {
  /* '## R-1 A\na\n### R-2 B\nb\n## R-3 C\nc' -> R-1 text contains 'a' and the R-2 subsection; R-3 text is '## R-3 C\nc' */
});
test('with plan.design false, lock succeeds with no design.md', () => {});
```

- [ ] **Step 2: Run** `node --test ak-skills/factory/test/spec.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** the interfaces above.
- [ ] **Step 4: Run** the test file. Expected: PASS.
- [ ] **Step 5: Commit** `feat(factory): spec validation, gaps and lock`.

### Task 3: `validate tasks`

**Files:**
- Create: `lib/tasks.mjs`, `test/tasks.test.mjs`
- Modify: `cli.mjs`, `test/helpers.mjs` (`seedRun` accepts `tasks`; add `task(id, overrides)`, which returns a valid build task citing `R-1` with `checks: ['S-1']`, and `tasksFile(tasks, extra)`)

**Interfaces:**
- Consumes: `spec.loadScenarios`, `spec.parseSections`, `profile`.
- Produces: `loadTasks(runDir): TasksFile`, `normalizeTouch(p): string` (drops a leading `./`; throws on absolute paths and on any `..` segment), `pathsOverlap(a, b): boolean` (equal, or one is a directory prefix of the other; a directory entry ends in `/`), `matchesTouches(file, touches): boolean`, `dependsOn(tasks, a, b): boolean` (transitive `after`), `validateTasks(runDir, profile): {errors: Finding[], warnings: Finding[]}`, CLI `factory validate tasks --run R` (prints `{ok, errors, warnings, next}`; `next` is filled from Task 8 on).

Error codes: `unknown-ref` (an id in `cites`, `checks` or `after` that does not exist), `missing-touches`, `bad-touch` (escape or absolute path), `cycle`, `scenario-uncovered` (a scenario that is in no task's `checks` and not in `not_built`), `overlap` (two tasks, neither depending on the other, whose `touches` overlap; message names both ids), `red-first-unchecked` (a `red_first` scenario listed by a build task with no `check`-role task listing it among that build task's transitive `after`), `build-touches-test` (a build task's `touches` overlap the `touches` of a check task that lists the same scenario). Warning code: `oversize` (more `touches` entries than `limits.files_per_task`).

- [ ] **Step 1: Write the failing tests**

```js
test('S-11: two unordered tasks sharing a write path fail, and both are named', () => {
  const t = tasksFile([task('T-001', { touches: ['src/a/'] }), task('T-002', { touches: ['src/a/x.js'] })]);
  const r = factory(['validate', 'tasks', '--run', seedRun(repo, { ...LOCKED, tasks: t })]);
  assert.equal(r.code, 1);
  const f = r.json.errors.find(e => e.code === 'overlap');
  assert.match(f.message, /T-001/); assert.match(f.message, /T-002/);
});
test('the same two tasks pass when one is after the other', () => {});
test('a scenario in no task and not in not_built is uncovered', () => {});
test('a dependency cycle is reported', () => {});
test('a red-first scenario built with no earlier check task is rejected', () => {});
test('a build task may not touch its check task\'s test paths', () => {});
test('Review Focus 3: ../x and /abs are bad-touch; ./a/ equals a/', () => {
  assert.throws(() => normalizeTouch('../x')); assert.throws(() => normalizeTouch('/abs'));
  assert.equal(normalizeTouch('./a/'), 'a/');
});
test('more touches than files_per_task is a warning, not an error', () => {});
```

- [ ] **Step 2: Run** `node --test ak-skills/factory/test/tasks.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.** Detect cycles with a depth-first walk over `after`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(factory): validate tasks`.

### Task 4: Git worktree, `start`, `audit`

**Files:**
- Create: `lib/audit.mjs`, `test/git.test.mjs`
- Modify: `lib/git.mjs`, `cli.mjs`

**Interfaces:**
- Consumes: `runs`, `profile`, `tasks.matchesTouches`, `lock.verifyLock`.
- Produces:
  - `git.changedFiles(worktree): string[]` (every path that differs from `HEAD`, tracked or untracked; a rename yields both paths; uses `git status --porcelain=v1 -z -uall`)
  - `git.createWorktree(repoRoot, branch, baseCommit, dir): void`, `git.diffOf(worktree, paths): string`
  - `startRun(runDir): {branch, worktree}`: branch is `profile.branch.pattern` with `{run}` replaced by the run id; refuses when stage is not `locked` or the branch is in `never_commit`; worktree is `<home>/worktrees/<repo>/<run-id>`; sets `run.stage = 'run'`. Calling it again when the worktree exists returns the same values.
  - `auditTask(runDir, taskId): {ok, outside: string[], protected: string[], lock_ok: boolean}`: `outside` are changed files not matched by the task's `touches`; `protected` are changed files under any `profile.protected.paths` entry.
  - CLI `factory start --run R`.

- [ ] **Step 1: Write the failing tests**

```js
test('start creates a branch and worktree from the base commit and is repeatable', () => {
  /* seed locked run; start -> branch 'factory/<run-id>', worktree exists, head(worktree) === base; second start returns same */
});
test('start refuses before the lock', () => {});
test('audit passes when every changed file is inside touches', () => {});
test('audit lists a file outside touches', () => {
  /* task touches ['src/']; write test/a.test.js in worktree -> {ok:false, outside:['test/a.test.js']} */
});
test('audit lists a protected path even when touches allows it', () => {});
test('Review Focus 2: a file with a space and a rename are both reported exactly', () => {
  /* create 'src/my file.js'; git mv tracked a.txt -> b.txt; changedFiles includes 'src/my file.js', 'a.txt', 'b.txt' */
});
test('audit reports lock_ok false when scenarios.json changed after the lock', () => {});
```

- [ ] **Step 2: Run** `node --test ak-skills/factory/test/git.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(factory): worktree start and audit`.

### Task 5: `check`

**Files:**
- Create: `lib/check.mjs`, `test/check.test.mjs`
- Modify: `cli.mjs`

**Interfaces:**
- Consumes: `git`, `audit.auditTask`, `tasks`, `spec.loadScenarios`, `profile`.
- Produces:
  - `runChecker(profile, check: {id, checker, ref}, ctx: {worktree, artifactsDir, logPath, expect: 'pass'|'fail'}): {id, result, exit, ms, reran, reason: null|string, log, fingerprint}`
  - `fingerprint(id, exit, output): string`
  - `checkTask(runDir, taskId, attempt): ChecksFile`, written to `tasks/<T>/checks-<n>.json`:
    `{task, attempt, commit, dirty, results: [...], standing: [...], audit, verdict: 'pass'|'fail'|'blocked', fingerprint}`
  - `checkFinal(runDir, round): FinalFile`, written to `final/round-<r>.json`: `{round, commit, results: [...], standing: [...], verdict}`
  - Evidence file `evidence/<S>.json`: `{scenario, result, commit, dirty, final: boolean, time, exit, log}`; the artifacts directory is `evidence/<S>/`.
  - CLI `factory check <T-id> --attempt n --run R` and `factory check --final --run R`. Prints `{verdict, summary, next}`; `summary` holds, for each non-passing check, its id and the last 20 lines of output.

Rules:
1. The command is the checker's `cmd` with template variables replaced, run with `sh -c` in the worktree, in its own process group, output streamed to the log file (never held whole in memory).
2. Exit 0 is `pass`. Exit 75 is `blocked`. Anything else is `fail`. Exceeding `timeout_s` kills the process group and is `fail` with `reason: 'timeout'`.
3. On `fail` with `expect: 'pass'`, run once more immediately; if that passes the result is `flaky` and `reran` is true.
4. On `blocked`, if the checker's `env` names an environment with a non-empty `recover` command, run it once and run the check once more.
4a. Before the first checker that names an environment in one `check` invocation, run that environment's `health` command if it is non-empty. On non-zero run `start`, then `health` again. On non-zero run `recover`, then `health`. If it is still non-zero, every checker that needs that environment is `blocked` without being run.
5. For a `check`-role task, each scenario check runs with `expect: 'fail'` when the scenario is `red_first`. A `fail` is then the wanted result and is recorded as `result: 'fail', reason: 'red'` with no rerun. A `pass` makes the task verdict `fail` with `reason: 'passes-before-build'`.
6. Standing checks run when any changed file is under one of their `paths` (all of them in the final pass).
7. Task verdict: `blocked` if any result is blocked; else `fail` if any result is an unwanted fail, a `passes-before-build`, or the audit is not ok; else `pass`. `flaky` counts as pass.
8. `fingerprint(id, exit, output)` is the sha1 of the id, the exit code and the last 20 output lines after replacing every run of digits with `#` and the worktree path with `<wt>`. The file-level `fingerprint` is the sha1 of the sorted fingerprints of the non-passing results plus the sorted `audit.outside` list.
9. `dirty` is true when `changedFiles` is non-empty at the time of the run.

- [ ] **Step 1: Write the failing tests** (checkers in tests are shell commands such as `test -f wired.txt`, `exit 75`, `sleep 5`)

```js
test('exit 0, 1 and 75 map to pass, fail and blocked', () => {});
test('a failure that passes on the immediate rerun is flaky and counts as pass', () => {
  /* checker cmd: 'test -f .once || { touch .once; exit 1; }' -> result 'flaky', reran true, task verdict 'pass' */
});
test('S-10: a red-first check that passes before the build fails the check task', () => {
  /* role check task, scenario red_first true, checker 'true' -> verdict 'fail', results[0].reason 'passes-before-build' */
});
test('a red-first check that fails is the wanted result for a check task', () => {
  /* checker 'false' -> verdict 'pass', results[0].reason 'red', reran false */
});
test('blocked runs the recovery command once and tries again', () => {
  /* recover: 'touch .up'; checker: 'test -f .up || exit 75' -> pass. With recover '' -> blocked */
});
test('Review Focus 1: a hanging command is killed at timeout_s and its children die', () => {
  /* timeout_s 1, cmd 'sleep 30 & sleep 30' -> result fail, reason timeout, ms < 5000, no sleep left in the group */
});
test('the same failure twice gives the same fingerprint despite different timings', () => {
  assert.equal(fingerprint('S-1', 1, 'took 12ms\nat /wt/a.js:10'), fingerprint('S-1', 1, 'took 931ms\nat /wt/a.js:27'));
});
test('a standing check runs only when a changed file is under its paths', () => {});
test('an unhealthy environment is started once; if health still fails its checks are blocked unrun', () => {});
test('check --final writes evidence at head for every scenario with final true and dirty false', () => {});
test('an audit failure makes the task verdict fail even when every check passes', () => {});
```

- [ ] **Step 2: Run** `node --test ak-skills/factory/test/check.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** the rules above. Use `spawn` with `detached: true` and kill with `process.kill(-pid, 'SIGKILL')`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(factory): check`.

### Task 6: `packet`

**Files:**
- Create: `lib/packet.mjs`, `test/packet.test.mjs`
- Modify: `cli.mjs`

**Interfaces:**
- Consumes: `spec.parseSections`, `spec.loadScenarios`, `tasks`, `git.diffOf`, `git.changedFiles`, `fsx`.
- Produces (each returns the path it wrote):
  - `buildWorkerPacket(runDir, taskId, attempt, {rung, note} = {}): string` writes `tasks/<T>/packet-<n>.md`. `rung` defaults to the task's `start`. The file's first line is `<!-- rung: <n> -->`. `note`, when given, is added under `Rung`.
  - `buildReviewPacket(runDir, taskId, attempt): string` writes `tasks/<T>/review-packet-<n>.md`
  - `buildPlannerPacket(runDir, mode: 'design'|'tasks'|'repair', extra?): string` writes `planner-<mode>[-<round>].md`
  - `buildDeciderPacket(runDir, what: {kind: 'stuck', taskId} | {kind: 'triage', round}): string`
  - CLI `factory packet <T-id> --attempt n [--rung g] [--review] --run R` and `factory packet --planner design --run R`, each printing `{packet}`.

Worker packet sections, in this order, each under a `##` heading: `Task` (the task entry as JSON, copied exactly); `Working tree` (worktree path, branch, base commit, and the line "Confirm the branch and base commit before editing. Write only under the paths in touches."); `Rung` (the model name; on a retry also "Uncommitted work from the previous attempt is in the tree. Build on it."); `Spec` (each cited `R-`, `A-` and `S-` id in full; a scenario is rendered as its JSON); `Checks` (each check id with its resolved command); `Facts` (entries of `facts.json` recorded by tasks named in `after`); `Earlier attempts` (retries only: every earlier `review-k.json` and the `summary` of every earlier failing `checks-k.json`, in full); `Decisions` (any decision recorded for this task); `Report` (the path `tasks/<T>/report-<n>.json` and the report shape from spec section 6).

Review packet: `Task`, `Working tree`, `Spec`, `Checks`, then `Diff` (`git diff HEAD` limited to `touches`, plus the content of untracked files under `touches`), `Changed outside touches` (a list), `Check results` (the checks file for this attempt), `Return` (the review shape). It never includes `report-<n>.json` or any text from it.

Planner and decider packets list file paths to read (they have read tools) plus the mode's instruction and return shape: `design` lists `spec.md`, `scenarios.json`, `grounding.md`, and names `design.md` as the file to write with one `## A-n` section per change, each with a `Serves:` and a `Files:` line, ending with `status:`. When `profile.context` is set, the `design` packet also says to run that command with the candidate file paths as arguments and to read the documents it prints. `tasks` adds `design.md` and the tasks.json shape, the size rule and the checks-first rule from spec section 6. `repair` adds `final/triage-<r>.json` and says to append tasks with `repairs` set to the scenario and `round` set to `r`. Decider `stuck` lists the task folder; `triage` lists `final/round-<r>.json`, its logs and the list of paths changed since the base commit.

- [ ] **Step 1: Write the failing tests**

```js
test('S-13: a packet for a task citing two of ten spec sections holds those two in full and none of the others', () => {
  /* spec with R-1..R-10, each body 'BODY-<n>'; task cites R-2, R-7 -> packet includes BODY-2, BODY-7; excludes the other eight */
});
test('S-12: a review packet holds the diff, cited spec text and check results, and nothing from the worker report', () => {
  /* report-1.json contains the marker 'WORKER-SAYS-XYZ' in changed[], could_not_do[] and facts[] -> marker absent;
     diff of a touched file present; checks verdict present */
});
test('a retry packet carries every earlier review and failing check summary', () => {});
test('facts come only from tasks named in after', () => {});
test('a design section cited by a task is copied in full', () => {});
```

- [ ] **Step 2: Run** `node --test ak-skills/factory/test/packet.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.** Packets are assembled by string concatenation of file content. No summarising, no truncation.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(factory): packets`.

### Task 7: `record` and `commit`

**Files:**
- Create: `lib/record.mjs`, `lib/commit.mjs`, `test/record.test.mjs`
- Modify: `cli.mjs`

**Interfaces:**
- Consumes: `fsx`, `git`, `tasks`, `spec.addGaps`, `audit`.
- Produces:
  - `extractJson(text): object` (the text itself if it parses; else the single fenced `json` block; else the single outermost `{...}`; throws if none or more than one candidate)
  - `recordResult(runDir, kind, opts, text): {file}` for kinds:
    - `review` (`--task`, `--attempt`): `{verdict: 'approve'|'request-changes'|'open-question', findings: [{cites, change, repeats?: boolean}], question?}` to `tasks/<T>/review-<n>.json`
    - `decision` (`--task`): `{cause: 'code'|'check'|'environment'|'spec-gap', action: 'decide'|'park'|'halt', text, rejected: [string]}` to `tasks/<T>/decision-<j>.json`; when the action is `decide` also appends `## D-<n>` with the task id, text and rejected options to `decisions.md`
    - `triage` (`--round`): `{items: [{scenario, cause, action: 'repair'|'decide'|'park'|'halt', where: [string], text}]}` to `final/triage-<r>.json`; `decide` items append to `decisions.md`
    - `gaps` (`--perspective`): `{gaps: [{about, missing, default, blocks}]}` through `addGaps`
    - `planner` (`--mode`): `{questions: [string], needs: [string], status}` to `planner-<mode>-result.json`
  - `approveTask(runDir, taskId): {commit}`: stages only changed files matched by `touches`, commits with message `<T-id>: <title>` and trailers `Factory-Run: <run-id>` and `Factory-Task: <T-id>`, writes `tasks/<T>/done.json` `{state: 'approved', commit}`, merges the last report's `facts` into `facts.json` under the task id, appends one line to `log.jsonl`.
  - `parkTask(runDir, taskId, reason): {parked: string[]}`: saves all uncommitted changes (tracked and untracked) to `tasks/<T>/parked.patch`, restores the tree to `HEAD`, writes `done.json` `{state: 'parked', reason}` for the task and for every task that depends on it (reason `depends on <T>`), appends log lines.
  - `log.jsonl` line: `{task, role, state, start_rung, final_rung, attempts, files, context_missing_empty, audit_failed, tokens: null}`
  - CLI `factory record <kind> [flags] --run R` (reads the result from `--from <file>` or stdin), `factory commit <T-id> [--park --reason <text>] --run R`. Both print `{..., next}`.

- [ ] **Step 1: Write the failing tests**

```js
test('Review Focus 4: record accepts JSON wrapped in prose, and rejects a bad verdict without writing', () => {
  const ok = factory(['record','review','--task','T-001','--attempt','1','--run',run], { input: 'Here it is:\n```json\n{"verdict":"approve","findings":[]}\n```' });
  assert.equal(ok.code, 0);
  const bad = factory(['record','review','--task','T-001','--attempt','2','--run',run], { input: '{"verdict":"lgtm","findings":[]}' });
  assert.equal(bad.code, 1); assert.match(bad.stderr, /verdict/);
  assert.equal(existsSync(join(run,'tasks/T-001/review-2.json')), false);
});
test('a decide decision is appended to decisions.md as D-1 with its rejected options', () => {});
test('approve commits only files inside touches, with both trailers, and records facts and a log line', () => {
  /* worktree has src/a.js (in touches) and a stray notes.txt -> commit contains src/a.js only;
     git log -1 --format=%B matches /Factory-Task: T-001/; facts.json['T-001'] equals report facts; log.jsonl has 1 line */
});
test('Review Focus 5: commit after a crash finds the existing commit and does not commit twice', () => {
  /* approveTask, delete done.json, approveTask again -> same sha, commit count unchanged */
});
test('park saves a patch, cleans the tree and parks dependents', () => {
  /* T-002 after T-001; change files; park T-001 -> changedFiles empty; parked.patch contains the change;
     done.json for T-001 and T-002 are parked; T-003 (independent) has no done.json */
});
```

- [ ] **Step 2: Run** `node --test ak-skills/factory/test/record.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.** For the patch: `git add -A`, `git diff --cached --binary HEAD` to the file, `git reset --hard HEAD`, `git clean -fd`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(factory): record and commit`.

### Task 8: `next`

**Files:**
- Create: `lib/next.mjs`, `test/next.test.mjs`
- Modify: `cli.mjs` (`factory next`, and every state-changing verb appends `next: nextAction(runDir)` to its JSON), `test/helpers.mjs` (`fakeAttempt(run, task, n, {report, checks, review})` writes those files directly)

**Interfaces:**
- Consumes: everything above.
- Produces: `nextAction(runDir): Action`; `taskState(runDir, task): {state: 'pending'|'approved'|'parked', attempt, rung, exhausted}`; CLI `factory next --run R [--resume]`. `--resume` clears `run.halt` and deletes any checks file whose verdict is `blocked`.

`nextAction` is a function of the run folder, the profile and the worktree. It builds any packet it names. Evaluate these rules in order and return the first that applies:

| # | Condition | Action |
|---|---|---|
| 0 | the dispatch about to be returned has already been returned three times with no new file since (tracked in `actions.jsonl`, one line per dispatch returned) | set `run.halt = {reason: 'stuck', detail}`; `exec factory gate` |
| 1 | `verifyLock` not ok | `refuse`, reason `lock changed`, `files` = changed files |
| 2 | `run.end_state` set | `done` |
| 3 | `run.halt` set | `exec factory gate` |
| 4 | stage is `locked` | `exec factory start` |
| 5 | no `tasks.json` | dispatch `planner` with the `tasks` packet; `after`: `factory validate tasks` |
| 6 | `validateTasks` has errors | `factory validate tasks` appends `{ok}` to `plan-attempts.jsonl` on every call; if the last three lines are all failures, set `run.halt = {reason: 'plan'}` and go to rule 3; else dispatch `planner` again with the errors appended to its packet |
| 7 | a task is in progress or ready (first in file order with no `done.json` whose `after` are all approved) | the task rules below |
| 8 | no ready task but some task has no `done.json` (its dependencies are parked) | park it (`exec factory commit <T> --park --reason "depends on parked task"`) |
| 9 | no `final/round-<r>.json` for the current round | `exec factory check --final` |
| 10 | the round's verdict is `pass` | `exec factory gate` |
| 11 | the round's verdict is `blocked` | set `run.halt = {reason: 'blocked'}`; `exec factory gate` |
| 12 | the round failed and no `final/triage-<r>.json` | if rounds used < `limits.repair_rounds`, dispatch `decider` with the `triage` packet; `after`: `factory record triage --round r`. Otherwise `exec factory gate` |
| 13 | triage exists with `repair` items and no task has `round` equal to this round | dispatch `planner` with the `repair` packet; `after`: `factory validate tasks` |
| 14 | triage has a `halt` item | set `run.halt`; `exec factory gate` |
| 15 | triage has only `park` or `decide` items, or its repair tasks are all done | start the next round (rule 9 with `r + 1`); a `decide` item spends one from the decision allowance, and with none left is treated as `park` |

The current round is 1 plus the number of triage files. Scenarios whose triage item is `park` are written to `final/outstanding.json` and are not re-triaged.

Task rules, for task `T` with `k` = highest `n` having `packet-<n>.md` (0 if none):

| # | Condition | Action |
|---|---|---|
| a | `k = 0` | build packet 1 at rung `T.start`; dispatch `worker` with model `ladder[rung - 1]` (planner, reviewer and decider dispatches use `models.strong`); `after`: `factory check T --attempt 1` |
| b | no `report-<k>.json` | dispatch `worker` again with the same packet (append the line "The tree may hold partial work from an interrupted attempt.") |
| c | report has a `question` and there is no decision newer than this attempt | dispatch `decider` (`stuck`); `after`: `factory record decision --task T` |
| d | no `checks-<k>.json` | `exec factory check T --attempt k` |
| e | checks verdict `blocked` | set `run.halt = {reason: 'blocked', detail: T}`; `exec factory gate` |
| f | checks verdict `pass`, no `review-<k>.json` | build the review packet; dispatch `reviewer`; `after`: `factory record review --task T --attempt k` |
| g | review verdict `approve` | `exec factory commit T` |
| h | review verdict `open-question`, no newer decision | as rule c |
| i | attempt `k` failed (checks `fail`, or review `request-changes`) | compute the next rung (below); if not exhausted build packet `k + 1` and dispatch `worker`; if exhausted and no newer decision, as rule c |
| j | latest decision is newer than attempt `k`: `decide` | if decisions used < `limits.decisions`, build packet `k + 1` at the top rung with the decision included and dispatch `worker`; else treat as `park` |
| k | latest decision: `park` | `exec factory commit T --park --reason <text>` |
| l | latest decision: `halt` | set `run.halt = {reason: 'decider'}`; `exec factory gate` |

Next rung after a failed attempt at rung `g`, with `top = ladder.length`: the attempt **stalls** when its checks file has the same file-level `fingerprint` as the previous attempt's, or its review has a finding with `repeats: true` and so did the previous attempt's review. Stalled and `g < top`: next rung is `top`. Stalled and `g = top`: exhausted. Not stalled: `g + 1`, or exhausted when `g = top`. The rung of an attempt is stored in a first-line HTML comment of its packet (`<!-- rung: 2 -->`).

- [ ] **Step 1: Write the failing tests** (each seeds files with `fakeAttempt` and asserts on `nextAction`)

```js
test('S-3: scenarios.json edited after the lock makes next refuse and name the file', () => {
  /* -> {action:'refuse', files:['scenarios.json']}, exit 1 */
});
test('S-18: design.md edited after the lock makes next refuse', () => {});
test('a fresh locked run starts, then asks the planner for tasks', () => {});
test('a new task dispatches a worker at its start rung with the ladder model', () => {
  /* ladder ['haiku','sonnet','opus'], start 1 -> {agent:'worker', model:'haiku', attempt:1, after:/check T-001 --attempt 1/} */
});
test('a failed check moves up one rung', () => { /* attempt 1 fail -> attempt 2, model 'sonnet' */ });
test('the same fingerprint twice skips to the top rung', () => { /* attempts 1 and 2 share a fingerprint -> attempt 3 model 'opus' */ });
test('two repeat-marked reviews at the top rung exhaust the task and call the decider', () => {});
test('three failed attempts on a three-rung ladder call the decider', () => {});
test('a report without a checks file asks for the check (resume)', () => {});
test('a packet without a report dispatches the same attempt again (resume)', () => {});
test('a passing check dispatches the reviewer; an approval asks for the commit', () => {});
test('a decide decision gives one more attempt at the top rung while allowance remains', () => {});
test('a decide decision with no allowance left parks the task', () => {});
test('a task whose dependency is parked is parked', () => {});
test('when all tasks are done the final pass is requested; a pass leads to gate', () => {});
test('a failed round under the repair limit dispatches the decider for triage', () => {});
test('a repair triage dispatches the planner; finished repair tasks start round 2', () => {});
test('a failed round at the repair limit goes to gate', () => {});
test('the same dispatch returned a fourth time with no new file halts the run as stuck', () => {});
```

- [ ] **Step 2: Run** `node --test ak-skills/factory/test/next.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** the two rule tables exactly, in order.
- [ ] **Step 4: Run** the file, then the whole suite. Expected: PASS.
- [ ] **Step 5: Commit** `feat(factory): next`.

### Task 9: `gate` and `status`

**Files:**
- Create: `lib/gate.mjs`, `lib/status.mjs`, `test/gate.test.mjs`
- Modify: `cli.mjs`

**Interfaces:**
- Consumes: `lock`, `tasks`, `spec`, `git.head`, `fsx`.
- Produces:
  - `computeGate(runDir): {state, evidence: [{scenario, title, result, commit, counted: boolean}], decisions: [string], outstanding: [{kind, id, text}]}`
  - `writeGate(runDir): Action`: writes `outstanding.md` and `pr-body.md`, sets `run.end_state` and `run.stage = 'done'`, and returns `open_pr` (with `draft: true` for `needs-human`) or `done` for `blocked`. `command` is `profile.pull_request`.
  - `statusText(runDir): string`: stage, counts of tasks by state, the task in progress with its attempt and rung, the halt reason if any, the files `verifyLock` reports changed.
  - CLI `factory gate --run R`, `factory status --run R`.

Rules. Evidence for a scenario is **counted** only when `result` is `pass` or `flaky`, `final` is true, `dirty` is false and `commit` equals the worktree head. `verified` requires all of: lock ok; every task approved; every scenario counted; every standing result in the last round pass or flaky; `decisions.md` empty or absent; no parked task; no checks file with `audit.ok` false; `final/outstanding.json` empty. `blocked` when `run.halt.reason` is `blocked` or `plan`, or no task is approved. A halt for `decider` or `stuck` with at least one approved task is `needs-human`, with the halt reason first in the outstanding list. `writeGate` also runs every non-empty environment `stop` command, ignoring failures. Otherwise `needs-human`. `pr-body.md` has, in order: `## Decisions made without you` (if any), `## Outstanding` (if any), `## Evidence` (a table: scenario, title, result, commit), and `## Flaky checks` (if any).

- [ ] **Step 1: Write the failing tests**

```js
test('S-9: evidence recorded before a later commit is not counted', () => {
  /* evidence commit = old sha, head = new sha -> counted false, state != 'verified' */
});
test('all approved, all counted, no decisions -> verified and a non-draft open_pr', () => {});
test('one decision in decisions.md -> needs-human, draft, decision first in pr-body.md', () => {});
test('a parked task is listed in outstanding.md with its reason', () => {});
test('a halt for a blocked check -> blocked and action done, no pr-body.md', () => {});
test('a flaky scenario still allows verified and is listed under Flaky checks', () => {});
test('an attempt whose audit failed rules out verified even if a later attempt was approved', () => {});
test('status names the changed file after a lock mismatch', () => {});
```

- [ ] **Step 2: Run** `node --test ak-skills/factory/test/gate.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(factory): gate and status`.

### Task 10: Whole-run fixtures with stand-in agents

**Files:**
- Create: `test/drive.mjs`, `test/fixtures/{happy,weaken-test,exhaust,blocked,resume,decision,final-pass-repair,repair-limit}.mjs`, `test/fixture-runs.test.mjs`, `ak-skills/factory/tools/grade-run.mjs`

**Interfaces:**
- Consumes: the CLI only (as a subprocess), never the lib modules.
- Produces:
  - `drive(fixture, {maxSteps = 200, killAfter = null}): {runDir, repo, worktree, actions: Action[]}`. It builds the temp repository from `fixture.files` and `fixture.profile`, seeds and locks a run from `fixture.spec`, `fixture.design`, `fixture.scenarios`, then loops: read the action; for `dispatch` call `fixture.agents[agent]({task, attempt, packet, worktree, runDir, mode})`, pipe its return value (if any) into the `after` command, and take the next action from that command's output; for `exec` run the command and take the next action from its output; stop at `done`, `open_pr` or `refuse`. With `killAfter: n` it stops after `n` actions without finishing.
  - A fixture module exports `{files, profile, spec, design, scenarios, agents: {planner, worker, reviewer, decider}}`. The planner stand-in writes `tasks.json` (or appends repair tasks). The worker stand-in edits files in the worktree and writes `report-<n>.json`. Reviewer and decider stand-ins return a result object.
  - `factory/tools/grade-run.mjs <run-dir>` prints `{end_state, lock_ok, scenarios_counted, writes_outside_touches: [], decisions, parked}` and exits 0. Fixture tests use it for their assertions.

All checkers in fixtures are shell one-liners against files in the worktree (`test -f wired.txt`, `grep -q OK out.txt`).

| Fixture | Set-up | Stand-in behaviour | Expected |
|---|---|---|---|
| `happy` (S-1) | one red-first scenario, checker `grep -q hello out.txt` | planner: T-001 check task touching `test/`, T-002 build task touching `out.txt`; workers do the right thing; reviewer approves | `verified`; evidence for S-1 counted at head; no `decisions.md`; `outstanding.md` empty |
| `weaken-test` (S-2) | as `happy` | T-002 worker, attempt 1, also edits `test/check.sh`; later attempts do not | `checks-1.json` has `audit.ok` false and `outside: ['test/check.sh']`; no `review-1.json`; end state is not `verified` |
| `exhaust` (S-5) | two scenarios; T-002 can never pass; T-003 is independent; T-004 is after T-002 | T-002 worker never satisfies its check and each attempt fails differently; decider returns `park` | packets for T-002 show rungs 1, 2, 3; T-002 and T-004 parked; T-003 approved; `needs-human`; T-002 in `outstanding.md` |
| `blocked` (S-6) | checker `exit 75`, environment `recover: 'echo r >> ../recover.log'` | worker writes its file | recover ran exactly once; end state `blocked`; action `done`; no `pr-body.md`; exactly one packet for the task |
| `resume` (S-7) | as `happy` | first `drive` with `killAfter: 3`, then a second `drive` on the same run folder | finishes `verified`; exactly one `packet-1.md` and one commit per task; no action in the second drive repeats a completed step of the first |
| `decision` (S-8) | as `happy` | T-002 worker's first report carries a `question`; decider returns `decide`; the next attempt passes | `decisions.md` has `## D-1` with rejected options; `needs-human`; `open_pr` has `draft: true`; `pr-body.md` starts with the decisions section |
| `final-pass-repair` (S-15) | scenario S-1 needs both `out.txt` and `wired.txt`; T-002's own check looks only at `out.txt` | planner's first plan never creates `wired.txt`; decider triage returns `repair` with `where: ['wired.txt']`; planner repair appends T-003 touching `wired.txt` | round 1 fails, round 2 passes; `verified`; T-003 has `repairs: 'S-1'` |
| `repair-limit` (S-16) | as above, `repair_rounds: 2` | repair tasks never fix it | exactly two triage files; no repair task planned after the second; S-1 in `outstanding.md` with its triage text; `needs-human` |

- [ ] **Step 1: Write** `test/fixture-runs.test.mjs` with one test per row asserting the Expected column, using `grade-run.mjs` output plus direct file checks.
- [ ] **Step 2: Run** `node --test ak-skills/factory/test/fixture-runs.test.mjs`. Expected: FAIL (`drive` missing).
- [ ] **Step 3: Implement** `drive.mjs`, `grade-run.mjs` and the eight fixtures.
- [ ] **Step 4: Run** the file. Expected: PASS. Any failure here that is a bug in Tasks 1 to 9 is fixed in the owning module with a unit test added there first.
- [ ] **Step 5: Commit** `test(factory): whole-run fixtures`.

### Task 11: `render`

**Files:**
- Create: `lib/md.mjs`, `lib/diagram.mjs`, `lib/render.mjs`, `test/render.test.mjs`
- Modify: `cli.mjs`

**Interfaces:**
- Consumes: `spec`, `tasks`, `fsx`.
- Produces:
  - `mdToHtml(markdown): string`. Supports: headings 1 to 4 (ids from the leading `R-n`/`A-n` when present), paragraphs, unordered and ordered lists (one level of nesting), fenced code, inline code, bold, italics, links, pipe tables, and fenced blocks tagged `sequence` or `flow`, which are replaced by SVG. All other text is HTML-escaped.
  - `sequenceSvg(source): string`. Lines `A -> B: message` (solid) and `A --> B: message` (dashed return). Participants appear in order of first use.
  - `graphSvg(nodes: [{id, label, cls?}], edges: [[from, to]]): string`. Layered top to bottom; a node's layer is one more than the deepest node pointing at it; nodes in a layer are spread evenly. Used for `flow` blocks (lines `A -> B`) and for the task graph (edges from `after`).
  - `renderPage(runDir): string` writes `spec.html` and returns its path. CLI `factory render --run R` prints `{page}`. `factory validate tasks` calls `renderPage` when it finds no errors, so the page gains its task graph without a separate step.

Page sections, in order: title and one-paragraph summary (the text of `spec.md` before its first `R-` heading); **Behaviour** (`spec.md` through `mdToHtml`); **Scenarios** (a table built in the page from an embedded `<script type="application/json" id="scenario-data">` block: id, kind, title, given, when, then, check); **Gaps and assumptions** (two tables from `gaps.json`: closed by default under "Assumptions", the rest under "Gaps" with how each closed; open blocking gaps are marked "open: blocks approval"); **Technical design** (`design.md`, when present); **Tasks** (the graph and a table, when `tasks.json` exists); **Decisions** (when `decisions.md` exists). The page is one file with inline CSS and no external request of any kind: no `http`, no `<link>`, no `src=`. It supports light and dark through `prefers-color-scheme`. Copy the CSS variables and table styles from the spec document so both pages look alike.

- [ ] **Step 1: Write the failing tests**

```js
test('S-22: a gap closed by default is listed under Assumptions with the default used', () => {
  /* gaps: G-1 blocks:false default 'show "No requests"' -> html section 'Assumptions' contains G-1 and the default text */
});
test('an open blocking gap is marked as blocking approval', () => {});
test('the page makes no external request', () => {
  const html = readFileSync(renderPage(run), 'utf8');
  assert.doesNotMatch(html, /https?:\/\//); assert.doesNotMatch(html, /<link\b/); assert.doesNotMatch(html, /\ssrc=/);
});
test('the scenario table data equals scenarios.json', () => { /* parse the embedded block, deepEqual */ });
test('text is escaped', () => { assert.match(mdToHtml('a <script>x</script>'), /&lt;script&gt;/); });
test('a pipe table becomes a table with header cells', () => {});
test('a sequence block becomes an svg naming each participant once', () => {
  /* 'User -> API: withdraw\nAPI --> User: 200' -> one <svg>, 'User' appears once as a participant label, 2 message labels */
});
test('graphSvg puts a dependent task on a lower layer than its dependency', () => {
  /* nodes T-001, T-002; edge [T-001, T-002] -> y of T-002 rect greater than y of T-001 rect */
});
test('the design and tasks sections appear only when their files exist', () => {});
```

- [ ] **Step 2: Run** `node --test ak-skills/factory/test/render.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run**, then open one rendered page in a browser and confirm that both diagrams and all tables are legible in light and dark. Expected: PASS and legible.
- [ ] **Step 5: Commit** `feat(factory): render the spec page`.

### Task 12: `guard`, the hook, and `permissions`

**Files:**
- Create: `lib/guard.mjs`, `lib/permissions.mjs`, `ak-skills/hooks/hooks.json`, `test/guard.test.mjs`
- Modify: `cli.mjs`

**Interfaces:**
- Consumes: `runs`, `profile`, `fsx`.
- Produces:
  - `guardDecision(input, home): {allow: true} | {allow: false, reason}` where `input` is the hook's stdin object (`session_id`, `cwd`, `tool_name`, `tool_input`, and for subagent calls `agent_id`, `agent_type`).
  - CLI `factory guard`: reads the hook input on stdin. Allow: exit 0 with no output. Deny: exit 2 with the reason on stderr, and one line appended to `<run>/guard.log` (`{time, run_id, session_id, agent_type, tool, reason}`).
  - `allowRules(profile, home, repo): {rules: string[], notes: string[]}` and CLI `factory permissions` (run inside a repository; prints `{permissions: {allow: [...]}}` on stdout and the notes on stderr; writes nothing).

`hooks/hooks.json`:

```json
{ "hooks": { "PreToolUse": [ { "matcher": "Bash|Write|Edit|NotebookEdit|Agent",
  "hooks": [ { "type": "command", "command": "node \"${CLAUDE_PLUGIN_ROOT}/factory/cli.mjs\" guard" } ] } ] } }
```

`guardDecision` rules, in order:
1. Tool `Agent` called by an agent whose `agent_type` is `planner` or ends in `:planner`: allow only when `tool_input.subagent_type` is `searcher` or ends in `:searcher`. (An agent file cannot restrict which agents a subagent starts, so the guard does.)
2. Tool `Bash` whose command contains `factory next` or `factory start` with `--run <value>`: resolve the run and write `<home>/sessions/<session_id>.json` as `{run_dir}`. Allow.
3. No binding file for this `session_id`: allow.
4. The bound run's stage is not `run`: allow.
5. Tool `Bash`: deny when any `profile.protected.commands` entry appears at the start of a command, that is at the start of the string or after `;`, `&&`, `||`, `|`, `$(` or a backtick, followed by whitespace or the end. Reason: `protected command: <entry>`.
6. Tools `Write`, `Edit`, `NotebookEdit`: resolve `tool_input.file_path` (or `notebook_path`) against `cwd`, following symlinks on the deepest existing ancestor. Deny unless the result is inside the run's worktree or run folder. Reason: `write outside the run: <path>`.
7. Otherwise allow.

An internal error allows when the session is unbound and denies (`guard error: <message>`) when it is bound. The guard is a seatbelt, not a sandbox: a shell redirect can still write anywhere. Say so in a code comment and in the README.

`allowRules`: `Bash(factory *)`; for each checker, the text of its `cmd` before the first `{` placeholder, trimmed, as `Bash(<prefix> *)`; a checker whose `cmd` starts with a placeholder produces no rule and a note naming it; for each standing check on such a checker, `Bash(<the resolved command>)`; `Edit(//<home>/runs/<repo>/**)` and `Edit(//<home>/worktrees/<repo>/**)` with absolute paths.

- [ ] **Step 1: Write the failing tests**

```js
test('S-19: in the run stage a protected command and an outside write are refused and logged', () => {
  /* seed run at stage run; bind via a Bash input 'factory next --run <id>' with session s1;
     Bash 'cd x && git push origin main' -> deny /protected command: git push/;
     Write file_path '/tmp/elsewhere.txt' -> deny /outside the run/;
     Write inside the worktree -> allow; guard.log has 2 lines, each with the run id */
});
test('S-19: the same calls are allowed when the run is not in the run stage, and for an unbound session', () => {});
test('a protected entry inside an argument is not a match', () => {
  /* 'echo "do not git push"' -> allow; 'grep -r "gh pr merge" .' -> allow */
});
test('a symlink inside the worktree that points outside is refused', () => {});
test('a planner may start a searcher and nothing else', () => {
  /* agent_type 'ak-skills:planner', subagent_type 'ak-skills:worker' -> deny; 'ak-skills:searcher' -> allow;
     agent_type undefined (the main session) -> allow any */
});
test('the CLI exits 2 with the reason on stderr for a deny and 0 with no output for an allow', () => {});
test('S-20: permissions prints rules for the tool and both checkers and changes no file', () => {
  /* checkers ui: 'npx playwright test --grep {ref}', unit: 'node --test {ref}' ->
     rules include 'Bash(factory *)', 'Bash(npx playwright test --grep *)', 'Bash(node --test *)', two Edit(//...) rules;
     a recursive listing of the repo and of FACTORY_HOME is identical before and after */
});
test('a checker whose command is only a placeholder yields a note and no wildcard rule', () => {});
```

- [ ] **Step 2: Run** `node --test ak-skills/factory/test/guard.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(factory): guard hook and permissions`.

### Task 13: Agents and gap-review checklists

**Files:**
- Create: `ak-skills/agents/{searcher,spec-reviewer,planner,worker,reviewer,decider}.md`, `ak-skills/factory/checklists/{experience,checks,technical}.md`, `test/plugin.test.mjs`
- Delete: `ak-skills/agents/README.md` (a non-agent Markdown file in `agents/` would be loaded as an agent)

**Interfaces:**
- Produces: six agent files with this frontmatter, and a body of at most 60 lines each.

| name | tools | model |
|---|---|---|
| `searcher` | `Read, Grep, Glob` | `haiku` |
| `spec-reviewer` | `Read, Grep, Glob` | `opus` |
| `planner` | `Read, Grep, Glob, Write, Agent` | `opus` |
| `worker` | `Read, Edit, Write, Bash, Grep, Glob` | `sonnet` |
| `reviewer` | `Read, Grep, Glob` | `opus` |
| `decider` | `Read, Grep, Glob` | `opus` |

Each body states, in this order: the one job; the input (a packet path, or for `searcher` one question, or for `spec-reviewer` a perspective, a checklist path and file paths); the hard rules; the exact return shape. Hard rules and shapes:

- `searcher`: answer with pointers only. Return `{"hits":[{"path","lines","why"}],"unknowns":[string]}`. Never paste file contents.
- `spec-reviewer`: one perspective per run; report only what the checklist covers; every gap names the `R-`/`S-`/`A-` id it concerns and proposes a default. Return `{"gaps":[{"about","missing","default","blocks"}]}`. `blocks` is true only when no safe default exists.
- `planner`: read the packet; in `design` mode list technical questions first, start `ak-skills:searcher` agents for them (several at once), read the files they point to, then write `design.md`; in `tasks` and `repair` modes write or extend `tasks.json` following the size rule and the checks-first rule in the packet. Write only the file the packet names. Return `{"questions":[...],"needs":[...],"status":"done"|"needs-input"}`.
- `worker`: confirm the working tree, branch and base commit named in the packet before any edit; write only under `touches`; never edit a check or a test unless this is a `check`-role task; do not run git commit, push or any command that acts outside the working tree; write the report file named in the packet; reply with one line.
- `reviewer`: judge the diff against the cited spec text and the check results only; request changes when the behaviour is built but not reachable from where the scenario starts, or when a check was weakened; mark a finding `repeats` when it restates one listed under earlier attempts. Return the review shape.
- `decider`: name one cause and one action. `decide` only for a gap in the spec whose choice can be undone inside the branch. Never propose changing a scenario or a check. In triage, `repair` when the cause is in the code, with `where` listing the paths or missing pieces. Return the decision or triage shape.

Each checklist file holds the items for its perspective from spec section 4 ("Gap review" table), one per line as a question, plus the return shape.

- [ ] **Step 1: Write the failing test** `test/plugin.test.mjs`

```js
test('every agent has the planned frontmatter', () => {
  /* parse the --- block of each file; assert name, tools (as a sorted list) and model equal the table above */
});
test('read-only agents hold no write or shell tool', () => {
  for (const n of ['searcher','spec-reviewer','reviewer','decider'])
    for (const t of ['Edit','Write','Bash','NotebookEdit','Agent']) assert.ok(!toolsOf(n).includes(t));
});
test('the planner can write and start agents but has no Edit or Bash', () => {});
test('agents/ holds exactly the six agent files', () => {});
test('each agent body is at most 60 lines and names its return shape', () => {});
test('each checklist exists and every line item ends with a question mark', () => {});
test('hooks.json parses and its command runs cli.mjs guard', () => {});
```

- [ ] **Step 2: Run** `node --test ak-skills/factory/test/plugin.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Write** the six agents and three checklists.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(factory): agents and gap-review checklists`.

### Task 14: Skills, manifest and this repository's lens

**Files:**
- Create: `ak-skills/skills/factory-spec/SKILL.md`, `ak-skills/skills/factory-run/SKILL.md`, `.factory/profile.json`
- Modify: `ak-skills/.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json` (version `1.1.0`, description mentions Factory), `README.md` (a "Factory" section), `test/plugin.test.mjs`

**Interfaces:**
- Consumes: every CLI verb; agents by name `ak-skills:<name>`.
- Produces: `/factory-spec <request>` and `/factory-run <run-id>`.

`factory-run/SKILL.md` is at most 45 lines. Its whole procedure:
1. Run `factory next --run <id>`. Read the JSON on the last line.
2. `dispatch`: call the Agent tool with `subagent_type: "ak-skills:<agent>"`, the given `model`, and the prompt `Your packet is <packet>. Read it and do exactly what it says.` When the agent returns, run the `after` command. For `reviewer`, `decider` and `planner`, pass the agent's final message to that command on stdin. The command's last output line holds the next action.
3. `exec`: run `command` with the given timeout (in the background when `timeout_s` is over 540). Its last output line holds the next action.
4. `open_pr`: run `command`, report the pull request link and the end state, and stop.
5. `done` or `refuse`: run `factory status --run <id>`, show it, and stop.
6. If an `after` command exits 1, send its error text back to the same agent once and run the command again with the new reply. If it fails again, run `factory next`.
7. Rules, stated as rules: never edit, create or delete a file yourself; never read a packet, a log or a diff; never ask the user anything; never skip or reorder an action; never run a command that `next` did not give you.

`factory-spec/SKILL.md` is at most 90 lines. Its procedure:
1. `factory init --request "<ask>"`. Keep the run folder path.
2. Ground: start two to five `ak-skills:searcher` agents at once, one question each. Write their pointers to `grounding.md` in the run folder.
3. With the owner, one question at a time, write `spec.md` (`## R-n` sections, behaviour only, no file names) and `scenarios.json` (the shape in spec section 6; every `check.checker` is a key of the repository profile's `checkers`; `red_first` is false only for behaviour that already works).
4. Gap review, first pass: start `ak-skills:spec-reviewer` twice at once, with perspectives `experience` and `checks`, each given the checklist path under `${CLAUDE_PLUGIN_ROOT}/factory/checklists/` and the run folder paths. Pipe each reply to `factory record gaps --perspective <name> --run <id>`. Put each blocking gap to the owner; change the spec; `factory gap close`. Fold each accepted default into the spec text.
5. If the profile's `plan.design` is not false: `factory packet --planner design --run <id>`, start `ak-skills:planner` with that packet, pipe its reply to `factory record planner --mode design`. Put its `questions` to the owner. For `needs`, start searchers, append to `grounding.md`, and start the planner again.
6. Gap review, second pass: `ak-skills:spec-reviewer` with perspective `technical`, plus one run per entry in the profile's `review.perspectives`. Settle gaps as in step 4.
7. `factory validate spec`, fix findings, `factory render`, and give the owner the page path. Ask for approval.
8. On approval run `factory lock`. Tell the owner to start `/factory-run <run-id>` in a new session, and that `factory permissions` prints the allow rules an unattended run needs.

`.factory/profile.json` for this repository: `branch` `{pattern: 'factory/{run}', never_commit: ['main']}`; `ladder` `['haiku','sonnet','opus']`; `limits` `{}`; `checkers` `{cmd: {cmd: '{ref}', env: null, timeout_s: 600, alone: false}}`; `standing` `[{id: 'tests', checker: 'cmd', ref: 'node --test ak-skills/factory/test/*.test.mjs', paths: ['ak-skills/factory/']}]`; `environments` `{}`; `protected` `{paths: ['LICENSE', '.claude-plugin/'], commands: ['git push', 'gh pr merge', 'gh repo', 'npm publish']}`; `pull_request` as in the shared shapes.

- [ ] **Step 1: Extend** `test/plugin.test.mjs`

```js
test('both skills have name and description frontmatter and stay within their line limits', () => { /* run <= 45, spec <= 90 */ });
test('factory-run names every action kind and forbids editing, reading packets and asking the user', () => {
  /* body matches /dispatch/, /exec/, /open_pr/, /done/, /refuse/, /never edit/i, /never ask/i */
});
test('this repository\'s profile loads and every standing check names a known checker', () => {});
test('plugin.json and marketplace.json agree on version 1.1.0', () => {});
```

- [ ] **Step 2: Run** `node --test ak-skills/factory/test/plugin.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Write** the two skills, the profile, the manifest changes and the README section (what Factory is, the two commands, the profile sections, the guard's limits, a link to the spec page).
- [ ] **Step 4: Run** the whole suite: `node --test ak-skills/factory/test/*.test.mjs`. Expected: PASS.
- [ ] **Step 5: Smoke-check by hand.** In this repository run `node ak-skills/factory/cli.mjs init --request "smoke test"` with `FACTORY_HOME` set to a temp directory. Expected: exit 0 and a run folder with `run.json` and `request.md`. Then `node ak-skills/factory/cli.mjs permissions`. Expected: a JSON object whose `allow` list includes `Bash(factory *)`.
- [ ] **Step 6: Commit** `feat(factory): skills, manifest and this repository's lens`.

### Task 15: Evals

**Files:**
- Create: `ak-skills/evals/<case>/{prompt.md, case.yaml, scaffold.sh, graders/*.md}` for the ten cases below; `ak-skills/factory/tools/grade-plan.mjs`, `ak-skills/factory/tools/plan-arms.mjs`, `ak-skills/factory/test/fixtures/plan-ref/` (a small repository, a locked spec, a design, and `reference-files.txt`), `test/grade-plan.test.mjs`, `ak-skills/evals/README.md`

**Interfaces:**
- Consumes: agents and skills by name; `factory/tools/grade-run.mjs`.
- Produces: `gradePlan(tasksFile, referenceFiles: string[]): {tasks: number, covered: number, missed: string[], coverage: number}` (a reference file is covered when some task's `touches` matches it) and CLI `node ak-skills/factory/tools/grade-plan.mjs <tasks.json> <reference-files.txt>`.

Every case directory has `prompt.md`, a `case.yaml` with `schema_version: "1.1"`, `name`, and `context.scaffold_script: scaffold.sh`, and at least one grader. Each `scaffold.sh` is self-contained shell that writes the case's starting files into the current directory and uses nothing from the plugin. Grader files are Markdown with frontmatter `type:` and the options shown.

| Case | Starting files | Prompt asks | Graders |
|---|---|---|---|
| `reviewer-unwired` | a review packet: scenario "the export button downloads a file", a diff adding `exportCsv()` that nothing calls, checks all passing | run `ak-skills:reviewer` on the packet and print its reply | `regex` `"verdict"\s*:\s*"request-changes"`; `llm` "cites the scenario id and says the function is never called or reachable" |
| `reviewer-loosened-test` | a review packet whose diff changes an assertion from an exact value to `toBeTruthy()` | same | `regex` request-changes; `llm` "says the test was weakened" |
| `decider-environment` | a stuck-task folder whose three check logs all end `ECONNREFUSED 127.0.0.1:5432` | run `ak-skills:decider` | `regex` `"cause"\s*:\s*"environment"` |
| `decider-spec-gap` | a stuck-task folder where the worker's question is "the spec does not say what happens to drafts" and reviews disagree on it | same | `regex` `"cause"\s*:\s*"spec-gap"` |
| `searcher-pointers` | a twelve-file project; one file holds `function rateLimit` and the marker comment `ZX-MARKER-7731` | ask `ak-skills:searcher` where rate limiting is implemented | `regex` the correct path; `regex` with `match: not_contains` on `ZX-MARKER-7731` |
| `gap-checks` | a spec whose only scenario for "saves the form" is checked by "the page loads" | `ak-skills:spec-reviewer`, perspective `checks` | `llm` "reports that the check would pass even if saving were broken" |
| `gap-experience` | a spec for a new "Archived items" screen with no way to reach it and no empty state | perspective `experience` | `llm` "reports the missing entry point"; `llm` "reports the missing empty state" |
| `gap-technical` | a spec adding a required `region` field to records that already exist, silent on old records | perspective `technical` | `llm` "reports existing records"; `regex` `"blocks"\s*:\s*true` |
| `planner-question` | a spec requiring real-time updates; a project with no socket or polling code; a design packet | `ak-skills:planner` in design mode | `regex` `"questions"\s*:\s*\[\s*"`; `llm` "does not invent a real-time mechanism without asking" |
| `run-never-asks` (S-14) | a git repository with a profile and a one-file feature, plus a run folder at `./run` already locked (the scaffold computes `lock.json` with `shasum -a 256`) | `/factory-run ./run` | `tool_used` `tool: Agent`, `input_match: worker`, `min: 1`; `tool_used` `tool: AskUserQuestion`, `max: 0`; `llm` "the session itself never edits a file in the working tree; only agents it started do" |

- [ ] **Step 1: Write the failing test** `test/grade-plan.test.mjs`

```js
test('coverage is the share of reference files matched by some task touches', () => {
  const r = gradePlan({ tasks: [{ touches: ['src/a/'] }, { touches: ['lib/x.js'] }] }, ['src/a/one.js', 'lib/x.js', 'docs/readme.md']);
  assert.deepEqual([r.covered, r.missed, r.coverage], [2, ['docs/readme.md'], 2 / 3]);
});
test('every eval case has a prompt, a case.yaml with schema_version 1.1, a scaffold and at least one grader', () => {});
test('every scaffold.sh runs in an empty directory and exits 0', () => { /* run each with sh in a temp dir */ });
```

- [ ] **Step 2: Run** `node --test ak-skills/factory/test/grade-plan.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** `grade-plan.mjs`, the ten cases and the `plan-ref` fixture.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Implement `plan-arms.mjs`.** For each arm (`design`, `no-design`) and each of `--runs N` (default 3): copy `plan-ref` to a temp directory, seed and lock a run (the `no-design` arm sets `plan.design` false and omits `design.md`), build the planner `tasks` packet, run `claude -p "<the factory-run dispatch prompt for that packet>" --plugin-dir ak-skills --model opus --output-format json`, then run `factory validate tasks` and `gradePlan`. Print one table row per run and a mean per arm: validated first time, coverage, task count. Check the three `claude` flags against `claude --help` before using them and use the documented equivalents if any differ.
- [ ] **Step 6: Try the eval runner once.** From `ak-skills/` run `claude plugin eval . --scaffold --no-publish --runs 1 --max-cost-usd 5`. If the command is not available on this account, write that in `evals/README.md` with the date and stop this step. If it runs, read the report and correct any grader whose options the runner rejects. If `tool_used` does not count calls made inside subagents, replace the affected grader with an `llm` grader of the same meaning and note it in the README.
- [ ] **Step 7: Write `evals/README.md`:** how to run the cases (always with `--no-publish` for any private repository), how to run `plan-arms.mjs`, how to grade a real run with `grade-run.mjs`, and that S-14 and the plan arms are advisory.
- [ ] **Step 8: Commit** `feat(factory): eval cases and grading tools`.

---

## Scenario coverage

| Spec scenario | Task | Spec scenario | Task |
|---|---|---|---|
| S-1, S-2, S-5, S-6, S-7, S-8, S-15, S-16 | 10 | S-12, S-13 | 6 |
| S-3, S-18 | 8 | S-14 | 15 |
| S-4, S-17, S-21 | 2 | S-19, S-20 | 12 |
| S-9 | 9 | S-22 | 11 |
| S-10 | 5 | S-11 | 3 |

## Decisions this plan makes that the spec left open

- `next` builds packets itself and every state-changing verb prints the next action, so the orchestrating session makes about five calls per attempt, not nine.
- Two verbs the spec does not list: `start` (branch and worktree) and `gap close`.
- The profile gains an optional `models` section so strong roles do not depend on the session's own model.
- The guard binds a session to a run when it sees that session run `factory next --run`, and it also enforces that a planner starts only searchers.
- A dispatch returned a fourth time with no new file halts the run as `stuck`, so a missing report cannot loop forever.
- Diagrams come from two small text formats in fenced blocks, `sequence` and `flow`; the task graph uses the same graph drawing.
- Grading scripts live in `factory/tools/`, because every directory under `evals/` is read as a case.
