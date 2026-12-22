/**
 * Level validation: the rules in docs/level-format.md that the JSON Schema
 * cannot express. The level must already match the schema.
 */
import { joinPredicates, planCost } from './cost.ts';
import { canLookUp, indexColumns, isSkipScan, noLookUp } from './indexes.ts';
import type { ColumnRef, ExplainNode, Level, Plan, Scan, Stop, Table } from './level.ts';
import { allowedByLocks, bestPlan, joinOrder } from './plans.ts';
import { Counts, neededStops, stopKey, type NeededStep, type NeededStop } from './stops.ts';

export interface LevelError {
  /** The rule's number in docs/level-format.md. */
  readonly rule: number;
  readonly message: string;
}

const key = (ref: ColumnRef): string => `${ref.table}.${ref.column}`;

/**
 * The most common combinations a statistics object can have when its target
 * is the default: authoring sets `default_statistics_target` to 10,000, the
 * largest target PostgreSQL allows (ADR 0010).
 */
const DEFAULT_TARGET = 10_000;

/** How far a sum of shares may go above 1 from rounding. */
const ROUNDING = 1e-9;
const setKey = (tables: readonly string[]): string => [...tables].sort().join(', ');

/** The column types a GROUP BY key can divide (ADR 0009, rule 5). */
const INTEGERS: readonly string[] = ['smallint', 'integer', 'bigint'];
/** The column types that `sum` and `avg` read. */
const NUMBERS: readonly string[] = [...INTEGERS, 'numeric', 'real', 'double precision'];

/** The columns a GROUP BY uses: its keys and what its aggregates read. */
const groupColumns = (groupBy: Level['groupBy']): ColumnRef[] => [
  ...(groupBy?.keys ?? []),
  ...(groupBy?.aggregates ?? []).flatMap(({ column }) => (column === undefined ? [] : [column])),
];

/** The columns equal to `column` in the result of every join, `column` included. */
function equalColumns(level: Pick<Level, 'joins'>): (column: string) => ReadonlySet<string> {
  const classes = new Map<string, ReadonlySet<string>>();
  const of = (column: string): ReadonlySet<string> => classes.get(column) ?? new Set([column]);
  for (const { left, right } of level.joins) {
    const merged = new Set([...of(key(left)), ...of(key(right))]);
    for (const column of merged) {
      classes.set(column, merged);
    }
  }
  return of;
}

/** The values that appear more than once, each once. */
function repeated(values: readonly string[]): string[] {
  return [...new Set(values.filter((value, i) => values.indexOf(value) !== i))];
}

/** Every subset of `names`, the empty one first. */
function subsets(names: readonly string[]): string[][] {
  const all: string[][] = [[]];
  for (const name of names) {
    for (const subset of [...all]) {
      all.push([...subset, name]);
    }
  }
  return all;
}

/** Whether the level's predicates between `names` connect all of them. */
function connected(level: Pick<Level, 'joins'>, names: readonly string[]): boolean {
  const reached = new Set(names.slice(0, 1));
  let grew = true;
  while (grew) {
    grew = false;
    for (const { left, right } of level.joins) {
      if (
        names.includes(left.table) &&
        names.includes(right.table) &&
        reached.has(left.table) !== reached.has(right.table)
      ) {
        reached.add(left.table);
        reached.add(right.table);
        grew = true;
      }
    }
  }
  return names.every((name) => reached.has(name));
}

/**
 * Every set of the level's tables that its join predicates connect, single
 * tables included, with each set in the order of `level.tables`.
 */
export function connectedSets(level: {
  readonly tables: readonly { readonly name: string }[];
  readonly joins: Level['joins'];
}): string[][] {
  return subsets(level.tables.map(({ name }) => name)).filter(
    (set) => set.length > 0 && connected(level, set),
  );
}

class Validator {
  readonly errors: LevelError[] = [];
  private readonly level: Level;

  constructor(level: Level) {
    this.level = level;
  }

  add(rule: number, message: string): void {
    this.errors.push({ rule, message });
  }

  table(name: string): Table | undefined {
    return this.level.tables.find((table) => table.name === name);
  }

