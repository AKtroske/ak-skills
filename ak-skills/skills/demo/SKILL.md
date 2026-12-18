---
name: demo
description: Use when the owner wants a short recording of what shipped, as in /demo [<run-dir>|<PR>|<branch>|<video>]; open-pr also calls it.
---

# Demo

Makes `demo.mp4` and a short silent `demo.gif` that show what a change delivered, narrated when the voice works. Output goes to `<dir>` (voiceover and assemble leave a `.gitignore` of `*` there): `<run>/demo/` for a Factory run, otherwise `./output/demo/<branch>/`. This is the folder `open-pr` and `open-pr-publish` read from.

No screenshots. Never take one, and never view an image. Video is the only visual. The GIF and any poster frame are cut from the video by ffmpeg and nobody looks at them.

## Steps

1. Pick the sources, in this order, and use the first that exists:
   1. a Factory run folder (`request.md`, `spec.md`, `scenarios.json`, `decisions.md`, `outstanding.md`, `evidence/`)
   2. a PR or branch (diff, commits, body)
   3. loose inputs (a video, a description)
2. Write the story yourself, first person, plain and direct, about what was delivered. Pace is about 190 words a minute. Aim for 20 to 40 seconds for a small change and at most 120 seconds for a big one. That is about 65 to 125 words for 20 to 40 seconds, and at most 380 words for 120. Write `script.trace.md` next to it: one line per claim naming what shows it (a scenario, a check result, a commit or a clip). A claim with no trace is cut.
3. Get visuals, falling to the next when one fails:
   1. clips the UI checks already recorded: glob `<run>/evidence/*/*/video-*.webm` (that is `<run>/evidence/<S-n>/<ui-scenario-id>/video-<viewport>.webm`)
   2. a fresh Playwright recording of the story's flow through the repo's adapter (read `.claude/open-pr.md`, section `## Demo`, for starting the app, signing in and seeding)
   3. diagram scenes rendered to video, for backend-only work: an HTML page of boxes and arrows, recorded for a few seconds with the same Playwright recorder (never view it)
   4. none: skip voiceover and assembly entirely; the PR body just has no demo block
4. Write `script.txt` (one `id|text` per line, see voiceover) and `plan.json`:
   ```json
   {"scenes": [{"id": "01", "clip": {"path": "a.webm", "inS": 0, "outS": 8}, "narration": "voice/01.wav"}]}
   ```
   Each scene has a `clip` (diagram scenes are clips too); `narration` is optional. A scene lasts as long as the longer of its narration plus 0.6 s and its clip. Never speed the voice up.
5. Run voiceover, which you may skip, then assemble:
   ```
   ${CLAUDE_PLUGIN_ROOT}/bin/media voiceover <script.txt> <outDir>
   ${CLAUDE_PLUGIN_ROOT}/bin/media assemble <plan.json> <outDir>
   ```
   Point each scene's `narration` at the WAV that voiceover wrote (see `lengths.json`). If voiceover fails or is skipped, assemble without `narration`; the silent recording still ships.
6. With no PR, open `<outDir>/demo.mp4` and stop. Under `open-pr`, hand `<outDir>` back.

## Rules

- No screenshots, and never view an image.
- Recordings show seeded or invented people only. If a clip shows real data, cut it.
- The voice is voiceover's call: the owner's clone only on a private repo or no repo, `say` otherwise. Do not override it.
- A failure falls through to the next visual and never stops the work. Say in one line what fell back.
- Do not run speech alongside a heavy build or a test run; the machine has 16 GB.
- Model routing: write the story yourself (Sonnet when dispatched). Hand recording and assembly to a Haiku subagent with the exact commands above and the paths filled in.
