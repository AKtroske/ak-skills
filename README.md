# ak-skills

Personal [Claude Code](https://docs.claude.com/en/docs/claude-code) plugin —
skills (and, later, agents) by Akahi Troske.

This repository is a Claude Code **marketplace** containing one plugin,
`ak-skills`.

## Install

```
/plugin marketplace add AKtroske/ak-skills
/plugin install ak-skills@ak-skills
```

## What's inside

| Type | Name | What it does |
|------|------|--------------|
| Skill | **mental-model** | Builds deep understanding of code through structured teaching + an adaptive quiz. Analyzes a branch diff, PR, directory, or whole repo; teaches with ASCII diagrams + bite-sized notes; then runs a Leitner-system spaced-repetition quiz. |
| Skill | **prd** | Turns an idea into a PRD: gathers context from what is connected (notes, the code, the web), talks it through, then writes the document and an HTML page with a mock, and says whether it is ready to build. Has no dependency on a repository, so it also works as a skill in the Claude apps. |
| Skill | **factory-spec** | Turns a product request into a locked spec for a Factory run, in conversation with you. |
| Skill | **factory-run** | Carries out a locked Factory run, unattended, and opens a pull request. |
| Skill | **voiceover** | Turns a script into narration in the owner's cloned voice (macOS `say` on public repos), checked by reading each line back. |
| Skill | **demo** | Makes a short narrated recording of what shipped, from recorded clips, a fresh recording or diagrams. No screenshots. |
| Skill | **open-pr** | Opens a pull request in one shape (intent, requirements, verification, needs human review, implementation) with a demo and Artifacts pages. |

The agents under [`ak-skills/agents/`](ak-skills/agents/) serve Factory runs.

## mental-model

A teaching tool: the goal isn't to do work for you, it's to make *you*
understand a slice of code — how data flows, how modules talk, and how a change
ripples through the system.

**Use it when:**
- Reviewing a feature you (or an agent) just built
- Revisiting an existing implementation to onboard or refresh

**Invoke:**

```
/mental-model                       # current branch's changes vs the default branch
/mental-model <pr-url|commit-range> # a specific PR or range
/mental-model backend/internal/...  # an existing directory or file
/mental-model repo                  # whole-repository architecture
```

It teaches first (ASCII architecture diagram, data-flow walkthrough, one key
insight), then quizzes you with a three-round Leitner box system — promoting
notes you know and re-teaching the ones you miss — and finally offers to save
your notes for later.

## voiceover, demo and open-pr

Three skills that nest: `open-pr` includes `demo`, and `demo` includes `voiceover`. They share the `bin/media` toolkit and need `ffmpeg`.

- `/voiceover <video|script>` writes narration WAVs, or a narrated video. The cloned voice is used only on a private repo or no repo; public repos get `say`.
- `/demo [<run-dir>|<PR>|<branch>|<video>]` writes `demo.mp4` and `demo.gif` to `<run>/demo/` or `./output/demo/<branch>/`. Visuals come from recorded clips, then a fresh recording, then diagrams. No screenshots are taken or viewed.
- `/open-pr [--run <run-dir>] [--draft] [--refresh <PR>]` opens or refreshes the PR and ends with one JSON line `{"ok", "pr_url", "mode", "error"}`. A repo describes its checks, rules and demo setup in `.claude/open-pr.md` (see `skills/open-pr/references/repo-checks.md`). A demo or artifact failure never blocks the PR.

## Factory

Factory turns a request into a reviewed pull request in two stages. In the spec stage you and
Claude write the behaviour, its scenarios and their checks, close the gaps reviewers find, and
lock the spec once you approve its page. In the run stage a fresh session plans tasks, has
agents build and review each one against its checks, runs a final pass, and opens a pull request
with the evidence, asking nobody anything on the way.

```
/factory-spec <request>   # spec stage: a conversation that ends with a locked run id
/factory-run <run-id>     # run stage: unattended, in a new session
```

From spec to run: the spec stays in the run folder outside the repository and is never checked in.
`/factory-run <run-id>` opens the build in a new session when the app can start one, so the build
never runs in the conversation that wrote the spec. Add `--here` to run it in the current session
instead. `factory handoff --run <run-id>` prints what a new session needs: whether the run is
ready, the folder, a title, the prompt and a command line.
A run builds from the newest commit of its base branch when it starts, not the commit from when
the spec was written. The move is recorded and shown by `factory status`.

Each repository describes itself in `.factory/profile.json`: `branch`, `ladder` (the worker models,
lowest first), `limits`, `checkers`, `standing` checks, `environments`, `protected` paths and
commands, `pull_request` (the command that pushes and opens the pull request; it runs in the
run's worktree; a `"skill": "plugin:skill"` entry, as in `ak-skills:open-pr`, makes `factory-run`
open the pull request through that skill with `--run <run folder>` (and `--draft` for a
needs-human run); `command` then runs once only if the skill fails; `{base}` is
`pull_request.base` when the value is `{ "command", "base" }`,
else the branch checked out when the run started), and optionally `models`, `plan`, `review`,
`build`, `verify`, `start` and `context`. This repository's own profile is at
[`.factory/profile.json`](.factory/profile.json). Runs live outside the repository, under
`~/.factory` (or `$FACTORY_HOME`).

A run ends in one of three states: **verified** (every scenario's evidence counted at the head
commit; a ready pull request), **needs-human** (decisions made without you or work left
outstanding; a draft pull request that lists them), or **blocked** (no pull request).
`factory permissions` prints allow rules for an unattended run; you add them to your own
settings. The run's guard is a seatbelt, not a sandbox: see [factory guard](#factory-guard).
A run that ended blocked carries on, once its cause is fixed, with
`factory next --run <run-id> --resume` (or ask `/factory-run` to resume it).

A checker's exit code is its result: 0 passes, 75 means the check could not run (blocked), 76
means it ran, found nothing it can call broken, and found something only a person can rule on (a
question), and anything else fails. A question is not run again and does not fail its task: the
task is still approved and its work kept. But the scenario or standing check is not counted, so the run
ends **needs-human**, and the pull request body shows the question with the last lines of the
check's log. Unless the checker has a judge (see below), nothing in Factory answers the question or
resumes the run afterwards: a person rules, and re-runs the check or starts a new run. A red-first
test that exits 76 before its build exists fails the task, because a question is not a red test.
For a task that writes a red-first test, the review packet shows the last lines each such test
printed, so the reviewer can tell a test that fails because the behaviour is missing from one that
fails on an import error or a typo.

Each task lists the paths it may change (`touches`), and in a strict run (see Build mode below) a
change outside them fails the attempt.
When the plan gave a task the wrong paths, the worker says which ones it needs, the decider
confirms it (`replan`), and the planner corrects that one task: only its `touches` and `after`
may change, under the same validation as the first plan. A task gets `limits.replans`
corrections (2 by default); the pull request lists every one.

When a task is stuck, the decider picks one of: `decide` (settle a gap in the spec), `replan` (the
planner corrects the task's own paths), `fix-first`, `park` or `halt`. `fix-first` is for a task
whose cause is outside its own paths, such as a fault in a test file it may not change. The decider
names those paths, the planner adds one task that changes them, and the stuck task is parked waiting
for it, with the tasks after it. When that task is approved the stuck task is brought back and gets
one more attempt, which does not count against `limits.revivals`. A task gets `limits.replans`
`fix-first` requests. If the new task is itself parked, the stuck task stays parked, and
`factory status` and the pull request say it waited for a task that was set aside.

When a task cannot be finished it is parked: its work is saved, the tree is put back, and the
tasks after it are parked with it. A parked task is retried once after something has landed, that
is, once a final round has run and a repair has since changed the approved head, with nothing else left to run. A task that landed in the main phase does not use up the retry. Its saved
work is put back in the tree if it still applies, and one worker attempt follows, on the rung the
last attempt ran on, with a note saying why it was set aside. If that attempt fails, or the
reviewer or worker raises a question, the task is parked again and not retried a second time. If
it passes, the tasks after it run. `limits.revivals` is how many retries a task gets (1 by
default; 0 turns retries off). In a repair round the planner may not put a task after a parked
task, since it would never run: the fix goes in a task that does not depend on it, and the parked
task is retried once the fix lands. A repair round whose tasks commit nothing does not trigger
another final check; its failures go to the gate. `factory status` shows whether a parked task
has been retried.

### Writing a profile

`factory init` needs `.factory/profile.json` in the repository and refuses without it. This is a
minimal one with every required section; copy it and change the commands to your own:

```json
{
  "branch": { "pattern": "factory/{run}", "never_commit": ["main"] },
  "ladder": ["haiku", "sonnet", "opus"],
  "limits": {},
  "checkers": { "cmd": { "cmd": "{ref}", "env": null, "timeout_s": 600, "alone": false } },
  "standing": [{ "id": "tests", "checker": "cmd", "ref": "npm test", "paths": ["src/"] }],
  "environments": {},
  "protected": { "paths": [".github/"], "commands": ["git push", "gh pr merge"] },
  "pull_request": "git push -u origin {branch} && gh pr create --base {base} --head {branch} --title {title} --body-file {body} {draft_flag}"
}
```

A checker may carry `"level"`: `"e2e"` when it runs the product the way a user or caller does, or
`"unit"`; it is optional, and any other value is a profile error. The level is advice: the approval
page marks each scenario "end to end", "unit" (with the reason the scenario gives) or "not end to
end", and counts them under "At a glance". Nothing blocks a lock because of a level. A scenario
whose checker is a unit checker can say why that is enough with `"level": "unit"` and a one-sentence
`"why"`.

```json
"checkers": {
  "unit": { "cmd": "{ref}", "env": null, "timeout_s": 600, "alone": false, "level": "unit" },
  "e2e": { "cmd": "{ref}", "env": "local", "timeout_s": 900, "alone": true, "level": "e2e" }
}
```

A repository whose tests all run through one test runner can define a second checker, with the
same command, for its end-to-end tests. A standing check with no `paths` runs only in the final
round, never after a single task, so a command that runs the built product once on a fixture (a
smoke run) belongs there.

Every task's first attempt runs on the first model of the ladder. `"start"` is optional and gives
the rung of the ladder a task of a role starts on, for example `"start": { "check": 2 }` to have
the tasks that write tests begin on the second model. The roles are `build` and `check`, the
default is 1 for both, and a rung outside the ladder is a profile error. The planner cannot raise a
task's rung unless the profile sets `"start": { "plan": true }` (false by default); then a task's
own `start` in the plan may raise it, never lower it.

A failed attempt normally moves one rung up, or to the top rung when it fails the same way as the
attempt on the rung below. It gets one more try on the same rung when the worker was not the cause: the attempt ran
at the same time as other tasks, it reported `blocked` or asked a question, or the decider's ruling
found a cause other than the code. That never happens twice in a row on a rung. The try on the same
rung always runs alone, so it can run its own checks; when it fails the same way, the task goes up
one rung, not to the top.

A worker's packet carries the decider's rulings on its own task, and up to five rulings made for
other tasks that share a check with it, newest first. It also says which checks another task that
is not yet approved has to pass too.

### The spec format

A run records `spec_format` in its `run.json`. New runs are format 3; a run without the field is
format 1 and is validated, locked and run as before. `factory validate spec` applies these rules
to format 2 and later; the sketch requirement for `ui` surfaces applies to format 3 only.

- `spec.md` opens with an overview before the first requirement: `## Summary` (an executive
  summary of at most 100 words), then `## Problem` (what is wrong or missing today), then the
  scope and at least one diagram (a fenced block named `flow` or `sequence`). The findings are
  `overview-no-summary`, `summary-too-long`, `overview-no-problem` and `overview-no-diagram`.
- Each requirement is `## R-n <title>`, then one sentence in italics, then `#### Acceptance
  criteria` with one sentence per bullet. Further groups are level 4 headings (`Failure handling`,
  `Exact wording`, `Definitions`, `Data`). No paragraph is longer than 60 words, and no level 2 or
  3 heading appears inside a requirement.
- Each scenario in `scenarios.json` has `covers`, a non-empty array of the requirement ids it
  proves, and every requirement is covered by at least one scenario.
- `surfaces.json` is optional: use it when the work has something a person or caller touches (a card,
  a page, an endpoint, a job); a refactor or a doc change has none. It is an array of surfaces, each
  with a unique `name`, a `kind` (`ui`, `api`, `job` or `other`), `states` (each a unique `name`, a
  one-sentence `when`, and an optional `shows`), `actions`, and an optional `not_possible` list of
  `{state, action, why}`. A scenario joins a surface with `surface`, `state`, `action` and, when the
  state changes, `next`. The approval page shows one block per surface: a state diagram, a grid of
  state by action (a cell with neither a scenario nor a `not_possible` entry shows as a gap), and the
  scenarios grouped by action; checker, ref and red-first sit in a fold for the builder. The findings
  are `surfaces-invalid`, `surface-duplicate`, `scenario-surface-unknown`, `scenario-surface-incomplete`,
  `scenario-state-unknown`, `scenario-action-unknown`, `scenario-not-possible`,
  `surface-no-happy-path`, `surface-no-unhappy-path`, `surface-state-unused` and
  `surface-action-unused`. `surfaces.json` is locked with the spec.
  The state diagram is drawn only when the transitions form a flow of two or more steps (a chain or
  a loop); a single transition, or several states into one, is shown by the grid's "→ next" alone.
  Each state of a `ui` surface also carries a `sketch`: a few short lines, each `<kind>: <text>`,
  that the page draws as a small wireframe of the state (layout and words, never styling). The kinds
  are `title`, `text`, `note`, `error`, `input`, `image`, `button`, `chips`, `list`, `row`, `badge`,
  `link` and `divider`; in the item kinds a ` | ` separates items, a trailing `*` emphasises one and
  a trailing ` (off)` disables it. A state may also name `"mock": "<file name>"`, a file in
  `source-files/` that the page links to. The findings are `surface-sketch-invalid`,
  `surface-sketch-missing` (runs in format 3 and later) and `surface-mock-unknown`.

  ```json
  {"name": "Empty", "when": "The list has no items.", "sketch": ["title: Shopping list", "note: Nothing here yet", "input: Add an item", "button: Add* | Clear (off)"]}
  ```
- `design.md` holds a diagram. Each `## A-n` section opens with one to three plain sentences, then
  its `Serves:` and `Files:` lines, then a `#### Detail` heading for the exact formats; the
  approval page folds what is under `#### Detail`.
- Every gap a reviewer reports starts open, including one with a proposed default. `factory gap
  close` closes it (`--by default`, `spec-changed` or `out-of-scope`), and `factory lock` refuses
  while any gap is open.

#### Two kinds of gap

A reviewer marks each gap with an `impact`. An `owner` gap changes what a user sees or pays, what
data is kept or deleted, what is in or out of scope, a promise to another system or team, or
something costly to undo; the owner is asked. A `detail` gap is a default a competent builder
would pick without asking (internal naming, an edge case with one sensible answer, how strongly a
test proves something); a detail gap cannot block. A gap with no `impact`, including any recorded
before the field existed and any made from a source document's open questions, counts as `owner`.

`factory gap settle --run <run>` closes every open detail gap with its own default, marks it
`settled: true` and gives the reason `settled without asking: <default>`. It prints `settled`,
`left_open` (a detail gap with an empty default stays open) and `owner_open`, and is safe to run
twice. The spec agent writes each settled default into the spec, then asks the owner only the
`owner_open` gaps.

The approval page has one "Decisions" section near the top: "Waiting on you (N)" (owner gaps
first, tagged "your decision"; open detail gaps muted underneath), then "Decided with you (N)",
the other closed gaps and how each closed, open on the page, then one line linking to the
settled gaps. "Settled for you (N)" stays in the Reference part, a folded list grouped by
requirement, scenario and design section under one sentence saying how many were settled. When a
spec needed more than 10 owner decisions the Decisions section opens with one advisory line;
that never blocks the lock.

### Starting from a document

`factory init --from <file or folder>` starts a run from any text document: a PRD, a design doc, a ticket or meeting notes. Nothing is turned away for its format, because the spec agent reads it, tells the owner what it answers and what is missing, and asks for the rest. The run keeps a frozen copy as `source.md`, so later edits to the original change nothing; other documents and mock files in a folder are kept in `source-files/`. A document written by the `prd` skill adds more: each row of its open questions becomes an open gap that `factory lock` refuses to pass, and the spec agent writes `prd-trace.json`, which says for each behaviour which spec requirements it became or why it was left out. The approval page then shows the trace in a "From the PRD" section. `source.md` and `prd-trace.json` are locked with the spec.

### A judge for a check

A repository can name an agent of its own that answers a check's questions. A checker in the
profile may carry a `judge`:

```json
"screens": {
  "cmd": "tools/check-screens {ref} --out {artifacts}",
  "judge": {
    "agent": "screen-judge",
    "cmd": "tools/check-screens {ref} --out {artifacts} --answers {answers}",
    "brief": "Read {artifacts}/questions.json and answer every entry. Return {\"answers\": [...]}.",
    "model": "opus"
  }
}
```

- `agent` (required) is the full subagent type of the repository's agent.
- `cmd` (required) is the command that runs the check again with the answers. It must contain
  `{answers}`, the path of the file that holds the judge's reply, and may use the same
  placeholders as the checker's `cmd`.
- `brief` (optional) is text for the judge's packet. It may use `{id}`, `{ref}`, `{artifacts}` and
  `{worktree}`.
- `model` (optional) defaults to `models.strong`.

The order of events: the check exits 76 and its task's checks pass. Before any review or commit,
Factory dispatches the judge with a packet that holds the check, the end of its log and where to
look. The judge returns one JSON object. Factory stores it as it is and runs `judge.cmd` once, in
the worktree, with the checker's time limit. The exit code of that run is the check's new result,
and its log is the check's log from then on. Factory does not look inside the answer; only the
command reads it. A task whose checks fail or are blocked is not judged: it is retried or halted
as usual, and the check runs again later. In the final round the judge is asked before triage.

What a judged result leads to:

- **pass**: the task goes on to review or commit, and in the final round the scenario counts.
- **fail**: the attempt has failed. The next attempt is on a higher rung as for any failed check,
  and its packet shows the end of the judged log. In the final round the scenario fails and goes
  to triage and repair like any other.
- **76 again**: the check stays a question and is not judged a second time. The task is approved,
  and the run ends needs-human with the question and the end of the judged log in the pull
  request body.
- **75**: blocked, like any blocked result.

The judge only reads. During a run the guard refuses a judge every Write, Edit and Bash call.

Two cautions for the author of a profile. Protect the files the judge reads as its reference (list
them under `protected.paths`): a worker could otherwise edit what it is judged against. And make
the judge command exit 76 when it cannot use the answers, so that an unusable answer goes to a
person and is not counted against the worker.

### Build mode and the end score

`build.mode` in the profile is `"lenient"` (the default) or `"strict"`; any other value is a profile
error. `factory start` writes the mode into `run.json` once, from the run's frozen profile, and a
resume never changes it. A run whose `run.json` has no mode started before the setting existed and
is strict. A strict run behaves as described in the rest of this file. A lenient run keeps going and
is judged at the end:

- `touches` is a guide. A file outside it does not fail the audit; the audit lists it as `outside`
  (with `outside_ok: true`), the commit includes it, and `done.json` records it. One exception: a
  file that is in the `touches` of an approved `check` task and not in the task's own is listed as
  `owned_tests` and fails the audit, so a build cannot loosen its own tests. The route for that case
  is the decider's `fix-first`. Protected paths, the lock, hidden index entries, a moved head and
  tampering fail the audit as in a strict run. The worker packet says all this, and asks the worker
  to name each outside file in its report with one line on why.
- A red-first test that passes before its build is a note, not a failure.
- Work whose checks pass and whose audit is clean always lands. When the review asks for changes
  and no rung is left, `factory commit <task> --with-findings` commits it with the review's
  findings kept in `done.json`. A review that asks a question still goes to the decider. When the
  decision allowance, the path corrections or the planner's correction run out, a task whose checks
  pass is landed with the reason as a note; one whose checks fail is parked.
- The decider has one more action, `land`: keep the task's work as it is although its checks fail,
  so later tasks can build on it (`factory commit <task> --land --reason <text>`, which writes
  `landed: { reason, failing }`). It needs a clean audit and falls back to `park` without one. It
  is refused in a strict run. No passing evidence is written for a scenario that failed; the final
  round judges it.
- `park` sets only that task's work aside (its patch is saved and the retry after a repair still
  works). The tasks after it are still attempted, and their worker packet says which task was set
  aside and why. A task whose `after` names a task that waits for a fix that has not landed waits
  too.
- `limits.decisions` defaults to no limit; a number in the profile is still enforced. A strict run
  keeps the default 3.
- A command that cannot start is caught at the lock: each scenario's command and each standing
  check's command is parsed (never run) with `sh -n`, and a command that does not parse is a
  `check-command-syntax` finding.

At the end every run computes a score over the scenarios: `passed` is the scenarios whose evidence
the gate counts, and it is met when `passed / total` is at least `verify.pass_mark` (a number above 0
and at most 1; 0.9 by default; with no scenarios it is met). The end state is still **verified**,
**needs-human** or **blocked**. In a lenient run the score is the first line of `outstanding.md` and
of the pull request body ("151 of 159 scenarios pass (95%), above the 90% pass mark."), and rulings
made during the run no longer stop **verified**: **verified** needs nothing outstanding, nothing
parked and no halt. The rulings, landed tasks, review findings kept, files outside the plan and
tests that passed before the build are listed as notes, one line each and grouped by kind, under
"Notes from the run" in the pull request body. `factory status` prints the score once a final round
has run, and the counts of notes by kind.

When a lenient run ends or halts, `factory next` (with its `done` or `open_pr` action) and
`factory status` return `summary`, plain sentences in this order: the end state in words, the score,
the notes by kind, then each outstanding item as one line (at most 12, then "and N more"), and
`ask`, one question with a recommended answer when the run needs a person, or null. `/factory-run`
relays them as they are.

What still stops a lenient run: a broken environment (blocked checks), tampering, a protected path,
a changed locked file, and a `halt` by the decider.

### When tasks are reviewed

A task is reviewed on `models.review` (`sonnet` by default). The strong model reviews a
`reconcile` task, and a task that at least `limits.strong_review_dependents` other tasks name in
their `after` (3 by default, direct links only; 0 has the strong model review every task). The
final review, the planner and the decider stay on `models.strong`.

`review.tasks` in the profile says when the reviewer reads the code:

- `"every"` (the default): each attempt whose checks pass is reviewed, and `factory commit`
  refuses a task without an approving review of the checked tree. A review that asks for changes
  sends the task back to a worker.
- `"final"`: tasks are not reviewed one by one. An attempt whose checks pass is committed at
  once. When every task is finished and the final pass is done, the reviewer reads the run's whole
  change once, from the base commit to the head, before the gate.

`"final"` makes one review in place of one per attempt, so it costs less. The cost is that a review
finding is not sent back to a worker: a request for changes or a question ends the run
**needs-human**, with the findings in the pull request body. A run is **verified** in this mode
only with an approving review of the head commit. A run that stops at a halt goes to the gate
without the review.

### Token use

The session that carries a run adds the token count its harness reports for each agent to the
command it runs after that agent (`--tokens`, and `--tool-uses` and `--duration-ms` when known).
Factory records each report in `usage.jsonl` in the run folder. Each line of `log.jsonl` carries the
tokens reported for its task so far, and `factory status` and the pull-request body show totals by
role and by model. These are tokens, not money. A harness that reports nothing leaves `tokens` null
and no total is shown; nothing is ever estimated. The spec stage does not report usage yet.

### Tasks at once

`limits.tasks_at_once` in the profile says how many tasks are written at the same time in the one
worktree. It is off at 1, the default, and capped at 2. At 1 nothing below happens and a run is
exactly as it was.

With 2, a round has two phases. In the write phase the first two ready tasks that do not share a
path in their `touches` each get a worker, and the session starts both together. A worker changes
only files under its own task's `touches` and runs no test, lint, build or check command, since
the other task's files may be half written. When every worker has returned, Factory lifts each
task's changed files out of the tree into a patch and restores the tree to the approved head. In
the verify phase the tasks go one at a time, in plan order: Factory puts one task's patch back, and
the usual path runs for it, which is the check, the review and the commit. Each commit is still
exactly the tree that was checked.

Workers in a round run no tests, so more first attempts may fail their check. A shared attempt
that fails its check or review is tried again at once, alone and on the same rung, so it can run
its checks. The task then stays in the tree and takes its later attempts alone until it is
finished. One case differs: a worker that returned without a report is sent again alone on the
same attempt, and if that fails the task is lifted out of the tree and kept, to join a later round
on the next rung. A task that needed or changed a
file outside its `touches` is never pooled again.

A stray file is a changed file that no task of the round owns and no report names, or a file
under one task's `touches` that another task's report says it changed. It is not committed. It is
kept in `pool/stray-<round>.patch` in the run folder and is gone from the tree. Files are credited
by path: a worker that changes another task's file and does not report it is not detected, and
that file is judged by its owner's check and review.
`factory status` shows the pool while one is open.

No speed-up has been measured yet.

### Limits

- A path correction can widen one unfinished task. It cannot change a task's checks, add a task,
  or give a build task a test file; a task that needs one of those is parked for a person.
- Only a **blocked** run can be resumed. **verified** and **needs-human** are final: a change
  needs a new run.
- A session stays bound to its run while the run is in its run stage. Start another run in a new
  session.
- The guard is a seatbelt, not a sandbox. A shell command run by the same OS user can write
  anywhere.
- No eval case has been run against a model yet, so which grader options work is unconfirmed.
- Checks run in the worktree and see its git-ignored files.
- An approval commits without running git hooks.
- A checker must not write files git does not ignore: the audit counts them as changes.
- The profile is frozen at `factory lock`; later edits to `.factory/profile.json` do not reach
  the run.
- Runs are filed under the repository's folder name, so two repositories with the same folder name
  share `runs/<name>/`.
- The `run-never-asks` eval case writes under your real Factory home unless `FACTORY_HOME` is set.

## Layout

```
ak-skills/                       # marketplace (this repo)
  .claude-plugin/marketplace.json
  ak-skills/                     # the plugin
    .claude-plugin/plugin.json
    skills/mental-model/SKILL.md
    skills/prd/                    SKILL.md, the PRD template, the page template, test prompts
    skills/factory-spec/SKILL.md
    skills/factory-run/SKILL.md
    skills/voiceover/SKILL.md
    skills/demo/SKILL.md
    skills/open-pr/                SKILL.md, the PR body template, the repo-checks reference
    agents/                      # Factory agents
    bin/factory                  # the launcher the skills and hook call
    hooks/hooks.json             # the guard hook
    factory/                     # the factory CLI, checklists, tools and tests
    evals/                       # eval cases for the Factory agents and skills
  .factory/profile.json          # this repository's Factory profile
```

## License

[MIT](LICENSE).

## factory guard

The `factory` run loop ships a pre-tool-use hook (`ak-skills/hooks/hooks.json`) that runs
`factory guard` before every Bash, Write, Edit, NotebookEdit and Agent call. A session is only
guarded after it has run `factory next` or `factory start --run <run>`, and only while that run
is in its `run` stage; every other session is allowed at once. In a guarded session it refuses
the profile's protected commands, writes outside the run's worktree and run folder, any command
or write that names the session bindings folder, and `factory` verbs (other than `status`) from
subagents. Inside the run folder each writer may write only its own files:

| Writer | May write in the run folder |
|---|---|
| `ak-skills:worker` | `tasks/<T-n>/report-<n>.json` |
| `ak-skills:planner` | `design.md`, `tasks.json` |
| main session | `replies/**` |
| any other agent | nothing |

A judge (the agent a checker's `judge` names) only reads: the guard refuses its Write, Edit,
NotebookEdit and Bash calls.

The plan a run enforces is `tasks-validated.json`, which `factory validate tasks` writes from the
planner's `tasks.json` only under a planner dispatch. Its entries never change and only new ones
are added, with one exception: a path correction, which changes the `touches` and `after` of the
one unfinished task the decider named and adds nothing.

It is a seatbelt, not a sandbox. It reads shell commands as text, so a redirect, a script or
`sh -c` can still write anywhere. `factory permissions` prints allow rules for your own
settings; it writes nothing.
