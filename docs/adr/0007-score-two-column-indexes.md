# 7. Score two-column indexes by the entries and rows they touch

- Status: accepted
- Date: 2026-12-17

## Context

Today every index in a level has one column, and an index scan costs
`4 × matched` (`1 ×` if the table is stored in index order). That hides three
things a player meets in a real database:

- An index on two columns, `(a, b)`, is sorted by `a`, then by `b` within each
  value of `a`. What it is good for depends on the order of its columns.
- Since PostgreSQL 18, a query that filters only on `b` can still use `(a, b)`.
  The scan jumps to each value of `a` in turn and looks up `b` there. This is a
  **skip scan**.
- When an index holds every column the query needs, the scan can answer from
  the index alone. This is an **index-only scan**.

The rules have to stay exact, come from true counts, and leave every existing
level at the cost it has today
([ADR 0002](0002-cost-model-rows-touched.md)).

## Decision

The rules below apply only to a level where some index has two columns. They
change no constant of ADR 0002. Such a level may also have one-column indexes.
The two columns are different, and both ascend.

In this page, the index is on `(a, b)` of table `T`, and `out(T)`, `L` and
`fetched` are as in [cost-model.md](../cost-model.md). The examples use
`orders`, with 1,000,000 rows in no particular order, 2,000 of them refunded.

### 1. An index is one choice, and the query decides how it is read

A skip scan and an index-only scan are not choices of their own. The plan says
"read `orders` through this index", as today, and the query's filters and
columns decide the rest. A plan space has one index scan for each index.

Why this matches PostgreSQL:

- The planner builds an index path as index-only whenever the index has every
  column needed (`check_index_only`, called by `build_index_paths`). It does
  not weigh it against a plain scan of the same index.
- The planner has no skip scan node. When `a` has no equality condition and `b`
  has a condition, the B-tree code adds the skipping itself
  (`_bt_num_array_keys`), and `EXPLAIN` shows an Index Scan or an Index Only
  Scan.

So the player never chooses between two readings of one index where one is
always worse. The game names the reading, such as "skip scan", next to the
choice.

### 2. The index condition is the filters on both columns

An index scan's condition is the query's filters on `a` and on `b`. As today, a
filter on an expression of a column is not part of it. Three counts follow:

- `matched`: the rows that pass the filters on both columns.
- `entries`: the rows that pass the filters on `a`, or every row if there are
  none. This is the part of the index that holds every match.
- `groups`: the different values of `a` among `entries`.

### 3. The filters decide how the scan finds its matches

| Filters on `a` | Filters on `b` | The scan                         | Finding the matches costs            |
| -------------- | -------------- | -------------------------------- | ------------------------------------ |
| `=` or `IN`    | any, or none   | goes straight to the matches     | 0                                    |
| none, or range | none           | reads one stretch of the index   | 0, as every entry in it is a match   |
| none, or range | at least one   | skips from one value to the next | `min(4 × groups, entries − matched)` |

The first two rows are today's rule. Like today's index scan, they don't charge
for finding the first match, or for an `IN` list, whose few values are written
in the query.

In the third row, the matches are scattered: each value of `a` has its own. The
scan has two ways to get past the entries between them, and pays for the
cheaper one:

- **Jump**: one index lookup for each value of `a`. A lookup costs 4, as it does
  for each outer row of an index nested loop.
- **Read on**: walk through every entry that doesn't match, at 1 each, in order.

Why this matches PostgreSQL:

- The skipping applies for any condition on `b`, a range included, and also
  within a range on `a` ("range skip array" in `_bt_num_array_keys`).
- The scan decides as it runs whether to start a new search or to read on to the
  next page (`_bt_advance_array_keys`). With many values of `a`, it ends up
  reading the whole index. The documentation says the same: with many distinct
  values, "the entire index will have to be scanned".
- An `IN` list on `b` still costs one jump for each value of `a`, because all the
  matches for one value of `a` sit close together.

Example: `WHERE status = 'refunded'`, with 2,000 matches.

| Index                                      | Finding the matches               | Table visits |          Cost |
| ------------------------------------------ | --------------------------------- | -----------: | ------------: |
| `(status, created_at)`                     | 0                                 |        8,000 |     **8,000** |
| `(created_at, status)`, 365 dates          | min(4 × 365, 998,000) = 1,460     |        8,000 |     **9,460** |
| `(customer_id, status)`, 250,000 customers | min(1,000,000, 998,000) = 998,000 |        8,000 | **1,006,000** |

