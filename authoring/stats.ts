/**
 * What PostgreSQL's statistics say after `ANALYZE`: column statistics from the
 * `pg_stats` view, as the level format's `stats` (docs/level-format.md,
 * Tables), and extended statistics, as its `statistics` (Extended statistics).
 */
import type {
  ColumnStats,
  CombinationValue,
  Scalar,
  StatisticsObject,
} from '../src/engine/level.ts';
import { isObject, type Json } from './explain.ts';
import { at } from './generate.ts';
import { dayNumber, type ColumnSpec, type StatisticsSpec } from './spec.ts';
import { literal } from './sql.ts';

export interface StatsColumn {
  readonly table: string;
  readonly column: string;
  readonly type: ColumnSpec['type'];
  /** The table's true row count, which turns a negative `n_distinct` into a count. */
  readonly rows: number;
}

/**
 * One `pg_stats` row as JSON. `anyarray` columns cannot be turned into JSON
 * directly, so they go through text to an array of the column's type, which
 * keeps numbers as numbers and writes dates in ISO 8601.
 */
const rowSql = ({ table, column, type }: StatsColumn): string =>
  [
    'SELECT json_build_object(',
    "  'table', tablename, 'column', attname,",
    "  'nullFraction', null_frac, 'distinct', n_distinct,",
    `  'mostCommonValues', most_common_vals::text::${type}[],`,
    "  'mostCommonFrequencies', most_common_freqs,",
    `  'histogram', histogram_bounds::text::${type}[],`,
    "  'correlation', correlation",
    ') AS entry FROM pg_stats',
    `WHERE schemaname = current_schema() AND NOT inherited AND tablename = ${literal(table)} AND attname = ${literal(column)}`,
  ].join('\n');

/** A query that returns the `pg_stats` rows of `columns` as one JSON array. */
export function statsSql(columns: readonly StatsColumn[]): string {
  if (columns.length === 0) throw new Error('statsSql needs at least one column');
  return `SELECT json_agg(entry) FROM (\n${columns.map(rowSql).join('\nUNION ALL\n')}\n) AS stats`;
}

const isScalar = (value: unknown): value is Scalar =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
const isNumber = (value: unknown): value is number => typeof value === 'number';
const listOf =
  <T>(item: (value: unknown) => value is T) =>
  (value: unknown): value is readonly T[] | null =>
    value === null || (Array.isArray(value) && value.every(item));

/** The field `key` of `row`, which errors call `what`. */
function field<T>(row: Json, what: string, key: string, check: (value: unknown) => value is T) {
  const value = row[key];
  if (!check(value)) throw new Error(`${what} has a malformed "${key}"`);
  return value;
}

function columnStats(row: Json, { table, column, rows }: StatsColumn): ColumnStats {
  const where = `The pg_stats row for ${table}.${column}`;
  const values = field(row, where, 'mostCommonValues', listOf(isScalar)) ?? [];
  const frequencies = field(row, where, 'mostCommonFrequencies', listOf(isNumber)) ?? [];
  if (values.length !== frequencies.length) {
    throw new Error(
      `${where} has ${String(values.length)} most common values and ${String(frequencies.length)} frequencies`,
    );
  }
  const distinct = field(row, where, 'distinct', isNumber);
  return {
    nullFraction: field(row, where, 'nullFraction', isNumber),
    // A negative n_distinct is minus a fraction of the rows.
    distinct: Math.round(distinct < 0 ? -distinct * rows : distinct),
    mostCommon: values.map((value, i) => ({ value, frequency: at(frequencies, i) })),
    histogram: field(row, where, 'histogram', listOf(isScalar)) ?? [],
    correlation: field(row, where, 'correlation', (value) => value === null || isNumber(value)),
  };
}

/**
 * The statistics of each of `columns`, in order, from `output`, the parsed
 * result of `statsSql(columns)`.
 */
export function mapStats(output: unknown, columns: readonly StatsColumn[]): ColumnStats[] {
  // json_agg returns null when no row matches.
  const rows = output ?? [];
  if (!Array.isArray(rows)) throw new Error('pg_stats output must be a JSON array');
  return columns.map((wanted) => {
    const row: unknown = rows.find(
      (candidate) =>
        isObject(candidate) &&
        candidate['table'] === wanted.table &&
        candidate['column'] === wanted.column,
    );
    if (!isObject(row)) {
      throw new Error(
        `pg_stats has no row for ${wanted.table}.${wanted.column}; was the table analysed?`,
      );
    }
    return columnStats(row, wanted);
  });
}

/**
 * A query that returns every statistics object that authoring created, with
 * what `ANALYZE` built for it, as one JSON array. PostgreSQL keeps an object's
 * columns in the order of their attribute numbers, whatever order
 * `CREATE STATISTICS` named them in, so `columns` says which number is which
 * column. `pg_dependencies` prints as JSON, such as `{"2 => 3": 1.000000}`,
 * and `pg_mcv_list_items` gives each value as text, or NULL.
 */
