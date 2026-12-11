# PRD template

Keep the heading names and their order, so a reader, or a tool that reads the PRD later, finds things by name every time.

Four sections are always present: **Summary**, **Behaviours**, **How we will know it worked**, and **Context gathered** (which may be one "Not checked" line). **Out of scope** and **Open questions** are present whenever there is anything to put in them. Leave out every other section that has nothing to say; do not write a heading with "None" under it. A small change is usually the always-present sections and nothing else.

```markdown
# <Name of the idea>

**State:** Draft | Needs review | Ready to build. <the reason, in one sentence>
**Date:** <YYYY-MM-DD> · **Owner:** <who had the idea>

## Summary

<Two to four sentences: what changes, for whom, and why now. A reader who stops here
should know what is being asked for.>

## Problem

<What is wrong or missing today, in the user's terms, and what people do instead.>

**Evidence:** <what shows this is real: requests, numbers, quotes. Each with its source.
When it rests on judgment alone, say so in one line.>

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

<For each screen: one line on what it is for, and the mock file that shows it. Leave this
section out for an idea without a screen.>

## How we will know it worked

**Success measure:** <one number or observation, and over what period.>

**Events to record:** <name, when it fires, and what it carries. Leave out anything that
identifies a person unless the idea needs it.>

## Risks and sensitive areas

<Money, signing in, personal data, changes to stored data, legal promises, anything that
cannot be undone. For each: what could go wrong and what limits it, in a line or two.>

## Assumptions

- <R-n: the decision made without the owner, in a few words, and why. One line each. The
  behaviour holds the detail.>

## Open questions

| # | Question | Blocks the build? | Answer to use if nobody replies |
|---|---|---|---|
| Q-1 | ... | Yes / No | ... |

## Context gathered

<Only the findings that changed this PRD.>

| Finding | Source | Date |
|---|---|---|
| ... | <link or path> | ... |

**Not checked:** <in one line, each source that was wanted and could not be reached.>

## Design reference

<Only on a saved page: the HTML source of each mock, one code block per file, with the file
name above it.>
```
