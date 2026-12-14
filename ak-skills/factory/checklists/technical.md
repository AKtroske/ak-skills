# Technical

- Does the change account for the data that already exists?
- Is it stated who is allowed to do each thing?
- Is it stated what happens when two actions happen at once, and when the same action happens twice?
- Is it stated what happens when a dependency fails part-way?
- Are limits and volumes stated?
- Are rollout, switch-off and rollback stated?
- Is the privacy of anything stored or logged stated?
- Is it stated what must be observable in production?
- Is every scenario served by a design section?

- When you propose a default, does it end with one line saying where it belongs: an acceptance bullet, a named group, or a scenario?

## Return shape

```json
{"gaps": [{"about": "S-1", "missing": "One sentence on what the spec does not say.", "default": "The answer to take if nobody replies.", "blocks": false, "impact": "detail"}]}
```

## Impact

Set `impact` on each gap as the reviewer rules say. Most gaps from this checklist are `detail` (internal naming, an edge case with one sensible answer, error codes that follow an existing pattern). A gap that exposes behaviour the spec never states is `owner` only when a user would notice the missing behaviour; limits, retention, privacy and rollout are `owner` when they change what a user sees, pays or loses.
