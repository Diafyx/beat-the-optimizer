/**
 * Measures a level's true cardinalities (docs/level-format.md, Cardinalities)
 * on the generated data: one `SELECT count(*)` for every entry rule 4
 * requires, run by the caller. With a LIMIT, measureStops measures the stops
 * the same way, after one query that finds each stop's row (ADR 0006, rule 8).
 */
import { joinPredicate } from '../src/engine/cost.ts';
import type {
  Cardinalities,
  ColumnRef,
  Index,
  JoinPredicate,
  Scoring,
  Stop,
} from '../src/engine/level.ts';
import { neededStops } from '../src/engine/stops.ts';
import { connectedSets } from '../src/engine/validate.ts';
import type { Filter } from './spec.ts';
import { literal, quote } from './sql.ts';

export interface QueryTable {
  readonly name: string;
  /** The query's predicates on this table; a row must pass all of them. */
  readonly filters: readonly Filter[];
  readonly indexes: readonly Index[];
}

/** The parts of a level's query that its cardinalities depend on. */
export interface Query {
  readonly tables: readonly QueryTable[];
  readonly joins: readonly JoinPredicate[];
}

const column = ({ table, column: name }: ColumnRef): string => `${quote(table)}.${quote(name)}`;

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

const filterSql = (table: string, filter: Filter): string =>
  condition(column({ table, column: filter.column }), filter);

const countSql = (tables: readonly string[], where: readonly string[]): string =>
  `SELECT count(*) FROM ${tables.map(quote).join(', ')}` +
  (where.length === 0 ? '' : ` WHERE ${where.join(' AND ')}`);

/** Runs count queries, each distinct one once, with the query's filters and joins as SQL. */
class Counter {
  private readonly counted = new Map<string, number>();
  private readonly query: Query;
  private readonly count: (sql: string) => number;

  constructor(query: Query, count: (sql: string) => number) {
    this.query = query;
    this.count = count;
  }

  run(tables: readonly string[], where: readonly string[]): number {
    const sql = countSql(tables, where);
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
}

/**
 * The cardinalities of `query`. `count` runs one `SELECT count(*)` query and
 * returns its result; each distinct query runs once.
 */
export function measure(query: Query, count: (sql: string) => number): Cardinalities {
  const counter = new Counter(query, count);
  const run = counter.run.bind(counter);
  const filters = counter.filters.bind(counter);
  const predicates = counter.predicates.bind(counter);
  const sets = connectedSets(query);

  return {
    scans: query.tables.map(({ name, indexes }) => ({
      table: name,
      filtered: run([name], filters([name])),
      // An index scan reads the rows its index condition matches.
      indexes: indexes.map((index) => ({
        index: index.name,
        matched: run([name], counter.indexCondition(name, index.column)),
      })),
    })),
    joins: sets
      .filter((set) => set.length > 1)
      .map((set) => ({ tables: set, rows: run(set, [...predicates(set), ...filters(set)]) })),
    // An index nested loop fetches the inner rows that match each outer row
    // on the join predicate, before the inner table's filters.
    lookups: sets.flatMap((outer) =>
      query.tables
        .filter(({ name }) => !outer.includes(name))
        .flatMap(({ name, indexes }) => {
          const predicate = joinPredicate(query, outer, name);
          if (predicate === undefined) return [];
          const [outerColumn, innerColumn] = predicate;
          return indexes
            .filter((index) => index.column === innerColumn.column)
            .map((index) => ({
              outer,
              index: index.name,
              fetched: run(
                [...outer, name],
                [...predicates(outer), equal(outerColumn, innerColumn), ...filters(outer)],
              ),
            }));
        }),
    ),
  };
}

const ctid = (table: string): string => `${quote(table)}.ctid`;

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
