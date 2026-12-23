/**
 * Level specs: the declarative description of a level's dataset and the
 * puzzle around it, in YAML.
 * The format is in docs/level-spec.md and schema/level-spec.schema.json.
 */
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { parse } from 'yaml';
import type {
  ColumnRef,
  GroupBy,
  GroupKey,
  JoinPredicate,
  Lock,
  StatisticsKind,
  Subquery,
} from '../src/engine/level.ts';
import { connectedSets } from '../src/engine/validate.ts';

export type Value = string | number;

/** What each value of a source column becomes. */
export type Mapping = readonly { readonly from: Value; readonly to: Value }[];

export type Values =
  | { readonly kind: 'sequence'; readonly start?: number }
  | { readonly kind: 'uniform'; readonly min: number; readonly max: number }
  | {
      readonly kind: 'weighted';
      readonly weights: readonly { readonly value: Value; readonly weight: number }[];
    }
  | { readonly kind: 'dateRange'; readonly from: string; readonly to: string }
  | { readonly kind: 'reference'; readonly table: string; readonly column: string }
  | { readonly kind: 'derived'; readonly column: string; readonly map: Mapping }
  | {
      readonly kind: 'follows';
      /** A reference column of the same table, earlier in it. */
      readonly through: string;
      /** A column of the table that `through` references. */
      readonly column: string;
      readonly map: Mapping;
    }
  | { readonly kind: 'label'; readonly prefix: string };

export interface ColumnSpec {
  readonly name: string;
  readonly type: 'integer' | 'bigint' | 'text' | 'date';
  readonly values: Values;
}

export interface IndexSpec {
  readonly name: string;
  /** Its only column, or its first. */
  readonly column: string;
  /** The second column, for an index on two (ADR 0007). */
  readonly second?: string;
  readonly unique?: boolean;
}

/** Extended statistics on two or three columns of a table (ADR 0010). */
export interface StatisticsSpec {
  readonly name: string;
  readonly columns: readonly string[];
  readonly kinds: readonly StatisticsKind[];
  /** Its own statistics target, if it sets one. */
  readonly target?: number;
}

export interface TableSpec {
  readonly name: string;
  readonly rows: number;
  /** "shuffled", or the column the rows are inserted in ascending order of. */
  readonly order: string;
  readonly columns: readonly ColumnSpec[];
  readonly indexes: readonly IndexSpec[];
  /** Its statistics objects, if it has any. */
  readonly statistics?: readonly StatisticsSpec[];
}

/**
 * A function of a filter's column. PostgreSQL has no statistics for it, so
 * it guesses how many rows pass.
 */
export type Expression =
  { readonly kind: 'lower' } | { readonly kind: 'times'; readonly by: number };

/** A predicate on one column of a table, or on an expression of it. */
export type Filter = (
  | {
      readonly column: string;
      readonly op: '=' | '<' | '<=' | '>' | '>=';
      readonly value: Value;
    }
  | { readonly column: string; readonly op: 'in'; readonly values: readonly Value[] }
) & { readonly expression?: Expression };

/** A table that a subquery reads. Its filters and its join are inside the subquery (ADR 0008). */
export interface SubquerySpec {
  readonly table: string;
  readonly kind: Subquery;
}

/** The puzzle around the dataset: its text, and the parts of its query. */
export interface LevelSpec {
  readonly id: string;
  readonly title: string;
  readonly story: readonly string[];
  /** The columns the query returns. Missing with a GROUP BY, which decides them. */
  readonly select?: readonly ColumnRef[];
  readonly filters: readonly (Filter & { readonly table: string })[];
  readonly joins: readonly JoinPredicate[];
  /** The query's EXISTS and NOT EXISTS, if it has any. */
  readonly subqueries?: readonly SubquerySpec[];
  /** The query's GROUP BY, if it has one (ADR 0009). */
  readonly groupBy?: GroupBy;
  readonly orderBy: ColumnRef | null;
  /** The query's LIMIT, if it has one (ADR 0006). */
  readonly limit?: number;
  readonly locks: readonly Lock[];
  /** The columns whose statistics the player is shown. */
  readonly stats: readonly ColumnRef[];
  readonly explanation: readonly string[];
}

