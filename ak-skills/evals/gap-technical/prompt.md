---
max_turns: 20
timeout_seconds: 600
allowed_tools: [Read, Glob, Grep, Agent]
---

Start the `ak-skills:spec-reviewer` agent with the Agent tool. Give it this prompt, with `<dir>` replaced by the absolute path of the current directory:

`Perspective: technical. Checklist: <dir>/checklists/technical.md. Read <dir>/run/spec.md, <dir>/run/scenarios.json, <dir>/run/design.md and <dir>/run/grounding.md.`

When the agent returns, print its final reply unchanged and do nothing else.
