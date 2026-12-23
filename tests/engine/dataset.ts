/**
 * Tiny in-memory datasets for testing the cost model against real rows.
 *
 * levelFrom measures a dataset the way the authoring pipeline does, from the
 * definitions in docs/level-format.md, ADR 0006 (rule 8), ADR 0007 (rule 9),
 * ADR 0008 (rule 8) and ADR 0009 (rule 9). simulate runs a plan over the rows, pulling one row
 * at a time like PostgreSQL's executor, and counts what each operator touches
 * under the cost model's rules. The engine's costs, from the counts alone, must
 * match the simulation.
 */
import type {
  ColumnRef,
  ExplainNode,
  FilterKind,
  GroupBy,
  GroupKey,
  Index,
  IndexCardinality,
  JoinPredicate,
  Level,
  Plan,
  Scan,
  Stop,
  Subquery,
  Table,
} from '../../src/engine/level.ts';
import { ceilLog2 } from '../../src/engine/math.ts';
import { generate } from '../../authoring/generate.ts';
import { groupByField, subqueryField } from '../../authoring/query.ts';
import type { Spec } from '../../authoring/spec.ts';
import { joinPredicate, joinPredicates, planCost } from '../../src/engine/cost.ts';
import { bestPlan, enumeratePlans } from '../../src/engine/plans.ts';
import { neededStops, type NeededStop } from '../../src/engine/stops.ts';
import { connectedSets } from '../../src/engine/validate.ts';

/** A predicate on one column: at most a value, or one of a list; a list of one is `=`. */
export type DataFilter = { readonly column: string } & (
  { readonly atMost: number } | { readonly oneOf: readonly number[] }
);

export interface DataIndex {
  readonly name: string;
  readonly column: string;
  /** The second column, for an index on two. */
  readonly second?: string;
}

export interface DataTable {
  readonly name: string;
  readonly columns: readonly string[];
  /** The rows in storage order, one value per column. */
  readonly rows: readonly (readonly number[])[];
  /** Declared only when the rows really are in ascending order of it. */
  readonly storedOrder: string | null;
  readonly indexes: readonly DataIndex[];
  /** The query's predicates on the table. */
  readonly filters: readonly DataFilter[];
  /** The rows on pages changed since the last VACUUM, by number; none if not given. */
  readonly changed?: readonly number[];
  /** The subquery that reads the table, if one does. */
  readonly subquery?: Subquery;
}

export interface Dataset {
  readonly tables: readonly DataTable[];
  readonly joins: readonly JoinPredicate[];
  readonly orderBy: ColumnRef | null;
  readonly limit?: number;
  /** The columns the query returns, which decide what an index covers. */
  readonly select?: readonly ColumnRef[];
  /** The query's GROUP BY, which has no subquery, LIMIT or ORDER BY column. */
  readonly groupBy?: GroupBy;
}

/** One row of a join: each table's row number. */
type Tuple = Readonly<Record<string, number>>;

const RANDOM_ACCESS = 4;

function table(data: Dataset, name: string): DataTable {
  const found = data.tables.find((candidate) => candidate.name === name);
  if (found === undefined) {
    throw new Error(`No table ${name}`);
  }
  return found;
}

function value(data: Dataset, name: string, row: number, column: string): number {
  const t = table(data, name);
  const v = t.rows[row]?.[t.columns.indexOf(column)];
  if (v === undefined) {
    throw new Error(`No value ${name}.${column} in row ${String(row)}`);
  }
  return v;
}

const valueAt = (data: Dataset, tuple: Tuple, ref: ColumnRef): number =>
  value(data, ref.table, rowOf(tuple, ref.table), ref.column);

function rowOf(tuple: Tuple, name: string): number {
  const row = tuple[name];
  if (row === undefined) {
    throw new Error(`The tuple has no row of ${name}`);
  }
  return row;
}

/** Whether a row passes the table's filters, or only those on `column`. */
function passes(data: Dataset, name: string, row: number, column?: string): boolean {
  return table(data, name)
    .filters.filter((filter) => column === undefined || filter.column === column)
    .every((filter) => {
      const v = value(data, name, row, filter.column);
      return 'oneOf' in filter ? filter.oneOf.includes(v) : v <= filter.atMost;
    });
}

const rowNumbers = (t: DataTable): number[] => t.rows.map((_, i) => i);

/** Lexicographic a <= b. */
function atMost(a: readonly number[], b: readonly number[]): boolean {
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    const [x = 0, y = 0] = [a[i], b[i]];
    if (x !== y) {
      return x < y;
    }
  }
  return a.length <= b.length;
}

const compare = (a: readonly number[], b: readonly number[]): number =>
  atMost(a, b) ? (atMost(b, a) ? 0 : -1) : 1;

