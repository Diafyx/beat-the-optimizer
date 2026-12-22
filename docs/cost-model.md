# Cost model

Every plan is scored by the rows it touches: each operator costs a number of
rows, and a plan costs the sum over its operators. The numbers come from the
level's true cardinalities ([level-format.md](level-format.md)), never from
estimates, so the result is exact and the same on every machine.
[ADR 0002](adr/0002-cost-model-rows-touched.md) records why. Changing a
constant changes the scores of existing levels and needs a new ADR. Statistics
objects, made with `CREATE STATISTICS`, change PostgreSQL's estimates and never
a cost ([ADR 0010](adr/0010-show-extended-statistics.md)).

`planCost` in [`src/engine/cost.ts`](../src/engine/cost.ts) implements this
page, and the worked example below is one of its tests.

## Notation

- `rows(T)`: the rows in table `T` (`tables[].rows`).
- `out(T)`: the rows a scan of `T` returns after its filter
  (`cardinalities.scans[].filtered`).
- `matched(I)`: the rows index `I` matches (`cardinalities.scans[].indexes[]`).
- `L`: the rows of the result so far, the left input of a join. After the
  first scan, `L = out(first)`; after a join, `L` is that join's output.
- `R`: `out(T)` for the table a step joins.
- `out(join)`: the rows of the join of all tables so far
  (`cardinalities.joins[].rows`).
- `fetched`: the rows an index nested loop looks up
  (`cardinalities.lookups[].fetched`).
- `⌈log2 n⌉`: the smallest `k` with `2^k ≥ n`, and 0 for `n ≤ 1`.

## Operators

| Operator                                | Cost                | Why                                                                                                    |
| --------------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------ |
| Seq scan                                | `rows(T)`           | It reads every row once, in storage order.                                                             |
| Index scan                              | `4 × matched(I)`    | Each match is a jump to a random place in the table; 4 is PostgreSQL's default `random_page_cost`.     |
| Index scan, table stored in index order | `1 × matched(I)`    | The matches sit next to each other, so the jumps become an in-order read.                              |
| Hash join                               | `L + R`             | It builds a hash table from one input and probes it with the other, touching each row once.            |
| Nested loop                             | `L × R`             | It compares every row of one input with every row of the other.                                        |
| Index nested loop                       | `4 × (L + fetched)` | Each outer row is one index lookup, and each fetched row is a jump into the table, like an index scan. |
| Merge join                              | `L + R`             | It walks two sorted inputs side by side, touching each row once.                                       |
| Sort of `n` rows                        | `n × ⌈log2 n⌉`      | A comparison sort touches each row about `log2 n` times.                                               |
| Every join                              | `+ out(join)`       | The intermediate result has to be produced, whatever the method.                                       |

The inputs of a join are costed by their own operators: a hash join of two
seq scans costs both scans plus `L + R` plus its output. The inner side of an
index nested loop is the exception: it has no scan, because its rows are
fetched through the index, and `fetched` already counts them. Its filter is
applied to the fetched rows at no cost, and so is the join's other predicate
when it joins on two columns: the index matches on its own column only.

A plan's cost is the sum of:

1. the first scan;
2. for each step, its scan (unless it is an index nested loop), its join cost
   and `out(join)`;
3. a sort before each merge join input that is not in order on the join
   column;
4. a sort of the final result when the query has an `ORDER BY` and the result
   is not in that order;
