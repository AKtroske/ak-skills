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

Agents may be added under [`ak-skills/agents/`](ak-skills/agents/) later — the
slot is scaffolded.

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

## Layout

```
ak-skills/                       # marketplace (this repo)
  .claude-plugin/marketplace.json
  ak-skills/                     # the plugin
    .claude-plugin/plugin.json
    skills/mental-model/SKILL.md
    agents/                      # (placeholder)
```

## License

[MIT](LICENSE).

## factory guard

The `factory` run loop ships a pre-tool-use hook (`ak-skills/hooks/hooks.json`) that runs
`factory guard` before every Bash, Write, Edit, NotebookEdit and Agent call. A session is only
guarded after it has run `factory next` or `factory start --run <run>`, and only while that run
is in its `run` stage; every other session is allowed at once. In a guarded session it refuses
the profile's protected commands, writes outside the run's worktree and run folder, writes to
files the factory CLI owns, and `factory` verbs (other than `status`) from subagents.

It is a seatbelt, not a sandbox. It reads shell commands as text, so a redirect, a script or
`sh -c` can still write anywhere. `factory permissions` prints allow rules for your own
settings; it writes nothing.