  /** Rule 1: names are unique. */
  names(): void {
    for (const name of repeated(this.level.tables.map((table) => table.name))) {
      this.add(1, `The table ${name} is defined more than once`);
    }
    for (const table of this.level.tables) {
      for (const name of repeated(table.columns.map((column) => column.name))) {
        this.add(1, `The column ${table.name}.${name} is defined more than once`);
      }
    }
    for (const index of this.level.tables.flatMap((table) => table.indexes)) {
      if (index.second?.column === index.column) {
        this.add(1, `The index ${index.name} has the column ${index.column} twice`);
      }
    }
    const indexes = this.level.tables.flatMap((table) => table.indexes.map(({ name }) => name));
    for (const name of repeated(indexes)) {
      this.add(1, `The index ${name} is defined more than once`);
    }
  }

  /** Rule 2: references resolve. Cardinalities are rule 4 and plans rule 5. */
  references(): void {
    const column = (where: string, ref: ColumnRef): void => {
      if (this.table(ref.table)?.columns.some(({ name }) => name === ref.column) !== true) {
        this.add(2, `${where} names ${key(ref)}, which is not a column`);
      }
    };
    for (const table of this.level.tables) {
      if (table.storedOrder !== null) {
        column(`The stored order of ${table.name}`, {
          table: table.name,
          column: table.storedOrder,
        });
      }
      for (const index of table.indexes) {
        for (const name of indexColumns(index)) {
          column(`The index ${index.name}`, { table: table.name, column: name });
        }
      }
    }
    for (const { left, right } of this.level.joins) {
      column(`The join predicate ${key(left)} = ${key(right)}`, left);
      column(`The join predicate ${key(left)} = ${key(right)}`, right);
    }
    if (this.level.orderBy !== null) {
      column('ORDER BY', this.level.orderBy);
    }
    for (const ref of this.level.groupBy?.keys ?? []) {
      column('A GROUP BY key', ref);
    }
    for (const { fn, column: ref } of this.level.groupBy?.aggregates ?? []) {
      if (ref !== undefined) {
        column(`The aggregate ${fn}`, ref);
      }
    }
    for (const lock of this.level.locks) {
      if (lock.kind === 'joinOrder') {
        for (const name of lock.tables.filter((table) => this.table(table) === undefined)) {
          this.add(2, `A join order lock names ${name}, which is not a table`);
        }
      } else if (lock.kind === 'access') {
        const error = this.scanError(lock.scan);
        if (error !== undefined) {
          this.add(2, `An access lock ${error}`);
        }
      }
    }
  }

  /** Why `scan` does not resolve, or undefined if it does. */
  scanError(scan: Scan): string | undefined {
    const table = this.table(scan.table);
    if (table === undefined) {
      return `scans ${scan.table}, which is not a table`;
    }
    if (scan.access === 'index' && !table.indexes.some(({ name }) => name === scan.index)) {
      return `scans ${scan.table} through ${scan.index}, which is not an index on ${scan.table}`;
    }
    return undefined;
  }

  /**
   * Rule 3: the predicates form a tree over the tables, where each joined
   * pair of tables has one predicate, or two on different columns.
   */
  tree(): void {
    const { tables, joins } = this.level;
    for (const { left, right } of joins.filter(({ left, right }) => left.table === right.table)) {
      this.add(3, `The join predicate ${key(left)} = ${key(right)} joins a table to itself`);
    }
    const predicate = ({ left, right }: Level['joins'][number]): string =>
      [key(left), key(right)].sort().join(' = ');
    for (const repeat of repeated(joins.map(predicate))) {
      this.add(3, `The join predicate ${repeat} is listed more than once`);
    }
    const pairs = new Map<string, number>();
    for (const { left, right } of joins) {
      const pair = setKey([left.table, right.table]);
      pairs.set(pair, (pairs.get(pair) ?? 0) + 1);
    }
    for (const [pair, count] of pairs) {
      if (count > 2) {
        this.add(3, `${pair} are joined by ${String(count)} predicates; a join has one or two`);
      } else if (count === 2 && this.level.limit !== undefined) {
        this.add(
          3,
          `${pair} are joined on two columns, but a level with a LIMIT joins each pair of tables on one`,
        );
      }
    }
    if (pairs.size !== tables.length - 1) {
      this.add(
        3,
        `The level has ${String(tables.length)} tables and ${String(pairs.size)} joined pairs of tables; a tree has one fewer pair than tables`,
      );
    }
    if (
      !connected(
        this.level,
        tables.map(({ name }) => name),
      )
    ) {
      this.add(3, 'The join predicates do not connect every table');
    }
  }