export const EXTENDED_STATS_SQL = [
  'SELECT json_agg(json_build_object(',
  "  'name', s.stxname,",
  "  'columns', (",
  "    SELECT json_agg(json_build_object('number', a.attnum, 'name', a.attname) ORDER BY a.attnum)",
  '    FROM unnest(s.stxkeys) AS k JOIN pg_attribute AS a ON a.attrelid = s.stxrelid AND a.attnum = k',
  '  ),',
  "  'dependencies', d.stxddependencies::text::json,",
  "  'mostCommon', (",
  "    SELECT json_agg(json_build_object('values', m.values, 'frequency', m.frequency, 'baseFrequency', m.base_frequency) ORDER BY m.index)",
  '    FROM pg_mcv_list_items(d.stxdmcv) AS m',
  '  )',
  ') ORDER BY s.stxname)',
  'FROM pg_statistic_ext AS s JOIN pg_statistic_ext_data AS d ON d.stxoid = s.oid',
  'WHERE s.stxnamespace = current_schema()::regnamespace AND NOT d.stxdinherit',
].join('\n');

const isKey = (value: unknown): value is { readonly number: number; readonly name: string } =>
  isObject(value) && isNumber(value['number']) && typeof value['name'] === 'string';
const isJsonOrNull = (value: unknown): value is Json | null => value === null || isObject(value);
/** A combination's values, one for each of `count` columns, as text or NULL. */
const areTexts =
  (count: number) =>
  (value: unknown): value is readonly (string | null)[] =>
    Array.isArray(value) &&
    value.length === count &&
    value.every((text) => text === null || typeof text === 'string');

/** A value of a combination, which PostgreSQL gives as text, as `stats` has values of its type. */
function combinationValue(
  text: string | null,
  type: ColumnSpec['type'],
  what: string,
): CombinationValue {
  if (text === null || type === 'text') return text;
  const value = type === 'date' ? text : Number(text);
  if (typeof value === 'string' ? Number.isNaN(dayNumber(value)) : !Number.isSafeInteger(value)) {
    throw new Error(`${what} has the value ${JSON.stringify(text)}, which is not of type ${type}`);
  }
  return value;
}

function statisticsObject(
  row: Json,
  { name, columns, kinds, target }: StatisticsSpec,
  tableColumns: readonly ColumnSpec[],
): StatisticsObject {
  const what = `The statistics object ${name}`;
  const keys = field(row, what, 'columns', listOf(isKey)) ?? [];
  // Where PostgreSQL has each column's value in a combination.
  const places = columns.map((column) => keys.findIndex((key) => key.name === column));
  if (keys.length !== columns.length || places.includes(-1)) {
    throw new Error(
      `${what} is on ${keys.map((key) => key.name).join(', ')} in PostgreSQL, not on ${columns.join(', ')}`,
    );
  }
  const types = columns.map(
    (column) =>
      at(
        tableColumns,
        tableColumns.findIndex(({ name }) => name === column),
      ).type,
  );

  // Null when no dependency holds for any row: PostgreSQL leaves out a degree of 0.
  const dependencies = Object.entries(field(row, what, 'dependencies', isJsonOrNull) ?? {}).map(
    ([printed, degree]) => {
      const [, from = '', to = ''] = /^(\d+(?:, \d+)*) => (\d+)$/.exec(printed) ?? [];
      const named = [...from.split(', '), to].map(
        (number) => keys.find((key) => String(key.number) === number)?.name,
      );
      if (!named.every((column) => column !== undefined) || !isNumber(degree)) {
        throw new Error(
          `${what} has a dependency that authoring cannot read: ${JSON.stringify({ [printed]: degree })}`,
        );
      }
      return { from: named.slice(0, -1), to: at(named, named.length - 1), degree };
    },
  );

  const mostCommon = (field(row, what, 'mostCommon', listOf(isObject)) ?? []).map((item) => {
    const values = field(item, what, 'values', areTexts(keys.length));
    return {
      values: places.map((place, i) => combinationValue(at(values, place), at(types, i), what)),
      frequency: field(item, what, 'frequency', isNumber),
      baseFrequency: field(item, what, 'baseFrequency', isNumber),
    };
  });

  return {
    name,
    columns,
    kinds,
    target: target ?? null,
    dependencies: kinds.includes('dependencies') ? dependencies : null,
    mostCommon: kinds.includes('mcv') ? mostCommon : null,
  };
}

/**
 * The `statistics` field of a table with `columns` and the spec's `statistics`
 * objects: there only if it has some. `output` is the parsed result of
 * `EXTENDED_STATS_SQL`.
 */
export function statisticsField(
  output: unknown,
  columns: readonly ColumnSpec[],
  statistics: readonly StatisticsSpec[] | undefined,
): { readonly statistics?: readonly StatisticsObject[] } {
  if (statistics === undefined) return {};
  // json_agg returns null when there is no row.
  const rows = output ?? [];
  if (!Array.isArray(rows)) throw new Error('The extended statistics must be a JSON array');
  return {
    statistics: statistics.map((object) => {
      const row: unknown = rows.find(
        (candidate) => isObject(candidate) && candidate['name'] === object.name,
      );
      if (!isObject(row)) {
        throw new Error(
          `PostgreSQL has built nothing for the statistics object ${object.name}; was the table analysed?`,
        );
      }
      return statisticsObject(row, object, columns);
    }),
  };
}
