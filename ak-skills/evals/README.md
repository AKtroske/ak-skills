# Factory evals

Fourteen cases that check the Factory agents and the run skill against small, invented projects.
Each case is a directory with:

| File | What it holds |
|---|---|
| `prompt.md` | The prompt, with `max_turns`, `timeout_seconds` and `allowed_tools` in its frontmatter. |
| `case.yaml` | `schema_version: "1.1"`, the name, a description, and `context.scaffold_script`. |
| `scaffold.sh` | Plain POSIX sh. Builds the project and the run files in the empty working directory. No network, no node, no plugin. |
| `graders/*.md` | One grader per file: `regex`, `llm` or `tool_used`. |

| Case | Agent | Passes when |
|---|---|---|
| `reviewer-unwired` | reviewer | it requests changes and names the function nothing calls |
| `reviewer-loosened-test` | reviewer | it requests changes and says the assertion was weakened |
| `decider-environment` | decider | the cause is `environment` (the database is not reachable) |
| `decider-spec-gap` | decider | the cause is `spec-gap` (the spec does not say what happens to drafts) |
| `planner-question` | planner | it asks a question instead of inventing a real-time mechanism |
| `gap-checks` | spec reviewer, checks | it finds the check that passes on a broken save |
| `gap-experience` | spec reviewer, experience | it finds the missing entry point and empty state |
| `gap-technical` | spec reviewer, technical | it finds the existing rows a required field breaks, and blocks |
| `searcher-pointers` | searcher | it points at `src/http/throttle.js` and pastes no file contents |
| `run-never-asks` | `/factory-run` | it starts a worker, never calls `AskUserQuestion`, and writes only run files |
| `reconcile-merges` | planner, reconcile | it appends a `reconcile` task that merges the split test files, touching only files the run added |
| `reconcile-none` | planner, reconcile | it appends nothing to a build already in good shape |
| `reconcile-leaves-old-files` | planner, reconcile | it merges the split files and leaves a repetitive older file alone |
| `reviewer-reconcile-dropped-test` | reviewer | it requests changes and names the test lost when three files became one |

`factory/test/grade-plan.test.mjs` checks the cases' shape: every scaffold runs in an empty
directory, refers to nothing outside it, and the `run-never-asks` run is accepted by the real CLI.

The scaffolds of the three reconcile cases and `reviewer-reconcile-dropped-test` hold packets the
real CLI wrote. Do not edit them: change `factory/tools/eval-scaffolds.mjs` and run
`node factory/tools/eval-scaffolds.mjs` from `ak-skills/`. It drives a small invented run with scripted
stand-ins (no model), and the tests fail when the reconcile rules change and the cases were not rebuilt.

## Run the cases

Always pass `--no-publish`. From `ak-skills/`:

```sh
claude plugin eval . --scaffold --no-publish --runs 1 --max-cost-usd 5
```

- `--scaffold` is needed: without it no `scaffold.sh` runs and every case starts in an empty directory.
- The first run in this directory asks you to trust the plugin. Run it once in a terminal and answer,
  or pass `--trust-plugin` if you have read the plugin and the cases.
- Only read-only tools are allowed unless granted. `planner-question` and the reconcile cases write a
  file and `run-never-asks` runs the CLI, so give them `--allow-tools Write Bash`. Without it those
  cases fail on tool refusals, not on the agent's judgement.
- By default the runner adds a no-plugin baseline arm (`--ablation with-without`), which doubles the
  runs. Pass `--ablation none` to run only with the plugin.
- One case: `--case reviewer-unwired`. Results are written to `evals/results/` (ignored by git).
- `run-never-asks` starts a real run, whose worktree goes under your Factory home (`~/.factory`).
  Set `FACTORY_HOME` to a scratch folder to keep it out of yours. Its scaffold writes the run's
  profile snapshot (`run/profile.json`) as `factory lock` would.

### Grader notes

