# 9. Score GROUP BY by the sort it needs

- Status: accepted
- Date: 2026-12-22

## Context

A query with `GROUP BY` returns one row for each group, with aggregates such as
`count(*)` or `sum(amount)`. PostgreSQL has two ways to group rows:

- a **HashAggregate** keeps a hash table with one entry for each group, and adds
  each row to its entry;
- a **GroupAggregate** reads rows that are sorted by the group keys, and finishes
  a group each time a key changes. If the rows don't come sorted, a Sort goes
  under it.

PostgreSQL picks between them from its estimate of the number of groups, and that
estimate is often far off (rule 10). So it can sort a million rows for 60 groups,
or hash rows and then sort half a million groups it thought were few.

The cost model ([ADR 0002](0002-cost-model-rows-touched.md)) has no aggregates.
The rules for them have to stay exact, come from true counts, and leave every
existing level at the cost it has today.

## Decision

The rules below apply only to a level whose query has a `GROUP BY`. They change
no constant of ADR 0002.

`n` is the rows that reach the aggregate: `out(join)` of the last join, or
`out(T)` of the only table. `g` is the number of groups, a new true count.
`⌈log2 n⌉` is as in [cost-model.md](../cost-model.md).

The examples use `orders`: 1,000,000 rows in no particular order, with an index
`orders_customer_id_idx` on `customer_id`. 80,000 customers have ordered. No page
changed since the last `VACUUM`.

```sql
SELECT customer_id, count(*)
FROM orders
GROUP BY customer_id
ORDER BY customer_id
```

### 1. One GROUP BY, at the top of the plan

- The query has one `GROUP BY`, with one or two **keys**. A key is a column, or
  an integer column divided by a whole number (rule 5).
- Two keys may come from one table or from two. They are different columns, and
  no join predicate makes them equal.
- `SELECT` returns the keys, then one or more aggregates: `count(*)`, or `count`,
  `sum`, `min`, `max` or `avg` of one column. `sum` and `avg` read a number
  column. None has `DISTINCT`, `ORDER BY` or `FILTER`.
- `ORDER BY` is either missing or the keys, in the order of the `GROUP BY`.
- A key has no filter `= value`. PostgreSQL drops such a key from the sort order
  it needs, since every row has the same value, and the model would not. A level
  file doesn't say which filters a column has, so the spec check of authoring
  refuses such a key.
- The query has no `HAVING`, no `LIMIT`, no `EXISTS` and no `NOT EXISTS`
  (rule 8).

The aggregate always runs after every join, as in PostgreSQL 18, which plans the
joins first and groups their result (`grouping_planner`). So a plan is a plan of
[cost-model.md](../cost-model.md), followed by one aggregate.

### 2. A plan says how it groups

A plan ends with one more choice: `sorted` or `hash`. The plan space has both for
every join plan, so it doubles. As with a merge join, a plan doesn't say where
the sorts go: the cost model adds a sort under a sorted aggregate whose input
isn't in the order of the keys, and a sort of the groups that aren't in the order
of the `ORDER BY`.

On a tie, the sorted aggregate comes first, as PostgreSQL prefers it.

### 3. Each grouped row costs 1

| Operator                      | Cost           | When                                                    |
| ----------------------------- | -------------- | ------------------------------------------------------- |
| Hash aggregate                | `n`            | Returns `g` rows, in no order                           |
| Sorted aggregate              | `n`            | Returns `g` rows, in the order of its input             |
| Sort under a sorted aggregate | `n × ⌈log2 n⌉` | The input isn't in order of the keys (rule 4)           |
| Sort of the groups            | `g × ⌈log2 g⌉` | The query has `ORDER BY` and the groups aren't in order |

Each aggregate touches each row once. The groups it returns have no cost of their
own, as the rows a scan returns have none: every plan returns the same `g` rows.

Why this matches PostgreSQL:

- `cost_agg` gives both strategies the same CPU cost. Its comment says that
  `AGG_SORTED` and `AGG_HASHED` "have exactly the same total CPU cost", and that
  the sorted one should be preferred when the input is already sorted, "since it
  has no risk of memory overflow".
