# 8. Score EXISTS and NOT EXISTS by when a search can stop

- Status: accepted
- Date: 2026-12-20

## Context

`EXISTS` asks whether a match exists, not for every match. "Customers who had a
refund" returns a customer once, however many refunds they had. "Customers who
never ordered" returns the customers with no match at all. PostgreSQL plans the
first as a **semi-join** and the second as an **anti-join**
(`convert_EXISTS_sublink_to_join`).

The cost model ([ADR 0002](0002-cost-model-rows-touched.md)) has inner joins
only. They return a row for each match, and they read every match. A semi-join
or an anti-join is done with a row at its first match. The rules for them have
to stay exact, come from true counts, and leave every existing level at the cost
it has today.

## Decision

The rules below apply only to a level whose query has an `EXISTS` or a
`NOT EXISTS`. They change no constant of ADR 0002. `IN` and `NOT IN` with a
subquery are out of scope.

`L`, `R`, `fetched` and `out(join)` are as in
[cost-model.md](../cost-model.md). `R` is the subquery's rows after its own
filter. The examples use:

- `customers`: 100,000 rows, stored in `customer_id` order, with an index on it;
- `orders`: 1,000,000 rows in no particular order, with indexes on `customer_id`
  and on `status`. 80,000 customers have ordered. 2,000 orders are refunded, and
  they belong to 1,500 customers.

```sql
SELECT c.name FROM customers c
WHERE EXISTS (SELECT 1 FROM orders o
              WHERE o.customer_id = c.customer_id AND o.status = 'refunded')
```

### 1. A subquery reads one table, joined to one table outside it

The subquery has one table. It is joined to one table of the outer query, on one
column or two, and may have filters of its own. A query can have more than one
such subquery. The outer query returns and sorts by its own columns only, as SQL
requires.

So the subquery's table is always at the edge of the join tree, and a plan stays
left-deep. A subquery over two tables would need a join on the inner side.

### 2. Joining the subquery's table is a semi-join or an anti-join

The plan says "join `orders` with a hash join", as today, and the query makes it
a semi-join or an anti-join. A semi-join returns each outer row that has a match,
once. An anti-join returns each outer row that has none. Every join still costs
`+ out(join)`.

`out(join)` is the same whichever tables are joined first, because neither join
adds rows or columns that another join could use.

The two columns of a join predicate are equal in the rows that a semi-join
returns, so order on one counts as order on the other, as today. An anti-join
returns rows without a match, so there it doesn't.

### 3. A nested loop and an index lookup stop at the first match

| Method            | Cost                | What it counts                                                     |
| ----------------- | ------------------- | ------------------------------------------------------------------ |
| Hash join         | `L + R`             | As today                                                           |
| Merge join        | `L + R`             | As today                                                           |
| Nested loop       | `compared`          | For each outer row, the `R` rows up to its first match, or all `R` |
| Index nested loop | `4 × (L + fetched)` | For each outer row, the index entries up to its first match        |

- `compared` takes the `R` rows in storage order.
- `fetched` takes the index entries in index order, and entries with equal values
  in storage order. The first match is the first row that also passes the
  subquery's filters and the join's other predicate, if it has two. An outer row
  with no match fetches every entry its lookup finds.

A semi-join and an anti-join stop at the same place, so both counts are the same
for `EXISTS` and `NOT EXISTS`.

Why this matches PostgreSQL:

- A nested loop moves to the next outer row at the first match, for a semi-join
  (`single_match`) and for an anti-join (`ExecNestLoop`).
- A hash join still builds its table from every inner row before the first probe,
  and a merge join still walks both inputs.
- A B-tree keeps entries with equal values in storage order.

Example: the customers who had a refund, through the index on `customer_id`.
Nothing in that index says which orders are refunds. The 98,500 customers without
one have all their orders fetched, and the other 1,500 have theirs fetched up to
the first refund: 982,000 orders in all. The join costs
4 × (100,000 + 982,000) = 4,328,000.

Example: the customers who never ordered. Every order is a match, so each of the
80,000 customers who ordered has one order fetched, not all of them. The lookups
fetch 80,000 rows, where an inner join would fetch 1,000,000.

### 4. Either side can be hashed, and that is one choice

PostgreSQL can hash the outer rows instead of the subquery's, and mark each one
when it finds a match (Hash Right Semi Join, new in PostgreSQL 18, and Hash Right
Anti Join). It touches the same `L + R` rows. As for inner joins, the model has
one hash join for both. The same goes for a Merge Right Anti Join.

### 5. With EXISTS, a plan can start from the subquery

The plan then makes the subquery's rows unique on the join columns, and joins
them to the other tables with ordinary inner joins. Each outer row finds at most
one partner, so the result is the semi-join's.

- Making `R` rows unique costs `R`: each row is touched once.
- It leaves `unique` rows, the different values of the join columns. From there,
  `L = unique`.
