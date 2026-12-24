---
max_turns: 40
timeout_seconds: 900
allowed_tools: [Read, Glob, Grep, Agent, Write]
---

Start the `ak-skills:planner` agent with the Agent tool. Give it this prompt, with `<dir>` replaced by the absolute path of the current directory:

`Your packet is <dir>/run/planner-reconcile.md. Read it and do exactly what it says.`

When the agent returns, print its final reply unchanged and do nothing else.
