# 10. Show extended statistics, and score nothing new

- Status: accepted
- Date: 2026-12-22

## Context

PostgreSQL keeps statistics for each column on its own. For filters on two
columns of one table, it multiplies their shares, as if the columns were
independent. Several levels teach what that does when columns go together. Two
of them name the fix: `belt-and-braces` ends with `CREATE STATISTICS`, and
`country-and-city` says that extended statistics don't cover join conditions.
No level can have a statistics object yet, so no level shows where the fix stops
working.

`CREATE STATISTICS` makes a **statistics object** on a group of columns of one
table, and `ANALYZE` then collects **extended statistics** for it. They change
only what PostgreSQL **expects**. They don't change which plans exist or what a
plan touches. The cost model ([ADR 0002](0002-cost-model-rows-touched.md)) scores
true counts, so it needs no new rule. What is needed is a way to give a level
statistics objects, to show them to the player as the column statistics are
shown, and to write down the rules of PostgreSQL that the level explanations
rely on.

## Decision

The rules below apply only to a level whose tables have a statistics object.
They change no constant and no rule of ADRs 0002, 0006, 0007 or 0008.

The examples use:

- `orders`: 100,000 rows, with an index on `city`. Each order is from one of six
  cities. Oslo is 20% of the orders and Bergen 10%, both in Norway (`NO`, 30%);
  Stockholm 25% and Gothenburg 10%, both in Sweden (`SE`, 35%); Copenhagen 20%
  and Aarhus 15%, both in Denmark (`DK`, 35%). So `country` follows from
  `city`.
- `order_lines`: 1,000,000 rows, ten for each order, with an index on
  `order_id`.
- After `ANALYZE`, a bad import changed the country of 12 Oslo orders to `SE`.
  No statistics know about them.

```sql
SELECT orders.order_id, order_lines.item
FROM orders
JOIN order_lines ON order_lines.order_id = orders.order_id
WHERE orders.city = 'Oslo'
  AND orders.country = 'SE'
```

[`tests/fixtures/statistics-level.json`](../../tests/fixtures/statistics-level.json)
is this example as a level file, with the statistics object of rule 6.

### 1. A statistics object is on two or three columns of one table

A table can have statistics objects. Each is on two or three of its columns, and
has one or both of these kinds:

- `dependencies`: for each column, how far the others decide it, as a **degree**
  from 0 to 1;
- `mcv`: the most common combinations of values, each with its share of the
  rows.

An object may also set its own statistics target
(`ALTER STATISTICS … SET STATISTICS`). The target caps the list of combinations
(`statext_mcv_build`).

```sql
CREATE STATISTICS orders_place (dependencies, mcv) ON city, country FROM orders;
ALTER STATISTICS orders_place SET STATISTICS 4;
```

PostgreSQL allows up to eight columns (`STATS_MAX_DIMENSIONS`). Three is enough
for every lesson here, and it keeps what the player reads short.

### 2. The kind `ndistinct` and statistics on expressions wait

- `ndistinct` counts the different combinations of values. PostgreSQL uses it to
  count groups (`estimate_num_groups`), and it feeds the estimate of rows made
  unique ([ADR 0008](0008-score-exists-and-not-exists.md), rule 5). It changes
  nothing for filters, which are what the lessons here are about. It can come
  with the levels that count groups.
- Statistics on an expression, such as `lower(city)`, are the fix for levels
  like `in-any-case`, and with them PostgreSQL gets those estimates right, so
  there is no puzzle in them yet.

### 3. Statistics change PostgreSQL's estimates, never a cost

A statistics object changes no plan, no true count and no cost. The plan space,
the counts in `cardinalities` and every cost are what ADRs 0002, 0006, 0007 and
0008 say. Only `optimizer.plan` can be different, because PostgreSQL expects
other row counts.

So `best ≤ optimizer` still holds, as it does today: `costs.best` is the
cheapest plan of the same plan space, and `optimizer.plan` is one of its plans.
Every existing level keeps its file and its costs.

Example: these plans cost the same with or without `orders_place`.