- PostgreSQL considers a sorted aggregate over every input path, sorting it if
  it isn't sorted already, and a hash aggregate over the cheapest input only,
  "since input order won't matter" (`add_paths_to_grouping_rel`).
- A hash aggregate's output has no order, so an `ORDER BY` puts a Sort over it.

Example, the query above:

| Plan                                                |      Scan |                  Sort under | Aggregate |          Sort of groups |          Total |
| --------------------------------------------------- | --------: | --------------------------: | --------: | ----------------------: | -------------: |
| Index-only scan of `orders_customer_id_idx`, sorted | 1,000,000 |                           0 | 1,000,000 |                       0 |  **2,000,000** |
| Seq scan, hash                                      | 1,000,000 |                           0 | 1,000,000 | 80,000 × 17 = 1,360,000 |  **3,360,000** |
| Seq scan, sorted                                    | 1,000,000 | 1,000,000 × 20 = 20,000,000 | 1,000,000 |                       0 | **22,000,000** |

The index has every column the query uses, so its scan is index-only and costs 1
for each row ([ADR 0007](0007-score-two-column-indexes.md), rule 5, which applies
to every index of these levels, as in [ADR 0008](0008-score-exists-and-not-exists.md),
rule 6). It returns the rows in `customer_id` order, so the sorted aggregate needs
no sort, and its groups need none for `ORDER BY`.

With `sum(amount)` in place of `count(*)`, the index no longer has every column
needed. Its scan costs 4 × 1,000,000, the first plan costs 5,000,000, and the hash
aggregate wins at 3,360,000. Without `ORDER BY`, the first two plans tie at
2,000,000.

### 4. Which rows are in order of the keys