5. with a `GROUP BY`, the aggregate and its sorts
   ([GROUP BY](#group-by)).

## Order

Sorts depend on which order rows arrive in. All orders are ascending.

| Operator                       | Output order                              |
| ------------------------------ | ----------------------------------------- |
| Seq scan                       | The table's `storedOrder` column, or none |
| Index scan                     | The index's column                        |
| Nested loop, index nested loop | The left input's order                    |
| Merge join                     | The join column of the first predicate    |
| Hash join                      | None                                      |
| Sort                           | The sort column                           |

The two columns of a join predicate are equal in every row of its output, so
order on one counts as order on the other from that join on. A join on two
columns has two predicates, and each pair is equal. A merge join sorts and
walks its inputs on the first predicate's columns, and checks the second on
each pair of rows it matches. The rows that
a `NOT EXISTS` leaves have no match, so there the columns are not equal. These
rules match what PostgreSQL's planner assumes: it never relies on a hash join's
output order.

## Plan space

- **Join orders**: every order of the tables in which each new table is joined
  by a predicate to a table before it. Plans are left-deep, with no cross
  products. No plan starts from the table of a `NOT EXISTS`.
- **Access paths**: for each scanned table, a seq scan or an index scan on any
  of its indexes. An index whose column has no predicate matches every row,
  which can still pay off for its order.
- **Join methods**: hash join, nested loop and merge join always; index nested
  loop when the new table has an index on its column of a joining predicate,
  either one when the join is on two columns.

A level has at most four tables, so the engine enumerates every plan and the
best cost is exact. It is computed over the whole plan space, ignoring the
level's locks.

Each table a plan joins multiplies the plans by its choices: three join
methods for each of its scans, plus an index nested loop for each index on its
join column. Three-table levels have up to about 1,100 plans. The four-table
example,
[`tests/fixtures/star-level.json`](../tests/fixtures/star-level.json), where
`sales` joins `customers`, `products` and `stores`, has 19,698: 12 join orders,
with up to 16 ways to join `sales` and 7 to join each other table. The plan
builder lists every plan when a level opens, so a test holds every level to
50,000 plans or fewer (`src/levels.test.ts`). A `GROUP BY` doubles the plans
([GROUP BY](#group-by)): the star example with one would have 39,396.

`enumeratePlans`, `allowedByLocks` and `bestPlan` in
[`src/engine/plans.ts`](../src/engine/plans.ts) implement this section. On a
tie, `bestPlan` keeps the first plan in enumeration order.

## Worked example

[`tests/fixtures/example-level.json`](../tests/fixtures/example-level.json):

```sql
SELECT a.name, b.title
FROM authors a JOIN books b ON b.author_id = a.author_id
WHERE a.country = 'NZ'
ORDER BY a.author_id
```

- `authors`: 1,000 rows stored in `author_id` order, 20 from New Zealand,
  index `authors_pkey` on `author_id`.
- `books`: 20,000 rows stored in `book_id` order, no filter, indexes
  `books_pkey` on `book_id` and `books_author_id_idx` on `author_id`.
- The join returns 400 rows. Looking up the 20 authors' books through
  `books_author_id_idx` fetches 400 rows; looking up every book's author
  through `authors_pkey` fetches 20,000.

**Seq scan of `authors`, index nested loop into `books`:**

| Operator                                                                      |                   Cost |
| ----------------------------------------------------------------------------- | ---------------------: |
| Seq scan `authors`                                                            |                  1,000 |
| Index nested loop through `books_author_id_idx`                               | 4 × (20 + 400) = 1,680 |
| Join output                                                                   |                    400 |
| Sort: none, the seq scan is in `author_id` order and the nested loop keeps it |                      0 |
| **Total**                                                                     |              **3,080** |

**Seq scans of both, hash join:**

| Operator                                         |                 Cost |
| ------------------------------------------------ | -------------------: |
| Seq scan `authors`                               |                1,000 |
| Seq scan `books`                                 |               20,000 |
| Hash join                                        | 20 + 20,000 = 20,020 |
| Join output                                      |                  400 |
| Sort for `ORDER BY` (no order after a hash join) |      400 × 9 = 3,600 |
| **Total**                                        |           **45,020** |

**Seq scan of `authors`, merge join with an index scan of `books` on
`books_author_id_idx`:**

| Operator                                                                      |                 Cost |
| ----------------------------------------------------------------------------- | -------------------: |
| Seq scan `authors` (already in `author_id` order)                             |                1,000 |
| Index scan `books_author_id_idx` (all 20,000 rows, stored in `book_id` order) |  4 × 20,000 = 80,000 |
| Merge join                                                                    | 20 + 20,000 = 20,020 |
| Join output                                                                   |                  400 |
| Sort: none, the merge join returns `author_id` order                          |                    0 |
| **Total**                                                                     |          **101,420** |

**Seq scan of `books`, index nested loop into `authors`:**

| Operator                                 |                            Cost |
| ---------------------------------------- | ------------------------------: |
| Seq scan `books`                         |                          20,000 |
| Index nested loop through `authors_pkey` | 4 × (20,000 + 20,000) = 160,000 |
| Join output                              |                             400 |
| Sort for `ORDER BY` (in `book_id` order) |                 400 × 9 = 3,600 |
| **Total**                                |                     **184,000** |

The first plan is the best, at 3,080. An index scan of `authors_pkey` instead
of the seq scan also costs 1,000 (`authors` is stored in index order), so that
plan ties with it.

## Queries with LIMIT

With `LIMIT k`, a plan can stop once it has returned `k` rows.
[ADR 0006](adr/0006-score-limit-where-plans-stop.md) decides these rules and
explains why each matches PostgreSQL's executor. They apply only to a query
with a `LIMIT`, and they change no constant, so every level without one costs
exactly what the rules above say. `planCost` applies them too, and the
worked example below is one of its tests
([`tests/fixtures/limit-level.json`](../tests/fixtures/limit-level.json)).

1. **No stop.** If the query returns fewer than `k` rows, every plan costs
   what it costs without the limit. With exactly `k` rows, the plan stops at
   the last one.
2. **Read in full.** A sort reads all of its input before it returns a row.
   So does the hashed input of a hash join, which is the table the step
   joins, and the inner input of a nested loop. Everything below one of them
   costs what it costs without the limit.
3. **A sort for `ORDER BY`** means the whole plan runs. The sort of `n` rows
   then keeps only the best `k` and costs `n × ⌈log2 min(n, 2k)⌉`. When
   `n ≤ 2k`, that is the usual `n × ⌈log2 n⌉`.
4. **The stream.** Any other plan streams from its start. The start is the
   first scan, or the last sort before a merge join's outer input. Its rows
   come in the start's order:
   - storage order for a seq scan;
   - the index's column, then storage order, for an index scan;
   - the sort column, then the tables' storage order, for a sort.

   Each later table's matches come in that table's storage order. The plan
   stops at the **stop**, the `k`-th row of the result in this order.
   Without `ORDER BY`, every plan streams, and any `k` rows will do.

5. **Up to the stop.** Each operator in the stream costs the rows it touched
   before the stop, with the constants above. `L'` is the rows its outer
   input returned before the stop, and `J'` is the rows the join returned
   before the stop (`k` at the last join).

| Operator in the stream | Cost when the plan stops                                                                                             |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Seq scan (start)       | The table's rows in storage order, up to the stop's row of that table                                                |
| Index scan (start)     | `4 ×`, or `1 ×` in index order, the index matches up to that row                                                     |
| Hash join              | `L' + R`, with `R` hashed in full                                                                                    |
| Nested loop            | `(L' − 1) × R + p`, where `p` is the stop's row's place among the inner rows in storage order                        |
| Index nested loop      | `4 × (L' + fetched')`, the rows fetched up to the stop's row                                                         |
| Merge join             | `L' + R'`, where `R'` is the inner rows with a join value up to the stop's, and the inner scan reads up to there too |
| Every join             | `+ J'`                                                                                                               |

The level file holds the true counts that these rules need for every join
order and start ([ADR 0006](adr/0006-score-limit-where-plans-stop.md),
rule 8). A plan never costs more with a limit than without.

### Worked example with LIMIT

```sql
SELECT order_id, created_at
FROM orders
WHERE status = 'refunded'
ORDER BY created_at
LIMIT 10
```

- `orders`: 100,000 rows in no particular order, with indexes
  `orders_created_at_idx` on `created_at` and `orders_status_idx` on `status`.
- 1,000 orders are refunded, and they are the 1,000 newest. In `created_at`
  order, the refunds are entries 99,001 to 100,000 of the index, so the tenth
  refund is entry 99,010.

**Index scan of `orders_created_at_idx`, which stops at the tenth refund:**

| Operator                                                                              |                 Cost |
| ------------------------------------------------------------------------------------- | -------------------: |
| Index scan `orders_created_at_idx`, 99,010 entries (not stored in `created_at` order) | 4 × 99,010 = 396,040 |
| Sort: none, the index returns `created_at` order                                      |                    0 |
| **Total**                                                                             |          **396,040** |

**Index scan of `orders_status_idx`, then a sort for `ORDER BY`:**

| Operator                                               |                      Cost |
| ------------------------------------------------------ | ------------------------: |
| Index scan `orders_status_idx`, all 1,000 refunds      |         4 × 1,000 = 4,000 |
| Sort for `ORDER BY`, keeping the best 10 of 1,000 rows | 1,000 × ⌈log2 20⌉ = 5,000 |
| **Total**                                              |                 **9,000** |

**Seq scan, then a sort for `ORDER BY`:**

| Operator                                               |                      Cost |
| ------------------------------------------------------ | ------------------------: |
| Seq scan `orders`                                      |                   100,000 |
| Sort for `ORDER BY`, keeping the best 10 of 1,000 rows | 1,000 × ⌈log2 20⌉ = 5,000 |
| **Total**                                              |               **105,000** |

The second plan is the best, at 9,000. A planner that assumes the refunds are
spread evenly through the index expects the first plan to find ten of them in
about 1,000 entries, for a cost near 4,000. If they were spread evenly, it
would win. Here they all sit at the far end, so it costs 44 times the best.

Without the limit, the three plans cost 400,000, 14,000 (a full sort costs
1,000 × 10) and 110,000.

## Indexes on two columns

An index on `(a, b)` is sorted by `a`, then by `b` within each value of `a`.
[ADR 0007](adr/0007-score-two-column-indexes.md) decides these rules and
explains why each matches PostgreSQL 18. They apply only to a level where some
index has two columns, and they change no constant, so every other level costs
exactly what the rules above say. `planCost` applies them too, and the worked
example below is one of its tests
([`tests/fixtures/two-column-index-level.json`](../tests/fixtures/two-column-index-level.json)).

A plan has one index scan for each index. The query decides how it is read, so
a skip scan and an index-only scan are not choices of their own.

- `matched`: the rows that pass the filters on both columns.
- `entries`: the rows that pass the filters on `a`, or every row if there are
  none.
- `groups`: the different values of `a` among `entries`.
- `visits`: the matches that need a visit to the table. If the index has every
  column of the table that the query uses, these are only the matches on pages
  changed since the last `VACUUM`. If not, every match needs a visit.

1. **Finding the matches.** With `=` or `IN` on `a`, or no filter on `b`, it
   costs nothing extra. Otherwise the scan is a **skip scan**. It either jumps
   to each value of `a` or reads past the entries that don't match, whichever is
   cheaper: `min(4 × groups, entries − matched)`.
2. **Reading the matches.** Each visit costs 4, or 1 if the table is stored in
   order of `a`. Each match that needs no visit costs 1. A scan of an index that
   has every column needed is an **index-only scan**.
3. **Order.** The rows come in order of `a`. With a filter `a = value`, they
   also come in order of `b`.
4. **Index nested loop.** The lookup uses the join predicate on each column of
   the index, or the filters on a column that has none. The plan space has it
   when `a` has a join predicate or a filter `a = value`, and `a` or `b` has a
   join predicate. `fetched` counts the rows that the whole condition matches.
   It costs `4 × L + (fetched − visits) + 4 × visits`, which is
   `4 × (L + fetched)` when every fetched row needs a visit.
5. **No `LIMIT`.** A level with a two-column index has no `LIMIT`.

### Worked example with two-column indexes

```sql
SELECT created_at
FROM orders
WHERE status = 'refunded'
ORDER BY created_at
```

`orders` has 1,000,000 rows in no particular order, on 365 dates. 2,000 of them
are refunded, and no page changed since the last `VACUUM`.

| Plan                                         | Finding the matches           |      Reading them |                Sort |         Total |
| -------------------------------------------- | ----------------------------- | ----------------: | ------------------: | ------------: |
| Index-only scan `(status, created_at)`       | 0                             |             2,000 |                   0 |     **2,000** |
| Skip scan `(created_at, status)`, index-only | min(4 × 365, 998,000) = 1,460 |             2,000 |                   0 |     **3,460** |
| Index scan `(status)`                        | 0                             | 4 × 2,000 = 8,000 | 2,000 × 11 = 22,000 |    **30,000** |
| Seq scan                                     | 0                             |         1,000,000 | 2,000 × 11 = 22,000 | **1,022,000** |

If the query also returned `order_id`, neither two-column index would have every
column needed. Each match would cost a visit to the table, and the first two
plans would cost 8,000 and 9,460.

## EXISTS and NOT EXISTS

A subquery in `EXISTS` or `NOT EXISTS` asks whether a match exists, not for every
match. [ADR 0008](adr/0008-score-exists-and-not-exists.md) decides these rules and
explains why each matches PostgreSQL 18. They apply only to a level with such a
subquery, and they change no constant, so every other level costs exactly what
the rules above say. `planCost` applies them too, and the worked example below is
one of its tests
([`tests/fixtures/exists-level.json`](../tests/fixtures/exists-level.json)).

A subquery reads one table, joined to one table outside it. Joining that table is
a **semi-join** for `EXISTS`, which returns each outer row that has a match, once.
It is an **anti-join** for `NOT EXISTS`, which returns each outer row that has
none.

1. **Hash join and merge join** cost `L + R`, as in any query.
2. **Nested loop.** It leaves an outer row at its first match, so it costs
   `compared`: for each outer row, the `R` rows in storage order up to the first
   match, or all of them if there is none.
3. **Index nested loop.** It costs `4 × (L + fetched)`, where `fetched` also stops
   at each outer row's first match. An outer row without a match fetches
   everything its lookup finds.
4. **Starting from the subquery.** With `EXISTS`, a plan can start from the
   subquery's table. It first makes the rows unique on the join columns, which
   costs `R` and leaves `unique` rows in no order. Every join after that is an
   ordinary one, with `L = unique`. With `NOT EXISTS`, no plan starts there.
5. **Covering indexes.** An index that has every column the query uses needs no
   visit to the table for pages unchanged since the last `VACUUM`, as in
   [Indexes on two columns](#indexes-on-two-columns), also when every index has
   one column.
6. **No `LIMIT`.** A level with a subquery has no `LIMIT`.

### Worked example with EXISTS

```sql
SELECT c.name
FROM customers c
WHERE EXISTS (
  SELECT 1 FROM orders o
  WHERE o.customer_id = c.customer_id AND o.status = 'refunded'
)
```

`customers` has 100,000 rows in `customer_id` order. `orders` has 1,000,000 rows
in no particular order, and 2,000 of them are refunded, by 1,500 customers.
Looking up each customer's orders until the first refund fetches 982,000 rows.

| Plan                                                                        |           Scans | Make unique |                                Join | Output |         Total |
| --------------------------------------------------------------------------- | --------------: | ----------: | ----------------------------------: | -----: | ------------: |
| Refunds through `orders_status_idx`, index nested loop into `customers`     |           8,000 |       2,000 |        4 × (1,500 + 1,500) = 12,000 |  1,500 |    **23,500** |
| Seq scan of `customers`, hash join with the refunds                         | 100,000 + 8,000 |           0 |           100,000 + 2,000 = 102,000 |  1,500 |   **211,500** |
| Seq scan of `customers`, index nested loop through `orders_customer_id_idx` |         100,000 |           0 | 4 × (100,000 + 982,000) = 4,328,000 |  1,500 | **4,429,500** |

The first plan is the best: only 1,500 customers had a refund, and it never reads
the others.

## GROUP BY

A query with `GROUP BY` returns one row for each group of its keys.
[ADR 0009](adr/0009-score-group-by-by-the-sort-it-needs.md) decides these rules
and explains why each matches PostgreSQL 18. They apply only to a level with a
`GROUP BY`, and they change no constant, so every other level costs exactly what
the rules above say. `planCost` applies them too, and the worked example below is
one of its tests
([`tests/fixtures/group-by-level.json`](../tests/fixtures/group-by-level.json)).

`n` is the rows that reach the aggregate: `out(join)` of the last join, or
`out(T)` of the only table. `g` is the number of groups
(`cardinalities.groups`).

1. **After every join.** A plan is a plan of the sections above, followed by
   one aggregate: a **hash aggregate** or a **sorted aggregate**. The plan space
   has both for every join plan, the sorted one first.
2. **Costs.** Either aggregate costs `n` and returns `g` rows. A sorted aggregate
   whose rows are not in order of the keys first sorts them, for
   `n × ⌈log2 n⌉`. With `ORDER BY` on the keys, groups that are not in that
   order are sorted, for `g × ⌈log2 g⌉`.
3. **Order of the groups.** A hash aggregate returns its groups in no order. A
   sorted aggregate returns them in the order of its rows.
4. **Rows in order of the keys.** One key: the rows are in order of its column,
   by the rules of [Order](#order). Two keys: the rows are in order of each on its
   own, or they come from a scan of an index on the two key columns, in either
   order. An index scan on two columns returns its rows in order of both. A nested
   loop, an index nested loop, and a merge join that does not sort its outer input
   keep that order; a hash join does not. If the index has the keys in the other
   order, the sorted aggregate needs no sort, but its groups need one for
   `ORDER BY`.
5. **A key that divides a column**, such as `amount_cents / 10000`: rows are
   never in its order.
6. **Covering indexes.** An index that has every column the query uses, its keys
   and the columns its aggregates read included, is read as in
   [Indexes on two columns](#indexes-on-two-columns), also when every index has
   one column.
7. **No `LIMIT` and no subquery.** A level with a `GROUP BY` has neither.

### Worked example with GROUP BY

```sql
SELECT customer_id, count(*)
FROM orders
GROUP BY customer_id
ORDER BY customer_id
```

`orders` has 1,000,000 rows in no particular order, and an index
`orders_customer_id_idx` on `customer_id`, which has every column the query uses.
80,000 customers have ordered, and no page changed since the last `VACUUM`.

| Plan                              |      Scan |                  Sort under | Aggregate |          Sort of groups |          Total |
| --------------------------------- | --------: | --------------------------: | --------: | ----------------------: | -------------: |
| Index-only scan, sorted aggregate | 1,000,000 |                           0 | 1,000,000 |                       0 |  **2,000,000** |
| Seq scan, hash aggregate          | 1,000,000 |                           0 | 1,000,000 | 80,000 × 17 = 1,360,000 |  **3,360,000** |
| Index-only scan, hash aggregate   | 1,000,000 |                           0 | 1,000,000 | 80,000 × 17 = 1,360,000 |  **3,360,000** |
| Seq scan, sorted aggregate        | 1,000,000 | 1,000,000 × 20 = 20,000,000 | 1,000,000 |                       0 | **22,000,000** |

The first plan is the best: the index returns the orders in `customer_id` order,
so counting each run needs no sort, and the groups come out in order. With
`sum(amount)` instead of `count(*)`, the index would not have every column
needed, its scan would cost 4,000,000, and the hash aggregate would win at
3,360,000.