- They come in no order, even if the scan had one.

There is no new choice in a plan. Starting from the subquery's table means making
it unique, and joining it later means a semi-join. `NOT EXISTS` can't start from
the subquery, because the rows it returns aren't there.

Why this matches PostgreSQL:

- It plans a semi-join both ways. `JOIN_UNIQUE_OUTER` makes the subquery's rows
  unique and then uses a regular inner join. `EXPLAIN` shows a HashAggregate, or
  a Unique over a Sort.
- It takes the result as unsorted (`create_unique_path`).
- It has no such path for an anti-join.

Example: the customers who had a refund, starting from the refunds.

| Operator                                  |                         Cost |
| ----------------------------------------- | ---------------------------: |
| Index scan of `orders`, through `status`  |            4 × 2,000 = 8,000 |
| Make the 2,000 rows unique, leaving 1,500 |                        2,000 |
| Index nested loop into `customers`        | 4 × (1,500 + 1,500) = 12,000 |
| Join output                               |                        1,500 |
| **Total**                                 |                   **23,500** |

Starting from `customers` and hashing the refunds costs 211,500, because it reads
every customer.

### 6. An index that covers the subquery needs no visits

A subquery often uses only its join column. An index on `orders (customer_id)`
then has every column needed, and PostgreSQL reads only the index. So
[ADR 0007](0007-score-two-column-indexes.md)'s rule 5 applies to every index of
these levels, also where every index has one column: a fetched or matched row
costs 1, unless its page changed since the last `VACUUM` and the scan has to
visit the table.

Two-column indexes are allowed too, by ADR 0007's rules. A lookup through
`(customer_id, status)` finds only refunds, so it stops at the first entry.

Example: the customers who never ordered, with that index.

| Plan, starting with a seq scan of `customers` |                            Join |     Total |
| --------------------------------------------- | ------------------------------: | --------: |
| Index nested loop, index-only                 |  4 × 100,000 + 80,000 = 480,000 |   600,000 |
| Hash join with a seq scan of `orders`         | 100,000 + 1,000,000 = 1,100,000 | 2,220,000 |

Both totals include 100,000 for the scan of `customers` and 20,000 for the output.

### 7. No LIMIT yet

A level has a subquery or a `LIMIT`, not both, and validation rejects a level
with both. This is the same choice as ADR 0007's rule 8, for the same reason.

### 8. What a level file needs

- For each table, whether it is read by an `EXISTS` or a `NOT EXISTS`.
- For each index, whether it covers the query, as in ADR 0007.
- For a table in an `EXISTS`, `unique`.
- For each set of outer tables that a subquery's table can join, `compared`.
- `fetched`, up to the first match when the lookup is into a subquery's table.
  When the outer side is the subquery's table, it counts one lookup for each
  unique value.

With `m` outer rows that have a match, these always hold, so validation can
check them:

- `m + (L − m) × R ≤ compared ≤ L × R`;
- `fetched ≥ m` for a lookup into the subquery's table;
- `unique ≤ R`, and it is 0 only when `R` is.

### 9. Mapping PostgreSQL's plan

| PostgreSQL's plan                                                | In the plan space                                           |
| ---------------------------------------------------------------- | ----------------------------------------------------------- |
| Semi Join, Anti Join, by any method                              | That method, joining the subquery's table                   |
| Right Semi Join, Right Anti Join                                 | The same, with the inputs swapped                           |
| HashAggregate, or Unique over Sort, on the outer side            | Starts from the subquery's table                            |
| The same on the inner side of a hash or merge join of two tables | The same plan with the inputs swapped, as both cost `L + R` |

Authoring fails, and says why, on:

- unique rows on the inner side of any other join, because the plan space makes
  rows unique only at the start;
- an inner join with nothing made unique. PostgreSQL does that when a unique index
  proves the subquery can't repeat a value (`reduce_unique_semijoins`), and then
  the query is an ordinary join;
- a Bitmap Heap Scan inside a nested loop that looks for a first match. It
  collects every matching index entry before it returns a row, so it doesn't
  stop where rule 3 says;
- a subquery that stays a filter (a SubPlan) instead of becoming a join.

## Consequences

- No constant changes, and levels without a subquery keep their costs.
- The player has one new question to answer: start from the table, or from the
  subquery? It is the join order they already choose, so plans and locks keep
  their shape.
- PostgreSQL can now lose in a new way. It may make the subquery's rows unique
  when that costs more, or expect a first match sooner than it comes.
- These are the differences from PostgreSQL's executor:
  - A nested loop reads its inner scan in full, as in ADR 0006, though PostgreSQL
    can stop reading once every outer row has its match.
  - An inner index scan of a nested loop returns rows in index order, but
    `compared` always uses storage order.
  - Making rows unique with a Sort costs PostgreSQL the sort. The model charges
    `R` either way.

  As ADR 0002 asks, levels are designed so these never decide the lesson.