The last one costs more than a seq scan, 1,000,000.

With `created_at >= '2026-12-01'` added, the second index has 85,000 entries on
31 dates, and 170 of them are refunds. It costs
min(4 × 31, 84,830) + 4 × 170 = 804.

### 4. Each match costs a visit to the table

A match costs 4, or 1 if the table is stored in order of `a`, the index's first
column. This is today's rule for an index on `a`. A table stored in order of `b`
does not count, even if the query fixes `a` to one value: the matches then come
in storage order, but other rows sit between them.

PostgreSQL's planner also looks only at the first column's correlation, and
takes three quarters of it for an index with more columns
(`btcost_correlation`).

### 5. An index-only scan visits the table only where it must

An index **covers** a query when it has every column of `T` that the query uses:
in `SELECT`, the filters, the joins and `ORDER BY`. A scan of a covering index is
index-only. Each match then costs:

- 1, when the index entry is enough;
- what rule 4 says, 4 or 1, when the scan still has to visit the table.

An index doesn't know whether a row is visible to the query. PostgreSQL keeps a
**visibility map**, which marks the pages of the table where every row is
visible to everyone. `VACUUM` sets a page's mark, and any later change to the
page clears it. An index-only scan skips the visit only for rows on marked pages
(`VM_ALL_VISIBLE` in `IndexOnlyNext`).

So the model has one more true count, `visits`: the matches on pages that are not
marked. The cost of an index scan is then:

```text
finding the matches + (matched − visits) + 4 × visits
```

with `1 × visits` if the table is stored in order of `a`, and with
`visits = matched` if the index does not cover the query.

In a level these rules apply to, authoring runs `VACUUM` after it loads the data,
so `visits` is 0 unless the level changes rows afterwards. A level can do that on
purpose, with a batch `UPDATE` in `afterAnalyze`. The planner still believes the
share of marked pages it saw at the last `VACUUM` or `ANALYZE` (`allvisfrac` in
`cost_index`), and the scan pays for visits it did not expect.

A one-column index can cover a query too, and then this rule applies to it.

Example: `SELECT created_at FROM orders WHERE status = 'refunded'`, through
`(status, created_at)`, costs 2,000. If 500 of the refunds are on pages that
changed since the `VACUUM`, it costs 1,500 + 4 × 500 = 3,500.

### 6. The rows come in order of the first column, or of the second

An index scan returns its rows in order of `a`. When the query has a filter
`a = value`, every row has the same `a`, so the rows also come in order of `b`.
An `IN` list or a range on `a` doesn't do that, and neither does a skip scan.