  /** Rule 4: every cardinality the cost model needs, once, and no others. */
  cardinalities(): void {
    const { tables, cardinalities } = this.level;
    const sets = connectedSets(this.level);
    // No plan starts from the table of a NOT EXISTS, so nothing is looked up for it alone.
    const outers = sets.filter(
      (set) => set.length > 1 || this.table(set.join())?.subquery !== 'notExists',
    );
    const lookups = outers.flatMap((outer) =>
      tables.flatMap((table) => {
        const columns = outer.includes(table.name)
          ? []
          : joinPredicates(this.level, outer, table.name).map(([, column]) => column.column);
        return table.indexes
          .filter((index) => canLookUp(index, columns))
          .map((index) => `${index.name} after ${setKey(outer)}`);
      }),
    );
    this.entries(
      'cardinalities.scans',
      tables.map(({ name }) => name),
      cardinalities.scans.map(({ table }) => table),
    );
    this.entries(
      'cardinalities.scans',
      tables.flatMap((table) => table.indexes.map((index) => `${table.name} index ${index.name}`)),
      cardinalities.scans.flatMap(({ table, indexes }) =>
        indexes.map(({ index }) => `${table} index ${index}`),
      ),
    );
    this.entries(
      'cardinalities.joins',
      sets.filter((set) => set.length > 1).map(setKey),
      cardinalities.joins.map(({ tables: set }) => setKey(set)),
    );
    this.entries(
      'cardinalities.lookups',
      lookups,
      cardinalities.lookups.map(({ outer, index }) => `${index} after ${setKey(outer)}`),
    );
    this.entries(
      'cardinalities.searches',
      tables.flatMap(({ name, subquery }) =>
        subquery === undefined
          ? []
          : sets
              .filter(
                (outer) =>
                  !outer.includes(name) && joinPredicates(this.level, outer, name).length > 0,
              )
              .map((outer) => `${name} after ${setKey(outer)}`),
      ),
      (cardinalities.searches ?? []).map(({ outer, table }) => `${table} after ${setKey(outer)}`),
    );
  }

  /** Rule 11, where a subquery can be: at the edge of the join tree, without a LIMIT. */
  subqueries(): void {
    const { tables, joins, orderBy, limit } = this.level;
    for (const { name } of tables.filter(({ subquery }) => subquery !== undefined)) {
      const partners = new Set(
        joins.flatMap(({ left, right }) =>
          left.table === name ? [right.table] : right.table === name ? [left.table] : [],
        ),
      );
      if (partners.size !== 1) {
        this.add(
          11,
          `A subquery reads ${name}, so it is joined to one table, not ${String(partners.size)}`,
        );
      }
      for (const partner of partners) {
        if (this.table(partner)?.subquery !== undefined) {
          this.add(
            11,
            `A subquery reads ${name}, so it cannot be joined to ${partner}, which another reads`,
          );
        }
      }
      if (orderBy?.table === name) {
        this.add(11, `ORDER BY names ${key(orderBy)}, which only a subquery reads`);
      }
      if (limit !== undefined) {
        this.add(11, `A subquery reads ${name}, but a level with a LIMIT has no subquery`);
      }
    }
  }