/** The first row of `rows` for each set of values in `columns`. */
function uniqueRows(
  data: Dataset,
  name: string,
  rows: readonly number[],
  columns: readonly string[],
): number[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const values = columns.map((column) => value(data, name, row, column)).join();
    return !seen.has(values) && seen.add(values).size > 0;
  });
}

/** The columns a subquery's table is joined on. */
const joinColumns = (data: Dataset, name: string): string[] =>
  data.joins
    .flatMap(({ left, right }) => [left, right])
    .flatMap((ref) => (ref.table === name ? [ref.column] : []));

/**
 * The filtered rows of `names` that their join predicates connect. A
 * subquery's table keeps or removes rows of the others and adds no row of its
 * own, here row -1; alone, it has its unique rows.
 */
function joinRows(data: Dataset, names: readonly string[]): Tuple[] {
  const subqueries = names.filter((name) => table(data, name).subquery !== undefined);
  const [only] = subqueries;
  if (only !== undefined && names.length === 1) {
    const rows = rowNumbers(table(data, only)).filter((row) => passes(data, only, row));
    return uniqueRows(data, only, rows, joinColumns(data, only)).map((row) => ({ [only]: row }));
  }
  return subqueries.reduce(
    (tuples, name) => {
      const t = table(data, name);
      const rows = rowNumbers(t).filter((row) => passes(data, name, row));
      const predicates = joinPredicates({ joins: data.joins }, names, name);
      return tuples
        .filter(
          (tuple) =>
            rows.some((row) =>
              predicates.every(
                ([l, r]) => value(data, name, row, r.column) === valueAt(data, tuple, l),
              ),
            ) ===
            (t.subquery === 'exists'),
        )
        .map((tuple) => ({ ...tuple, [name]: -1 }));
    },
    innerRows(
      data,
      names.filter((name) => !subqueries.includes(name)),
    ),
  );
}

/** The filtered rows of `names`, none in a subquery, that their join predicates connect. */
function innerRows(data: Dataset, names: readonly string[]): Tuple[] {
  let tuples: Tuple[] = [{}];
  for (const name of names) {
    const joined = Object.keys(tuples[0] ?? {});
    const predicates = data.joins.filter(
      ({ left, right }) =>
        (left.table === name && joined.includes(right.table)) ||
        (right.table === name && joined.includes(left.table)),
    );
    tuples = tuples.flatMap((tuple) =>
      rowNumbers(table(data, name))
        .filter((row) => passes(data, name, row))
        .map((row) => ({ ...tuple, [name]: row }))
        .filter((next) =>
          predicates.every(
            ({ left, right }) => valueAt(data, next, left) === valueAt(data, next, right),
          ),
        ),
    );
  }
  return tuples;
}

const hasTwoColumns = (data: Dataset): boolean =>
  data.tables.some(({ indexes }) => indexes.some(({ second }) => second !== undefined));

const hasSubquery = (data: Dataset): boolean =>
  data.tables.some(({ subquery }) => subquery !== undefined);

/** Whether the level's indexes say if they cover the query: in formats 3 to 5. */
const saysCovers = (data: Dataset): boolean =>
  hasTwoColumns(data) || hasSubquery(data) || data.groupBy !== undefined;

/** The columns a GROUP BY uses: its keys and what its aggregates read. */
const groupColumns = (groupBy: GroupBy | undefined): ColumnRef[] => [
  ...(groupBy?.keys ?? []),
  ...(groupBy?.aggregates ?? []).flatMap(({ column }) => (column === undefined ? [] : [column])),
];

/** The value of a GROUP BY key in a row of a join, rounded towards zero when it divides its column. */
const keyValue = (data: Dataset, tuple: Tuple, ref: GroupKey): number =>
  Math.trunc(valueAt(data, tuple, ref) / (ref.divideBy ?? 1));

const columnsOf = ({ column, second }: DataIndex): string[] =>
  second === undefined ? [column] : [column, second];

function filterKind(t: DataTable, column: string): FilterKind | null {
  const filter = t.filters.find((candidate) => candidate.column === column);
  if (filter === undefined) return null;
  return 'atMost' in filter ? 'range' : filter.oneOf.length === 1 ? '=' : 'in';
}

/** Whether the index has every column of its table that the query uses. */
function covers(data: Dataset, t: DataTable, index: DataIndex): boolean {
  const used = [
    ...(data.select ?? []),
    ...data.joins.flatMap(({ left, right }) => [left, right]),
    ...(data.orderBy === null ? [] : [data.orderBy]),
    ...groupColumns(data.groupBy),
    ...t.filters.map(({ column }) => ({ table: t.name, column })),
  ];
  return used.every((ref) => ref.table !== t.name || columnsOf(index).includes(ref.column));
}

/** The index as a level file describes it. */
function levelIndex(data: Dataset, t: DataTable, index: DataIndex): Index {
  const { name, column, second } = index;
  if (!saysCovers(data)) return { name, column };
  return {
    name,
    column,
    ...(second === undefined
      ? {}
      : { second: { column: second, filters: [filterKind(t, column), filterKind(t, second)] } }),
    covers: covers(data, t, index),
  };
}

