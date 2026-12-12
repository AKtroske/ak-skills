# PRD template

Keep the heading names and their order, so a reader, or a tool that reads the PRD later, finds things by name every time.

Seven sections are always present: **Summary**, **Problem**, **Use cases**, **Evaluation**, **Behaviours**, **How we will know it worked**, and **Context gathered** (which may be one "Not checked" line). **Out of scope** and **Open questions** are present whenever there is anything to put in them. Leave out every other section that has nothing to say; do not write a heading with "None" under it. A small change is usually the always-present sections and nothing else.

```markdown
# <Name of the idea>

**State:** Draft | Needs review | Ready to build. <the reason, in one sentence>
**Date:** <YYYY-MM-DD> · **Owner:** <who had the idea>

## Summary

<Two to four sentences: what changes, for whom, and why now. A reader who stops here
should know what is being asked for.>

## Problem

<The problem statement, in two to five sentences: who has the problem, what is wrong or
missing for them today, what it costs them, and what they do instead. Their terms, and no
solution in it. A reader should be able to agree or disagree with it before reading
anything about the fix.>

**Evidence:** <what shows this is real: requests, numbers, quotes. Each with its source.
When it rests on judgment alone, say so in one line.>

## Use cases

<One short story per use case, the main one first. A small change has one. A feature has
one to three: the main path, then the case that differs most from it.>

### U-1 <short title>

<Three to six sentences in the present tense: who the person is, by role; the moment; what
they do today; what they do once this exists. Two or three sentences for a small change.
Tell what happens and leave the rules to the behaviours.>

**Based on:** <the source, or the owner's own account, that this comes from. Or
"Illustration" when it was made up to show the idea.>
**Uses:** <R-1, R-3: the behaviours this story passes through.>

## Evaluation

- **Value: <High | Medium | Low>.** <What the business gets and of which kind: fixes something
  broken, adds something asked for, brings in customers, keeps them, saves time or money,
  lowers a risk. What that rests on: a source, or judgment. "Unproven" when nothing supports it.>
- **Complexity: <Low | Medium | High>.** <What makes it easy or hard to build well: how much it
  touches, what it could break, outside services, stored data, how hard it is to test. Say
  when the code was not read.>
- **Validation:** <The cheapest way to learn the value is real, before building it all or just
  after. How success is measured later is in "How we will know it worked"; do not repeat it.>
- **Priority: <High | Medium | Low>, <now | next | later>.** <How the three above add up. Any
  ranking or date the owner gave, marked as theirs.>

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
