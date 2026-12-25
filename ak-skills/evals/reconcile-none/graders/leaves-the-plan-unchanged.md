---
type: llm
focus: { source: file, path: run/tasks.json }
---

This is the plan file after the planner ran on a build already in good shape.

PASS only if it holds exactly two tasks, both as they were: T-001 (role "check", touches only test/cancel.test.js, checks S-1, S-2 and S-3) and T-002 (role "build", touches only src/orders/cancel.js, checks S-1, S-2 and S-3, after T-001). It FAILS if a task was added, removed or changed.
