/**
 * A level's query, built from the parts in its spec's `level` section, so the
 * SQL that PostgreSQL plans is the SQL the level shows. The spec must be valid.
 */
import type { Cardinalities, ColumnRef, FilterKind, Index, Scoring } from '../src/engine/level.ts';
import { condition, type Query } from './counts.ts';
import { at } from './generate.ts';
import { hasTwoColumnIndex, type Spec, type TableSpec } from './spec.ts';

/** Names are not quoted, so the SQL reads as written; see docs/level-spec.md. */
const ref = ({ table, column }: ColumnRef): string => `${table}.${column}`;

/**
 * FROM the first table, then JOIN each table that a join predicate links to
 * the tables before it, ON every predicate between the two. The joins form a
 * tree, so this reaches every table.
 */
function from({ tables, level }: Spec): string[] {
  const joined = [at(tables, 0).name];
  const lines = [`FROM ${at(joined, 0)}`];
  /** The predicates between `table` and `other`, each written with `other` first. */
  const on = (table: string, other: string): string[] =>
    level.joins.flatMap(({ left, right }) => {
      const [mine, theirs] = left.table === table ? [left, right] : [right, left];
      return mine.table === table && theirs.table === other
        ? [`${ref(theirs)} = ${ref(mine)}`]
        : [];
    });
  for (const table of joined) {
    for (const { left, right } of level.joins) {
      const other = left.table === table ? right : right.table === table ? left : null;
      if (other !== null && !joined.includes(other.table)) {
        joined.push(other.table);
        lines.push(`JOIN ${other.table} ON ${on(table, other.table).join(' AND ')}`);
      }
    }
  }
  return lines;
}

/** The level's `sql`: its query, one clause per line. */
export function levelSql(spec: Spec): string {
  const { select, filters, orderBy, limit } = spec.level;
  const where = filters.map((filter) => condition(ref(filter), filter));
  return [
    `SELECT ${select.map(ref).join(', ')}`,
    ...from(spec),
    ...where.map((line, i) => (i === 0 ? `WHERE ${line}` : `  AND ${line}`)),
    ...(orderBy === null ? [] : [`ORDER BY ${ref(orderBy)}`]),
    ...(limit === undefined ? [] : [`LIMIT ${String(limit)}`]),
  ].join('\n');
}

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
 * two columns, each one also says whether it covers the query: whether it has
 * every column of its table that the query uses (ADR 0007, rule 5).
 */
export function levelIndexes(spec: Spec, { name: table, indexes }: TableSpec): Index[] {
  if (!hasTwoColumnIndex(spec)) return indexes.map(({ name, column }) => ({ name, column }));
  const { select, filters, joins, orderBy } = spec.level;
  const used = [
    ...select,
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

/** The tables, filters and join predicates that `measure` counts. */
export function query(spec: Spec): Query {
  return {
    tables: spec.tables.map((table) => ({
      name: table.name,
      filters: spec.level.filters.filter((filter) => filter.table === table.name),
      indexes: levelIndexes(spec, table),
    })),
    joins: spec.level.joins,
  };
}

/** What the cost model reads from the level, from its spec and its cardinalities. */
export function scoring(spec: Spec, cardinalities: Cardinalities): Scoring {
  const { joins, orderBy, limit } = spec.level;
  return {
    tables: spec.tables.map((table) => ({
      name: table.name,
      rows: table.rows,
      storedOrder: table.order === 'shuffled' ? null : table.order,
      indexes: levelIndexes(spec, table),
    })),
    joins,
    orderBy,
    ...(limit === undefined ? {} : { limit }),
    cardinalities,
  };
}