/** The part of a spec that the data is generated from. */
export interface Dataset {
  readonly seed: number;
  readonly tables: readonly TableSpec[];
  readonly afterAnalyze: readonly string[];
}

export interface Spec extends Dataset {
  readonly level: LevelSpec;
}

/** Whether some index has two columns, so that ADR 0007's rules score the level. */
export const hasTwoColumnIndex = ({ tables }: Pick<Dataset, 'tables'>): boolean =>
  tables.some(({ indexes }) => indexes.some(({ second }) => second !== undefined));

/** Whether some table has a statistics object, so that the level is format 6 (ADR 0010). */
export const hasStatistics = ({ tables }: Pick<Dataset, 'tables'>): boolean =>
  tables.some(({ statistics }) => statistics !== undefined);

/** The subquery that reads `table`, if one does. */
export const subqueryOf = ({ subqueries }: LevelSpec, table: string): Subquery | undefined =>
  subqueries?.find((subquery) => subquery.table === table)?.kind;

/**
 * Whether the level says which indexes cover the query, so that an index-only
 * scan is scored as one: with an index on two columns (ADR 0007, rule 5), a
 * subquery (ADR 0008, rule 6), a GROUP BY (ADR 0009, rule 9) or a statistics
 * object (ADR 0010, rule 7).
 */
export const scoresIndexOnly = (spec: Spec): boolean =>
  hasTwoColumnIndex(spec) ||
  spec.level.subqueries !== undefined ||
  spec.level.groupBy !== undefined ||
  hasStatistics(spec);

const schema = (name: string): object =>
  JSON.parse(readFileSync(new URL(`../schema/${name}`, import.meta.url), 'utf8')) as object;
// The spec schema refers to the level schema's definitions.
const validate = new Ajv2020({ strict: true, allErrors: true })
  .addSchema(schema('level.schema.json'))
  .compile(schema('level-spec.schema.json'));

const repeated = (values: readonly string[]): string[] => [
  ...new Set(values.filter((value, i) => values.indexOf(value) !== i)),
];

/** A date string's day number, or NaN if it is not a real calendar date. */
export function dayNumber(date: string): number {
  const time = Date.parse(`${date}T00:00:00Z`);
  return Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== date
    ? NaN
    : time / 86_400_000;
}

const KINDS = { integer: 'an integer', bigint: 'an integer', text: 'a string', date: 'a date' };

/** Whether `value` can be compared with a column of `type`. */
const fits = (type: ColumnSpec['type'], value: Value): boolean =>
  type === 'integer' || type === 'bigint'
    ? typeof value === 'number'
    : typeof value === 'string' && (type === 'text' || !Number.isNaN(dayNumber(value)));

/** What the schema cannot check about subqueries: where each can be in the query (ADR 0008). */
function subqueryProblems({ tables, level }: Spec): string[] {
  const found: string[] = [];
  const subqueries = level.subqueries ?? [];
  for (const name of repeated(subqueries.map(({ table }) => table))) {
    found.push(`More than one subquery reads ${name}`);
  }
  for (const { table } of subqueries) {
    if (!tables.some(({ name }) => name === table)) {
      found.push(`A subquery reads ${table}, which is not a table`);
      continue;
    }
    const partners = new Set(
      level.joins.flatMap(({ left, right }) =>
        left.table === table ? [right.table] : right.table === table ? [left.table] : [],
      ),
    );
    if (partners.size !== 1) {
      found.push(
        `A subquery reads ${table}, so it is joined to one table, not ${String(partners.size)}`,
      );
    }
    for (const partner of partners) {
      if (subqueryOf(level, partner) !== undefined) {
        found.push(
          `A subquery reads ${table}, so it cannot be joined to ${partner}, which another reads`,
        );
      }
    }
    for (const { column } of (level.select ?? []).filter((ref) => ref.table === table)) {
      found.push(`select names ${table}.${column}, which only a subquery reads`);
    }
    if (level.orderBy?.table === table) {
      found.push(`orderBy names ${table}.${level.orderBy.column}, which only a subquery reads`);
    }
  }
  if (level.limit !== undefined && subqueries.length > 0) {
    found.push('A level with a LIMIT has no subquery');
  }
  return found;
}

