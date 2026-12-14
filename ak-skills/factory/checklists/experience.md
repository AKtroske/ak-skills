# Experience

- Does every behaviour have a stated way for a person to reach it?
- Are the empty, loading, error, partial and done states each stated?
- Is it stated what each other role sees?
- Does every action give the person feedback?
- Is there a way to cancel or undo each action, or is it stated that there is none?
- Is it stated what a person without permission sees?
- Does anything disagree with an existing screen named in the grounding?
- Is all user-visible text stated?
- Does each sketch agree with the spec: every message it shows is the exact wording, and it shows nothing the requirements do not give?
- Are small screens and keyboard use covered?
- Do the summary and the problem say what is being built, for whom, and what is wrong today, in words the owner used, with nothing the request does not support?
- Does the spec leave out or change anything the source document asks for without saying why?

- When you propose a default, does it end with one line saying where it belongs: an acceptance bullet, a named group, or a scenario?

## Return shape

```json
{"gaps": [{"about": "S-1", "missing": "One sentence on what the spec does not say.", "default": "The answer to take if nobody replies.", "blocks": false, "impact": "detail"}]}
```

## Impact

Set `impact` on each gap as the reviewer rules say. Wording a user reads and states a user sees are `owner` only when no existing pattern in the product decides them; otherwise they are `detail`.