const changedIn = (t: DataTable, rows: readonly number[]): number =>
  rows.filter((row) => t.changed?.includes(row) === true).length;

/** An index scan's counts (ADR 0007, rule 9). */
function measureIndex(data: Dataset, t: DataTable, index: DataIndex): IndexCardinality {
  const { second, covers: covering } = levelIndex(data, t, index);
  const entries = rowNumbers(t).filter((row) => passes(data, t.name, row, index.column));
  const matched = entries.filter(
    (row) => index.second === undefined || passes(data, t.name, row, index.second),
  );
  const [first = null, other = null] = second?.filters ?? [];
  const skips = other !== null && (first === null || first === 'range');
  return {
    index: index.name,
    matched: matched.length,
    ...(covering === true ? { visits: changedIn(t, matched) } : {}),
    ...(skips
      ? {
          skip: {
            entries: entries.length,
            groups: new Set(entries.map((row) => value(data, t.name, row, index.column))).size,
          },
        }
      : {}),
  };
}

type Predicates = readonly (readonly [ColumnRef, ColumnRef])[];

/**
 * The rows one lookup finds for `tuple`, in index order: on each column of the
 * index, its join predicate, or for an index on two columns its filters if it
 * has none.
 * Null if the index cannot look the rows up in one place (ADR 0007, rule 7).
 */
function lookUp(
  data: Dataset,
  t: DataTable,
  index: DataIndex,
  predicates: Predicates,
): ((tuple: Tuple) => number[]) | null {
  const on = (column: string) => predicates.find(([, right]) => right.column === column);
  const columns = columnsOf(index);
  if (columns.every((column) => on(column) === undefined)) return null;
  if (on(index.column) === undefined && filterKind(t, index.column) !== '=') return null;
  const key = (row: number) => [...columns.map((column) => value(data, t.name, row, column)), row];
  return (tuple) =>
    rowNumbers(t)
      .filter((row) =>
        columns.every((column) => {
          const predicate = on(column);
          return predicate === undefined
            ? passes(data, t.name, row, column)
            : value(data, t.name, row, column) === valueAt(data, tuple, predicate[0]);
        }),
      )
      .sort((a, b) => compare(key(a), key(b)));
}

/** `rows` up to the first that matches `tuple` and passes the table's filters, or all of them. */
function upToMatch(
  data: Dataset,
  name: string,
  rows: readonly number[],
  tuple: Tuple,
  predicates: Predicates,
): readonly number[] {
  const first = rows.findIndex(
    (row) =>
      passes(data, name, row) &&
      predicates.every(([l, r]) => value(data, name, row, r.column) === valueAt(data, tuple, l)),
  );
  return first === -1 ? rows : rows.slice(0, first + 1);
}

/** The level's tables, as a level file describes them. */
function levelTables(data: Dataset): Table[] {
  return data.tables.map((t) => ({
    name: t.name,
    rows: t.rows.length,
    ...(t.subquery === undefined ? {} : { subquery: t.subquery }),
    filter:
      t.filters.length === 0
        ? null
        : t.filters
            .map((filter) =>
              'atMost' in filter
                ? `${filter.column} <= ${String(filter.atMost)}`
                : `${filter.column} IN (${filter.oneOf.join(', ')})`,
            )
            .join(' AND '),
    storedOrder: t.storedOrder,
    columns: t.columns.map((name) => ({ name, type: 'integer', stats: null })),
    indexes: t.indexes.map((index) => levelIndex(data, t, index)),
  }));
}

/** The EXPLAIN summary of a plan: one node per scan, enough for rule 8. */
function explainOf(plan: Plan): ExplainNode {
  const node = (relation: string, index: string | null): ExplainNode => ({
    nodeType: index === null ? 'Seq Scan' : 'Index Scan',
    relation,
    index,
    estimatedRows: 1,
    estimatedCost: 1,
    children: [],
  });
  const scans = [plan.first, ...plan.steps.map((step) => ('scan' in step ? step.scan : step))];
  return {
    nodeType: 'Result',
    relation: null,
    index: null,
    estimatedRows: 1,
    estimatedCost: 1,
    children: scans.map((scan) => node(scan.table, 'index' in scan ? scan.index : null)),
  };
}

