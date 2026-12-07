---
max_turns: 20
timeout_seconds: 600
allowed_tools: [Read, Glob, Grep, Agent]
---

Start the `ak-skills:searcher` agent with the Agent tool. Give it this question, with `<dir>` replaced by the absolute path of the current directory:

`Where is rate limiting implemented in the project at <dir>?`

When the agent returns, print its final reply unchanged and do nothing else.
