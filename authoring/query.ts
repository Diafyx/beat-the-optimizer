/**
 * A level's query, built from the parts in its spec's `level` section, so the
 * SQL that PostgreSQL plans is the SQL the level shows. The spec must be valid.
 */
import type {
  Aggregate,
  Cardinalities,
  ColumnRef,
  FilterKind,
  GroupBy,
  GroupKey,
  Index,
  Scoring,
  Subquery,
} from '../src/engine/level.ts';
import { condition, divided, type Query } from './counts.ts';
import { at } from './generate.ts';
import { scoresIndexOnly, subqueryOf, type Spec, type TableSpec } from './spec.ts';

/** Names are not quoted, so the SQL reads as written; see docs/level-spec.md. */
const ref = ({ table, column }: ColumnRef): string => `${table}.${column}`;

const keySql = (key: GroupKey): string => divided(ref(key), key.divideBy);

const aggregateSql = ({ fn, column }: Aggregate): string =>
  `${fn}(${column === undefined ? '*' : ref(column)})`;

/** The join predicates of `table`, with `other` or with any table, each written with `table` first. */
const joinsOf = ({ level }: Spec, table: string, other?: string): string[] =>
  level.joins.flatMap(({ left, right }) => {
    const [mine, theirs] = left.table === table ? [left, right] : [right, left];
    return mine.table === table && (other === undefined || theirs.table === other)
      ? [`${ref(mine)} = ${ref(theirs)}`]
      : [];
  });

/**
 * FROM the first table, then JOIN each table that a join predicate links to
 * the tables before it, ON every predicate between the two. The joins form a
 * tree with each subquery's table at its edge, so this reaches every table
 * outside the subqueries.
 */
function from(spec: Spec): string[] {
  const { level } = spec;
  const outside = spec.tables.filter(({ name }) => subqueryOf(level, name) === undefined);
  const joined = [at(outside, 0).name];
  const lines = [`FROM ${at(joined, 0)}`];
  for (const table of joined) {
    for (const { left, right } of level.joins) {
      const other = left.table === table ? right : right.table === table ? left : null;
      if (
        other !== null &&
        !joined.includes(other.table) &&
        subqueryOf(level, other.table) === undefined
      ) {
        joined.push(other.table);
        lines.push(`JOIN ${other.table} ON ${joinsOf(spec, other.table, table).join(' AND ')}`);
      }
    }
  }
  return lines;
}

/** `conditions` as a WHERE clause. Each is one line or more, and AND indents all of them. */
const whereLines = (conditions: readonly (readonly string[])[]): string[] =>
  conditions.flatMap((lines, i) =>
    lines.map((line, n) => {
      if (i === 0) return n === 0 ? `WHERE ${line}` : line;
      return n === 0 ? `  AND ${line}` : `  ${line}`;
    }),
  );

/** The level's query, one clause per line. `byKeys`: whether it has ORDER BY on its GROUP BY's keys. */
function querySql(spec: Spec, byKeys: boolean): string {
  const { select = [], subqueries = [], groupBy, orderBy, limit } = spec.level;
  const keys = (groupBy?.keys ?? []).map(keySql);
  const filters = (inside: string | undefined): string[][] =>
    spec.level.filters
      .filter(({ table }) =>
        inside === undefined ? subqueryOf(spec.level, table) === undefined : table === inside,
      )
      .map((filter) => [condition(ref(filter), filter)]);
  const where = [
    ...filters(undefined),
    ...subqueries.map(({ table, kind }) => [
      `${kind === 'exists' ? 'EXISTS' : 'NOT EXISTS'} (`,
      `  SELECT 1 FROM ${table}`,
      ...whereLines([...joinsOf(spec, table).map((join) => [join]), ...filters(table)]).map(
        (line) => `  ${line}`,
      ),
      ')',
    ]),
  ];
  return [
    `SELECT ${[...select.map(ref), ...keys, ...(groupBy?.aggregates ?? []).map(aggregateSql)].join(', ')}`,
    ...from(spec),
    ...whereLines(where),
    ...(groupBy === undefined ? [] : [`GROUP BY ${keys.join(', ')}`]),
    ...(byKeys ? [`ORDER BY ${keys.join(', ')}`] : []),
    ...(orderBy === null ? [] : [`ORDER BY ${ref(orderBy)}`]),
    ...(limit === undefined ? [] : [`LIMIT ${String(limit)}`]),
  ].join('\n');
}

/** The level's `sql`: its query, one clause per line. */
export const levelSql = (spec: Spec): string =>
  querySql(spec, spec.level.groupBy?.ordered === true);