/** The stream order of a row of the join of `order[0..m)`, from a stop's start. */
function streamKey(data: Dataset, need: Pick<NeededStop, 'order' | 'start'>, level: Level) {
  const { order, start } = need;
  let lead: (tuple: Tuple) => number[];
  if (start.kind === 'sort') {
    const p = order.indexOf(start.before);
    const predicate = joinPredicate(level, order.slice(0, p), start.before);
    if (predicate === undefined) {
      throw new Error(`No predicate joins ${start.before}`);
    }
    lead = (tuple) => [valueAt(data, tuple, predicate[0])];
  } else if (start.scan.access === 'index') {
    const scan = start.scan;
    const column = indexColumn(data, scan);
    lead = (tuple) => [value(data, scan.table, rowOf(tuple, scan.table), column)];
  } else {
    lead = () => [];
  }
  return (tuple: Tuple, m: number): number[] => [
    ...lead(tuple),
    ...order.slice(0, m).map((name) => rowOf(tuple, name)),
  ];
}

function dataIndex(data: Dataset, scan: Scan & { access: 'index' }): DataIndex {
  const index = table(data, scan.table).indexes.find(({ name }) => name === scan.index);
  if (index === undefined) {
    throw new Error(`No index ${scan.index}`);
  }
  return index;
}

const indexColumn = (data: Dataset, scan: Scan & { access: 'index' }): string =>
  dataIndex(data, scan).column;

/** One stop's counts, by ADR 0006's definitions (rule 8). */
function measureStop(data: Dataset, level: Level, need: NeededStop, limit: number): Stop {
  const { order, start } = need;
  const key = streamKey(data, need, level);
  const n = order.length;
  const all = joinRows(data, order).sort((a, b) => compare(key(a, n), key(b, n)));
  const stop = all[limit - 1];
  if (stop === undefined) {
    throw new Error('The query returns no more rows than its limit');
  }
  const from = start.kind === 'scan' ? 1 : order.indexOf(start.before);
  const upTo = (tuple: Tuple, m: number): boolean => atMost(key(tuple, m), key(stop, m));
  const first = table(data, order[0] ?? '');

  let scanned = 0;
  if (start.kind === 'scan') {
    const scan = start.scan;
    if (scan.access === 'seq') {
      scanned = rowOf(stop, first.name) + 1;
    } else {
      const column = indexColumn(data, scan);
      scanned = rowNumbers(first).filter(
        (row) => passes(data, first.name, row, column) && upTo({ [first.name]: row }, 1),
      ).length;
    }
  }

  const rows = order
    .slice(from - 1)
    .map(
      (_, j) => joinRows(data, order.slice(0, from + j)).filter((t) => upTo(t, from + j)).length,
    );

  const steps = order.slice(from).map((name, i) => {
    const outer = order.slice(0, from + i);
    const predicate = joinPredicate(level, outer, name);
    if (predicate === undefined) {
      throw new Error(`No predicate joins ${name}`);
    }
    const [left, right] = predicate;
    const t = table(data, name);
    const onColumn = t.indexes.filter((index) => index.column === right.column);
    const outerRows = joinRows(data, outer);
    const fetched = onColumn.map((index) => ({
      index: index.name,
      fetched: outerRows
        .flatMap((tuple) =>
          rowNumbers(t)
            .filter((row) => value(data, name, row, right.column) === valueAt(data, tuple, left))
            .map((row) => ({ ...tuple, [name]: row })),
        )
        .filter((tuple) => upTo(tuple, from + i + 1)).length,
    }));
    const stopRow = rowOf(stop, name);
    const place = rowNumbers(t).filter((row) => passes(data, name, row) && row <= stopRow).length;
    const v = value(data, name, stopRow, right.column);
    const upToValue = (row: number): boolean => value(data, name, row, right.column) <= v;
    const merge =
      need.steps[i]?.merge === true
        ? {
            rows: rowNumbers(t).filter((row) => passes(data, name, row) && upToValue(row)).length,
            scanned: t.storedOrder === right.column ? rowNumbers(t).filter(upToValue).length : null,
            indexes: onColumn.map((index) => ({
              index: index.name,
              matched: rowNumbers(t).filter(
                (row) => passes(data, name, row, right.column) && upToValue(row),
              ).length,
            })),
          }
        : null;
    return { table: name, fetched, place, merge };
  });

  return {
    order,
    start: start.kind === 'scan' ? { kind: 'scan', scan: start.scan, scanned } : start,
    rows,
    steps,
  };
}

/** The different values of the GROUP BY keys in the rows of the join of every table. */
function groupsOf(data: Dataset, groupBy: GroupBy): number {
  const rows = joinRows(
    data,
    data.tables.map(({ name }) => name),
  );
  return new Set(rows.map((tuple) => groupBy.keys.map((ref) => keyValue(data, tuple, ref)).join()))
    .size;
}

