# 6. Score a LIMIT by where each plan stops

- Status: accepted
- Date: 2026-11-29
- Amended: 2026-11-29, in rules 1 and 8. A query that returns exactly `k`
  rows also stops, at its last row, as PostgreSQL's Limit does. Testing the
  engine against a row-by-row run showed it (#138).

## Context

A query with `LIMIT k` asks for only `k` rows. A plan can stop once it has
returned them, so the order its rows come in decides how much it reads.

PostgreSQL's planner prices a plan under a Limit as if the rows it needs were
spread evenly through its run: the startup cost, plus `k / N` of the rest
(`adjust_limit_rows_costs`). Its best-known `LIMIT` trap comes from that bet.
It walks an index in `ORDER BY` order and expects to find `k` matches early.
When every match sits at the far end of the index, the "stop after a few rows"
plan reads nearly the whole table.

The cost model ([ADR 0002](0002-cost-model-rows-touched.md)) counts every row
that each operator touches over the whole run. A run that stops early needs
rules of its own. They have to stay exact and deterministic, come from true
counts on the generated data, and leave every level without `LIMIT` at the cost
it has today.

## Decision

The rules below apply only to a level whose query has a `LIMIT`. They add to
ADR 0002 and change none of its constants. `OFFSET` is out of scope.

### 1. A plan stops at the k-th row it returns

PostgreSQL's Limit node asks its input for one row at a time. After the
`k`-th row it stops asking (`ExecLimit`), and every operator below it stops
where it is. Under `LIMIT k`, a plan costs the rows each of its operators
touched up to that moment, with ADR 0002's constants.

If the query returns fewer than `k` rows, nothing stops. Every plan then
costs what it would cost without the limit. A query that returns exactly `k`
rows stops at its last row, because the Limit does not ask for a row after
the `k`-th. So the operators below it never read what comes after that row.

Example: `SELECT order_id FROM orders WHERE status = 'refunded' LIMIT 10` by a
seq scan. The tenth refund is the 4,210th row in storage order, so the scan
costs 4,210, not the 100,000 rows of `orders`.

### 2. Some operators read all of their input before they return a row

- **A sort.** PostgreSQL sorts its whole input before it returns the first
  row (`ExecSort`).
- **The hashed input of a hash join.** That is the table the step joins.
  PostgreSQL builds the hash table from all of it before the first probe
  (`MultiExecHash`).
- **The inner input of a nested loop.** The model reads it once, in full,
  as today's cost does, and keeps it for every outer row, like PostgreSQL's
  Materialize node.

Everything below such an operator runs to the end and costs what it costs
today. A plan that needs a sort for `ORDER BY` never stops early: it reads
everything, sorts it, then returns `k` rows. Only the cost of that sort
changes (rule 6).

Example: a hash join of `customers` and `orders` that hashes `orders` reads all
1,000,000 orders, even if the plan stops after 10 rows.

### 3. A plan that stops streams from its start, in a fixed order

A plan with no sort for `ORDER BY` streams from its **start**. The start is the
first scan, unless the plan sorts the outer input of a merge join. Then the
start is the last such sort, and everything before it runs to the end
(rule 2).

The stream's rows come in this order:

1. The start's order:
   - for a seq scan, storage order;
   - for an index scan, the index's column, then storage order;
   - for a sort, the sort column, then the storage order of the tables sorted,
     taken in the plan's join order.
2. Then, for each later table, that table's storage order. So the matches
   of one row come in the order they are stored in.

The plan stops at the **stop**, the `k`-th row of the query's result in this
order. The join methods and the inner access paths do not change the order.
So two plans with the same join order and the same start stop at the same row.

Why this matches PostgreSQL:

- A seq scan reads the table in block order.
- Since PostgreSQL 12, a B-tree index stores equal keys in heap order. So an
  index scan returns equal keys in storage order, and an index nested loop's
  lookup returns one key's matches in storage order.
- Nested loops, index nested loops, hash joins (on the probe side) and merge
  joins all return their output in the order of their outer input. So the
  stream keeps the start's order.
- Two tie-breakers are the model's own. A PostgreSQL sort is not stable, and a
  hash join returns one probe row's matches in the order of its hash bucket.
  Both rules only decide which of several rows with the same value comes
  first.

### 4. Each operator in the stream touches its rows up to the stop

`L'` is the rows the outer input returned before the stop. `J'` is the rows
the join returned before the stop, which is `k` at the last join. Operators
that rule 2 reads in full keep today's cost.

| Operator           | Cost when the plan stops                                                   |
| ------------------ | -------------------------------------------------------------------------- |
| Seq scan (start)   | The table's rows in storage order, up to the stop's row of that table      |
| Index scan (start) | `4 ×`, or `1 ×` if stored in index order, the index matches up to that row |
| Sort (start)       | The full sort, and all of its input in full                                |
| Hash join          | `L' + R`: the probe rows read so far, and the whole hash table             |
| Nested loop        | `(L' − 1) × R + p`                                                         |
| Index nested loop  | `4 × (L' + fetched')`                                                      |
| Merge join         | `L' + R'` (rule 5)                                                         |
| Every join         | `+ J'`                                                                     |

- **Nested loop.** Each outer row before the last is compared with all `R`
  inner rows. The last is compared with them up to the stop's row: `p` is
  that row's place among the inner rows, in storage order.
- **Index nested loop.** `fetched'` counts the rows its lookups fetch for the
  `L'` outer rows, before the inner table's filter. For the last outer row,
  it counts only up to the stop's row.

Why this matches PostgreSQL: each join node asks its outer input for one row
at a time, and returns a match as soon as it finds one (`ExecNestLoop`,
`ExecHashJoin`, `ExecMergeJoin`). An index nested loop runs one index lookup
per outer row and fetches that row's matches one at a time. When the Limit
stops asking, no join reads another outer row, and no lookup fetches another
match.

Example, in which `customers` has 50,000 rows, stored by `customer_id`:

```sql
SELECT o.order_id
FROM customers c JOIN orders o ON o.customer_id = c.customer_id
WHERE c.name = 'Big Co'
LIMIT 10
```

Big Co is the 7th row of `customers`. It has 200,000 of the 1,000,000 orders,
one in every five rows of `orders` from the start, so its tenth order is the
50th row.

| Plan                                                  | Cost when it stops                                                        |
| ----------------------------------------------------- | ------------------------------------------------------------------------- |
| Seq scan `customers`, index nested loop into `orders` | 7 + 4 × (1 + 10) + 10 = **61**                                            |
| Seq scan `customers`, nested loop with `orders`       | 7 + 1,000,000 (inner in full) + (0 × 1,000,000 + 50) + 10 = **1,000,067** |
| Seq scan `orders`, hash join with `customers`         | 50 + 50,000 (hashed in full) + (50 + 1) + 10 = **50,111**                 |
| Seq scan `customers`, hash join with `orders`         | 7 + 1,000,000 (hashed in full) + (1 + 1,000,000) + 10 = **2,000,018**     |

Without the limit, the first plan costs 50,000 + 4 × (1 + 200,000) + 200,000
= 1,050,004.

### 5. A merge join reads its inner input up to the stop's join value

`R'` is the inner rows whose join value is at most the stop's, all rows with
that value included. The inner input touches:

- for a seq scan of a table stored in that column's order, the table's rows up
  to the last with that value;
- for an index scan on the column, `4 ×` (or `1 ×`) its matches up to that
  value;
- for a sorted inner input, the whole scan and the whole sort (rule 2), then
  `R'` rows of the sorted result.

A merge join walks its two sorted inputs side by side, so a stop leaves the
inner input partly read. PostgreSQL may stop inside the group of rows with the
last value. The model counts the whole group, so the count depends only on the
value. The two differ by at most the rows of one join value.

Example: `ORDER BY customer_id LIMIT 10`, by a merge join of a seq scan of
`customers` (stored by `customer_id`) and an index scan of
`orders_customer_id_idx`. Customers 1, 2 and 3 have 4, 0 and 8 orders, so the
10th row is customer 3's sixth order. The seq scan costs 3 and the index scan
4 × 12 = 48. The merge join costs 3 + 12 = 15, and its output 10, so the plan
costs 76. PostgreSQL stops after customer 3's sixth order; the model counts
all eight.

### 6. A sort under the Limit keeps only the best k rows

A sort for `ORDER BY` of `n` rows costs `n × ⌈log2 min(n, 2k)⌉`. When `n ≤ 2k`,
that is today's `n × ⌈log2 n⌉`.

PostgreSQL passes the limit down to a Sort directly under the Limit
(`ExecSetTupleBound`). Once more than `2k` rows have arrived, the sort keeps
only a heap of the best `k` ("top-N heapsort"). PostgreSQL's planner prices
this as `n × log2(2k)` comparisons (`cost_tuplesort`), and the model uses the
same formula with its `⌈log2⌉`. The limit does not pass through a join, so the
sorts before a merge join keep today's cost.

Example: the top 10 of 1,000 refunds by date costs
1,000 × ⌈log2 20⌉ = 5,000, where a full sort costs 10,000.

### 7. LIMIT does not need ORDER BY

Without `ORDER BY`, any `k` rows are a correct answer. No plan needs a sort for
`ORDER BY`, so every plan can stop, at the `k`-th row of its own stream
(rule 3). Different plans may return different rows, as they do in
PostgreSQL. The game scores the rows touched, not which rows come back.

### 8. The counts a level file needs

Suppose a level has `LIMIT k`, and its query returns at least `k` rows.
Then its level file holds one **stop** for each pair of a join order in the
plan space and a start in that join order. The starts are each access path of
the first table, and a sort for a merge join at each later step. Each stop
holds:

- `scanned`: for a scan start, the rows its scan reads before the stop (table
  rows for a seq scan, or index matches for an index scan);
- `rows`: the rows the start, and each join after it, return before the stop;
- `fetched`: for each step after the start, and each index on that step's
  join column, the rows an index nested loop fetches before the stop;
- `p`: for each step after the start, the stop row's place among that table's
  filtered rows, in storage order;
- for each step where a merge join can read the stream without sorting it
  (the stream is in order of the step's join column, or the start is that
  step's sort), counted up to the stop's join value:
  - `R'`, the step table's filtered rows;
  - the table's rows, if it is stored in order of that column;
  - the matches of each index on that column.

[`authoring/counts.ts`](../../authoring/counts.ts) measures them on the
generated data, as it measures today's counts:

1. One query finds the stop: the level's query, ordered by the stream order,
   with `OFFSET k − 1 LIMIT 1`. It returns each table's `ctid` and the
   start's column. The generated data has no NULLs, so this order is the order
   of the B-tree indexes.
2. Each count is today's `SELECT count(*)` on the same rows, plus a row
   comparison that keeps the rows up to the stop.

For a stream of `orders` in `created_at` order, with `customers` joined to it:

```sql
SELECT o.created_at, o.ctid, c.ctid
FROM orders o JOIN customers c ON c.customer_id = o.customer_id
WHERE c.country = 'IS'
ORDER BY o.created_at, o.ctid, c.ctid
OFFSET 9 LIMIT 1;

-- fetched: an index nested loop's lookups into customers, without its filter
SELECT count(*)
FROM orders o JOIN customers c ON c.customer_id = o.customer_id
WHERE (o.created_at, o.ctid, c.ctid) <= ($1, $2, $3);
```

The JSON names, and whether `format` changes, are decided with the engine
change.

### 9. Mapping PostgreSQL's plan

- A Limit node at the top of PostgreSQL's plan is the query's limit. A Limit
  anywhere else fails authoring.
- Which input of a join streams now matters. So in a level with `LIMIT`, every
  join's outer input must be the result so far, and its inner input must be a
  scan. A hash join or a merge join whose inner input is a join fails
  authoring. Without `LIMIT`, the two inputs still swap as they do today.
- A Bitmap Heap Scan reads all of its index matches, then returns the rows in
  storage order. That is not an index scan's order. If one is the start of a
  plan that stops, authoring fails. Anywhere else it reads everything, and it
  maps to an index scan as it does today.

## Consequences

- No constant changes, and none of these rules applies without a limit. So
  every existing level keeps its costs.
- A plan never costs more with a limit than without, and `best ≤ optimizer`
  still holds. The engine change tests both as properties.
- The engine finds a plan's stop from its join order and its start. It can say
  whether a plan can stop early (it can unless it sorts for `ORDER BY`), and
  the race can show where each operator stopped.
- A three-table level with `LIMIT` holds about 20 stops of a few numbers each,
  so its file is larger than today's. Authoring runs a few more count
  queries per stop. Like all authoring, these run only in CI.
- These are the differences from PostgreSQL's executor:
  - The inner input of a nested loop is read in full, while PostgreSQL may
    stop partway through its first pass.
  - A merge join counts the whole group of the stop's join value.
  - Rows with the same value come in the model's tie order after a sort and
    in a hash join.
  - The model assumes a hash table fits in `work_mem`. A larger one splits
    into batches, and PostgreSQL returns the first batch's matches before the
    rest.

  As ADR 0002 asks, levels are designed so these never decide the lesson.

- A player predicts a stopped plan by asking where the matches sit in its
  order. The statistics shown (the histogram and the correlation) give the
  same hint PostgreSQL ignores when it assumes the matches are spread evenly.
