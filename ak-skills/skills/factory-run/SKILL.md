---
name: factory-run
description: Use when the owner asks to carry out a locked Factory run by its run id, as in /factory-run <run-id>; not for ordinary coding requests.
---

# Factory run

You carry one locked Factory run to its end by doing what the CLI tells you, one action at a time. Nobody answers questions during a run.

## Procedure

1. Run `factory next --run <run-id>`. This binds the session to the run. The JSON object on the last line of its output is the action.
2. Do the action its `action` field names, as in steps 3 to 7. Every command an action gives you prints the action after it as the `next` field of the JSON object on its last line. Do that one next.
3. `dispatch`: call the Agent tool with `subagent_type` set to `ak-skills:` followed by `agent`, `model` set to `model`, and the prompt `Your packet is <packet>. Read it and do exactly what it says.`, with `<packet>` replaced by the `packet` path. When the agent returns, run the `after` command. When `after` is a `factory record` command, give it the agent's final message on stdin through a quoted heredoc.
4. `exec`: run `command` with a timeout of `timeout_s` seconds. When `timeout_s` is over 540, run it in the background and wait for it to finish.
5. `open_pr`: the run is finished and the guard no longer applies. `command` pushes a branch and opens a pull request, so it acts outside this machine. Run it exactly as given, once. Report the pull request link and the end state: needs-human when `draft` is true, verified when it is false. Then stop.
6. If `open_pr`'s command fails, show its error and the path in `body`, and stop. Do not retry it or change it.
7. `done` or `refuse`: run `factory status --run <run-id>`, show its output and any `reason`, and stop.
8. If the `after` command exits 1, send its error text to the same agent once and run `after` again with the agent's new reply. If it fails again, run `factory next --run <run-id>` and follow it.
9. If a command prints no JSON object, or its object has `next` null and a `next_error`, run `factory next --run <run-id>` and follow it. Run it only then: each call is logged, and the same action three times in a row stops the run as stuck.
10. While the run is in its run stage, the guard hook refuses protected commands and writes outside the worktree and the run folder. A refused tool call comes back as an error with a reason. Do not retry it or work around it; run `factory next --run <run-id>` and follow it.

## Rules

- Never edit, create or delete a file yourself. The agents and the CLI write every file.
- Never read a packet, a log or a diff. Pass paths, not contents.
- Never ask the user anything. The spec stage was the time for questions.
- Never skip or reorder an action.
- Never run a command that an action did not give you, other than `factory next` and `factory status` as above.