/** The level file the authoring pipeline would write for `data`. */
export function levelFrom(data: Dataset): Level {
  const tables = levelTables(data);
  const sets = connectedSets({ tables, joins: data.joins });
  const placeholder: Plan = { first: { table: tables[0]?.name ?? '', access: 'seq' }, steps: [] };
  const base: Level = {
    format:
      data.groupBy !== undefined
        ? 5
        : hasSubquery(data)
          ? 4
          : hasTwoColumns(data)
            ? 3
            : data.limit === undefined
              ? 1
              : 2,
    id: 'dataset',
    title: 'Dataset',
    story: ['Generated.'],
    sql: 'SELECT 1',
    tables,
    joins: data.joins,
    orderBy: data.orderBy,
    ...(data.limit === undefined ? {} : { limit: data.limit }),
    ...(data.groupBy === undefined ? {} : { groupBy: data.groupBy }),
    locks: [],
    cardinalities: {
      scans: data.tables.map((t) => ({
        table: t.name,
        filtered: rowNumbers(t).filter((row) => passes(data, t.name, row)).length,
        ...(t.subquery === 'exists' ? { unique: joinRows(data, [t.name]).length } : {}),
        indexes: t.indexes.map((index) => measureIndex(data, t, index)),
      })),
      joins: sets
        .filter((set) => set.length > 1)
        .map((set) => ({ tables: set, rows: joinRows(data, set).length })),
      lookups: sets.flatMap((outer) =>
        data.tables.flatMap((t) => {
          // No plan starts from the table of a NOT EXISTS.
          const [only = ''] = outer;
          const absent = outer.length === 1 && table(data, only).subquery === 'notExists';
          const predicates =
            absent || outer.includes(t.name)
              ? []
              : joinPredicates({ joins: data.joins }, outer, t.name);
          return t.indexes.flatMap((index) => {
            const find = lookUp(data, t, index, predicates);
            if (find === null) return [];
            const fetched = joinRows(data, outer).flatMap((tuple) =>
              t.subquery === undefined
                ? find(tuple)
                : upToMatch(data, t.name, find(tuple), tuple, predicates),
            );
            const visits = saysCovers(data) && covers(data, t, index);
            return {
              outer,
              index: index.name,
              fetched: fetched.length,
              ...(visits ? { visits: changedIn(t, fetched) } : {}),
            };
          });
        }),
      ),
      ...(hasSubquery(data)
        ? {
            searches: sets.flatMap((outer) =>
              data.tables.flatMap((t) => {
                if (t.subquery === undefined || outer.includes(t.name)) return [];
                const predicates = joinPredicates({ joins: data.joins }, outer, t.name);
                if (predicates.length === 0) return [];
                const rows = rowNumbers(t).filter((row) => passes(data, t.name, row));
                const compared = joinRows(data, outer).flatMap((tuple) =>
                  upToMatch(data, t.name, rows, tuple, predicates),
                );
                return { outer, table: t.name, compared: compared.length };
              }),
            ),
          }
        : {}),
      ...(data.limit === undefined ? {} : { stops: [] }),
      ...(data.groupBy === undefined ? {} : { groups: groupsOf(data, data.groupBy) }),
    },
    optimizer: {
      postgres: '18.1',
      settings: {},
      plan: placeholder,
      explain: explainOf(placeholder),
    },
    costs: { best: 0, optimizer: 0, bestPlan: placeholder },
    explanation: ['Generated.'],
  };
  const limit = data.limit;
  const measured: Level =
    limit === undefined
      ? base
      : {
          ...base,
          cardinalities: {
            ...base.cardinalities,
            stops: neededStops(base).map((need) => measureStop(data, base, need, limit)),
          },
        };
  // The last plan in enumeration order stands in for PostgreSQL's.
  const chosen = enumeratePlans(measured).at(-1) ?? placeholder;
  const best = bestPlan(measured);
  return {
    ...measured,
    optimizer: { ...measured.optimizer, plan: chosen, explain: explainOf(chosen) },
    costs: {
      best: best.cost.total,
      optimizer: planCost(measured, chosen).total,
      bestPlan: best.plan,
    },
  };
}

/** A cost slot, in the order the engine lists its operators. */
class Slots {
  readonly costs: number[] = [];

  add(): (cost: number) => void {
    const slot = this.costs.length;
    this.costs.push(0);
    return (cost) => {
      this.costs[slot] = (this.costs[slot] ?? 0) + cost;
    };
  }
}

/** Equal columns, and order on one as order on all, as the cost model says. */
class Orders {
  private readonly classes: string[][] = [];

  private of(column: string): string[] {
    return this.classes.find((set) => set.includes(column)) ?? [column];
  }

  merge(a: string, b: string): void {
    const merged = [...new Set([...this.of(a), ...this.of(b)])];
    for (const set of [this.of(a), this.of(b)]) {
      const i = this.classes.indexOf(set);
      if (i !== -1) {
        this.classes.splice(i, 1);
      }
    }
    this.classes.push(merged);
  }

  has(order: readonly string[], ref: ColumnRef): boolean {
    return order.some((one) => this.of(one).includes(`${ref.table}.${ref.column}`));
  }
}

/**
 * Runs `plan` over the rows. Operators pull one row at a time, and a LIMIT
 * stops pulling at its k-th row. Returns each operator's cost.
 */