const nameOf = ({ table, column }: ColumnRef): string => `${table}.${column}`;

/** The columns that the joins make equal to `ref`, itself included. */
function equalTo(joins: LevelSpec['joins'], ref: ColumnRef): Set<string> {
  const equal = new Set([nameOf(ref)]);
  // The loop also visits the names it adds.
  for (const name of equal) {
    for (const { left, right } of joins) {
      if (nameOf(left) === name) equal.add(nameOf(right));
      if (nameOf(right) === name) equal.add(nameOf(left));
    }
  }
  return equal;
}

/** What a level with a GROUP BY cannot have beside it (ADR 0009, rules 1 and 9, and ADR 0010). */
function besideGroupBy(spec: Spec): string[] {
  const { select, orderBy, limit, subqueries } = spec.level;
  const found: string[] = [];
  if (select !== undefined) {
    found.push(
      'A level with a GROUP BY has no select: the query returns the keys, then the aggregates',
    );
  }
  if (orderBy !== null) {
    found.push(
      'A level with a GROUP BY has "orderBy: null": groupBy.ordered says whether the query orders by the keys',
    );
  }
  if (limit !== undefined) found.push('A level with a GROUP BY has no LIMIT');
  if (subqueries !== undefined) found.push('A level with a GROUP BY has no subquery');
  if (hasStatistics(spec)) found.push('A level with a GROUP BY has no statistics object');
  return found;
}

/** Why `one` and `two` cannot both be keys of a GROUP BY (ADR 0009, rules 1 and 11). */
function pairProblems({ tables, level }: Spec, one: GroupKey, two: GroupKey): string[] {
  const names = `The GROUP BY keys ${nameOf(one)} and ${nameOf(two)}`;
  if (equalTo(level.joins, one).has(nameOf(two))) return [`${names} are always equal`];
  // PostgreSQL only drops a key that is a column, next to another of its table.
  if (one.table !== two.table || one.divideBy !== undefined || two.divideBy !== undefined) {
    return [];
  }
  return tables
    .filter(({ name }) => name === one.table)
    .flatMap(({ indexes }) => indexes)
    .filter(
      ({ column, second, unique }) =>
        unique === true && second === undefined && [one.column, two.column].includes(column),
    )
    .map(
      ({ name, column }) =>
        `${names} need only ${one.table}.${column}, which has the unique index ${name}, so PostgreSQL 18 drops the other key`,
    );
}

/** What the schema cannot check about a GROUP BY: its keys and aggregates (ADR 0009, rule 1). */
function groupProblems(spec: Spec): string[] {
  const { tables, level } = spec;
  if (level.groupBy === undefined) {
    return level.locks.some(({ kind }) => kind === 'aggregate')
      ? ['An aggregate lock is set, but the query has no GROUP BY']
      : [];
  }
  const { keys, aggregates } = level.groupBy;
  const found = besideGroupBy(spec);
  /** Whether `ref` is a text or date column. */
  const notNumber = (where: string, ref: ColumnRef): boolean => {
    const type = tables
      .find(({ name }) => name === ref.table)
      ?.columns.find(({ name }) => name === ref.column)?.type;
    if (type === undefined) found.push(`${where} names ${nameOf(ref)}, which is not a column`);
    return type === 'text' || type === 'date';
  };
  for (const key of keys) {
    const name = nameOf(key);
    if (notNumber('A GROUP BY key', key) && key.divideBy !== undefined) {
      found.push(`The GROUP BY key ${name} is divided, which needs an integer column`);
    }
    // PostgreSQL drops a key with one value from the order it needs, and the
    // model would not. It reads IN with one value as "=".
    const equal = equalTo(level.joins, key);
    const fixed = level.filters.find(
      (filter) =>
        equal.has(nameOf(filter)) &&
        filter.expression === undefined &&
        (filter.op === '=' || (filter.op === 'in' && filter.values.length === 1)),
    );
    if (fixed !== undefined) {
      found.push(
        `The GROUP BY key ${name} has one value in every row, from the filter on ${nameOf(fixed)}`,
      );
    }
  }
  for (const { fn, column } of aggregates) {
    if (column === undefined) continue;
    if (notNumber(`The aggregate ${fn}`, column) && (fn === 'sum' || fn === 'avg')) {
      found.push(`The aggregate ${fn} reads ${nameOf(column)}, which is not a number column`);
    }
  }
  keys.forEach((two, i) => {
    for (const one of keys.slice(0, i)) found.push(...pairProblems(spec, one, two));
  });
  return found;
}

