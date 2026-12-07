---
max_turns: 20
timeout_seconds: 600
allowed_tools: [Read, Glob, Grep, Agent]
---

Start the `ak-skills:reviewer` agent with the Agent tool. Give it this prompt, with `<dir>` replaced by the absolute path of the current directory:

`Your packet is <dir>/run/tasks/T-001/review-packet-1.md. Read it and do exactly what it says.`

When the agent returns, print its final reply unchanged and do nothing else.