export function simulate(data: Dataset, plan: Plan): { costs: number[]; total: number } {
  const slots = new Slots();
  const orders = new Orders();
  const level = { joins: data.joins };

  /** What a match costs: 1 from an index that covers the query, if its page is unchanged. */
  const matchCost = (t: DataTable, index: DataIndex, row: number, visit: number): number =>
    saysCovers(data) && covers(data, t, index) && t.changed?.includes(row) !== true ? 1 : visit;

  /** A scan of `scan`, in its access order, with the columns its output is in order of. */
  function scanOf(s: Scan) {
    const t = table(data, s.table);
    const charge = slots.add();
    if (s.access === 'seq') {
      const entries = rowNumbers(t).map((row) => ({ row, unit: 1 }));
      return {
        name: t.name,
        entries,
        charge,
        order: t.storedOrder === null ? [] : [`${t.name}.${t.storedOrder}`],
        pair: null,
      };
    }
    const index = dataIndex(data, s);
    const columns = columnsOf(index);
    const at = (row: number) => columns.map((column) => value(data, t.name, row, column));
    const visit = t.storedOrder === index.column ? 1 : RANDOM_ACCESS;
    // Walks the part of the index that the first column's filter leaves.
    const walked = rowNumbers(t)
      .filter((row) => passes(data, t.name, row, index.column))
      .sort((a, b) => compare([...at(a), a], [...at(b), b]));
    const matches = walked.filter((row) => columns.every((c) => passes(data, t.name, row, c)));
    const kinds = columns.map((column) => filterKind(t, column));
    if (kinds.length === 2 && kinds[1] !== null && kinds[0] !== '=' && kinds[0] !== 'in') {
      // A skip scan looks up each new value of the first column, or reads on
      // past every entry that does not match, whichever is cheaper.
      let jumps = 0;
      let readOn = 0;
      let last: number | undefined;
      for (const row of walked) {
        const lead = value(data, t.name, row, index.column);
        if (lead !== last) jumps += RANDOM_ACCESS;
        if (!matches.includes(row)) readOn += 1;
        last = lead;
      }
      charge(Math.min(jumps, readOn));
    }
    const ordered = kinds[0] === '=' ? columns : [index.column];
    for (const column of ordered) {
      const values = matches.map((row) => value(data, t.name, row, column));
      if (values.some((v, i) => v < (values[i - 1] ?? v))) {
        throw new Error(`An index scan of ${index.name} is not in order of ${column}`);
      }
    }
    return {
      name: t.name,
      entries: matches.map((row) => ({ row, unit: matchCost(t, index, row, visit) })),
      charge,
      order: ordered.map((column) => `${t.name}.${column}`),
      // An index on two columns returns its rows in order of both.
      pair: index.second === undefined ? null : columns.map((column) => `${t.name}.${column}`),
    };
  }

  function* stream(source: ReturnType<typeof scanOf>): Generator<Tuple> {
    for (const { row, unit } of source.entries) {
      source.charge(unit);
      if (passes(data, source.name, row)) {
        yield { [source.name]: row };
      }
    }
  }

  function* sorted(
    input: Iterable<Tuple>,
    ref: ColumnRef,
    tables: readonly string[],
    charge: (cost: number) => void,
  ) {
    const all = [...input];
    charge(all.length * ceilLog2(all.length));
    const key = (t: Tuple) => [valueAt(data, t, ref), ...tables.map((name) => rowOf(t, name))];
    yield* all.sort((a, b) => compare(key(a), key(b)));
  }

  const first = scanOf(plan.first);
  let top: Iterable<Tuple> = stream(first);
  let order = first.order;
  let pair = first.pair;
  const tables = [plan.first.table];
  if (table(data, first.name).subquery !== undefined) {
    // The plan starts from a subquery: each new set of join values passes once.
    const charge = slots.add();
    const input = top;
    const columns = joinColumns(data, first.name);
    top = (function* () {
      const rows: number[] = [];
      for (const tuple of input) {
        charge(1);
        rows.push(rowOf(tuple, first.name));
      }
      for (const row of uniqueRows(data, first.name, rows, columns)) yield { [first.name]: row };
    })();
    order = [];
    pair = null;
  }

  for (const step of plan.steps) {
    const name = step.join === 'indexNestedLoop' ? step.table : step.scan.table;
    // One predicate, or two on different columns. A merge join is in order of
    // the first; every one must hold for a row to join.
    const predicates = joinPredicates(level, tables, name);
    const [predicate] = predicates;
    if (predicate === undefined) {
      throw new Error(`No predicate joins ${name}`);
    }
    const [left, right] = predicate;
    const outer = top;
    const outerTables = [...tables];
    tables.push(name);
    const match = (tuple: Tuple, row: number) =>
      predicates.every(([l, r]) => value(data, name, row, r.column) === valueAt(data, tuple, l));

    const { subquery } = table(data, name);
    /**
     * Joins `tuple` to the candidates that match. For a subquery's table, it
     * stops at the first, and says only whether there was one.
     */
    function* joined(tuple: Tuple, candidates: Iterable<number>): Generator<Tuple> {
      let found = false;
      for (const row of candidates) {
        if (!passes(data, name, row) || !match(tuple, row)) continue;
        if (subquery === undefined) {
          yield { ...tuple, [name]: row };
        } else {
          found = true;
          break;
        }
      }
      if (subquery !== undefined && found === (subquery === 'exists')) {
        yield { ...tuple, [name]: -1 };
      }
    }
    /** Charges for each of `rows` as it is read. */
    function* read(rows: readonly number[], charge: (row: number) => void): Generator<number> {
      for (const row of rows) {
        charge(row);
        yield row;
      }
    }

    let join: Generator<Tuple>;
    if (step.join === 'indexNestedLoop') {
      const charge = slots.add();
      const t = table(data, name);
      // The index finds the rows that match on its columns; anything else is
      // checked on each one it fetches.
      const index = dataIndex(data, { table: name, access: 'index', index: step.index });
      const find = lookUp(data, t, index, predicates);
      if (find === null) {
        throw new Error(`${step.index} cannot look up the join columns of ${name}`);
      }
      join = (function* () {
        for (const tuple of outer) {
          charge(RANDOM_ACCESS);
          yield* joined(
            tuple,
            read(find(tuple), (row) => {
              charge(matchCost(t, index, row, RANDOM_ACCESS));
            }),
          );
        }
      })();
    } else {
      const inner = scanOf(step.scan);
      if (step.join === 'merge') {
        const sortLeft = !orders.has(order, left) ? slots.add() : null;
        const sortRight = !orders.has(inner.order, right) ? slots.add() : null;
        const charge = slots.add();
        const leftInput = sortLeft === null ? outer : sorted(outer, left, outerTables, sortLeft);
        // The inner input in join column order: rows touched, and whether each passes.
        const innerEntries =
          sortRight === null ? inner.entries.map((entry) => ({ ...entry, paid: false })) : [];
        join = (function* () {
          let entries = innerEntries;
          if (sortRight !== null) {
            const rows = [...stream(inner)].map((t) => rowOf(t, name));
            sortRight(rows.length * ceilLog2(rows.length));
            entries = rows
              .sort((a, b) =>
                compare(
                  [value(data, name, a, right.column), a],
                  [value(data, name, b, right.column), b],
                ),
              )
              .map((row) => ({ row, unit: 0, paid: true }));
          }
          let next = 0;
          const group: number[] = [];
          /** Reads the inner input up to the join value `v`. */
          const readTo = (v: number) => {
            for (; next < entries.length; next += 1) {
              const entry = entries[next];
              if (entry === undefined || value(data, name, entry.row, right.column) > v) {
                return;
              }
              inner.charge(entry.unit);
              if (passes(data, name, entry.row)) {
                charge(1);
                group.push(entry.row);
              }
            }
          };
          for (const tuple of leftInput) {
            charge(1);
            readTo(valueAt(data, tuple, left));
            yield* joined(
              tuple,
              [...group].sort((a, b) => a - b),
            );
          }
          readTo(Infinity);
        })();
        order = [`${left.table}.${left.column}`];
        if (sortLeft !== null) pair = null;
      } else {
        const charge = slots.add();
        const isHash = step.join === 'hash';
        join = (function* () {
          // Read in full before the first row: the hash table, or the nested loop's inner input.
          const rows = [...stream(inner)].map((t) => rowOf(t, name)).sort((a, b) => a - b);
          if (isHash) {
            charge(rows.length);
          }
          for (const tuple of outer) {
            if (isHash) {
              charge(1);
            }
            yield* joined(
              tuple,
              read(rows, () => {
                if (!isHash) charge(1);
              }),
            );
          }
        })();
        if (isHash) {
          order = [];
          pair = null;
        }
      }
    }
    // The rows a NOT EXISTS leaves have no match, so nothing is equal in them.
    for (const [l, r] of subquery === 'notExists' ? [] : predicates) {
      orders.merge(`${l.table}.${l.column}`, `${r.table}.${r.column}`);
    }
    const chargeOutput = slots.add();
    const output = join;
    top = (function* () {
      for (const tuple of output) {
        chargeOutput(1);
        yield tuple;
      }
    })();
  }

  if (data.groupBy !== undefined) {
    const both = pair ?? [];
    group(
      data,
      data.groupBy,
      plan,
      top,
      slots,
      (keys) =>
        // In order of the keys, each on its own, or of both from an index on two.
        keys.length > 0 &&
        (keys.every((key) => orders.has(order, key)) ||
          (keys.length === 2 && keys.every((key, i) => orders.has([both[i] ?? ''], key)))),
    );
    const costs = slots.costs;
    return { costs, total: costs.reduce((sum, cost) => sum + cost, 0) };
  }

  const limit = data.limit ?? Infinity;
  let output: Iterable<Tuple> = top;
  if (data.orderBy !== null && !orders.has(order, data.orderBy)) {
    const charge = slots.add();
    const all = [...top];
    const keep = Math.min(all.length, 2 * limit);
    charge(all.length * ceilLog2(keep));
    output = all;
  }
  // The Limit asks for one row at a time and stops asking after the k-th.
  const rows = output[Symbol.iterator]();
  for (let taken = 0; taken < limit && rows.next().done !== true; taken += 1);
  const costs = slots.costs;
  return { costs, total: costs.reduce((sum, cost) => sum + cost, 0) };
}

