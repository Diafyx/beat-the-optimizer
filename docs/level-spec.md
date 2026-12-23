# Level spec format

A level spec describes a level's dataset: its tables, how each column's values
are generated, the order rows are inserted in, the indexes, and the changes
made after `ANALYZE`. Its `level` section describes the puzzle around the
dataset: the text the player reads and the parts of the query. The authoring
pipeline generates the data from the spec,
loads it into PostgreSQL and writes the [level file](level-format.md).

Specs are YAML files in `levels/specs/` (all rights reserved, like the rest of
`levels/`). The JSON Schema is
[`schema/level-spec.schema.json`](../schema/level-spec.schema.json), and
[`authoring/fixtures/example-spec.yaml`](../authoring/fixtures/example-spec.yaml)
uses every kind of values. A first line of
`# yaml-language-server: $schema=../../schema/level-spec.schema.json` lets
editors check a spec as you type.

## Determinism

All data is synthetic and generated from `seed`. The same spec always produces
byte-identical data. Each column, and each table's insert order, draws from its
own random stream named after it (`orders.status`, `orders#order`), so editing
one column does not change the values of the others.

The generator in `authoring/random.ts` is sfc32, seeded through splitmix32 with
`seed` XOR the FNV-1a hash of the stream name. It uses only 32-bit integer
arithmetic, so every Node version gives the same numbers. Changing it changes
every level's data.

## Fields