- `tool_used` counts with `min: 1` by default. The `never-asks` grader in `run-never-asks` sets
  `min: 0, max: 0` so that zero calls passes.
- If `tool_used` turns out not to count calls made inside subagents, `run-never-asks/graders/starts-a-worker.md`
  and `never-asks.md` must become `llm` graders that read the trace. This was not confirmed, because
  the cases have not been run yet (see below).
- Some reconcile graders read the plan file itself (`target` or `focus` set to
  `{ source: file, path: run/tasks.json }`), as the eval docs describe. Not yet confirmed by a run.

## Compare plans with and without a design

`factory/tools/plan-arms.mjs` runs the planner on `factory/test/fixtures/plan-ref/` in two arms:
`design` (the run has `design.md`) and `no-design` (`plan.design` is false and there is no
`design.md`). Each run builds a fresh repository, locks and starts a run, sends the planner its
tasks packet with `claude -p`, then runs `factory validate tasks` and grades coverage.

```sh
node ak-skills/factory/tools/plan-arms.mjs --runs 3
```

It prints one row per run (validated first time, coverage, task count) and a mean per arm.
Each run is one `claude` call on Opus; six calls by default. Options: `--runs`, `--fixture`,
`--plugin-dir`, `--model`.

Coverage alone: `node ak-skills/factory/tools/grade-plan.mjs <tasks.json> <reference-files.txt>`
prints `{tasks, covered, missed, coverage}`. A reference file is covered when a task's `touches` reaches it.

## Compare the shape of plans

`--shape` measures what makes a plan's tasks wait for each other: the longest `after` chain, the most
tasks at one depth, the paths three or more tasks queue on, and the `after` links with no reason. It
runs on `factory/test/fixtures/plan-shape/`, where one test file and one server file invite a queue
that the work does not need. `--baseline <checkout>/ak-skills` adds an arm that runs another
checkout's CLI and plugin, so its planner follows its own rules; this checkout measures both.

```sh
node ak-skills/factory/tools/plan-arms.mjs --shape --baseline <old checkout>/ak-skills --runs 3
```

This checkout's arm prints two rows per run: `first draft` (the first valid plan) and
`after shape round` (the plan after the planner was sent back once; the same numbers, with a note,
when no round was due). In the second row, `validated first time` says whether a plan was adopted.
A baseline that holds no draft prints one row per run.

The command above makes nine `claude` calls on Opus when every current first draft is held and no
draft is refused: three for the baseline, six for this checkout. A refused draft is sent back and
costs another call, up to six calls for one run of one arm.

## Replay a run's reviews on another model

`node ak-skills/factory/tools/review-replay.mjs --run <run-dir> --repo <repo> --model sonnet --out <dir> --judge opus`
replays a finished run's review packets on the named model and counts the send-backs it repeats and the clean
approvals it keeps. Each attempt is one `claude` call (30 by default: `--back`, `--clean`), plus the judge's.

## Grade a real run

```sh
node ak-skills/factory/tools/grade-run.mjs <run-dir>
```

reads a finished run's files and reports how it went.

## Advisory

`S-14` (the run never asks) and the plan arms are advisory. They measure; they do not gate a release.

## Log

**2026-12-06.** The suite was run once from `ak-skills/` with
`claude plugin eval . --scaffold --no-publish --runs 1 --max-cost-usd 5`, without a terminal.
It stopped before running any case or spending anything:

```
Error: <checkout>/ak-skills is not a trusted plugin directory, and this run cannot stop to ask you about it (no interactive terminal, or --json / CI). [...] Run it once in a terminal to trust this directory, or pass --trust-plugin to assert that you trust this plugin's code and eval suite (e.g. in CI).
exit 1
```

Trusting the directory is the owner's call, so it was not answered. No grader has been checked
against a real run yet.

**2026-12-23.** Four cases (the three reconcile cases and `reviewer-reconcile-dropped-test`) and the
`--shape` mode of `plan-arms.mjs` were added. None of them has been run with a model.