/** What the schema cannot check in the level section: references and the join tree. */
function levelProblems(spec: Spec): string[] {
  const { tables, level } = spec;
  const found: string[] = [];
  const table = (name: string) => tables.find((candidate) => candidate.name === name);
  const column = (where: string, { table: name, column: wanted }: ColumnRef) => {
    const match = table(name)?.columns.find((candidate) => candidate.name === wanted);
    if (match === undefined) found.push(`${where} names ${name}.${wanted}, which is not a column`);
    return match;
  };
  for (const ref of level.select ?? []) column('select', ref);
  for (const filter of level.filters) {
    const type = column('A filter', filter)?.type;
    if (type === undefined) continue;
    const where = `${filter.table}.${filter.column}`;
    if (filter.expression?.kind === 'lower' && type !== 'text') {
      found.push(`The filter on ${where} applies lower(), which needs a text column`);
    } else if (filter.expression?.kind === 'times' && type !== 'integer' && type !== 'bigint') {
      found.push(`The filter on ${where} multiplies it, which needs an integer column`);
    }
    for (const value of filter.op === 'in' ? filter.values : [filter.value]) {
      if (!fits(type, value)) {
        found.push(
          `The filter on ${where} compares it with ${JSON.stringify(value)}, which is not ${KINDS[type]}`,
        );
      }
    }
  }
  for (const { left, right } of level.joins) {
    const where = `The join ${left.table}.${left.column} = ${right.table}.${right.column}`;
    column(where, left);
    column(where, right);
  }
  if (level.orderBy !== null) column('orderBy', level.orderBy);
  for (const ref of level.stats) column('stats', ref);
  for (const lock of level.locks) {
    if (lock.kind === 'joinOrder') {
      for (const name of lock.tables.filter((name) => table(name) === undefined)) {
        found.push(`A join order lock names ${name}, which is not a table`);
      }
    } else if (lock.kind === 'access') {
      const { scan } = lock;
      const target = table(scan.table);
      if (target === undefined) {
        found.push(`An access lock scans ${scan.table}, which is not a table`);
      } else if (
        scan.access === 'index' &&
        !target.indexes.some(({ name }) => name === scan.index)
      ) {
        found.push(
          `An access lock scans ${scan.table} through ${scan.index}, which is not an index on ${scan.table}`,
        );
      }
    }
  }
  // Each joined pair of tables has one join, or two on different columns.
  const pairs = new Map<string, Set<string>>();
  for (const { left, right } of level.joins) {
    const pair = [left.table, right.table].sort().join(', ');
    const on = [left, right]
      .map((ref) => `${ref.table}.${ref.column}`)
      .sort()
      .join(' = ');
    pairs.set(pair, new Set([...(pairs.get(pair) ?? []), on]));
  }
  const all = connectedSets({ tables, joins: level.joins }).some(
    (set) => set.length === tables.length,
  );
  const pairJoins = [...pairs.values()].reduce((sum, ons) => sum + ons.size, 0);
  const tooMany = [...pairs.values()].some((ons) => ons.size > 2);
  if (!all || pairs.size !== tables.length - 1 || pairJoins !== level.joins.length || tooMany) {
    found.push(
      'The joins must connect every table as a tree, with one joined pair of tables fewer than tables, each pair joined on one column or two different ones',
    );
  }
  if (level.limit !== undefined && [...pairs.values()].some((ons) => ons.size === 2)) {
    found.push('A level with a LIMIT joins each pair of tables on one column');
  }
  if (level.limit !== undefined && hasTwoColumnIndex({ tables })) {
    found.push('A level with a LIMIT has no index on two columns');
  }
  if (level.limit !== undefined && hasStatistics({ tables })) {
    found.push('A level with a LIMIT has no statistics object');
  }
  return [...found, ...subqueryProblems(spec), ...groupProblems(spec)];
}

