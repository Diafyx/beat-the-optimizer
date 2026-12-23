/**
 * Measures a level's true cardinalities (docs/level-format.md, Cardinalities)
 * on the generated data: one count query for every entry rule 4 requires, run
 * by the caller, for indexes on two columns those of ADR 0007, rule 9, for
 * subqueries those of ADR 0008, rule 8, and for a GROUP BY its groups (ADR 0009,
 * rule 9). With a LIMIT, measureStops measures the
 * stops the same way, after one query that finds each stop's row (ADR 0006,
 * rule 8).
 */
import { joinPredicates } from '../src/engine/cost.ts';
import { canLookUp, indexColumns, isSkipScan } from '../src/engine/indexes.ts';
import type {
  Cardinalities,
  ColumnRef,
  GroupBy,
  Index,
  IndexCardinality,
  JoinPredicate,
  Scoring,
  Stop,
  Subquery,
} from '../src/engine/level.ts';
import { neededStops } from '../src/engine/stops.ts';
import { connectedSets } from '../src/engine/validate.ts';
import type { Dataset, Filter } from './spec.ts';
import { literal, quote } from './sql.ts';

export interface QueryTable {
  readonly name: string;
  /** The query's predicates on this table; a row must pass all of them. */
  readonly filters: readonly Filter[];
  readonly indexes: readonly Index[];
  /** The subquery that reads the table, if one does: its filters and joins are inside it. */
  readonly subquery?: Subquery;
}

/** The parts of a level's query that its cardinalities depend on. */
export interface Query {
  readonly tables: readonly QueryTable[];
  readonly joins: readonly JoinPredicate[];
  /** The query's GROUP BY, if it has one. */
  readonly groupBy?: GroupBy;
}

const column = ({ table, column: name }: ColumnRef): string => `${quote(table)}.${quote(name)}`;

const ctid = (table: string): string => `${quote(table)}.ctid`;

const equal = (left: ColumnRef, right: ColumnRef): string => `${column(left)} = ${column(right)}`;

/** `filter` as SQL, on `target`, its column as SQL, through its expression if it has one. */
export function condition(target: string, filter: Filter): string {
  const { expression } = filter;
  const operand =
    expression === undefined
      ? target
      : expression.kind === 'lower'
        ? `lower(${target})`
        : `${target} * ${String(expression.by)}`;
  return filter.op === 'in'
    ? `${operand} IN (${filter.values.map(literal).join(', ')})`
    : `${operand} ${filter.op} ${literal(filter.value)}`;
}

/** A GROUP BY key as SQL, on `target`, its column as SQL: the column, or the column divided. */
export const divided = (target: string, divideBy: number | undefined): string =>
  divideBy === undefined ? target : `${target} / ${String(divideBy)}`;

const filterSql = (table: string, filter: Filter): string =>
  condition(column({ table, column: filter.column }), filter);

/**
 * The extension that reads the visibility map, for `visits`. It comes with
 * PostgreSQL, and goes in a schema that authoring doesn't drop.
 */
export const VISIBILITY_EXTENSION =
  'CREATE EXTENSION IF NOT EXISTS pg_visibility WITH SCHEMA public';

/** The number of the page that a row of `table` is on. A ctid is (page, line), which reads as a point. */
const page = (table: string): string => `(${ctid(table)}::text::point)[0]::bigint`;

/**
 * Whether a row of `table` is on a page that the visibility map doesn't mark,
 * so that an index-only scan has to visit it (ADR 0007, rule 5).
 */
const unmarked = (table: string): string =>
  `${page(table)} IN (SELECT blkno FROM public.pg_visibility_map(${literal(quote(table))}) WHERE NOT all_visible)`;

/**
 * One JSON object: each table's number of pages with rows that VACUUM left
 * unmarked. COPY can leave pages with no rows at the end of a table. VACUUM
 * never marks those, and no scan visits them, so they don't count.
 */
export const unmarkedPagesSql = (spec: Dataset): string =>
  `SELECT json_build_object(${spec.tables
    .map(
      ({ name }) =>
        `${literal(name)}, (SELECT count(DISTINCT ${page(name)}) FROM ${quote(name)} WHERE ${unmarked(name)})`,
    )
    .join(', ')})`;