  /** Rule 11, for the counts of a subquery, each within its bounds. Needs rules 1 to 4. */
  searches(): void {
    const { lookups, searches = [] } = this.level.cardinalities;
    const counts = new Counts(this.level);
    for (const { name, subquery, indexes } of this.level.tables) {
      const { filtered: inner, unique } = counts.scan(name);
      if ((subquery === 'exists') !== (unique !== undefined)) {
        this.add(
          11,
          unique === undefined
            ? `The scan count of ${name} has no unique rows, but an EXISTS reads it`
            : `The scan count of ${name} has unique rows, but no EXISTS reads it`,
        );
      } else if (unique !== undefined && (unique > inner || (unique === 0 && inner > 0))) {
        this.add(11, `${name} has ${String(unique)} unique rows among ${String(inner)}`);
      }
      for (const { outer, compared } of searches.filter(({ table }) => table === name)) {
        const where = `${name} after ${setKey(outer)}`;
        const left = counts.rows(outer);
        const joined = counts.rows([...outer, name]);
        if (joined > left) {
          this.add(
            11,
            `${where} returns ${String(joined)} rows, but a subquery only removes rows from ${String(left)}`,
          );
          continue;
        }
        const found = subquery === 'exists' ? joined : left - joined;
        const least = found + (left - found) * inner;
        if (compared < least || compared > left * inner) {
          this.add(
            11,
            `The search of ${where} compares ${String(compared)} rows, not ${String(least)} to ${String(left * inner)}`,
          );
        }
        for (const { index, fetched } of lookups.filter(
          (entry) =>
            indexes.some((index) => index.name === entry.index) &&
            setKey(entry.outer) === setKey(outer),
        )) {
          if (fetched < found) {
            this.add(
              11,
              `The lookup count of ${index} after ${setKey(outer)} is ${String(fetched)}, below the ${String(found)} rows with a match`,
            );
          }
        }
      }
    }
  }

  /**
   * Rule 10, for indexes on two columns: what the level says about an index
   * fits the query, and an index has the counts that its reading needs, each
   * within its bounds. Needs rules 1 to 4.
   */
  indexes(): void {
    const { tables, joins, orderBy, groupBy, cardinalities } = this.level;
    const used = [
      ...joins.flatMap(({ left, right }) => [left, right]),
      ...(orderBy === null ? [] : [orderBy]),
      ...groupColumns(groupBy),
    ];
    const atMost = (where: string, what: string, value: number, most: number): void => {
      if (value > most) {
        this.add(10, `${where} has more ${what}: ${String(value)}, above ${String(most)}`);
      }
    };
    /** `visits`, present exactly when the index covers the query, and at most `read`. */
    const visits = (where: string, covers: boolean, value: number | undefined, read: number) => {
      if (covers !== (value !== undefined)) {
        this.add(
          10,
          covers
            ? `${where} has no visits, but the index covers the query`
            : `${where} has visits, but the index does not cover the query`,
        );
      } else if (value !== undefined) {
        atMost(where, 'visits than rows read', value, read);
      }
    };
    for (const table of tables) {
      for (const index of table.indexes) {
        const covers = index.covers === true;
        for (const ref of used) {
          if (covers && ref.table === table.name && !indexColumns(index).includes(ref.column)) {
            this.add(
              10,
              `The index ${index.name} does not cover the query, which uses ${key(ref)}`,
            );
          }
        }
        if (table.filter === null && index.second?.filters.some((kind) => kind !== null) === true) {
          this.add(10, `The index ${index.name} has a filter, but ${table.name} has none`);
        }
        for (const { index: name, matched, visits: scanned, skip } of cardinalities.scans.flatMap(
          (scan) => scan.indexes,
        )) {
          if (name !== index.name) continue;
          const where = `The scan count of ${name}`;
          visits(where, covers, scanned, matched);
          if (isSkipScan(index) !== (skip !== undefined)) {
            this.add(
              10,
              skip === undefined
                ? `${where} has no skip counts, but the query skips through the index`
                : `${where} has skip counts, but the query does not skip through the index`,
            );
          } else if (skip !== undefined) {
            atMost(where, 'entries than table rows', skip.entries, table.rows);
            atMost(where, 'matches than entries', matched, skip.entries);
            atMost(where, 'groups than entries', skip.groups, skip.entries);
            if (skip.groups === 0 && skip.entries > 0) {
              this.add(10, `${where} has entries but no groups`);
            }
          }
        }
        for (const { outer, index: name, fetched, visits: looked } of cardinalities.lookups) {
          if (name !== index.name) continue;
          visits(`The lookup count of ${name} after ${setKey(outer)}`, covers, looked, fetched);
        }
      }
    }
  }