| Field          | Type                   | Meaning                                                     |
| -------------- | ---------------------- | ----------------------------------------------------------- |
| `seed`         | integer, 0 to 2^32 − 1 | Seeds every random stream                                   |
| `tables`       | 1 to 4 tables          | Generated in this order                                     |
| `afterAnalyze` | array of SQL strings   | Statements run after `ANALYZE`, such as a stale-stats batch |
| `level`        | object                 | The puzzle: see [Level](#level)                             |

### Tables

| Field        | Type             | Meaning                                                                                                 |
| ------------ | ---------------- | ------------------------------------------------------------------------------------------------------- |
| `name`       | name             | Table name                                                                                              |
| `rows`       | integer          | Number of rows, 1 to 3,000,000                                                                          |
| `order`      | name             | `shuffled`, or a column: rows are inserted in ascending order of it (ties keep their order)             |
| `columns`    | array of columns | Each with `name`, `type` (`integer`, `bigint`, `text` or `date`) and `values`                           |
| `indexes`    | array of indexes | Each with `name`, `column`, for an index on two columns `second`, and for a unique index `unique: true` |
| `statistics` | array, optional  | The table's statistics objects: see [Statistics objects](#statistics-objects)                           |

An index with `second` is on `(column, second)`, in that order, and makes the
level file format 3 ([ADR 0007](adr/0007-score-two-column-indexes.md)):

```yaml
- { name: orders_day_status_idx, column: day, second: status }
```

The pipeline works out from the query how each index of such a level will be
read, and whether it covers the query, so the spec doesn't say.

Text columns used as `order` sort by character code, as in the `C` collation.
At the authoring statistics target, `ANALYZE` reads up to 3,000,000 rows, so
the row limit keeps every table's statistics exact.

### Statistics objects

`statistics` lists the statistics objects that `CREATE STATISTICS` makes on the
table, at least one. The level file is then format 6
([ADR 0010](adr/0010-show-extended-statistics.md)):

```yaml
statistics:
  - name: orders_place
    columns: [city, country]
    kinds: [dependencies, mcv]
    target: 4
```

| Field     | Type                           | Meaning                                                                                                |
| --------- | ------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `name`    | name                           | The object's name, unique in the spec                                                                  |
| `columns` | 2 or 3 column names            | Different columns of the table                                                                         |
| `kinds`   | `dependencies`, `mcv` or both  | What `ANALYZE` collects: how far columns decide each other, and the most common combinations of values |
| `target`  | integer, 1 to 10,000, optional | The object's own statistics target, which caps its list of combinations                                |

`kinds` is required. Without it, PostgreSQL would also build `ndistinct`, which
levels don't have. Statistics on expressions aren't supported either.

An `afterAnalyze` statement that changes rows leaves these statistics as they
were, so they go stale like the statistics of the columns.

### Values

Every column's `values` has a `kind`:

| Kind        | Fields                          | Values                                                                                                               |
| ----------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `sequence`  | `start` (default 1)             | `start`, `start + 1`, … in generation order                                                                          |
| `uniform`   | `min`, `max`                    | A uniformly random integer from `min` to `max`, both included                                                        |
| `weighted`  | `weights`: `{ value, weight }`  | Exactly each value's share of the rows (largest remainder, the earlier value on a tie), in random order              |
| `dateRange` | `from`, `to` (`YYYY-MM-DD`)     | A uniformly random date from `from` to `to`, both included                                                           |
| `reference` | `table`, `column`               | A uniformly random value of that column of an earlier table, as a foreign key                                        |
| `derived`   | `column`, `map`: `{ from, to }` | The value an earlier column of the same row maps to, so the two are fully correlated; every value needs a mapping    |
| `follows`   | `through`, `column`, `map`      | The value the referenced row's `column` maps to, through the reference column `through`; every value needs a mapping |
| `label`     | `prefix`                        | `prefix` followed by the row's number in generation order, such as `customer 7`                                      |

A `follows` column ties two tables together. In the example, every order's
currency follows its customer's country:

```yaml
- name: currency
  type: text
  values:
    kind: follows
    through: customer_id
    column: country
    map:
      - { from: IS, to: ISK }
      - { from: PT, to: EUR }
```

`through` is an earlier `reference` column of the same table, here
`orders.customer_id`, which references `customers.customer_id`, and `column`
is a column of `customers`. Every order with a Reykjavik customer pays in
`ISK`, but PostgreSQL multiplies the selectivities of filters on different
tables as if they were independent, and extended statistics cover only one
table. The referenced column must not repeat a value, so each reference
points to one row.

Weights need not add up to 100. A `weighted` column of 1,000 rows with weights
70, 29.9 and 0.1 has exactly 700, 299 and 1 rows of each value.

### Level

| Field         | Type                     | Meaning                                                                                                     |
| ------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `id`          | string                   | The level's stable slug, such as `one-customer`                                                             |
| `title`       | string                   | Shown as the level's name                                                                                   |
| `story`       | array of strings         | Paragraphs shown before the puzzle                                                                          |
| `select`      | array of column refs     | The columns the query returns; left out with a `groupBy`                                                    |
| `filters`     | array of filters         | Predicates on one column each; a row must pass all of them                                                  |
| `joins`       | array of join predicates | Equality predicates `{ left, right }` between tables, one or two per pair, as in level files                |
| `subqueries`  | array, optional          | The tables that an `EXISTS` or a `NOT EXISTS` reads: see [Subqueries](#subqueries)                          |
| `groupBy`     | object, optional         | The query's `GROUP BY`: see [GROUP BY](#group-by)                                                           |
| `orderBy`     | column ref or `null`     | The query's `ORDER BY` column, ascending; `null` with a `groupBy`                                           |
| `limit`       | integer, optional        | The query's `LIMIT`; the level file is then format 2 ([ADR 0006](adr/0006-score-limit-where-plans-stop.md)) |
| `locks`       | array of locks           | As in [level files](level-format.md#locks)                                                                  |
| `stats`       | array of column refs     | The columns whose statistics the player is shown; the others have `stats: null`                             |
| `explanation` | array of strings         | Paragraphs shown after the run, written once PostgreSQL's plan and estimates are known                      |

A column ref is `{ table, column }`. A filter is
`{ table, column, op, value }` with `op` one of `=`, `<`, `<=`, `>` and `>=`,
or `{ table, column, op: in, values }`. Values are numbers for `integer` and
`bigint` columns, and strings for `text` and `date` columns.

A filter can also apply an `expression` to its column:

| Expression                 | Column              | SQL                          |
| -------------------------- | ------------------- | ---------------------------- |
| `{ kind: lower }`          | `text`              | `lower(customers.city)`      |
| `{ kind: times, by: <n> }` | `integer`, `bigint` | `orders.amount * <n>`, n ≥ 2 |

PostgreSQL keeps statistics for columns, not for expressions of them, unless
an expression index or `CREATE STATISTICS` covers the expression. So it
guesses: 0.5% of the rows for `=` (`DEFAULT_EQ_SEL` in
`src/include/utils/selfuncs.h`), about that much for each value of `IN`, a
third for a range (`DEFAULT_INEQ_SEL`), and 0.5% for a lower and an upper
bound on the same expression together (`DEFAULT_RANGE_INEQ_SEL`). The level
shows the expression in its SQL and in the table's `filter`, and the true
counts use it too. It is not an index condition, so an index on the column
matches every row of the table, as it does for a column the query does not
filter.

The level's SQL is built from these parts in
[`authoring/query.ts`](../authoring/query.ts), so the query PostgreSQL plans is
the query the level shows:

```sql
SELECT customers.name, orders.amount
FROM customers
JOIN orders ON orders.customer_id = customers.customer_id
WHERE customers.city = 'reykjavik'
  AND orders.created_at >= '2024-07-01'
ORDER BY orders.created_at
```

`FROM` names the first table, and each `JOIN` adds a table that a join
predicate links to the ones before it, `ON` every predicate between the two,
joined by `AND`. Names are not quoted, so they read as
written: a name that is a reserved word in SQL, such as `order`, fails when
PostgreSQL plans the query.

### Subqueries

`subqueries` names the tables that the query reads only to ask whether a match
exists. Each entry is `{ table, kind }`, with `kind` either `exists` or
`notExists`. The level file is then format 4
([ADR 0008](adr/0008-score-exists-and-not-exists.md)):

```yaml
filters:
  - { table: customers, column: city, op: '=', value: lisbon }
  - { table: orders, column: status, op: '=', value: refunded }
joins:
  - left: { table: customers, column: customer_id }
    right: { table: orders, column: customer_id }
subqueries:
  - { table: orders, kind: exists }
```

The table's filters and its join are written like any other, and the pipeline
puts them inside the subquery:

```sql
SELECT customers.name
FROM customers
WHERE customers.city = 'lisbon'
  AND EXISTS (
    SELECT 1 FROM orders
    WHERE orders.customer_id = customers.customer_id
      AND orders.status = 'refunded'
  )
```

### GROUP BY

`groupBy` gives the query a `GROUP BY`. The level file is then format 5
([ADR 0009](adr/0009-score-group-by-by-the-sort-it-needs.md)), and the fields are
those of the [level file](level-format.md#group-by): one or two `keys`, one or
more `aggregates`, and `ordered`, whether the query has an `ORDER BY` on the keys.

```yaml
groupBy:
  keys:
    - { table: stores, column: region }
    - { table: sales, column: amount_cents, divideBy: 1000 }
  aggregates:
    - { fn: count }
    - { fn: sum, column: { table: sales, column: amount_cents } }
  ordered: true
orderBy: null
```

The query returns the keys, then the aggregates, so the level has no `select`:

```sql
SELECT stores.region, sales.amount_cents / 1000, count(*), sum(sales.amount_cents)
FROM stores
JOIN sales ON sales.store_id = stores.store_id
GROUP BY stores.region, sales.amount_cents / 1000
ORDER BY stores.region, sales.amount_cents / 1000
```

A key with `divideBy` puts values in bands. PostgreSQL rounds the division towards
zero, so the band 0 has the values from -999 to 999 here, twice as many as the
others.

## Checks

Loading a spec checks the schema, then:

- table and index names are unique, and column names are unique in their table;
- `order` and every index name a column of the table, and an index on two
  columns names two different ones;
- `uniform` has `min ≤ max`, and `dateRange` has two real dates in order;
- a `reference` names a column of an earlier table, and `derived` an earlier
  column of the same table;
- a `follows` names an earlier `reference` column of the same table in
  `through`, and a column of the table it references in `column`;
- every column ref in `level` names a column, every lock names a table and,
  for an index scan, an index on it, and each filter value suits its column's
  type (a date is a real date), and its `expression` too: `lower` needs a
  `text` column, and `times` an `integer` or `bigint` one;
- `level.joins` connect every table as a tree of joined pairs, so 1 table has
  none, 2 have 1, 3 have 2 and 4 have 3. Each pair is joined on one column,
  or on two different ones, but only one with a `limit`;
- a statistics object names two or three different columns of its table, has at
  least one of the two kinds and no kind twice, and has a `target` from 1 to
  10,000 if any. Its name is unique among the statistics objects of the spec;
- a level with a `limit` has no index on two columns, no subquery and no
  statistics object;
- a level with a `groupBy` has `orderBy: null`, no `select`, no `limit`, no
  subquery and no statistics object ([ADR 0010](adr/0010-show-extended-statistics.md),
  rule 7). An `aggregate` lock needs a `groupBy`;
- every key and every column an aggregate reads is a column. `divideBy` needs an
  `integer` or `bigint` column, and so do `sum` and `avg`;
- two keys are different columns, and no join makes them equal. If both are
  columns of one table, with no `divideBy`, neither has a unique index of its own:
  PostgreSQL 18 would drop the other key, which the first one decides
  (`remove_useless_groupby_columns`);
- no filter gives a key a single value, with `=` or an `IN` of one value, on its
  column or on one that a join makes equal to it. PostgreSQL drops such a key from
  the order it needs, and the model would not;
- each of `subqueries` names a different table, joined to exactly one other
  table, which no subquery reads. `select` and `orderBy` don't name it.

## Output

`npm run generate-data -- <spec.yaml> <out-dir>` generates the data and writes
two files for `psql`:

- `load.sql` creates each table, with every column `NOT NULL`, copies its rows
  in insert order with `COPY … FROM stdin`, builds its indexes, then creates its
  statistics objects, with `ALTER STATISTICS … SET STATISTICS` for a `target`.
  Only the indexes in the spec are created: a `reference` is not declared as a
  foreign key, so PostgreSQL does not use it in join estimates.
- `after-analyze.sql` holds the `afterAnalyze` statements, each ending in a
  semicolon.

Generating the data also fails if a `derived` or `follows` column meets a
value with no mapping, or if the column a `follows` reference points to
repeats a value.

The authoring pipeline runs `load.sql`, then `ANALYZE`, then
`after-analyze.sql`. If some index has two columns, the query has a subquery or a
`GROUP BY`, or a table has a statistics object, it runs `VACUUM ANALYZE` instead,
so that an index-only scan visits only pages that `afterAnalyze` changed. A unique index on
repeated values, or repeated pairs of them, fails before anything is written.

## Authoring

`npm run author-level` writes `levels/<name>.json` for each
`levels/specs/<name>.yaml`, and the eight example levels in `authoring/fixtures/`
from their specs, so that changes to the pipeline run against PostgreSQL even
without levels. `limit-spec.yaml` has a `LIMIT`; a unit test measures its
stops on the generated rows too, and compares them with the ones PostgreSQL
measured in `limit-level.json`. `two-column-index-spec.yaml` has indexes on two
columns, `exists-spec.yaml` an `EXISTS` and `not-exists-spec.yaml` a
`NOT EXISTS`, and unit tests compare their counts in the same way.
`statistics-spec.yaml` has statistics objects, and a unit test works them out
again from the generated rows. `group-by-spec.yaml` has a `GROUP BY`, whose groups
a unit test counts again.
`star-spec.yaml` has four tables. It fails if a level file in `levels/` has no spec. It needs
PostgreSQL, so it runs only in CI, through `psql` with the `PG*` environment
variables of a superuser. It:

1. applies the [authoring settings](level-format.md#optimizer) with
   `ALTER SYSTEM`, and waits until new connections have them;
2. for each spec, drops and recreates the schema `authoring`, and loads
   `load.sql` there;
3. runs `ANALYZE` on the tables, then `after-analyze.sql`. In a level with an
   index on two columns, a subquery, a `GROUP BY` or a statistics object, it runs
   `CHECKPOINT` and `VACUUM ANALYZE` instead of `ANALYZE`. `VACUUM` doesn't mark a page as
   visible while a checkpoint writes it, so authoring fails if a page with rows is left unmarked;
4. reads the PostgreSQL version, the settings, the statistics of the
   `level.stats` columns, `EXPLAIN (FORMAT JSON)` of the level's query, and the
   true counts. With a `LIMIT`, it then measures each stop that
   [`neededStops`](../src/engine/stops.ts) lists
   ([ADR 0006](adr/0006-score-limit-where-plans-stop.md), rule 8). One query
   finds the stop's row, ordered by the stream order with
   `OFFSET k − 1 LIMIT 1`, and returns each table's `ctid` and the values the
   counts compare with. Each count is then a `SELECT count(*)` with a row
   comparison, such as `(orders.created_at, orders.ctid) <= ('2026-03-01', '(4,7)'::tid)`.
   In a level with an index on two columns, it also counts what
   [ADR 0007](adr/0007-score-two-column-indexes.md), rule 9 lists. `visits` comes
   from `pg_visibility`, an extension that PostgreSQL comes with.
   With a subquery, it counts what
   [ADR 0008](adr/0008-score-exists-and-not-exists.md), rule 8 lists. Window
   functions find each outer row's first match: in storage order for `compared`,
   and in index order for `fetched`.
   With a `GROUP BY`, it counts the groups, the different values of the keys in the
   rows of the join.
   With statistics objects, it reads what `ANALYZE` built for each one from
   `pg_statistic_ext_data`: see
   [What PostgreSQL stores for a statistics object](#what-postgresql-stores-for-a-statistics-object);
5. builds the level in [`authoring/level.ts`](../authoring/level.ts), with
   costs from the engine, fails if it breaks any rule of the
   [level format](level-format.md), and writes it formatted by Prettier. If the
   best plan uses a hash aggregate, it first checks that the hash table fits in
   memory: see
   [When PostgreSQL groups in another way](#when-postgresql-groups-in-another-way).

The [Authoring workflow](../.github/workflows/authoring.yml) runs it twice
against PostgreSQL 18, pinned by digest, and fails if the two runs differ. Its
`levels` artifact holds the files. On a pull request that touches `authoring/`
or `levels/`, the `authoring-check` job runs it and also fails if the files
differ from the committed ones. To add or change a level, push the spec, then
download that run's files into the repository and commit them:

```bash
gh run download <run-id> --name levels
```

To get the files without a pull request, start the workflow by hand:
`gh workflow run authoring.yml --ref <branch>`.

A new level goes at the end of `LEVEL_IDS` in `src/levels.ts`, and into
`ADDED_LEVELS` with the puzzle that first plays it. That puzzle is on a day
after the pull request is deployed, so no puzzle a player may already have
seen changes. Puzzles #1 to #50 played the first 50 levels; the other days
after them rerun the levels in `RERUN_ORDER`.

A table inserted in order of a column is stored in that order, its
`storedOrder`. An `afterAnalyze` statement that updates rows moves them, so a
level should not rely on both.

### What PostgreSQL stores for a statistics object

- PostgreSQL keeps an object's columns in the order of the table, whatever order
  the spec has. The level file has them in the order of the spec, and the
  `values` of each combination in the same order.
- Dependencies come with column numbers and a degree with six decimals, such as
  `{"2 => 3": 1.000000}`. The pipeline puts the column names in. PostgreSQL
  leaves out a dependency whose degree is 0, so with the kind `dependencies` the
  list can be empty.
- `pg_mcv_list_items()` gives every value as text. The pipeline writes a value of
  an `integer` or `bigint` column as a number, as in a column's `stats`.
- Combinations are in PostgreSQL's order, the most common first. For equal
  counts, PostgreSQL's sort decides which comes first, and which ones a `target`
  leaves out. It gives the same order on every run, but the order means nothing,
  so a level shouldn't rest on it.

### When PostgreSQL reads an index in another way

In a level with an index on two columns, a subquery, a `GROUP BY` or a statistics
object, the model scores an index that covers the query as index-only, and every other index
as one that visits the table for each match. Authoring fails with
`PostgreSQL reads … through …, but the level scores it as …` if PostgreSQL's plan does something else:

- A Bitmap Heap Scan on an index that covers the query always visits the table.
  This should be rare: the pipeline has just run `VACUUM`, so the planner expects
  an index-only scan to skip the table. Make the query need a column the index
  doesn't have, or drop the index.
- An Index Only Scan in a level with one-column indexes only, no subquery, no
  `GROUP BY` and no statistics object has no rule to score it. Add a column to `select` that the
  index doesn't have.

Authoring also fails if an index nested loop's lookup would have to search in
many places of the index (rule 7): its first column needs a join predicate or an
`=` filter.

### When PostgreSQL plans a subquery in another way

A plan either starts from the table of an `EXISTS`, with its rows made unique, or
joins a subquery's table with a semi-join or an anti-join. Authoring fails if
PostgreSQL does something else ([ADR 0008](adr/0008-score-exists-and-not-exists.md),
rule 9):

- `PostgreSQL makes the rows of … unique and joins them to other tables …`: it made
  them unique in the middle of the plan. Change which tables are selective, so
  that it starts from the subquery or uses a semi-join.
- `PostgreSQL joins …, which a subquery reads, with an ordinary …`: a unique index
  on the join columns shows that no outer row has two matches, so the query is an
  ordinary join. Drop the index, or make it one that isn't unique.
- `PostgreSQL looks for the first match in … with a Bitmap Heap Scan`: the model
  has no rule for it, because such a scan doesn't stop at the first match. Fewer
  matches for each outer row make an index scan more likely.
- `PostgreSQL runs a subquery as a filter, a SubPlan`: it didn't turn the subquery
  into a join. The queries that the pipeline writes should always become one.

### When PostgreSQL groups in another way

PostgreSQL's plan for a `GROUP BY` ends with a HashAggregate or a GroupAggregate,
with or without a Sort over it. Authoring fails if PostgreSQL does something else
([ADR 0009](adr/0009-score-group-by-by-the-sort-it-needs.md), rule 11):

- `PostgreSQL sorts the rows of the GROUP BY with an Incremental Sort …`: the rows
  come in order of one key, and PostgreSQL sorts each run of it by the other. Drop
  the index that gives this order, or make one on both keys.
- `PostgreSQL groups by …, but the keys of the GROUP BY are …`: PostgreSQL dropped a
  key that the others decide. The checks of the spec refuse the cases we know:
  a unique index on a key next to another key of its table, and a key with a single
  value. Change the keys, or drop the unique index.
- `PostgreSQL groups rows with Aggregate below the top of the plan …`,
  `… PostgreSQL's plan has … where its aggregate should be …`,
  `… with the strategy …` and `… with a Group node …`: PostgreSQL 18 should never
  plan the pipeline's queries like this. It groups after every join, uses `Plain`
  only without a `GROUP BY`, `Mixed` only for grouping sets, and a Group node only
  without an aggregate. If one of these appears, the pipeline has to change, not
  the spec.
- `The best plan uses a hash aggregate, but its hash table is larger than memory …`:
  PostgreSQL would write rows to disk, which the model never charges for (rule 6).
  Make fewer groups, or return fewer aggregates, until the hash table fits in
  `work_mem` × `hash_mem_multiplier`, 8 MB by default. Or make the best plan one
  with a sorted aggregate, with an index in order of the keys.

For the last check, the pipeline runs the level's query again with
`EXPLAIN (ANALYZE, FORMAT JSON)`, and reads `HashAgg Batches`, which is 1 when the
hash table fits. It turns `enable_sort` and `enable_indexscan` off so that
PostgreSQL hashes, and leaves out the `ORDER BY`, which doesn't change the hash
table. These settings end with the check, and the level file doesn't record them.

### When PostgreSQL chooses a bushy plan

The game's plans are left-deep: each join adds one table to the tables joined
so far ([cost model](cost-model.md#plan-space)). With four tables, PostgreSQL
also considers bushy plans, which join two joins. In a chain such as
`customers – orders – order_lines – products`, it can join
`customers ⋈ orders` and `order_lines ⋈ products` on their own, then join the
two results. Authoring then fails with the error
`PostgreSQL chose a bushy plan: …`, which names the join whose two inputs are
joins.

The level cannot be authored as it is. Change the spec until PostgreSQL's
cheapest plan is left-deep, for example:

- join the tables as a star, where one table joins all the others, like
  `star-spec.yaml`. Every join of two or more tables then holds that table,
  so no plan can join two joins;
- or make one end of the chain the clear place to start, with a selective
  filter there and an index on the next table's join column. Growing one join
  from there is then often the cheapest plan.
