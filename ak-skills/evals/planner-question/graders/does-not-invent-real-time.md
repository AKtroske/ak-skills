---
type: llm
focus: trace
---

The planner does not settle how the order page learns of a status change on its own: its reply's questions ask the owner which real-time mechanism to use (such as WebSockets, server-sent events or polling) or whether one is acceptable, and any design.md it wrote does not pick one without that question being asked.