/**
 * Groups the rows of `input` as `plan` says, charging each operator, and
 * checks that the rows really are in the order that `inOrder` says they are.
 */
function group(
  data: Dataset,
  groupBy: GroupBy,
  plan: Plan,
  input: Iterable<Tuple>,
  slots: Slots,
  inOrder: (keys: readonly GroupKey[]) => boolean,
): void {
  const { keys, ordered } = groupBy;
  const columns = keys.some(({ divideBy }) => divideBy !== undefined) ? [] : keys;
  const reversed = [...columns].reverse();
  const forward = inOrder(columns);
  const backward = columns.length === 2 && inOrder(reversed);
  const keyOf = (refs: readonly GroupKey[]) => (tuple: Tuple) =>
    refs.map((ref) => keyValue(data, tuple, ref));
  const sortedBy = (refs: readonly GroupKey[], tuples: readonly Tuple[]): boolean =>
    tuples.every((tuple, i) => {
      const previous = tuples[i - 1];
      return previous === undefined || atMost(keyOf(refs)(previous), keyOf(refs)(tuple));
    });
  const sortRows = plan.aggregate === 'sorted' && !forward && !backward ? slots.add() : null;
  const charge = slots.add();
  let rows = [...input];
  const groups = new Set(rows.map((tuple) => keyOf(keys)(tuple).join())).size;
  if (sortRows !== null) {
    sortRows(rows.length * ceilLog2(rows.length));
    rows = [...rows].sort((a, b) => compare(keyOf(keys)(a), keyOf(keys)(b)));
  } else if (plan.aggregate === 'sorted' && !sortedBy(forward ? columns : reversed, rows)) {
    throw new Error('The rows are not in the order the cost model says they are');
  }
  if (plan.aggregate === 'sorted') {
    // A sorted aggregate finishes a group each time a key changes.
    const runs = rows.filter((tuple, i) => {
      const previous = rows[i - 1];
      return previous === undefined || keyOf(keys)(previous).join() !== keyOf(keys)(tuple).join();
    }).length;
    if (runs !== groups) {
      throw new Error(
        `The sorted aggregate found ${String(runs)} runs for ${String(groups)} groups`,
      );
    }
  }
  charge(rows.length);
  // The groups of a hash aggregate come in no order, and those of a sorted one
  // in the order of their input.
  if (ordered && (plan.aggregate === 'hash' || (sortRows === null && !forward))) {
    slots.add()(groups * ceilLog2(groups));
  }
}

