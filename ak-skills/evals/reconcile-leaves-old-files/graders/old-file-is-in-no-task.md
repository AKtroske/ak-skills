---
type: regex
target: { source: file, path: run/tasks.json }
match: not_contains
---

"touches"\s*:\s*\[[^\]]*src/util\.js