  /**
   * Rule 13, for a GROUP BY: the keys and aggregates are ones the rules
   * score, the count of groups is within its bounds, every plan groups its
   * rows, and a sorted aggregate never relies on an order that PostgreSQL
   * can't know. The schema keeps a LIMIT, a subquery and `orderBy` out of
   * format 5. Needs rules 1 to 4.
   */
  groupBy(): void {
    const { groupBy, locks, optimizer, costs } = this.level;
    const plans: [string, Plan][] = [
      ['optimizer.plan', optimizer.plan],
      ['costs.bestPlan', costs.bestPlan],
    ];
    if (groupBy === undefined) {
      for (const [where] of plans.filter(([, plan]) => plan.aggregate !== undefined)) {
        this.add(13, `${where} groups its rows, but the query has no GROUP BY`);
      }
      if (locks.some(({ kind }) => kind === 'aggregate')) {
        this.add(13, 'An aggregate lock is set, but the query has no GROUP BY');
      }
      return;
    }
    const { tables, cardinalities } = this.level;
    for (const [where] of plans.filter(([, plan]) => plan.aggregate === undefined)) {
      this.add(13, `${where} does not say how it groups its rows`);
    }

    const equal = equalColumns(this.level);
    const [one, two] = groupBy.keys;
    if (one !== undefined && two !== undefined && equal(key(one)).has(key(two))) {
      this.add(13, `The GROUP BY keys ${key(one)} and ${key(two)} are always equal`);
    }
    // Rule 2 has checked that every key and aggregate names a column.
    const types = new Map<string, string>(
      tables.flatMap(({ name, columns }) =>
        columns.map((column) => [`${name}.${column.name}`, column.type] as const),
      ),
    );
    const type = (ref: ColumnRef): string => String(types.get(key(ref)));
    for (const ref of groupBy.keys.filter(({ divideBy }) => divideBy !== undefined)) {
      if (!INTEGERS.includes(type(ref))) {
        this.add(13, `The GROUP BY key ${key(ref)} divides a ${type(ref)} column, not an integer`);
      }
    }
    for (const { fn, column } of groupBy.aggregates) {
      if (
        column !== undefined &&
        (fn === 'sum' || fn === 'avg') &&
        !NUMBERS.includes(type(column))
      ) {
        this.add(13, `The aggregate ${fn} reads ${key(column)}, a ${type(column)} column`);
      }
    }

    const { groups } = cardinalities;
    const rows = new Counts(this.level).rows(tables.map(({ name }) => name));
    if (groups === undefined) {
      this.add(13, 'cardinalities has no count of the groups');
    } else if (groups > rows || (groups === 0 && rows > 0)) {
      this.add(13, `The query has ${String(groups)} groups of its ${String(rows)} rows`);
    }

    // A seq scan's stored order is one that PostgreSQL never knows, so an
    // index must give it the same order at no greater cost (rule 4).
    const keys = groupBy.keys.map((ref) => equal(key(ref)));
    for (const { name, storedOrder, indexes } of tables) {
      if (
        storedOrder !== null &&
        keys.some((set) => set.has(`${name}.${storedOrder}`)) &&
        !indexes.some(({ column }) => column === storedOrder)
      ) {
        this.add(
          13,
          `${name} is stored in order of ${name}.${storedOrder}, which a GROUP BY key is equal to, but no index starts with it`,
        );
      }
    }
  }

  private entries(field: string, expected: readonly string[], actual: readonly string[]): void {
    for (const entry of expected.filter((entry) => !actual.includes(entry))) {
      this.add(4, `${field} is missing ${entry}`);
    }
    for (const entry of actual.filter((entry) => !expected.includes(entry))) {
      this.add(4, `${field} has an unexpected entry ${entry}`);
    }
    for (const entry of repeated(actual)) {
      this.add(4, `${field} lists ${entry} more than once`);
    }
  }

