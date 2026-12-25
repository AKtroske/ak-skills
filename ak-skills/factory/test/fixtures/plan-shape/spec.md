# Spec

## Summary

Staff can cancel an order, keep notes on it, and find a customer's orders.

## Problem

Once an order is placed nobody can stop it, write anything down about it, or find it by who placed it.

## Scope

- In: cancelling an order, notes on an order, searching orders by customer.
- Out: refunds, editing the items of an order.

```flow
Staff -> Orders: cancels, adds a note, searches
Orders -> Staff: the order, its notes, the matches
```

## R-1 Cancel an order

*Staff can cancel an open order.*

#### Acceptance criteria

- A cancelled order's status is "cancelled".
- Cancelling an unknown order answers "not found".

## R-2 Notes on an order

*Staff can add a note to an order and read its notes.*

#### Acceptance criteria

- Notes are read back in the order they were added.
- An empty note is refused.

## R-3 Search by customer

*Staff can find the orders of one customer.*

#### Acceptance criteria

- Only that customer's orders come back, whatever the letter case of the name.
- A search with no name is refused.