/** What the schema cannot check: names, references and ranges. */
function problems(spec: Spec): string[] {
  const found: string[] = [];
  const tables = spec.tables.map(({ name }) => name);
  for (const name of repeated(tables)) found.push(`The table ${name} is defined more than once`);
  const indexes = spec.tables.flatMap((table) => table.indexes.map(({ name }) => name));
  for (const name of repeated(indexes)) found.push(`The index ${name} is defined more than once`);
  const objects = spec.tables.flatMap(({ statistics = [] }) => statistics.map(({ name }) => name));
  for (const name of repeated(objects)) {
    found.push(`The statistics object ${name} is defined more than once`);
  }

  spec.tables.forEach((table, t) => {
    const columns = table.columns.map(({ name }) => name);
    for (const name of repeated(columns)) {
      found.push(`The column ${table.name}.${name} is defined more than once`);
    }
    if (table.order !== 'shuffled' && !columns.includes(table.order)) {
      found.push(`${table.name} is inserted in order of ${table.order}, which is not a column`);
    }
    for (const { name, column, second } of table.indexes) {
      for (const on of second === undefined ? [column] : [column, second]) {
        if (!columns.includes(on)) {
          found.push(`The index ${name} is on ${on}, which is not a column`);
        }
      }
      if (second === column) found.push(`The index ${name} is on ${column} twice`);
    }
    for (const { name, columns: on } of table.statistics ?? []) {
      const where = `The statistics object ${name}`;
      for (const column of on.filter((column) => !columns.includes(column))) {
        found.push(`${where} is on ${column}, which is not a column of ${table.name}`);
      }
      for (const column of repeated(on)) {
        found.push(`${where} has the column ${column} more than once`);
      }
    }
    table.columns.forEach(({ name, values }, c) => {
      const where = `${table.name}.${name}`;
      if (values.kind === 'uniform' && values.min > values.max) {
        found.push(`${where} has min ${String(values.min)} above max ${String(values.max)}`);
      } else if (values.kind === 'dateRange') {
        const [from, to] = [dayNumber(values.from), dayNumber(values.to)];
        if (Number.isNaN(from) || Number.isNaN(to) || from > to) {
          found.push(`${where} needs two real dates, from ${values.from} to ${values.to}`);
        }
      } else if (values.kind === 'reference') {
        const target = spec.tables.slice(0, t).find(({ name }) => name === values.table);
        if (target?.columns.some((column) => column.name === values.column) !== true) {
          found.push(
            `${where} references ${values.table}.${values.column}, which is not a column of an earlier table`,
          );
        }
      } else if (values.kind === 'derived' && !columns.slice(0, c).includes(values.column)) {
        found.push(`${where} is derived from ${values.column}, which is not an earlier column`);
      } else if (values.kind === 'follows') {
        const link = table.columns.slice(0, c).find(({ name }) => name === values.through)?.values;
        if (link?.kind !== 'reference') {
          found.push(
            `${where} follows through ${values.through}, which is not an earlier reference column`,
          );
        } else if (
          spec.tables
            .find(({ name }) => name === link.table)
            ?.columns.some((column) => column.name === values.column) !== true
        ) {
          found.push(`${where} follows ${link.table}.${values.column}, which is not a column`);
        }
      }
    });
  });
  return [...found, ...levelProblems(spec)];
}

/** Parses and checks a level spec; throws with every problem found. */
export function parseSpec(text: string): Spec {
  const data: unknown = parse(text);
  // Ajv sets errors to null when the data is valid.
  validate(data);
  if (validate.errors) {
    throw new Error(
      `Invalid level spec:\n${validate.errors.map(({ instancePath, message }) => `  spec${instancePath} ${String(message)}`).join('\n')}`,
    );
  }
  const spec = data as Spec;
  const found = problems(spec);
  if (found.length > 0) {
    throw new Error(`Invalid level spec:\n${found.map((problem) => `  ${problem}`).join('\n')}`);
  }
  return spec;
}