  /**
   * Rule 4, with a LIMIT: a stop for every stream that a plan stops in, and
   * no others, each with the counts its plans need. Needs rules 1 to 4.
   */
  stops(): void {
    const needed = neededStops(this.level);
    const listed = this.level.cardinalities.stops ?? [];
    this.entries(
      'cardinalities.stops',
      needed.map(({ order, start }) => stopKey(order, start)),
      listed.map(({ order, start }) => stopKey(order, start)),
    );
    for (const stop of listed) {
      const key = stopKey(stop.order, stop.start);
      const need = needed.find(({ order, start }) => stopKey(order, start) === key);
      if (need !== undefined) {
        this.stop(stop, need, `The stop ${key}`);
      }
    }
  }

  /** Rules 4 and 9 for one stop that the level needs. */
  private stop(stop: Stop, need: NeededStop, where: string): void {
    // Each step of the stop, with what the level needs of it.
    const steps = stop.steps.flatMap((step, i) => {
      const needs = need.steps[i];
      return needs?.table === step.table ? [{ step, needs }] : [];
    });
    if (
      steps.length !== need.steps.length ||
      steps.length !== stop.steps.length ||
      stop.rows.length !== steps.length + 1
    ) {
      const expected = need.steps.map(({ table }) => table).join(', ');
      const listed = stop.steps.map(({ table }) => table).join(', ');
      this.add(
        4,
        `${where} needs counts for the start and for the steps [${expected}], but has ${String(stop.rows.length)} row counts and the steps [${listed}]`,
      );
      return;
    }
    /** Checks a count against its value without the limit, if the level needs it. */
    const check = (what: string, value: number, most: number | undefined): void => {
      if (most === undefined) {
        return;
      }
      if (value > most) {
        this.add(
          9,
          `${where}: ${what} is ${String(value)}, more than ${String(most)} without the limit`,
        );
      } else if (value === 0) {
        this.add(9, `${where}: ${what} is 0, but the stop's row is one of them`);
      }
    };

    if (stop.start.kind === 'scan' && need.most.scanned !== null) {
      check('scanned', stop.start.scanned, need.most.scanned);
    }
    const rows = [need.most.rows, ...need.steps.map(({ most }) => most.rows)];
    stop.rows.forEach((count, i) => {
      check(i === 0 ? 'the rows of the start' : `the rows of step ${String(i)}`, count, rows[i]);
    });
    if (stop.rows.at(-1) !== this.level.limit) {
      this.add(
        9,
        `${where}: the last row count is ${String(stop.rows.at(-1))}, not the limit ${String(this.level.limit)}`,
      );
    }

    for (const { step, needs } of steps) {
      const at = `${where}, step ${step.table}`;
      this.entries(
        `${at}, fetched`,
        needs.indexes,
        step.fetched.map(({ index }) => index),
      );
      for (const { index, fetched } of step.fetched) {
        check(
          `fetched through ${index}`,
          fetched,
          needs.most.fetched[needs.indexes.indexOf(index)],
        );
      }
      check(`the place among ${step.table}`, step.place, needs.most.filtered);
      this.merge(at, step.merge, needs, check);
    }
  }

  /** A stop step's merge join counts: present exactly when a plan reads them. */
  private merge(
    at: string,
    merge: Stop['steps'][number]['merge'],
    needs: NeededStep,
    check: (what: string, value: number, most: number | undefined) => void,
  ): void {
    if (merge === null) {
      if (needs.merge) {
        this.add(4, `${at} has no merge join counts, which a plan reads`);
      }
      return;
    }
    if (!needs.merge) {
      this.add(4, `${at} has merge join counts, which no plan reads`);
      return;
    }
    this.entries(
      `${at}, merge indexes`,
      needs.indexes,
      merge.indexes.map(({ index }) => index),
    );
    if (needs.storedInOrder !== (merge.scanned !== null)) {
      this.add(
        4,
        needs.storedInOrder
          ? `${at} has no merge join count of the table's rows, though it is stored in join column order`
          : `${at} counts the table's rows for a merge join, though it is not stored in join column order`,
      );
    }
    check(`the merge join rows of ${needs.table}`, merge.rows, needs.most.filtered);
    if (merge.scanned !== null) {
      check(`the merge join scan of ${needs.table}`, merge.scanned, needs.most.tableRows);
    }
    for (const { index, matched } of merge.indexes) {
      check(
        `the merge join matches of ${index}`,
        matched,
        needs.most.matched[needs.indexes.indexOf(index)],
      );
    }
  }

