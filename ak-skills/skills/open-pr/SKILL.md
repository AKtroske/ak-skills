---
name: open-pr
description: Use when a change is ready for a pull request, as in /open-pr [--run <run-dir>] [--draft] [--base <branch>] [--refresh <PR>] [<TICKET-ID>], or when a Factory run hands over its branch.
---

# Open PR

Opens a pull request in one shape: Intent, Requirements, Verification, Needs human review, then Implementation collapsed. It adds a demo and one or two pages for the PR's Artifacts tab. It works in any repo.

Nothing blocks the PR. If the demo or any artifact step fails, fall back and open the PR anyway. Never commit to `main`; branches are `ak/<slug>`. No screenshots, and never view an image.

`<dir>` is `<run>/demo/` with `--run`, otherwise `./output/demo/<branch>/`. `pr-data.json`, the pages, `body.md` and the demo media all go there, because `/demo` writes there and `open-pr-publish` reads from it. The media tools write a `.gitignore` of `*` there, since narration WAVs can be in a cloned voice.

`<base>` is the `--base` value when given, otherwise the repo's default branch: `gh repo view --json defaultBranchRef -q .defaultBranchRef.name`.

Tools: `${CLAUDE_PLUGIN_ROOT}/bin/media` and `${CLAUDE_PLUGIN_ROOT}/bin/open-pr-publish`. `PrData` is the one JSON file they share.

## Steps

1. Read the repo's `.claude/open-pr.md` (format: `references/repo-checks.md`). Run the commands under `## Checks` that apply, and follow `## Rules`. If a check fails, stop and end with `ok: false` and the failure as `error`.
2. Gather `PrData` into `<dir>/pr-data.json`:
   - With `--run <run-dir>`: `${CLAUDE_PLUGIN_ROOT}/bin/media from-run <run-dir> <dir>/pr-data.json`.
   - Otherwise build it from the session, the spec or plan you worked from, and the commits. Verification comes from the checks you just ran, or says it was not recorded.
   - Write these yourself: `title`, `intent` (what was asked and why, one or two short paragraphs; a ticket id ends it as a last line `Ref <ID>`), `needs_human`, `implementation` and `architecture`.
   - `needs_human`: plain sentences a person can act on. No task ids, JSON or file paths. With `--run`, the drafted items are rough cuts of the run's decisions and outstanding items: read `decisions.md` and `final/outstanding.json` for their meaning, keep only what a person should judge, and drop instructions that were meant for a worker.
   - `implementation`: `architecture` is a few lines of high-level shape; `details` is a short list of notable things (migrations, flags, settings, docs touched).
   - `architecture.parts` and `links`: only when the change has a shape worth drawing. Each part has `id`, `name`, `does`, `files`, `requirements`.
   - Every claim traces to a passed check, a scenario or the recording. Name failures and gaps.
3. Commit and push. Stage files by name, message `type(scope): description`. With `--run` the branch is already committed, so push only. If `git rev-list --count <base>..HEAD` is 0, end with `ok: false` and the error `nothing to open`.
4. Run `/demo` when the change has UI, or is a big backend change, or the owner asks. Write to `<dir>`. If it makes no video, go on without one.
5. Build the pages and the body:
   ```
   ${CLAUDE_PLUGIN_ROOT}/bin/media page <dir>/pr-data.json <dir> --mp4 <dir>/demo.mp4
   ${CLAUDE_PLUGIN_ROOT}/bin/media body <dir>/pr-data.json <dir>/body.md
   ```
   The body comes from `assets/pr-body.md` in this skill. By default (`--embed gif`) the walkthrough shows `demo.gif` inline and points to the narrated recording, because GitHub's HTML preview did not play a video when tried. Add `--embed link|inline|markdown-attach` to `page` only to change that.
6. Open it: `gh pr create --base <base> --title <title> --body-file <dir>/body.md`, with `--draft` when any of these holds: `--draft` was given, any verification row is `fail`, `not tested` or `partial`, or `needs_human` is not empty. Then publish:
   ```
   ${CLAUDE_PLUGIN_ROOT}/bin/open-pr-publish <pr-url> <dir> [--lead html|markdown|comment] [--narrated] [--seconds <n>]
   ```
   It pushes `demo.mp4` and `demo.gif` to the `ak/<suffix>-assets` branch, publishes the pages with fallbacks, and puts the demo block in the PR body. The report carries `demo.mp4` as an attachment, which GitHub stores as an upload; the publisher reads that upload's URL back and puts it on a line of its own in the demo block, the only form a PR description plays (a link to the file on the assets branch downloads instead). With no upload it keeps that link and warns. It prints one JSON line `{ok, mode, assets, warnings}`. Pass `--narrated` when the voice was used, and `--seconds` with the demo length. Report its warnings; they do not fail the PR.
7. `--refresh <PR>`: push the branch first, re-run steps 2, 4 and 5 for the new head, then rewrite the description with `gh pr edit <PR> --body-file <dir>/body.md`. Recompute draft status as in step 6: when it needs a draft and the PR is ready, run `gh pr ready <PR> --undo`; when it does not and the PR is a draft, run `gh pr ready <PR>`. Then run `open-pr-publish` on the existing PR. It does not open a new PR.

## Rules

- Section order is fixed: Intent, Requirements, Verification, Needs human review, then Implementation inside `<details>`.
- The PR is a draft whenever something failed, was not tested or needs the owner.
- A demo or artifact failure never stops the PR. Say what fell back in the final report.
- Seeded or invented people only in any recording or page.
- A ticket id (`[A-Z]+-\d+`) in the arguments or the branch name is linked as `Ref <ID>`, the last line of the Intent. Never search for a ticket or ask about one; no ticket is fine.

## Finish

End your final message with exactly one JSON line, so a caller can tell failure from success:

```
{"ok": true, "pr_url": "https://github.com/<owner>/<repo>/pull/<n>", "mode": "html", "error": null}
```

Use `"ok": false`, `"pr_url": null` and the reason in `"error"` when no PR was opened. `mode` is the publisher's mode, or null.