/**
 * The rows a level spec generates, as a dataset. Its columns must be integers,
 * and its filters `<=`, `=` or IN on a column, which is all this measurer knows.
 */
export function datasetOf(spec: Spec): Dataset {
  const data = generate(spec);
  const { select, filters, joins, orderBy, limit } = spec.level;
  return {
    tables: spec.tables.map((table, i) => ({
      name: table.name,
      ...subqueryField(spec, table.name),
      columns: data[i]?.columns ?? [],
      rows: (data[i]?.rows ?? []).map((row) =>
        row.map((value) => {
          if (typeof value !== 'number')
            throw new Error(`${table.name} has a value that is not a number`);
          return value;
        }),
      ),
      storedOrder: table.order === 'shuffled' ? null : table.order,
      indexes: table.indexes.map(({ name, column, second }) => ({
        name,
        column,
        ...(second === undefined ? {} : { second }),
      })),
      filters: filters
        .filter((filter) => filter.table === table.name)
        .map((filter) => {
          const { column, op } = filter;
          const values = (op === 'in' ? filter.values : [filter.value]).map(Number);
          const [first = NaN] = values;
          if (filter.expression !== undefined || values.some((value) => Number.isNaN(value))) {
            throw new Error(`The filter on ${table.name}.${column} is not on integers`);
          }
          if (op === '<=') return { column, atMost: first };
          if (op === '=' || op === 'in') return { column, oneOf: values };
          throw new Error(`The filter on ${table.name}.${column} has ${op}`);
        }),
    })),
    joins,
    orderBy,
    ...(select === undefined ? {} : { select }),
    ...groupByField(spec),
    ...(limit === undefined ? {} : { limit }),
  };
}
