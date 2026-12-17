---
name: voiceover
description: Use when the owner wants words read in his voice or a video or frames narrated, as in /voiceover <video|script>.
---

# Voiceover

Turns a script into narration WAVs in the owner's cloned voice, checks each line by reading it back, and falls back to the macOS `say` voice when a line cannot be trusted.

## Steps

1. Get the script. Take the owner's text, or write one line per scene from the video or frames. Format: one `id|text` per line, for example `01|Buyers can now find local agents.` Keep each line short and plain. Spell out anything a voice would stumble on.
2. Run it:
   ```
   ${CLAUDE_PLUGIN_ROOT}/bin/media voiceover <script.txt> <outDir> [--engine qwen-small|qwen-large|say] [--over video.mp4 --at times.json]
   ```
   - `--over` narrates a video: `times.json` maps each line id to its start second, like `{"01": 0, "02": 7.5}`. The narrated video lands in `<outDir>/over/`.
   - The first run builds a Python venv in `~/.cache/ak-demo/venv` and installs the speech package. Later runs reuse it.
3. Read the JSON it prints (also in `<outDir>/lengths.json`): one entry per line with `wav`, `seconds`, `engine` and `wer`.
4. Report the files, and name every line whose `engine` is `say` and why (the repo is public or unknown, the clone failed, or its read-back missed).

## How a line is checked

The cloned line is transcribed back with a speech model. If the word error rate is over 0.10, the line is generated once more. If it still misses, that line uses `say`. Every WAV is loudness-normalised to 24 kHz mono.

## Rules

- Public or unknown repo: always `say`. No flag overrides this. The clone is used only when the repo is private or there is no repo. `bin/media` reads the repo's visibility from `gh`, so if `gh` is signed out the result is `say`.
- The voice files (`~/.config/ak-demo/voice/ref20.wav` and `ref20.txt`, mode 600) stay on this machine. Never copy them into a repo, an artifact, a log, a message or a commit, and never print their text.
- Never speed the narration up. If it is too long for the scene, cut words or hold the last frame.
- Tell the owner when a line fell back to `say`, since it will not sound like him.
- If the venv, the model or a conversion fails, the affected lines fall back to `say` on their own and the error goes to stderr. Report it; no flag is needed.