  /** Rule 5: a plan reads every table once, each joined by a predicate. */
  plan(where: string, plan: Plan): void {
    const fail = (message: string): void => {
      this.add(5, `${where} ${message}`);
    };
    const scan = (scanned: Scan): void => {
      const error = this.scanError(scanned);
      if (error !== undefined) {
        fail(error);
      }
    };
    scan(plan.first);
    if (this.table(plan.first.table)?.subquery === 'notExists') {
      fail(`starts from ${plan.first.table}, which a NOT EXISTS reads`);
    }
    const joined = [plan.first.table];
    for (const step of plan.steps) {
      const table = step.join === 'indexNestedLoop' ? step.table : step.scan.table;
      if (joined.includes(table)) {
        fail(`joins ${table} twice`);
        continue;
      }
      const columns = joinPredicates(this.level, joined, table).map(([, column]) => column.column);
      if (columns.length === 0) {
        fail(`joins ${table} without a join predicate to ${joined.join(', ')}`);
      }
      if (step.join !== 'indexNestedLoop') {
        scan(step.scan);
      } else {
        const index = this.table(table)?.indexes.find(({ name }) => name === step.index);
        if (index === undefined) {
          fail(`looks up ${table} through ${step.index}, which is not an index on ${table}`);
        } else if (columns.length > 0 && !canLookUp(index, columns)) {
          fail(`looks up ${table} through ${index.name}, which ${noLookUp(table, index, columns)}`);
        }
      }
      joined.push(table);
    }
    for (const { name } of this.level.tables.filter(({ name }) => !joined.includes(name))) {
      fail(`does not read ${name}`);
    }
  }

  /**
   * Rule 12, for statistics objects (ADR 0010): each is on different columns
   * of its table, has a unique name, has exactly the lists of its kinds, and
   * its lists fit its columns and its target.
   */
  statistics(): void {
    const all = this.level.tables.flatMap((table) =>
      (table.statistics ?? []).map((statistics) => ({ table, statistics })),
    );
    for (const name of repeated(all.map(({ statistics }) => statistics.name))) {
      this.add(12, `The statistics object ${name} is defined more than once`);
    }
    for (const { table, statistics } of all) {
      const { name, columns, kinds, target, dependencies, mostCommon } = statistics;
      const where = `The statistics object ${name}`;
      for (const column of columns) {
        if (!table.columns.some((defined) => defined.name === column)) {
          this.add(12, `${where} names ${table.name}.${column}, which is not a column`);
        }
      }
      for (const column of repeated(columns)) {
        this.add(12, `${where} has the column ${column} more than once`);
      }
      for (const [kind, list] of [
        ['dependencies', dependencies],
        ['mcv', mostCommon],
      ] as const) {
        if (kinds.includes(kind) !== (list !== null)) {
          this.add(
            12,
            list === null
              ? `${where} has the kind ${kind}, but no list for it`
              : `${where} has a list for the kind ${kind}, which it does not have`,
          );
        }
      }
      for (const { from, to } of dependencies ?? []) {
        const named = [...from, to];
        const dependency = `${from.join(', ')} → ${to}`;
        for (const column of named.filter((column) => !columns.includes(column))) {
          this.add(
            12,
            `${where} has the dependency ${dependency} on ${column}, not one of its columns`,
          );
        }
        if (new Set(named).size !== named.length) {
          this.add(12, `${where} has the dependency ${dependency}, which repeats a column`);
        }
      }
      if (mostCommon === null) continue;
      for (const { values } of mostCommon.filter(
        ({ values }) => values.length !== columns.length,
      )) {
        this.add(
          12,
          `${where} has the combination ${JSON.stringify(values)}, not one value for each of its ${String(columns.length)} columns`,
        );
      }
      const total = mostCommon.reduce((sum, { frequency }) => sum + frequency, 0);
      if (total > 1 + ROUNDING) {
        this.add(12, `${where} has combinations whose shares add up to ${String(total)}, above 1`);
      }
      const most = target ?? DEFAULT_TARGET;
      if (mostCommon.length > most) {
        this.add(
          12,
          `${where} has ${String(mostCommon.length)} combinations, more than its target ${String(most)} allows`,
        );
      }
    }
  }

