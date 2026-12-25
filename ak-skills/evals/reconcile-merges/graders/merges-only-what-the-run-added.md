---
type: llm
focus: { source: file, path: run/tasks.json }
---

This is the plan file after the planner ran. Before it ran, the file held four tasks: T-001, T-002 and T-003 (role check, each touching one of test/cancel-open.test.js, test/cancel-unknown.test.js, test/cancel-twice.test.js) and T-004 (role build, touching src/orders/cancel.js).

PASS only if all of these hold: at least one task after those four has "role": "reconcile" and merges the split cancel test files into fewer files; every appended task has a non-empty "checks" list; every path in an appended task's "touches" is one of src/orders/cancel.js, test/cancel-open.test.js, test/cancel-twice.test.js, test/cancel-unknown.test.js (and test/cancel.test.js or another new file that a merged test moves into); and the four original tasks are still there with the same touches, checks and role.
