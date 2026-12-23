# Level format

A level is one JSON file. It is the contract between the authoring pipeline,
which writes it, the engine, which scores plans with it, and the app, which
shows it. This page describes formats 1 to 6. Format 2 is format 1 plus a
`LIMIT` ([Queries with LIMIT](#queries-with-limit)), format 3 is format 1
plus indexes on two columns ([Indexes on two columns](#indexes-on-two-columns)),
format 4 is format 3 plus `EXISTS` and `NOT EXISTS`, with or without an index
on two columns ([EXISTS and NOT EXISTS](#exists-and-not-exists)), format 5 is
format 3 plus a `GROUP BY`, with or without an index on two columns
([GROUP BY](#group-by)), and format 6 is format 4 plus statistics objects, with
or without a subquery ([Extended statistics](#extended-statistics)). The JSON
Schema is
[`schema/level.schema.json`](../schema/level.schema.json) (draft 2020-12), and
[`tests/fixtures/example-level.json`](../tests/fixtures/example-level.json) is
a hand-written example, and
[`tests/fixtures/star-level.json`](../tests/fixtures/star-level.json) is one
with four tables. The cost model that uses these numbers is in
[cost-model.md](cost-model.md).

## Portability

The format uses only plain JSON, so any language can read it without a custom
decoder:

- strings, numbers, booleans, arrays, objects and `null`, nothing encoded
  inside strings;
- every row count and cost is an integer from 0 to 2^53 − 1, which every JSON
  parser reads exactly;
- ordered data is an array, never an object whose key order matters;
- names of tables, columns and indexes are lower-case SQL identifiers
  (`^[a-z_][a-z0-9_]*$`).

Every object rejects unknown fields. A change that old readers cannot ignore
raises `format`. A level with no `LIMIT`, no two-column index, no subquery, no
`GROUP BY` and no statistics object stays format 1, byte for byte, so only the
levels that use the new fields need a reader of a later format.

## What the player sees and what stays hidden

The app shows the story, the SQL, the tables (row counts, columns, statistics,
indexes and physical order), the join predicates, the `ORDER BY` and the
locks. It must not show `cardinalities`, `optimizer`, `costs` or
`explanation` until the player has run a plan: they give away the answer.

One exception: for each table with a filter, the plan builder shows
PostgreSQL's row estimate for that filter (`estimatedRows` of the table's scan
in `optimizer.explain`, unless the scan is on the inner side of a nested
loop). It is what the Optimizer believes, not the true count, and it is the
guess the player tries to beat. In a level with a `GROUP BY`, the question how to
group the rows also shows PostgreSQL's estimate of the number of groups
(`estimatedRows` of the topmost `Aggregate`). `src/ui/guesses.ts` is the only code
that reads these estimates before a run.

## Fields

| Field           | Type                       | Meaning                                                                                                                                                                     |
| --------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `format`        | `1` to `6`                 | Format version: `6` exactly when some table has a statistics object; if not, `5` with a `GROUP BY`, `4` with a subquery, `3` with a two-column index and `2` with a `LIMIT` |
| `id`            | string                     | Stable slug, such as `one-customer`; never changes after release                                                                                                            |
| `title`         | string                     | Shown as the level's name                                                                                                                                                   |
| `story`         | array of strings           | Paragraphs of plain text shown before the puzzle                                                                                                                            |
| `sql`           | string                     | The query, as shown to the player                                                                                                                                           |
| `tables`        | array of 1 to 4 tables     | The tables the query reads, in the order the app lists them                                                                                                                 |
| `joins`         | array of join predicates   | Equality predicates between tables; one or two per pair (rule 3)                                                                                                            |
| `orderBy`       | column reference or `null` | The query's `ORDER BY` column, ascending; `null` in format 5, where `groupBy` says whether there is an `ORDER BY`                                                           |
| `limit`         | integer, 1 or more         | Format 2 only: the query's `LIMIT`                                                                                                                                          |
| `groupBy`       | object                     | Format 5 only: the query's `GROUP BY` ([GROUP BY](#group-by))                                                                                                               |
| `locks`         | array of locks             | Choices the level makes for the player                                                                                                                                      |
| `cardinalities` | object                     | True row counts the cost model needs (hidden)                                                                                                                               |
| `optimizer`     | object                     | PostgreSQL's plan, version and settings (hidden)                                                                                                                            |
| `costs`         | object                     | The best cost, PostgreSQL's cost and one best plan (hidden)                                                                                                                 |
| `explanation`   | array of strings           | Paragraphs shown after the run: what PostgreSQL estimated, and why                                                                                                          |

A **column reference** is `{ "table": "orders", "column": "customer_id" }`.

### Tables

| Field         | Type                  | Meaning                                                                                                                               |
| ------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `name`        | name                  | Table name, unique in the level                                                                                                       |
| `rows`        | integer               | True number of rows                                                                                                                   |
| `filter`      | string or `null`      | The query's predicates on this table, as SQL, for display                                                                             |
| `storedOrder` | column name or `null` | The column the rows are physically stored in ascending order of                                                                       |
| `columns`     | array of columns      | Each with `name`, `type` (the PostgreSQL type name) and `stats`                                                                       |
| `indexes`     | array of indexes      | Each with a unique `name` and the one `column` it is on (B-tree, ascending); formats 3 to 6 add [two fields](#indexes-on-two-columns) |
| `statistics`  | array of objects      | Format 6 only: the table's [statistics objects](#extended-statistics), at least one; absent on a table without one                    |

`stats` is `null` when the player is not shown statistics for the column, or
holds what PostgreSQL's `pg_stats` says after `ANALYZE`:

| Field          | Type                          | From `pg_stats`                                      |
| -------------- | ----------------------------- | ---------------------------------------------------- |
| `nullFraction` | number, 0 to 1                | `null_frac`                                          |
| `distinct`     | number                        | `n_distinct`, as an estimated count (never negative) |
| `mostCommon`   | array of `{value, frequency}` | `most_common_vals` with `most_common_freqs`          |
| `histogram`    | array of values               | `histogram_bounds`                                   |
| `correlation`  | number, −1 to 1, or `null`    | `correlation`                                        |

Values are strings, numbers or booleans. Dates and times are ISO 8601 strings.
A negative `n_distinct` is minus a fraction of the rows, so `distinct` is that
fraction times the true row count, rounded.
[`authoring/stats.ts`](../authoring/stats.ts) reads `pg_stats`.

### Plans

A plan is left-deep: scan a first table, then join one more table per step.

```json
{
  "first": { "table": "authors", "access": "seq" },
  "steps": [{ "join": "indexNestedLoop", "table": "books", "index": "books_author_id_idx" }]
}
```

- A **scan** is `{ "table", "access": "seq" }` or
  `{ "table", "access": "index", "index" }`.
- A **step** is `{ "join": "hash" | "nestedLoop" | "merge", "scan" }`, which
  scans the next table and joins it to the result so far, or
  `{ "join": "indexNestedLoop", "table", "index" }`, which looks up the next
  table's rows through `index`, once per row of the result so far.
- In format 5, a plan also has `"aggregate": "sorted" | "hash"`, how it groups
  the rows of its last join.
- Sorts are not part of a plan: the cost model adds them where a merge join,
  the `ORDER BY` or a sorted aggregate needs them.

### Locks

| Lock                                         | Effect                                                                                          |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `{ "kind": "joinOrder", "tables": [...] }`   | The listed tables are joined in this order; other tables may come before, between or after them |
| `{ "kind": "joinMethod", "method": "hash" }` | Every join uses this method                                                                     |
| `{ "kind": "access", "scan": { ... } }`      | This table is read with this scan (unless it is the inner side of an index nested loop)         |
| `{ "kind": "aggregate", "method": "hash" }`  | Format 5 only: every plan groups its rows this way                                              |

The app shows locked choices greyed out. Locks restrict the player, never the
best plan: `costs.best` is computed over the whole plan space.

### Cardinalities

True row counts, measured on the generated data. The engine never estimates.

| Field     | Entry                          | Meaning                                                                                                                                              |
| --------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scans`   | `{ table, filtered, indexes }` | Rows left after the table's filter; for each index, `matched` is the rows the index condition matches, or all rows if no predicate is on that column |
| `joins`   | `{ tables, rows }`             | Rows in the join of these tables with all their predicates, whatever the plan                                                                        |
| `lookups` | `{ outer, index, fetched }`    | Rows an index nested loop fetches through `index` for the rows of the `outer` tables, before the inner table's filter                                |
| `stops`   | stop                           | Format 2 only: the counts of each stream a plan can stop in, up to its stop ([Queries with LIMIT](#queries-with-limit))                              |

Sets of tables are listed in any order and mean the same set.

[`authoring/counts.ts`](../authoring/counts.ts) measures each entry with one
`SELECT count(*)` on the generated data:

- `filtered`: the table with its filters;
- `matched`: the table with only its filters on the index's column;
- `rows`: the tables with their join predicates and filters;
- `fetched`: the `outer` tables with their join predicates and filters, joined
  to the inner table by the predicate the index is on, without the inner
  table's filters or the join's other predicate, if it has two.

### Queries with LIMIT

With `LIMIT k`, a plan can stop once it has returned `k` rows.
[ADR 0006](adr/0006-score-limit-where-plans-stop.md) decides how such a plan is
scored, and [cost-model.md](cost-model.md#queries-with-limit) has the rules.
They need counts up to the **stop**, the `k`-th row of the query's result in
the order a plan streams it.

A plan streams from its start: its first scan, or the last sort before a
merge join's outer input. All plans with the same join order and the same
start stop at the same row, so `stops` holds one entry for each pair of a join
order and a start that some plan stops in. A plan that sorts for `ORDER BY`
never stops early, and a query that returns fewer than `k` rows never stops,
so then `stops` is empty.

| Field   | Type                                                            | Meaning                                                                                                     |
| ------- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `order` | array of table names                                            | The join order: every table, in the order a plan joins them                                                 |
| `start` | `{ kind: "scan", scan, scanned }` or `{ kind: "sort", before }` | The first scan and the rows it reads before the stop, or the sort before the merge join that joins `before` |
| `rows`  | array of integers                                               | The rows the start, then each join after it, return before the stop; the last is `k`                        |
| `steps` | array of steps                                                  | One per join after the start: each table after the first, or from `before` on                               |

`scanned` counts table rows for a seq scan, and index matches for an index
scan. Each step has:

| Field     | Type                          | Meaning                                                                                                                    |
| --------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `table`   | table name                    | The table the step joins                                                                                                   |
| `fetched` | array of `{ index, fetched }` | For each index on the step's join column, the rows an index nested loop fetches before the stop, before the table's filter |
| `place`   | integer                       | The stop row's place among the table's filtered rows, in storage order, for a nested loop                                  |
| `merge`   | object or `null`              | A merge join's counts, or `null` when no plan reads this step with a merge join without sorting it first                   |

A step's `merge` counts the table up to the stop's join value, all rows with
that value included:

| Field     | Type                          | Meaning                                                                      |
| --------- | ----------------------------- | ---------------------------------------------------------------------------- |
| `rows`    | integer                       | The table's filtered rows                                                    |
| `scanned` | integer or `null`             | The table's rows, if it is stored in order of the join column; `null` if not |
| `indexes` | array of `{ index, matched }` | The matches of each index on the join column                                 |

`neededStops` in [`src/engine/stops.ts`](../src/engine/stops.ts) lists the
stops a level needs and what each count can be at most. ADR 0006 (rule 8) says
how each count is measured, and
[`authoring/counts.ts`](../authoring/counts.ts) measures them.

### Indexes on two columns

[ADR 0007](adr/0007-score-two-column-indexes.md) decides how an index on two
columns is scored, and
[cost-model.md](cost-model.md#indexes-on-two-columns) has the rules. Format 3
adds what they need, and has no `LIMIT`.
[`tests/fixtures/two-column-index-level.json`](../tests/fixtures/two-column-index-level.json)
is a hand-written example, and
[`authoring/fixtures/two-column-index-level.json`](../authoring/fixtures/two-column-index-level.json)
is one that the authoring pipeline wrote.

An index has two more fields. They follow from the query, so they give nothing
away, and the app can say how an index will be read before the player runs a
plan:

| Field    | Type                  | Meaning                                                                                         |
| -------- | --------------------- | ----------------------------------------------------------------------------------------------- |
| `second` | `{ column, filters }` | Only for an index on two columns: the second one, as `column` of the index is the first         |
| `covers` | boolean               | Whether the index has every column of its table that the query uses; on every index in format 3 |

`second.filters` says how the query filters the first column, then the second:
`"="` for one value, `"in"` for a list, `"range"`, or `null` for no filter. A
column with several filters has the first of these that applies. A filter on an
expression of the column does not count. The index is read with a **skip scan**
when the second column has a filter and the first has neither `"="` nor `"in"`.

```json
{
  "name": "orders_created_at_status_idx",
  "column": "created_at",
  "second": { "column": "status", "filters": [null, "="] },
  "covers": true
}
```

The counts in `cardinalities` use both columns:

| Field                 | Type                  | Meaning                                                                                                                                                                         |
| --------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `matched` (`scans`)   | integer               | The rows that pass the filters on both columns                                                                                                                                  |
| `skip` (`scans`)      | `{ entries, groups }` | Only for a skip scan: the rows that pass the first column's filters, or all rows if it has none, and the different values of the first column among them                        |
| `fetched` (`lookups`) | integer               | The rows that match the join predicate on each column of the index, or the filters on a column that has no join predicate                                                       |
| `visits` (both)       | integer               | Only for an index that covers the query: how many of the `matched` or `fetched` rows are on pages that changed since the last `VACUUM`, so that the scan has to visit the table |

A two-column index has a `lookups` entry when its first column has a join
predicate or the filter `"="`, and at least one of its columns has a join
predicate. A one-column index is looked up by its join predicate only, as in
the other formats.

### EXISTS and NOT EXISTS

[ADR 0008](adr/0008-score-exists-and-not-exists.md) decides how a subquery in
`EXISTS` or `NOT EXISTS` is scored, and
[cost-model.md](cost-model.md#exists-and-not-exists) has the rules. Format 4 adds
what they need, and has no `LIMIT`. It has everything format 3 adds too: every
index has `covers`, and an index may have two columns.
[`tests/fixtures/exists-level.json`](../tests/fixtures/exists-level.json) is a
hand-written example, and
[`authoring/fixtures/exists-level.json`](../authoring/fixtures/exists-level.json)
and
[`authoring/fixtures/not-exists-level.json`](../authoring/fixtures/not-exists-level.json)
are two that the authoring pipeline wrote.

The subquery's table is one of `tables`, with one more field, and its join
predicates are in `joins` like any other:

| Field      | Type                        | Meaning                                                     |
| ---------- | --------------------------- | ----------------------------------------------------------- |
| `subquery` | `"exists"` or `"notExists"` | Only for a table that a subquery reads: which kind it is in |

The counts in `cardinalities`, where a match is a row that passes the subquery's
filters and every join predicate:

| Field                 | Type                           | Meaning                                                                                                                                                                                           |
| --------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unique` (`scans`)    | integer                        | Only for a table in an `EXISTS`: the different values of its join columns among the filtered rows                                                                                                 |
| `rows` (`joins`)      | integer                        | The rows of the other tables that the subqueries leave                                                                                                                                            |
| `fetched` (`lookups`) | integer                        | Into a subquery's table: for each outer row, the index entries up to its first match, in index order and then storage order, or all of them if none matches                                       |
| `searches`            | `{ outer, table, compared }[]` | For each connected set of tables that a subquery's table can be joined to: for each of its rows, the table's filtered rows in storage order up to the first match, or all of them if none matches |

When `outer` is only the table of an `EXISTS`, `fetched` counts one lookup for
each unique value. There is no `lookups` entry when `outer` is only the table of a
`NOT EXISTS`, because no plan starts there.

### GROUP BY

[ADR 0009](adr/0009-score-group-by-by-the-sort-it-needs.md) decides how a query
with a `GROUP BY` is scored, and [cost-model.md](cost-model.md#group-by) has the
rules. Format 5 adds what they need, and has no `LIMIT` and no subquery. It has
everything format 3 adds too: every index has `covers`, and an index may have two
columns. An index covers the query only if it also has the keys and every column
the aggregates read.
[`tests/fixtures/group-by-level.json`](../tests/fixtures/group-by-level.json) is
a hand-written example. The authoring pipeline writes others from specs with a
`GROUP BY`, such as
[`authoring/fixtures/group-by-spec.yaml`](../authoring/fixtures/group-by-spec.yaml).

`groupBy` has three fields:

| Field        | Type                 | Meaning                                                                                                                                                   |
| ------------ | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `keys`       | array of 1 or 2 keys | The `GROUP BY` keys, in order: each a column reference, with `divideBy` for a key such as `amount_cents / 10000`                                          |
| `aggregates` | array of 1 or more   | What the query returns besides the keys: `{ "fn": "count" }` for `count(*)`, or `{ "fn", "column" }`, where `fn` is `count`, `sum`, `min`, `max` or `avg` |
| `ordered`    | boolean              | Whether the query has `ORDER BY` on the keys, in the same order                                                                                           |

```json
"groupBy": {
  "keys": [{ "table": "payments", "column": "amount_cents", "divideBy": 10000 }],
  "aggregates": [{ "fn": "count" }],
  "ordered": true
}
```

`divideBy` is a whole number, 2 or more. The query writes the key as the column
divided by it. PostgreSQL rounds the result towards zero, so with a `divideBy` of
1000, both -900 and 900 give 0.

The counts have one more field:

| Field    | Type    | Meaning                                                                                                 |
| -------- | ------- | ------------------------------------------------------------------------------------------------------- |
| `groups` | integer | The different values of the keys among the rows of the join of every table, or of the only table's scan |

### Extended statistics

[ADR 0010](adr/0010-show-extended-statistics.md) decides what a level shows of
extended statistics, made with `CREATE STATISTICS`. They change PostgreSQL's
estimates, never a cost, so the cost model has no rule for them. Format 6 adds
them. It is format 4 with statistics objects: every index has `covers`, an index
may have two columns, a subquery may read a table, and there is no `LIMIT`.
`searches` is there exactly when a subquery reads a table.
[`tests/fixtures/statistics-level.json`](../tests/fixtures/statistics-level.json)
is a hand-written example, and
[`authoring/fixtures/statistics-level.json`](../authoring/fixtures/statistics-level.json)
an authored one.

A table with statistics objects has `statistics`, a list of them. Each object
is shown to the player, as a column's `stats` are, and holds what PostgreSQL's
`pg_stats_ext` says after `ANALYZE`:

| Field          | Type                                                       | Meaning                                                                                                                                                                          |
| -------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`         | name                                                       | The statistics object's name, unique among the level's statistics objects                                                                                                        |
| `columns`      | array of 2 or 3 column names                               | Its columns, each a column of the table, once                                                                                                                                    |
| `kinds`        | array of `"dependencies"` and `"mcv"`, one or both         | What it collects (`kinds`)                                                                                                                                                       |
| `target`       | integer, 1 to 10,000, or `null`                            | Its own statistics target, or `null` for the default, which is 10,000 in every level                                                                                             |
| `dependencies` | array of `{ from, to, degree }`, or `null`                 | With the kind `dependencies`: how far the one or two `from` columns decide `to`, from 0 to 1 (`dependencies`)                                                                    |
| `mostCommon`   | array of `{ values, frequency, baseFrequency }`, or `null` | With the kind `mcv`: the most common combinations, with one value for each column, in the order of `columns` (`most_common_vals`, `most_common_freqs`, `most_common_base_freqs`) |

`frequency` is the combination's share of the rows, and `baseFrequency` the
product of each column's own share of its value, which is what PostgreSQL would
expect without the object. Values are as in `stats`, and can also be `null` for
SQL's `NULL`.

```json
{
  "name": "orders_place",
  "columns": ["city", "country"],
  "kinds": ["dependencies", "mcv"],
  "target": 4,
  "dependencies": [{ "from": ["city"], "to": "country", "degree": 1 }],
  "mostCommon": [
    { "values": ["Stockholm", "SE"], "frequency": 0.25, "baseFrequency": 0.0875 },
    { "values": ["Copenhagen", "DK"], "frequency": 0.2, "baseFrequency": 0.07 }
  ]
}
```

### Optimizer

| Field      | Type         | Meaning                                                                                                                               |
| ---------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `postgres` | string       | PostgreSQL version, `major.minor`, such as `18.1`                                                                                     |
| `settings` | object       | The settings the level was authored with, as `SHOW` prints them                                                                       |
| `plan`     | plan         | PostgreSQL's plan, mapped into the plan space                                                                                         |
| `explain`  | EXPLAIN node | A summary of PostgreSQL's plan: `nodeType`, `relation`, `index`, `estimatedRows`, `estimatedCost` and `children`, for the explanation |

`estimatedRows` and `estimatedCost` are PostgreSQL's estimates and its own cost
units, kept so the explanation can show what PostgreSQL believed. Scores never
use them. The example file's `optimizer` section is hand-written; in real
levels the authoring pipeline writes it.

[`authoring/explain.ts`](../authoring/explain.ts) maps `EXPLAIN (FORMAT JSON)`
into the plan space; `explain` keeps every node.

| EXPLAIN node                                              | In `plan`                                                                                                                                              |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Seq Scan                                                  | `seq` scan                                                                                                                                             |
| Index Scan, Index Only Scan, Bitmap Heap Scan (one index) | `index` scan                                                                                                                                           |
| Hash Join, Merge Join                                     | `hash`, `merge`; the input that is a join comes first, as both are symmetric in cost; with a `LIMIT`, the outer input comes first and must be the join |
| Nested Loop                                               | `indexNestedLoop` if its inner index scan's condition names an outer table, else `nestedLoop`                                                          |
| Hash, Materialize, Memoize                                | Folded into their join                                                                                                                                 |
| Sort, Incremental Sort                                    | Dropped: the cost model adds sorts where they are needed                                                                                               |
| Aggregate, `Hashed` or `Sorted`, with a `GROUP BY`        | `aggregate`: `hash` or `sorted`, at the top of the plan or under one Sort; anywhere else, authoring fails                                              |
| Limit                                                     | Dropped at the top of the plan of a query with a `LIMIT`; anywhere else, authoring fails                                                               |
| BitmapAnd, BitmapOr, Gather, Gather Merge, any other node | Authoring fails, naming the node                                                                                                                       |

A skip scan is an Index Scan or an Index Only Scan in `EXPLAIN`, so it maps like
any other. In every format, authoring fails if PostgreSQL reads an index
differently from how the level scores it: an Index Only Scan of an index without
`covers: true`, or anything else on one with it
([ADR 0007](adr/0007-score-two-column-indexes.md), rule 10).

A plan that joins two joins, or a nested loop whose inner input is a join, is
not left-deep, and authoring fails.

With a `LIMIT`, which input of a join streams decides its cost
([ADR 0006](adr/0006-score-limit-where-plans-stop.md), rule 9). So a hash or
merge join whose inner input is a join fails, instead of swapping its inputs.
A Bitmap Heap Scan returns its rows in storage order, not in its index's
order, so authoring also fails if one is a scan that the limit stops.

With a `GROUP BY`, authoring also fails if the aggregate has another strategy or
other keys than the query, or an Incremental Sort under it
([ADR 0009](adr/0009-score-group-by-by-the-sort-it-needs.md), rule 11).

Every level is authored with the settings in
[`authoring/settings.ts`](../authoring/settings.ts), which `settings` records:
`autovacuum` off, so only the pipeline's `ANALYZE` sets the statistics;
`default_statistics_target` at its largest, 10000, so `ANALYZE` reads up to
3,000,000 rows of each table; no parallel workers and no JIT, which the plan
space does not have; and PostgreSQL's default cost, cache and memory settings.

### Costs

`best` and `optimizer` are integer costs under the cost model. `bestPlan` is
one plan with cost `best`; when several plans tie, any of them may be stored.

## Rules the schema cannot express

Level validation checks these. `npm run levels` runs it on every `.json` file
in `levels/` (or on the files given, as in
`npm run levels -- path/to/level.json`), after the schema; the rules are in
[`src/engine/validate.ts`](../src/engine/validate.ts).

1. Table names are unique, column names are unique in their table, and index
   names are unique across the level. An index's two columns are different.
2. Every table, column and index reference resolves, and every index's column
   exists.
3. The join predicates form a tree that connects every table, where each
   joined pair of tables has one predicate, or two on different columns, such
   as `orders.country = shops.country` and `orders.city = shops.city`. One
   table has no joined pair, two have one, three have two and four have three.
   So each step joins one table, and there are no cross products. A level
   with a `LIMIT` joins each pair on one column: a stop's counts follow one
   join column.
   [`tests/fixtures/two-column-level.json`](../tests/fixtures/two-column-level.json)
   is a hand-written example of a join on two columns.
4. `cardinalities` is complete: a `scans` entry for every table, with every
   index; a `joins` entry for every connected set of two or more tables; a
   `lookups` entry for every connected set of tables and every index that can
   look up a table that the set can be joined to, which for a one-column index
   means that it is on a joining column. With a `LIMIT`,
   `stops` has exactly the stops that `neededStops` lists, each with a step
   for every join after its start, a row count for its start and each step, a
   `fetched` entry for every index on each step's join column, and `merge`
   counts exactly where a plan reads them. `merge.scanned` is a number exactly
   when the table is stored in order of the join column.
5. Every plan in the file is valid: each table once, each step joined by a
   predicate to an earlier table, and an index nested loop's index able to look
   up the new table's column of one of those predicates.
6. `costs.best` and `costs.optimizer` equal the engine's recomputation, and
   `bestPlan` costs `best`.
7. `best ≤ optimizer`, and PostgreSQL's plan is allowed by the locks, so the
   player can always match it.
8. `optimizer.explain` names the same tables (`relation`) and indexes as
   `optimizer.plan`.
9. Every count in `stops` is at most the same count without the limit (the
   table's rows, its index matches, its filtered rows, the rows of a join, or
   a lookup's `fetched`). Every count is at least 1, since the stop's own row
   is among the rows it counts. The last row count is the limit.
10. In formats 3 to 6, `covers` is false if a join predicate, the `ORDER BY`, a
    `GROUP BY` key or a column an aggregate reads uses another column of the
    table, and `second.filters` are `null` on a table
    without a filter. `visits` is there exactly when the index covers the query,
    and `skip` exactly when the scan skips. `visits` is at most the rows read,
    `matched` and `groups` are at most `entries`, and `entries` at most the
    table's rows. `groups` is 0 only when `entries` is.
11. A subquery's table is joined to exactly one table, which no subquery reads.
    The `ORDER BY` names none of its columns, and the query has no `LIMIT`.
    `searches` has exactly one entry for each subquery's table and each connected
    set of tables it can be joined to. `unique` is there exactly for a table in an
    `EXISTS`, is at most `filtered`, and is 0 only when `filtered` is. A subquery
    never adds rows to a join. With `L` outer rows, `m` of them with a match, and
    `R` filtered rows, `compared` is from `m + (L − m) × R` to `L × R`, and
    `fetched` is at least `m`.
12. A statistics object's columns are columns of its table, each once, and its
    name is unique among the level's statistics objects. `kinds` has
    `dependencies` exactly when `dependencies` is a list, and `mcv` exactly when
    `mostCommon` is one. A dependency is between columns of the object, and its
    `to` is not among its `from`. Each combination has one value for each
    column, and their `frequency` values add up to at most 1. There are at most
    as many combinations as `target`, or 10,000 when it is `null`.
13. With a `GROUP BY`, its keys and the columns its aggregates read are columns
    of the level (rule 2). The two keys are different columns, and no join
    predicate makes them equal. `divideBy` is only on a `smallint`, `integer` or
    `bigint` column, and `sum` and `avg` read a number column. `groups` is there,
    at most the rows of the join of every table (or of the only table's scan), and
    0 only when they are. `optimizer.plan` and `costs.bestPlan` have `aggregate`,
    and a level without a `GROUP BY` has no plan with `aggregate` and no aggregate
    lock. A table stored in order of a key, or of a column that a join predicate
    makes equal to one, has an index whose first column is that column
    ([ADR 0009](adr/0009-score-group-by-by-the-sort-it-needs.md), rule 7). The
    schema keeps a `LIMIT`, a subquery and `orderBy` out of format 5.

Rule 6 needs rules 1 to 5, so validation recomputes the costs only when they
pass.