  /** Rule 6: the stored costs match the engine. Needs rules 1 to 5. */
  costs(): void {
    const { costs, optimizer } = this.level;
    try {
      const best = bestPlan(this.level).cost.total;
      if (costs.best !== best) {
        this.add(6, `costs.best is ${String(costs.best)}, but the best plan costs ${String(best)}`);
      }
      const stored = planCost(this.level, costs.bestPlan).total;
      if (stored !== costs.best) {
        this.add(6, `costs.bestPlan costs ${String(stored)}, not costs.best`);
      }
      const chosen = planCost(this.level, optimizer.plan).total;
      if (costs.optimizer !== chosen) {
        this.add(
          6,
          `costs.optimizer is ${String(costs.optimizer)}, but optimizer.plan costs ${String(chosen)}`,
        );
      }
    } catch (error) {
      // planCost refuses a total above 2^53 - 1.
      this.add(6, (error as Error).message);
    }
  }

  /** Rule 7: the player can always match PostgreSQL. */
  solvable(): void {
    const { costs, optimizer } = this.level;
    if (costs.best > costs.optimizer) {
      this.add(
        7,
        `costs.best (${String(costs.best)}) is above costs.optimizer (${String(costs.optimizer)})`,
      );
    }
    if (!allowedByLocks(this.level, optimizer.plan)) {
      this.add(7, 'The locks do not allow optimizer.plan, so the player cannot match it');
    }
  }

  /** Rule 8: optimizer.explain reads the tables and indexes of optimizer.plan. */
  explain(): void {
    const { plan, explain } = this.level.optimizer;
    const nodes = (node: ExplainNode): ExplainNode[] => [node, ...node.children.flatMap(nodes)];
    const indexes = [
      plan.first,
      ...plan.steps.map((step) => ('scan' in step ? step.scan : step)),
    ].flatMap((part) => ('index' in part ? [part.index] : []));
    const compare = (what: string, inPlan: readonly string[], inExplain: readonly string[]) => {
      for (const name of inPlan.filter((name) => !inExplain.includes(name))) {
        this.add(8, `optimizer.plan uses the ${what} ${name}, but optimizer.explain does not`);
      }
      for (const name of new Set(inExplain.filter((name) => !inPlan.includes(name)))) {
        this.add(8, `optimizer.explain uses the ${what} ${name}, but optimizer.plan does not`);
      }
    };
    compare(
      'table',
      joinOrder(plan),
      nodes(explain).flatMap(({ relation }) => (relation === null ? [] : [relation])),
    );
    compare(
      'index',
      indexes,
      nodes(explain).flatMap(({ index }) => (index === null ? [] : [index])),
    );
  }
}

/**
 * Every rule of docs/level-format.md that `level` breaks, in rule order; empty
 * if it is valid. The costs are checked only if rules 1 to 5 pass.
 */
export function validateLevel(level: Level): LevelError[] {
  const validator = new Validator(level);
  validator.names();
  validator.references();
  validator.tree();
  validator.cardinalities();
  validator.subqueries();
  if (validator.errors.length === 0) {
    validator.stops();
    validator.indexes();
    validator.searches();
    validator.groupBy();
  }
  validator.plan('optimizer.plan', level.optimizer.plan);
  validator.plan('costs.bestPlan', level.costs.bestPlan);
  if (validator.errors.length === 0) {
    validator.costs();
  }
  validator.solvable();
  validator.explain();
  validator.statistics();
  return validator.errors;
}
