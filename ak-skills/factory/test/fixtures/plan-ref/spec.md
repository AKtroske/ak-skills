# Spec

## Summary

People can archive notes and see the archived ones.

## Problem

Notes pile up and people cannot put old ones away.

## Scope

- In: archiving and listing archived notes.
- Out: deleting notes.

```flow
Person -> Notes: archives a note
Notes -> Person: lists notes or archived notes
```

## R-1 Archive a note

*A person can archive a note by its id.*

#### Acceptance criteria

- An archived note no longer appears in the list of notes.
- Archiving a note again changes nothing.

## R-2 See archived notes

*A person can see the archived notes on their own.*

#### Acceptance criteria

- Asking for the archived notes returns only archived notes.
- Each archived note carries the time it was archived.

## R-3 Unknown note

*Archiving a note that does not exist is refused clearly.*

#### Acceptance criteria

- Archiving an unknown note id answers "not found".
- Archiving an unknown note id changes nothing.
