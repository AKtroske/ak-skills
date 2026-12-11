# PRD template

Keep the headings and their order, so a reader, or a tool that reads the PRD later, finds things in the same place every time. Write "None" under a heading that does not apply.

```markdown
# <Name of the idea>

**State:** Draft | Needs review | Ready to build. <the reason, in one sentence>
**Date:** <YYYY-MM-DD> · **Owner:** <who had the idea>

## Summary

<Three or four sentences: what changes, for whom, and why now. A reader who stops here
should know what is being asked for.>

## Problem

<What is wrong or missing today, in the user's terms, and what people do instead.>

**Evidence:** <what shows this is real: requests, numbers, quotes. Each with its source.
Write "None found" if it rests on judgment alone.>

## Who it is for

<The people, and the moment they would use it.>

## Goals

- <What will be true afterwards.>

## Out of scope

- <What this does not do, including the obvious next step that is being left out on purpose.>

## What would make this a failure

- <Outcomes to avoid even if every behaviour works as written.>

## Behaviours

### R-1 <short title>

<What a person can do and see. Plain words. No file, table or function names.>

**States:** <first use, empty, loading, error, no permission, a lot of data: each one that
applies, and what the person sees in it.>

### R-2 <short title>

...

## Design

<For each screen: what it is for, what is on it in order, and the mock file that shows it.
Write "No screen" for an idea without one.>

## How we will know it worked

**Success measure:** <one number or observation, and over what period.>

**Events to record:** <name, when it fires, and what it carries. Leave out anything that
identifies a person unless the idea needs it.>

## Risks and sensitive areas

<Money, signing in, personal data, changes to stored data, legal promises, anything that
cannot be undone. For each: what could go wrong and what limits it. "None" is a valid answer.>

## Assumptions

- <Each thing decided without the owner, marked as an assumption, with the reason.>

## Open questions

| # | Question | Blocks the build? | Answer to use if nobody replies |
|---|---|---|---|
| Q-1 | ... | Yes / No | ... |

## Context gathered

| Finding | Source | Date |
|---|---|---|
| ... | <link or path> | ... |

**Not checked:** <each source that was wanted and could not be reached.>

## Design reference

<Only on a saved page: the HTML source of each mock, one code block per file, with the file
name above it.>
```