/**
 * Fails unless VACUUM marked every page with rows, from what
 * `unmarkedPagesSql` returns. VACUUM skips a page that another process holds,
 * and then the level's `visits` and PostgreSQL's estimates would differ from
 * run to run.
 */
export function checkMarked(output: unknown): void {
  const pagesLeft = Object.entries(output as Record<string, number>).filter(
    ([, pages]) => pages !== 0,
  );
  if (pagesLeft.length > 0) {
    const found = pagesLeft.map(([table, pages]) => `${String(pages)} of ${table}`).join(', ');
    throw new Error(
      `VACUUM left pages unmarked in the visibility map (${found}), so the level's counts would not be repeatable. Run authoring again.`,
    );
  }
}

/** `SELECT <selected> FROM <from> WHERE <where>`, with as many conditions as there are. */
const selectSql = (selected: string, from: readonly string[], where: readonly string[]): string =>
  `SELECT ${selected} FROM ${from.join(', ')}` +
  (where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`);

/** The rows of a set of joined tables, as the parts of a query that returns them. */
interface Rows {
  readonly from: readonly string[];
  /** The join predicates, then the filters. */
  readonly predicates: readonly string[];
  readonly filters: readonly string[];
}

/** Runs count queries, each distinct one once, with the query's filters and joins as SQL. */
class Counter {
  private readonly counted = new Map<string, number>();
  private readonly query: Query;
  private readonly count: (sql: string) => number;

  constructor(query: Query, count: (sql: string) => number) {
    this.query = query;
    this.count = count;
  }

  run(
    tables: readonly string[],
    where: readonly string[],
    distinct: ColumnRef | null = null,
  ): number {
    const counted = distinct === null ? '*' : `DISTINCT ${column(distinct)}`;
    return this.number(selectSql(`count(${counted})`, tables.map(quote), where));
  }

  /** The one number that `sql` returns. */
  number(sql: string): number {
    const known = this.counted.get(sql);
    if (known !== undefined) return known;
    const rows = this.count(sql);
    if (!Number.isSafeInteger(rows) || rows < 0) {
      throw new Error(`${sql} returned ${String(rows)}, which is not a row count`);
    }
    this.counted.set(sql, rows);
    return rows;
  }

  /** The filters of every table in `tables`, as SQL. */
  filters(tables: readonly string[]): string[] {
    return this.query.tables
      .filter(({ name }) => tables.includes(name))
      .flatMap(({ name, filters: own }) => own.map((filter) => filterSql(name, filter)));
  }

  /**
   * The filters an index on `table.column` takes as its index condition: those
   * on the column itself. A filter on an expression of the column is not one,
   * so it is checked on every row the index returns.
   */
  indexCondition(table: string, column: string): string[] {
    return this.query.tables
      .filter(({ name }) => name === table)
      .flatMap(({ filters: own }) =>
        own
          .filter((filter) => filter.column === column && filter.expression === undefined)
          .map((filter) => filterSql(table, filter)),
      );
  }

  /** The join predicates between tables in `tables`, as SQL. */
  predicates(tables: readonly string[]): string[] {
    return this.query.joins
      .filter(({ left, right }) => tables.includes(left.table) && tables.includes(right.table))
      .map(({ left, right }) => equal(left, right));
  }

  /** The predicates that join `table` to the tables of `outer`, as SQL. */
  joining(outer: readonly string[], table: string): string[] {
    return joinPredicates(this.query, outer, table).map(([left, inner]) => equal(left, inner));
  }

  /** The subquery that reads `table`, if one does. */
  subquery(table: string): Subquery | undefined {
    return this.query.tables.find(({ name }) => name === table)?.subquery;
  }

  /** The different columns that a subquery's `table` is joined on, as SQL. */
  joinColumns(table: string): string {
    const columns = this.query.joins
      .flatMap(({ left, right }) => [left, right])
      .filter((ref) => ref.table === table)
      .map(column);
    return [...new Set(columns)].join(', ');
  }

  /**
   * The rows of `tables`, which the query's joins connect. A subquery keeps or
   * removes rows of the other tables and adds none. The table of an EXISTS on
   * its own has its unique rows, where a plan can start (ADR 0008, rule 5).
   */
  rows(tables: readonly string[]): Rows {
    const outside = tables.filter((name) => this.subquery(name) === undefined);
    if (outside.length === 0) {
      return {
        from: tables.map(
          (name) =>
            `(${selectSql(`DISTINCT ${this.joinColumns(name)}`, [quote(name)], this.filters([name]))}) AS ${quote(name)}`,
        ),
        predicates: [],
        filters: [],
      };
    }
    const subqueries = tables
      .filter((name) => !outside.includes(name))
      .map((name) => {
        const inside = [...this.joining(outside, name), ...this.filters([name])];
        const exists = `EXISTS (${selectSql('1', [quote(name)], inside)})`;
        return this.subquery(name) === 'exists' ? exists : `NOT ${exists}`;
      });
    return {
      from: outside.map(quote),
      predicates: this.predicates(outside),
      filters: [...this.filters(outside), ...subqueries],
    };
  }

  /** How many rows `rows(tables)` has. */
  countRows(tables: readonly string[]): number {
    const { from, predicates, filters } = this.rows(tables);
    return this.number(selectSql('count(*)', from, [...predicates, ...filters]));
  }
}

/**
 * The groups of `groupBy`: the different values of its keys among the rows of
 * the join of every table. PostgreSQL divides here as it does in the query.
 */
function measureGroups(counter: Counter, tables: readonly string[], { keys }: GroupBy): number {
  const { from, predicates, filters } = counter.rows(tables);
  const selected = keys.map((key) => divided(column(key), key.divideBy)).join(', ');
  const groups = selectSql(`DISTINCT ${selected}`, from, [...predicates, ...filters]);
  return counter.number(selectSql('count(*)', [`(${groups}) AS "groups"`], []));
}

/**
 * What a nested loop compares to find the first match of each row of `outer`
 * in a subquery's `table` (ADR 0008, rule 3). Each outer row with a match
 * compares the table's filtered rows, in storage order, up to it. The others
 * compare all of them, which are too many to count one by one.
 */
function measureSearch(counter: Counter, outer: readonly string[], table: string): number {
  const { from, predicates, filters } = counter.rows(outer);
  const columns = counter.joinColumns(table);
  const own = counter.filters([table]);
  // Names have no spaces, so these two cannot be columns of the table.
  const placed = selectSql(
    `${columns}, row_number() OVER (ORDER BY ${ctid(table)}) AS "row place"`,
    [quote(table)],
    own,
  );
  const first = `SELECT ${columns}, min("row place") AS "first match" FROM (${placed}) AS ${quote(table)} GROUP BY ${columns}`;
  const compared = counter.number(
    selectSql(
      `coalesce(sum(${quote(table)}."first match"), 0)`,
      [...from, `(${first}) AS ${quote(table)}`],
      [...predicates, ...counter.joining(outer, table), ...filters],
    ),
  );
  const left = counter.countRows(outer);
  const joined = counter.countRows([...outer, table]);
  const unmatched = counter.subquery(table) === 'exists' ? left - joined : joined;
  return unmatched * counter.run([table], own) + compared;
}

/**
 * The index entries that lookups into a subquery's `table` fetch up to each
 * outer row's first match, in index order and then storage order, or all of
 * them if none matches (ADR 0008, rule 3). `where` finds the entries. Returns
 * the count, and with `visits` the count of those on unmarked pages.
 */
function measureFirstMatches(
  counter: Counter,
  outer: readonly string[],
  table: string,
  index: Index,
  where: readonly string[],
): { readonly fetched: number; readonly visits?: number } {
  const { from } = counter.rows(outer);
  const outerRow = outer.filter((name) => counter.subquery(name) === undefined).map(ctid);
  const inOrder = [
    ...indexColumns(index).map((name) => column({ table, column: name })),
    ctid(table),
  ];
  const match = [...counter.joining(outer, table), ...counter.filters([table])];
  const before =
    `count(*) FILTER (WHERE ${match.join(' AND ')}) OVER (PARTITION BY ${outerRow.join(', ')}` +
    ` ORDER BY ${inOrder.join(', ')} ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS "matches before"`;
  const count = (selected: string, conditions: readonly string[]): number =>
    counter.number(
      selectSql(
        'count(*)',
        [`(${selectSql(selected, [...from, quote(table)], where)}) AS "entries"`],
        ['"matches before" = 0', ...conditions],
      ),
    );
  return {
    fetched: count(before, []),
    ...(index.covers === true
      ? { visits: count(`${before}, ${unmarked(table)} AS "visited"`, ['"visited"']) }
      : {}),
  };
}

/** What a scan of `index` reads (docs/level-format.md, Cardinalities). */
function measureScan(counter: Counter, table: string, index: Index): IndexCardinality {
  // The rows its index condition matches: the filters on its columns.
  const condition = indexColumns(index).flatMap((name) => counter.indexCondition(table, name));
  const onFirst = counter.indexCondition(table, index.column);
  return {
    index: index.name,
    matched: counter.run([table], condition),
    ...(index.covers === true
      ? { visits: counter.run([table], [...condition, unmarked(table)]) }
      : {}),
    ...(isSkipScan(index)
      ? {
          skip: {
            entries: counter.run([table], onFirst),
            groups: counter.run([table], onFirst, { table, column: index.column }),
          },
        }
      : {}),
  };
}

/**
 * The cardinalities of `query`. `count` runs one count query and
 * returns its result; each distinct query runs once.
 */
export function measure(query: Query, count: (sql: string) => number): Cardinalities {
  const counter = new Counter(query, count);
  const sets = connectedSets(query);
  // No plan starts from the table of a NOT EXISTS, so nothing is looked up for it alone.
  const outers = sets.filter(
    (set) => set.length > 1 || counter.subquery(set.join()) !== 'notExists',
  );

  return {
    scans: query.tables.map(({ name, subquery, indexes }) => ({
      table: name,
      filtered: counter.run([name], counter.filters([name])),
      ...(subquery === 'exists' ? { unique: counter.countRows([name]) } : {}),
      indexes: indexes.map((index) => measureScan(counter, name, index)),
    })),
    joins: sets
      .filter((set) => set.length > 1)
      .map((set) => ({ tables: set, rows: counter.countRows(set) })),
    // An index nested loop fetches the inner rows that match each outer row
    // on the predicates of its index's columns, before any other predicate of
    // the join and the inner table's filters. Only an index on two columns
    // also uses filters: those on a column with no join predicate.
    lookups: outers.flatMap((outer) =>
      query.tables
        .filter(({ name }) => !outer.includes(name))
        .flatMap(({ name, subquery, indexes }) => {
          const rows = counter.rows(outer);
          const joined = joinPredicates(query, outer, name);
          const on = joined.map(([, inner]) => inner.column);
          return indexes
            .filter((index) => canLookUp(index, on))
            .map((index) => {
              const columns = indexColumns(index);
              const where = [
                ...rows.predicates,
                ...joined
                  .filter(([, inner]) => columns.includes(inner.column))
                  .map(([left, inner]) => equal(left, inner)),
                ...rows.filters,
                ...columns
                  .filter((one) => !on.includes(one))
                  .flatMap((one) => counter.indexCondition(name, one)),
              ];
              if (subquery !== undefined) {
                return {
                  outer,
                  index: index.name,
                  ...measureFirstMatches(counter, outer, name, index, where),
                };
              }
              const fetched = (conditions: readonly string[]): number =>
                counter.number(selectSql('count(*)', [...rows.from, quote(name)], conditions));
              return {
                outer,
                index: index.name,
                fetched: fetched(where),
                ...(index.covers === true ? { visits: fetched([...where, unmarked(name)]) } : {}),
              };
            });
        }),
    ),
    ...(query.tables.some(({ subquery }) => subquery !== undefined)
      ? {
          searches: sets.flatMap((outer) =>
            query.tables
              .filter(
                ({ name, subquery }) =>
                  subquery !== undefined &&
                  !outer.includes(name) &&
                  counter.joining(outer, name).length > 0,
              )
              .map(({ name }) => ({
                outer,
                table: name,
                compared: measureSearch(counter, outer, name),
              })),
          ),
        }
      : {}),
    ...(query.groupBy === undefined
      ? {}
      : {
          groups: measureGroups(
            counter,
            query.tables.map(({ name }) => name),
            query.groupBy,
          ),
        }),
  };
}

/** A value the stop query returned, as an SQL literal. */
function value(row: Readonly<Record<string, unknown>>, key: string): string {
  const found = row[key];
  if (typeof found === 'number' || typeof found === 'string') return literal(found);
  throw new Error(`The stop query returned ${JSON.stringify(found)} for ${key}`);
}

/**
 * The stops of `scoring`, which must have the cardinalities `measure` returned
 * (ADR 0006, rule 8). `json` runs one query and returns its one value, parsed
 * from JSON; `count` runs one `SELECT count(*)` and returns its result.
 */
export function measureStops(
  scoring: Scoring,
  query: Query,
  run: { readonly count: (sql: string) => number; readonly json: (sql: string) => unknown },
): Stop[] {
  const { limit } = scoring;
  if (limit === undefined) return [];
  const counter = new Counter(query, run.count);
  return neededStops(scoring).map((need) => {
    const { order, start, startColumn: lead, steps } = need;
    const from = order.length - steps.length;
    // The stream order: the start's column, if any, then each table's storage order.
    const ordering = [...(lead === null ? [] : [column(lead)]), ...order.map(ctid)];
    const where = ['true', ...counter.predicates(order), ...counter.filters(order)];
    const selected = [
      ...(lead === null ? [] : [`${column(lead)} AS k`]),
      ...order.map((table, i) => `${ctid(table)}::text AS c${String(i)}`),
      ...steps.map(
        ({ table, column: name }, i) => `${column({ table, column: name })} AS v${String(i)}`,
      ),
    ];
    const stopSql =
      `SELECT row_to_json(stop) FROM (SELECT ${selected.join(', ')}` +
      ` FROM ${order.map(quote).join(', ')} WHERE ${where.join(' AND ')}` +
      ` ORDER BY ${ordering.join(', ')} OFFSET ${String(limit - 1)} LIMIT 1) AS stop`;
    const found = run.json(stopSql);
    if (typeof found !== 'object' || found === null || Array.isArray(found)) {
      throw new Error(`${stopSql} did not return the stop's row`);
    }
    const row = found as Readonly<Record<string, unknown>>;
    const tid = (i: number): string => `${value(row, `c${String(i)}`)}::tid`;

    /** The rows of the join of order[0..m), up to the stop in stream order. */
    const upTo = (m: number): string => {
      const tables = order.slice(0, m);
      const left = [...(lead === null ? [] : [column(lead)]), ...tables.map(ctid)];
      const right = [...(lead === null ? [] : [value(row, 'k')]), ...tables.map((_, i) => tid(i))];
      return `(${left.join(', ')}) <= (${right.join(', ')})`;
    };

    let stopStart: Stop['start'];
    if (start.kind === 'sort') {
      stopStart = start;
    } else {
      const { table } = start.scan;
      // A seq scan reads table rows in storage order; an index scan reads the
      // rows its index condition matches, in the index's order.
      const scanned =
        lead === null
          ? counter.run([table], [`${ctid(table)} <= ${tid(0)}`])
          : counter.run([table], [...counter.indexCondition(table, lead.column), upTo(1)]);
      stopStart = { ...start, scanned };
    }

    return {
      order,
      start: stopStart,
      rows: [from, ...steps.map((_, i) => from + i + 1)].map((m) => {
        const tables = order.slice(0, m);
        return counter.run(tables, [
          ...counter.predicates(tables),
          ...counter.filters(tables),
          upTo(m),
        ]);
      }),
      steps: steps.map((step, i) => {
        const { table, outer, outerColumn, indexes } = step;
        const own = { table, column: step.column };
        const atMost = `${column(own)} <= ${value(row, `v${String(i)}`)}`;
        return {
          table,
          // An index nested loop fetches the rows that match, before the table's own filters.
          fetched: indexes.map((index) => ({
            index,
            fetched: counter.run(
              [...outer, table],
              [
                ...counter.predicates(outer),
                equal(outerColumn, own),
                ...counter.filters(outer),
                upTo(from + i + 1),
              ],
            ),
          })),
          place: counter.run(
            [table],
            [...counter.filters([table]), `${ctid(table)} <= ${tid(from + i)}`],
          ),
          merge: step.merge
            ? {
                rows: counter.run([table], [...counter.filters([table]), atMost]),
                scanned: step.storedInOrder ? counter.run([table], [atMost]) : null,
                indexes: indexes.map((index) => ({
                  index,
                  matched: counter.run(
                    [table],
                    [...counter.indexCondition(table, step.column), atMost],
                  ),
                })),
              }
            : null,
        };
      }),
    };
  });
}
