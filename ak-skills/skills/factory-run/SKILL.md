---
name: factory-run
description: Use when the owner asks to carry out a locked Factory run by its run id, as in /factory-run <run-id>; not for ordinary coding requests. It opens the run in a new session unless `--here` is given.
---

# Factory run

You carry one locked Factory run to its end by doing what the CLI tells you, one action at a time. Nobody answers questions during a run.

## Procedure

1. Skip this step when the request has `--here`. Otherwise run `factory handoff --run <run-id>`. If its `ready` is false, show its `reason` and stop.
   - If this session has a tool that starts a new session, start one with a fresh context: the folder `cwd`, no separate worktree of its own (Factory makes the run's worktree), the `title`, the `prompt` and the `background` from the JSON, and this session's own permission mode. Tell the owner the run was started there, with its link or name when the tool gives one, and stop. Do nothing else for the run in this session.
   - If there is no such tool and this request is the first thing in this conversation, go on with step 2 here. Otherwise show the `command` line, say to run it in a new terminal, and stop.
2. Run `factory next --run <run-id>`. This binds the session to the run. The JSON object on the last line of its output is the action.
3. Do the action its `action` field names, as in steps 4 to 10. Every command an action gives you prints the action after it as the `next` field of the JSON object on its last line. Do that one next.
4. `dispatch`: call the Agent tool with `subagent_type` set to `agent_type` when the action has one, otherwise `ak-skills:` followed by `agent`, `model` set to `model`, and the prompt `Your packet is <packet>. Read it and do exactly what it says.`, with `<packet>` replaced by the `packet` path.
5. When the agent returns and the action has a `reply_file`, write the agent's final message, unchanged, to `reply_file` with the Write tool.
6. Run the `after` command. When your harness reported the agent's token count, add it to the end of the command first: ` --tokens <n>`, and ` --tool-uses <n>` and ` --duration-ms <n>` when it reported those. Add nothing when it reported no token count. Never estimate a number.
   - `dispatch_all`: do steps 4 to 6 for each entry of `dispatches`. Call the Agent tool for all of them in one message, so they run at the same time. When every agent has returned, run each entry's `after`, one at a time. Then run `factory next --run <run-id>` and do the action it prints.
7. `exec`: run `command` with a timeout of `timeout_s` seconds. When `timeout_s` is over 540, run it in the background and wait for it to finish.
8. `open_pr`: the run is finished and the guard no longer applies. It acts outside this machine. When the action has a `skill`, when `worktree` is not null, `cd` into it first with Bash, otherwise stay in the current directory; then call the Skill tool with it and the args `--run <run_dir>`, adding `--base <base>` when `base` is not null and `--draft` when `draft` is true. That skill runs in this session, pushes and opens the pull request; this is the one time this procedure runs work it did not get as a command. If it ended with `ok: false` or did not finish, run `command` once, exactly as given. Without a `skill`, run `command` once, exactly as given. Report the pull request link and the end state: needs-human when `draft` is true, verified when it is false. When the action has a `summary`, relay it as it is, one line each, then ask only its `ask` question when that is not null. Say no task id without its title, print no JSON, and show no command line unless the person has to run one. Then stop.
9. If the `open_pr` skill and `command` both fail, show the error and the path in `body`, and stop.
10. `done` or `refuse`: run `factory status --run <run-id>`, show its output and any `reason`, and stop. When the action or the status has a `summary`, relay it as in step 8 and ask only its `ask` question.

## When a command fails

11. If a command exits non-zero and the JSON object on its last line has a `next` action, do that action.
12. If the `after` of an action with a `reply_file` exits non-zero without a `next`, send its error text once to the same agent with SendMessage and that agent's id, write the agent's new reply to the same `reply_file`, and run `after` again.
13. If that second `after` also fails without a `next`, show its error and the output of `factory status --run <run-id>`, and stop.
14. If any other command prints no JSON object, or its object has `next` null and a `next_error`, run `factory next --run <run-id>` and do the action it prints. Run it only then: each call is logged, and the same action three times in a row stops the run as stuck.
15. If `factory next` exits non-zero without printing an action, show its error and the output of `factory status --run <run-id>`, and stop.
16. While the run is in its run stage, the guard hook refuses protected commands and writes outside the worktree and the run folder. A refused tool call comes back as an error with a reason. Then run `factory next --run <run-id>` and do the action it prints.

## Rules

- Never edit, create or delete a file yourself, with one exception: the agent's reply you write to `reply_file`. The agents and the CLI write every other file.
- Never read a packet, a log or a diff. Pass paths, not contents.
- Never ask the user anything. The spec stage was the time for questions.
- Never skip, reorder or change an action, other than adding the usage flags of step 6.
- Never retry a tool call the guard refused, and never work around it.
- The `open_pr` skill of step 8 may edit, commit and push; no other step may.
- Never run a command that an action did not give you, other than `factory handoff`, `factory next` and `factory status` as above.
- When the owner asks to resume a run that ended blocked, start with `factory next --run <run-id> --resume` in place of step 2; with `--here` the first step is skipped as usual. A run that ended verified or needs-human is not resumed: report the refusal and stop.