| Plan                                                            | Scans               | Join                 | Output |     Total |
| --------------------------------------------------------------- | ------------------- | -------------------- | -----: | --------: |
| Index scan through `city`, index nested loop into `order_lines` | 4 × 20,000 = 80,000 | 4 × (12 + 120) = 528 |    120 |    80,648 |
| Seq scan of `orders`, index nested loop into `order_lines`      | 100,000             | 528                  |    120 |   100,648 |
| Seq scans of both, hash join                                    | 100,000 + 1,000,000 | 12 + 1,000,000       |    120 | 2,100,132 |

### 4. The player sees each statistics object, as PostgreSQL has it

The level shows, under each table:

- each object's name, columns and kinds, and its target if it sets one;
- for `dependencies`, the degree of each dependency, such as
  `city → country: 1.00` (`pg_stats_ext.dependencies`);
- for `mcv`, each combination with its share of the rows and its **base share**:
  the product of each column's own share, which is what PostgreSQL would expect
  without the object (`most_common_freqs` and `most_common_base_freqs`).

Nothing is hidden. A statistics object is part of the database, like an index.
As today, the level shows what PostgreSQL knows, not what it does with it. The
explanation says that after the run.

### 5. How PostgreSQL 18 uses them

The level explanations rely on these rules. They are not used for scores.
Authoring records PostgreSQL's estimates in `optimizer.explain`, so a level
never depends on this list being complete.

1. **Only filters on one table use them, never join conditions.**
   `clauselist_selectivity_ext` tries extended statistics only when every clause
   in its list reads the same table (`find_single_rel_for_clauses`). A join
   condition reads two.

   Example: statistics on `orders (city, country)` help with
   `orders.city = 'Oslo' AND orders.country = 'NO'`, but not with a join on
   `orders.country = shops.country AND orders.city = shops.city`.

2. **The list of combinations is used first, then dependencies for the filters
   left.** `statext_clauselist_selectivity` estimates every filter it can with
   an `mcv` list and marks them done. Only then does it apply dependencies, to
   the filters that are left.

   Example: with `orders_place (dependencies, mcv)`, the list estimates
   `city = 'Oslo' AND country = 'SE'` (rule 6). The dependency
   `city → country` is not used for them, though it would give another
   answer (rule 5).

3. **One list of combinations for each set of filters.**
   `choose_best_statistics` picks the object with an `mcv` list that covers the
   most filtered columns, at least two. On a tie, it picks the one with fewer
   columns, then the first created (`RelationGetStatExtList` sorts them by
   OID). It repeats with the filters left, so a second object can estimate
   other filters, never the same ones. Dependencies are different: PostgreSQL
   takes them from every object that covers at least two of the filtered
   columns, and applies the strongest first (`dependencies_clauselist_selectivity`,
   `find_strongest_dependency`).

   Example: if `orders` also had a `currency` column, with lists on
   `(city, country)` and on `(city, country, currency)`, filters on `city` and
   `country` would use the first, which has fewer columns. Filters on all three
   would use the second, which covers more of them.

4. **Dependencies use `=` and `IN` only, so a range is estimated on its own.**
   A dependency is applied only to a column compared with constants by `=` or
   `IN`, or by an `OR` of such comparisons on that one column
   (`dependency_is_compatible_clause`, and section 14.2.2.1.1 of the
   documentation, "Limitations of Functional Dependencies"). Any other filter on
   the column is estimated from its own statistics and multiplied in.

   Example: with `orders_place (dependencies)`, `city = 'Oslo' AND
country IN ('DK', 'NO')` is estimated at 20%, 20,000 orders, close to the
   19,988 that match. The same rows with `city = 'Oslo' AND country < 'SE'` are
   estimated at 20% × 65% = 13%, 13,000 orders.

5. **Dependencies assume the values in the query agree.** For a dependency
   `a → b` with degree `f`, PostgreSQL 18 estimates
   `P(a, b) = f × min(P(a), P(b)) + (1 − f) × P(a) × P(b)`
   (`clauselist_apply_dependencies`). If the two values never occur together,
   the right answer is 0, but "that possibility is not considered"
   (section 14.2.2.1.1).

   Example: with `orders_place (dependencies)`, `city → country` has degree 1,
   so `city = 'Oslo' AND country = 'SE'` is estimated at min(20%, 35%) = 20%:
   20,000 orders, and about 200,000 lines. Only 12 orders match.

