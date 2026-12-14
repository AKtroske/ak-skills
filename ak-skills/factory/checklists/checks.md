# Checks

- Can each scenario's named checker observe what the scenario expects?
- Would any check pass on broken code?
- Does every behaviour have a scenario for its failing path?
- Can any check pass when the test it names does not exist, or when its selector matches nothing?
- Is each scenario that describes what a user or caller sees checked by a checker the profile marks end to end, and does each one that is not carry a reason that holds?
- Is there a state and action of a surface that a person or caller could really reach that has neither a scenario nor a reason it is not possible?
- Does a rule about the whole product read data that will not exist until late in the build, so that it cannot catch a slip in an earlier file until then?

- When you propose a default, does it end with one line saying where it belongs: an acceptance bullet, a named group, or a scenario?

## Return shape

```json
{"gaps": [{"about": "S-1", "missing": "One sentence on what the spec does not say.", "default": "The answer to take if nobody replies.", "blocks": false, "impact": "detail"}]}
```

## Impact

Set `impact` on each gap as the reviewer rules say. Most gaps from this checklist are `detail` (how strongly a test proves something, a missing scenario for behaviour the spec already states). A gap that exposes behaviour the spec never states is `owner` only when a user would notice the missing behaviour.