The order rules of [cost-model.md](../cost-model.md#order) decide it, with the
columns that a join made equal. In addition, an index scan on two columns returns
its rows in order of both: of the first, then of the second within each value of
the first.

- **One key**: the rows are in order if they are in order of its column.
- **Two keys**: the rows are in order if they are in order of each key on its own,
  or if they come from a scan of an index on the two key columns, in either order.
  A nested loop and an index nested loop keep that order from their outer input,
  and so does a merge join that doesn't sort its outer input. A hash join doesn't
  keep it, and neither does a merge join that sorts its outer input.
- **A key that divides a column** (rule 5): never.

The sort under a sorted aggregate sorts by the keys in the order of the `GROUP BY`.
The groups come out in the order of the aggregate's input, so they are in order
for `ORDER BY` unless the input came from an index on the two keys in the other
order. Then the groups need a sort, which is never more than a sort of the rows.

Why this matches PostgreSQL:

- The planner compares sort orders through equivalence classes, so order on
  `customers.customer_id` is order on `orders.customer_id` after they are joined.
- An index on `(a, b)` gives the sort order `(a, b)`. PostgreSQL 17 and later can
  group by `b, a` in the order `a, b` to use it (`get_useful_group_keys_orderings`,
  with `enable_group_by_reordering` on by default).
- A nested loop keeps the order of its outer input, and so does a merge join over
  an outer input that is already sorted (`match_unsorted_outer` builds the output
  order from the outer path's). A hash join's output has no order.

Example: the customers who signed up in December, from `customers` (100,000 rows
stored in `customer_id` order, with an index `customers_pkey` on it), with what
each spent. 2,000 signed up in December, they have 6,000 orders, and 1,800 of them
ordered. `sum(amount)` reads a column that `orders_customer_id_idx` doesn't have.

```sql
SELECT c.customer_id, sum(o.amount)
FROM customers c JOIN orders o ON o.customer_id = c.customer_id
WHERE c.signed_up >= '2026-12-01'
GROUP BY c.customer_id
ORDER BY c.customer_id
```

| Plan                                                             |                                                                         Cost |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------: |
| Seq scan of `customers`, index nested loop into `orders`, sorted |                            100,000 + 4 × 8,000 + 6,000 + 6,000 = **144,000** |
| Seq scans of both, hash join, hash aggregate, sort of the groups | 100,000 + 1,000,000 + 1,002,000 + 6,000 + 6,000 + 1,800 × 11 = **2,133,800** |

The index nested loop keeps the `customer_id` order of `customers`, so the groups
come out in order.

Example with two keys: `sales` has 2,000,000 rows in no particular order, in
20,000 groups of `(region_id, store_id)`, and an index on `(region_id, store_id)`
that has every column of `count(*)`.

| Plan                                                    |                                                    Cost |
| ------------------------------------------------------- | ------------------------------------------------------: |
| `GROUP BY region_id, store_id`, index-only scan, sorted |                   2,000,000 + 2,000,000 = **4,000,000** |
| `GROUP BY store_id, region_id`, index-only scan, sorted |                 4,000,000 + 20,000 × 15 = **4,300,000** |
| Either, seq scan, sorted                                | 2,000,000 + 2,000,000 × 21 + 2,000,000 = **46,000,000** |

Both queries have `ORDER BY` on their keys. In the second, the index gives the
groups in the order `region_id, store_id`, so they need a sort for
`ORDER BY store_id, region_id`.

### 5. A key can divide a column

A key can be `column / k`, for an `integer`, `bigint` or `smallint` column and a
whole number `k ≥ 2`, such as `amount_cents / 10000` for bands of €100. Rows are
never in order of such a key, even when they are in order of its column. A
sorted aggregate on it always sorts its rows.

PostgreSQL doesn't derive the order of an expression from the order of its column
either: an index on `amount_cents` gives the sort order `amount_cents`, not
`amount_cents / 10000`.

Example: `payments` has 1,000,000 rows in no particular order, an index on
`amount_cents` that has every column the query uses, and 1,000 bands.

```sql
SELECT amount_cents / 10000, count(*)
FROM payments
GROUP BY amount_cents / 10000
ORDER BY amount_cents / 10000
```

| Plan                               |                                                    Cost |
| ---------------------------------- | ------------------------------------------------------: |
| Index-only scan, sorted            | 1,000,000 + 1,000,000 × 20 + 1,000,000 = **22,000,000** |
| Seq scan, hash, sort of the groups |      1,000,000 + 1,000,000 + 1,000 × 10 = **2,010,000** |

### 6. The hash table always fits

The model doesn't charge for a hash table that is larger than memory. PostgreSQL
then writes rows to disk and reads them back (`cost_agg` adds "the disk costs of
hash aggregation that spills to disk").

So a level must never reward a hash aggregate that would spill. When the level's
best plan uses a hash aggregate, authoring runs the query with a hash aggregate
under `EXPLAIN (ANALYZE)` and reads `HashAgg Batches`. If it is more than 1,
authoring fails. A hash aggregate in PostgreSQL's own plan may spill: the model
then charges PostgreSQL less than it really paid, which never makes it lose
unfairly.

### 7. A stored order needs an index

The model lets a seq scan of a table stored in key order feed a sorted aggregate
without a sort, as it lets one feed a merge join or an `ORDER BY` today.
PostgreSQL never knows that order: it learns order only from an index, a sort or
a merge join. A best plan that relied on it would be one PostgreSQL could not
find.

So, in a level with a `GROUP BY`, a table stored in order of a key column, or of a
column that a join predicate makes equal to a key, has an index whose first column
is that column. Validation checks it (rule 13 of
[level-format.md](../level-format.md#rules-the-schema-cannot-express)). A scan of
that index gives the same order, and it costs no more than the seq scan: each
match costs 1, as the table is stored in the index's order, and there are at most
as many matches as rows. So every plan that relies on the stored order has a twin
of the same cost or less that PostgreSQL can find.

Example: in rule 4's example, `customers` is stored in `customer_id` order, and
`customers_pkey` is on `customer_id`. Its index scan costs 1 × 100,000, as much as
the seq scan, and gives the same 144,000.

### 8. Out of scope for now

- `HAVING`. It filters the groups, which only changes the size of the sort for
  `ORDER BY`, and needs another count. It can come later with the same rules.
- `DISTINCT`, which PostgreSQL plans like a `GROUP BY` with no aggregate. It can
  come later with the same rules.
- `LIMIT`. A sorted aggregate streams and a hash aggregate doesn't, so it needs
  stops ([ADR 0006](0006-score-limit-where-plans-stop.md)) counted in groups.
- `EXISTS`, `NOT EXISTS` and other subqueries in the same query, which need the
  counts of [ADR 0008](0008-score-exists-and-not-exists.md) and of groups
  together.
- An aggregate with no `GROUP BY`. PostgreSQL then has nothing to choose, and it
  can answer `min` and `max` from an index on its own
  (`preprocess_minmax_aggregates`).
- Incremental sorts. With rows in order of the first key only, PostgreSQL can sort
  each run of that key on its own. The model has no rule for it and charges a full
  sort, so authoring fails on one (rule 11).
- Grouping before a join, which PostgreSQL 18 never does.

### 9. What a level file needs

- `groupBy`: the keys, each a column with an optional `divideBy`; the aggregates;
  and `ordered`, whether `ORDER BY` names the keys. `orderBy` is `null`.
- `cardinalities.groups`: `g`, the different values of the keys among the rows of
  the join of every table.
- In every plan, `aggregate`: `sorted` or `hash`.
- Every index has `covers`, as in formats 3 and 4. An index covers the query only
  if it also has every key column and every column an aggregate reads.

`g ≤ n`, and `g` is 0 only when `n` is, so validation can check them.

This is level format 5. It has the tables of format 3, with or without an index
on two columns, and no `LIMIT` and no subquery.

### 10. How PostgreSQL counts groups

The scores never use estimates, but every lesson of these levels comes from this
one, so level designers need it. `estimate_num_groups`:

1. Treats a function of a column as the column: `amount_cents / 10000` has as many
   groups as `amount_cents` has values.
2. Uses each column's `n_distinct` from `pg_stats`.
3. Of keys that a join makes equal, keeps only the one with the fewest values.
4. For two columns of one table, multiplies their counts, then clamps the product
   to a tenth of the table's rows, but never below the larger count. Extended
   statistics (`CREATE STATISTICS … (ndistinct)`) replace the product.
5. Scales the count down for the table's own filters, as if they were independent
   of the keys.
6. For keys of two tables, multiplies the two tables' counts. Tables without a key
   are ignored, and so are join clauses: a filter on another table never lowers
   the count.
7. Clamps the result to the estimated input rows.

`ANALYZE` stores `n_distinct` as a count when it is at most 10% of the rows, and
as minus a share of the rows when it is more (`compute_scalar_stats`). A count
stays the same when rows are added; a share grows with the table.

### 11. Mapping PostgreSQL's plan

| PostgreSQL's plan                                  | In the plan space                                                     |
| -------------------------------------------------- | --------------------------------------------------------------------- |
| Aggregate with `Strategy: Hashed` (HashAggregate)  | `aggregate: hash`                                                     |
| Aggregate with `Strategy: Sorted` (GroupAggregate) | `aggregate: sorted`; a Sort under it is dropped, as the model adds it |
| Sort over the aggregate                            | Dropped: the model adds it for `ORDER BY`                             |

Authoring fails, and says why, on:

- an Aggregate that is not at the top of the plan, or under one Sort at the top;
- `Strategy: Plain` or `Mixed`, or a Group node;
- an Incremental Sort under the aggregate;
- a `Group Key` that is not the level's keys. PostgreSQL 18 drops a key that a
  unique index on another key of the same table makes redundant
  (`remove_useless_groupby_columns`), so the spec check refuses such keys.

## Consequences

- No constant changes, and levels without a `GROUP BY` keep their costs.
- The plan space doubles. The four-table example,
  [`tests/fixtures/star-level.json`](../../tests/fixtures/star-level.json), goes
  from 19,698 to 39,396 plans, under the limit of 50,000. A level with another
  choice that doubles the plans would not fit.
- `best ≤ optimizer` still holds, since PostgreSQL's plan is in the plan space.
- The player has one new question: hash, or sort? Whether a sort is needed
  follows from the plan so far, so the game can say it before a run
  (`groupSorts` in [`src/engine/cost.ts`](../../src/engine/cost.ts)).
- PostgreSQL can lose in a new way: it sorts a million rows for a few groups, or
  hashes rows and then sorts many groups it thought were few.
- These are the differences from PostgreSQL's executor:
  - A hash aggregate never spills (rule 6).
  - A wide row costs as much as a narrow one, as everywhere in the model.
  - An Incremental Sort is never in the plan space (rule 8).

  As ADR 0002 asks, levels are designed so that these never decide the lesson.