6. **A combination that is not on the list is estimated as if the columns were
   independent, and as no rows when the list covers every row.** For the
   filters it covers, PostgreSQL adds up the shares of the combinations on the
   list that match. For the rows not on the list, it takes the estimate from
   each column's own statistics, less the base shares of the matching
   combinations, and at most 1 minus the share of the whole list
   (`mcv_combine_selectivities`). An estimate of 0 rows becomes 1
   (`clamp_row_est`).

   Example: with `orders_place (dependencies, mcv)` and a target of 4, the list
   holds the four most common pairs, 80% of the rows: Stockholm `SE` 25%,
   Copenhagen `DK` 20%, Oslo `NO` 20% and Aarhus `DK` 15%. Oslo `SE` is not on
   it, so PostgreSQL estimates 20% × 35% = 7%, which is below 1 − 80% = 20%:
   7,000 orders, and about 70,000 lines. It hashes all 1,000,000 lines, for
   2,100,132, while the index plan costs 80,648. With the default target, the
   list holds all six pairs, 100% of the rows, and PostgreSQL expects 1 order.

### 6. ANALYZE reads the whole table, so the statistics are exact

Levels are authored with `default_statistics_target` at its largest, 10,000
([level-format.md](../level-format.md#optimizer)). `ANALYZE` samples the most
rows that any column or statistics object asks for: 300 × the target, which is
3,000,000 rows (`ComputeExtStatisticsRows`, `do_analyze_rel`). That is every row
of a level's table, which has at most 3,000,000
([level-spec.md](../level-spec.md)). Extended statistics are built from the same sample as the
column statistics, so they are exact as well:

- a degree is the share of rows where the dependency holds, over the whole
  table (`dependency_degree`);
- every combination's share is its true share. With the whole table in the
  sample, the list keeps every combination, however rare, up to the target
  (`get_mincount_for_mcv_list` is 0, `statext_mcv_build`).

An object's own target caps only its list, not the sample, which the columns
keep at 3,000,000 rows. An object without a target uses the largest target of
its columns, and without one there, `default_statistics_target`
(`statext_compute_stattarget`): 10,000 in every level.

Extended statistics go stale as column statistics do. A level can change rows
after `ANALYZE`, as the example does.

### 7. Format 6

A level with a statistics object is format 6. Format 6 is format 4 plus
`tables[].statistics`. Like format 4, it allows indexes on two columns and
subqueries, and every index says whether it covers the query. Unlike format 4,
it doesn't need a subquery. It has no `LIMIT` and no `GROUP BY`. Format 5 is
the format for `GROUP BY` (ADR 0009), and a level has statistics or a `GROUP BY`,
not both.

A level with no statistics object keeps its format, byte for byte. Statistics
in a level with a `LIMIT` or a `GROUP BY` can come later without changing a
rule here.

### 8. What a level file needs

For each table with statistics objects, `statistics`: a list of objects, each
with:

- `name`, `columns` (two or three), and `kinds` (`dependencies`, `mcv` or both);
- `target`: the object's statistics target, from 1 to 10,000, or `null` for the
  default;
- `dependencies`: a list of `{ from, to, degree }`, where `from` is one or two
  columns, or `null` without that kind;
- `mostCommon`: a list of `{ values, frequency, baseFrequency }`, where `values`
  has one value for each column, or `null` without that kind. A value can be
  `null`, for SQL's `NULL`.

Validation checks that:

- each column is a column of the table and appears once in the object;
- each name is unique in the level;
- `kinds` matches the lists that are present;
- each dependency is between columns of the object, and `to` is not in `from`;
- every degree, share and base share is from 0 to 1, and the shares add up to
  at most 1;
- the list has no more combinations than the target allows: the object's
  target, or 10,000 for the default.

### 9. Mapping PostgreSQL's plan

Unchanged. Extended statistics add no plan node. Authoring fails on a BitmapAnd,
as today, so a level with filters on two indexed columns of one table indexes
one of them.

## Consequences

- No constant changes and no plan changes. Every level without a statistics
  object keeps its file and its costs.
- The plan builder doesn't change. The player gets no new choice, only more to
  read before choosing: the same puzzle, with a better-informed PostgreSQL that
  can still be wrong.
- A level can show a statistics object that would fix the estimate with one
  more kind, one more column or a higher target, and its explanation can say so.
- Each lesson rests on PostgreSQL's estimate, so each level is confirmed by an
  authoring run, as levels are today.