That order saves a sort for `ORDER BY` and for a merge join, by the rules in
[cost-model.md](../cost-model.md#order). PostgreSQL drops a column that equals a
constant from a sort order in the same way
(`build_index_pathkeys`).

Example:
`SELECT order_id, created_at FROM orders WHERE status = 'refunded' ORDER BY created_at`.
Through `(status, created_at)` the rows are already sorted, and the plan costs
8,000. Through an index on `status` alone, it needs a sort of 2,000 rows,
2,000 × 11 = 22,000, and costs 30,000.

### 7. An index nested loop can use both columns

For each outer row, an index nested loop looks up one place in the index. The
lookup's condition is, for each column of the index, the join predicate on it.
A column with no join predicate uses its filters instead. The plan space has the
index nested loop when both of these hold:

- `a` has a join predicate, or a filter `a = value`;
- at least one of `a` and `b` has a join predicate.

If `a` has a join predicate, `b` may have a join predicate, filters, or neither.
`fetched` counts the rows that the whole condition matches, for every outer row.
Everything else is checked on the rows fetched, at no cost, as today. The cost is
`4 × (L + fetched)`, or for a covering index:

```text
4 × L + (fetched − visits) + 4 × visits
```

Here `visits` counts the fetched rows on pages that are not marked. A one-column
index still uses only its join predicate.

Example: 20 customers have 4,000 orders, and 60 of them are refunded.

| Index nested loop into `orders` through         | Cost                      |
| ----------------------------------------------- | ------------------------- |
| `(customer_id)`                                 | 4 × (20 + 4,000) = 16,080 |
| `(customer_id, status)`                         | 4 × (20 + 60) = 320       |
| `(customer_id, status)`, if it covers the query | 4 × 20 + 60 = 140         |

PostgreSQL can also run a skip scan for every outer row, or look up each value of
an `IN` list on `a` for every outer row. Neither is in the plan space. Each outer
row would need many lookups, and a player could not tell the cost from the table.

### 8. No LIMIT yet

A level has a two-column index or a `LIMIT`, not both, and validation rejects a
level with both. A stop ([ADR 0006](0006-score-limit-where-plans-stop.md)) would
need `entries`, `groups` and `visits` up to the stop for every start and lookup.
That is possible, and can be decided later without changing a rule here.

### 9. What a level file needs

For each index:

- its one or two columns, in order;
- whether it covers the query;
- whether the query fixes `a` to one value, for the order of rule 6.

For each index scan:

- `matched`, as today, now with the filters on both columns;
- `entries` and `groups`, if the scan skips (the third row of rule 3);
- `visits`, if the index covers the query.

For each lookup, `fetched`, and `visits` if the index covers the query.

`groups ≤ entries ≤ rows(T)`, `matched ≤ entries` and `visits ≤ matched` (or
`fetched`) always hold, so validation can check them.

[`authoring/counts.ts`](../../authoring/counts.ts) measures them on the generated
data. `pg_visibility` is an extension that comes with PostgreSQL:

```sql
-- matched, entries and groups of (created_at, status)
SELECT count(*) FROM orders WHERE created_at >= '2026-12-01' AND status = 'refunded';
SELECT count(*) FROM orders WHERE created_at >= '2026-12-01';
SELECT count(DISTINCT created_at) FROM orders WHERE created_at >= '2026-12-01';

-- visits: the matches on pages that the visibility map doesn't mark
SELECT count(*)
FROM orders o
JOIN pg_visibility_map('orders') v ON v.blkno = (o.ctid::text::point)[0]::bigint
WHERE o.created_at >= '2026-12-01' AND o.status = 'refunded' AND NOT v.all_visible;
```

The JSON names, and whether `format` changes, are decided with the engine change.

### 10. Mapping PostgreSQL's plan

- An Index Scan and an Index Only Scan both map to the index scan of that index.
  The query says whether it skips, so nothing has to be read from `EXPLAIN`.
- Authoring fails if PostgreSQL's plan has an Index Only Scan of an index that
  the level says doesn't cover the query, or an Index Scan of one that does.
- A Bitmap Heap Scan always visits the table. On an index that doesn't cover the
  query, it maps to an index scan, as today. On a covering index, authoring
  fails, because the model would score it as index-only.
- A nested loop whose inner index condition is not one that rule 7 allows fails.
- In a level with one-column indexes only, an Index Only Scan fails too, because
  the rules there would charge it for visits it never makes. No level has one.

## Consequences

- No constant changes, and levels with one-column indexes only keep their costs.
- The plan space doesn't grow for each index, so the limit of 50,000 plans holds
  as before. `best ≤ optimizer` still holds by construction.
- A player can work out each cost. `distinct` in the statistics shown for `a` is
  the number of jumps, and the rule of thumb is simple: skipping pays off when
  each value of `a` has many rows.
- The plan builder offers one choice for each index, and names how it will be
  read. It can do that before a run, because it follows from the query.
- The About page says that an index-only scan counts as an index scan. The engine
  change has to update it.
- These are the differences from PostgreSQL's executor:
  - PostgreSQL skips over pages of the index, not entries. It reads on when the
    next value is on the same page or the next one, so it jumps less often than
    the model when each value of `a` has only a few pages.
  - When a value of `a` is missing from the index, PostgreSQL can need an extra
    search to find the next one. The model counts only the values that exist.
  - An index is narrower than its table, so reading an entry is cheaper than
    reading a row. The model charges 1 for both. So an index-only scan with no
    filter costs as much as a seq scan.
  - The model counts live rows. After an `UPDATE`, the index also has entries for
    old versions of rows until the next `VACUUM`.

  As ADR 0002 asks, levels are designed so these never decide the lesson.