/**
 * The statements that run the level's query with a hash aggregate, to see
 * whether its hash table fits in memory (ADR 0009, rule 6). They need one
 * session, and the last one returns the plan that ran.
 *
 * PostgreSQL avoids what is off wherever it can. A sorted aggregate needs a
 * sort or an index scan, and a hash aggregate neither, so it hashes. A hash
 * aggregate would need a sort for the ORDER BY too, so the query runs without
 * it. That changes neither the rows it groups nor its hash table.
 */
export const hashAggregateSql = (spec: Spec): string[] => [
  'SET enable_sort = off',
  'SET enable_indexscan = off',
  `EXPLAIN (ANALYZE, FORMAT JSON) ${querySql(spec, false)}`,
];

/** A table's `filter` in the level file: its filters, for display, or null if it has none. */
export function tableFilter(spec: Spec, table: string): string | null {
  const own = spec.level.filters.filter((filter) => filter.table === table);
  return own.length === 0
    ? null
    : own.map((filter) => condition(filter.column, filter)).join(' AND ');
}

/**
 * How the query filters a column: the first of `=`, IN and a range that
 * applies. A filter on an expression is not an index condition, so it does
 * not count.
 */
function filterKind(spec: Spec, table: string, column: string): FilterKind | null {
  const ops = spec.level.filters
    .filter(
      (filter) =>
        filter.table === table && filter.column === column && filter.expression === undefined,
    )
    .map(({ op }) => op);
  if (ops.includes('=')) return '=';
  if (ops.includes('in')) return 'in';
  return ops.length === 0 ? null : 'range';
}

/**
 * A table's indexes as the level file has them. If some index of the level has
 * two columns, the query has a subquery or a GROUP BY, or a table has a
 * statistics object, each one also says whether it covers the query: whether
 * it has every column of its table that the query uses, the keys and what the
 * aggregates read included (ADR 0007, rule 5, ADR 0008, rule 6, ADR 0009, rule
 * 9, and ADR 0010, rule 7).
 */
export function levelIndexes(spec: Spec, { name: table, indexes }: TableSpec): Index[] {
  if (!scoresIndexOnly(spec)) return indexes.map(({ name, column }) => ({ name, column }));
  const { select = [], filters, joins, groupBy, orderBy } = spec.level;
  const used = [
    ...select,
    ...(groupBy?.keys ?? []),
    ...(groupBy?.aggregates ?? []).flatMap(({ column }) => column ?? []),
    ...filters,
    ...joins.flatMap(({ left, right }) => [left, right]),
    ...(orderBy === null ? [] : [orderBy]),
  ].filter((column) => column.table === table);
  return indexes.map(({ name, column, second }) => ({
    name,
    column,
    ...(second === undefined
      ? {}
      : {
          second: {
            column: second,
            filters: [filterKind(spec, table, column), filterKind(spec, table, second)],
          },
        }),
    covers: used.every((ref) => ref.column === column || ref.column === second),
  }));
}

/** The `subquery` field of `table`: there only if a subquery reads it. */
export function subqueryField(spec: Spec, table: string): { readonly subquery?: Subquery } {
  const subquery = subqueryOf(spec.level, table);
  return subquery === undefined ? {} : { subquery };
}

/** The `groupBy` field: there only if the query has a GROUP BY. */
export const groupByField = ({ level: { groupBy } }: Spec): { readonly groupBy?: GroupBy } =>
  groupBy === undefined ? {} : { groupBy };

/** The tables, filters, join predicates, subqueries and GROUP BY that `measure` counts. */
export function query(spec: Spec): Query {
  return {
    tables: spec.tables.map((table) => ({
      name: table.name,
      ...subqueryField(spec, table.name),
      filters: spec.level.filters.filter((filter) => filter.table === table.name),
      indexes: levelIndexes(spec, table),
    })),
    joins: spec.level.joins,
    ...groupByField(spec),
  };
}

/** What the cost model reads from the level, from its spec and its cardinalities. */
export function scoring(spec: Spec, cardinalities: Cardinalities): Scoring {
  const { joins, orderBy, limit } = spec.level;
  return {
    tables: spec.tables.map((table) => ({
      name: table.name,
      rows: table.rows,
      ...subqueryField(spec, table.name),
      storedOrder: table.order === 'shuffled' ? null : table.order,
      indexes: levelIndexes(spec, table),
    })),
    joins,
    orderBy,
    ...groupByField(spec),
    ...(limit === undefined ? {} : { limit }),
    cardinalities,
  };
}
