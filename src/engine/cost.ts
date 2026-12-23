/**
 * The "rows touched" cost model from docs/cost-model.md, ADR 0002, for a
 * query with a LIMIT ADR 0006, for indexes on two columns ADR 0007, for
 * EXISTS and NOT EXISTS ADR 0008, and for GROUP BY ADR 0009.
 *
 * planCost scores one plan from the level's true cardinalities and returns the
 * cost of every operator, so the game can show the breakdown. It checks only
 * what it needs to compute the cost; full plan validation is separate.
 */
import { canLookUp, isSkipScan, noLookUp, pairOrder, scanOrder } from './indexes.ts';
import type {
  AggregateMethod,
  ColumnRef,
  GroupBy,
  GroupKey,
  Index,
  IndexCardinality,
  JoinMethod,
  Level,
  Plan,
  Scan,
  ScanCardinality,
  ScoredTable,
  Scoring,
  Step,
  Stop,
  StopStart,
  StopStep,
} from './level.ts';
import { ceilLog2 } from './math.ts';

/** An index lookup jumps to a random place: PostgreSQL's random_page_cost. */
export const RANDOM_ACCESS = 4;

export type SortReason = 'mergeLeft' | 'mergeRight' | 'orderBy';

/**
 * One operator of a costed plan. `rows` is what the operator outputs. Under a
 * LIMIT, `stopped` marks an operator that stopped before the end of its input,
 * and `rows` and `cost` count only what it did before the stop.
 */
export type Operator = (
  | {
      readonly kind: 'seqScan';
      readonly table: string;
      readonly rows: number;
      readonly cost: number;
    }
  | {
      readonly kind: 'indexScan';
      readonly table: string;
      readonly index: string;
      /** The table is stored in the index's order, so the lookups read in order. */
      readonly inOrder: boolean;
      /** It skips from one value of the index's first column to the next (ADR 0007, rule 3). */
      readonly skips?: true;
      /** The index has every column needed, so it visits the table only where it must (rule 5). */
      readonly indexOnly?: true;
      readonly rows: number;
      readonly cost: number;
    }
  | {
      /** Makes the rows of an EXISTS unique, to start a plan from them (ADR 0008, rule 5). */
      readonly kind: 'unique';
      readonly table: string;
      readonly rows: number;
      readonly cost: number;
    }
  | {
      readonly kind: 'join';
      readonly method: JoinMethod;
      /** The tables joined so far, including this step's table. */
      readonly tables: readonly string[];
      /** An index nested loop whose index has every column needed (ADR 0007, rule 7). */
      readonly indexOnly?: true;
      readonly rows: number;
      readonly cost: number;
    }
  | {
      readonly kind: 'joinOutput';
      readonly tables: readonly string[];
      readonly rows: number;
      readonly cost: number;
    }
  | {
      readonly kind: 'sort';
      readonly reason: SortReason;
      readonly column: ColumnRef;
      readonly rows: number;
      readonly cost: number;
      /** A sort under the LIMIT keeps only this many rows (ADR 0006, rule 6). */
      readonly keep?: number;
    }
  | {
      /**
       * A sort by the keys of the GROUP BY, in their order (ADR 0009, rule 3):
       * of the rows under a sorted aggregate, or of the groups for ORDER BY.
       */
      readonly kind: 'groupSort';
      readonly reason: 'groupBy' | 'orderBy';
      readonly keys: readonly GroupKey[];
      readonly rows: number;
      readonly cost: number;
    }
  | {
      /** Groups the rows: `rows` is the number of groups (ADR 0009, rule 3). */
      readonly kind: 'aggregate';
      readonly method: AggregateMethod;
      readonly rows: number;
      readonly cost: number;
    }
) & { readonly stopped?: true };

export interface PlanCost {
  readonly operators: readonly Operator[];
  readonly total: number;
}

const key = (ref: ColumnRef): string => `${ref.table}.${ref.column}`;

function find<T>(items: readonly T[], match: (item: T) => boolean, what: string): T {
  const found = items.find(match);
  if (found === undefined) {
    throw new Error(`The level has no ${what}`);
  }
  return found;
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((name) => b.includes(name));

/**
 * Columns known to be equal in every row so far, from the join predicates
 * applied. Order on one column of a class is order on all of them.
 */
class EqualColumns {
  private readonly classes = new Map<string, ReadonlySet<string>>();

  of(column: string): ReadonlySet<string> {
    return this.classes.get(column) ?? new Set([column]);
  }

  merge(a: string, b: string): void {
    const merged = new Set([...this.of(a), ...this.of(b)]);
    for (const column of merged) {
      this.classes.set(column, merged);
    }
  }
}

/**
 * Every join predicate between `tables` and the table `next`, in the level's
 * order, each as [column of `tables`, column of `next`]. The join tree joins
 * `next` to one of `tables`, on one column or two (docs/level-format.md,
 * rule 3), so this has none, one or two.
 */
export function joinPredicates(
  level: Pick<Level, 'joins'>,
  tables: readonly string[],
  next: string,
): (readonly [ColumnRef, ColumnRef])[] {
  return level.joins.flatMap(({ left, right }): (readonly [ColumnRef, ColumnRef])[] => {
    if (tables.includes(left.table) && right.table === next) return [[left, right]];
    if (tables.includes(right.table) && left.table === next) return [[right, left]];
    return [];
  });
}

/**
 * The first join predicate between `tables` and the table `next`, as
 * [column of `tables`, column of `next`], or undefined if there is none. A
 * merge join is in order of this one.
 */
export function joinPredicate(
  level: Pick<Level, 'joins'>,
  tables: readonly string[],
  next: string,
): readonly [ColumnRef, ColumnRef] | undefined {
  return joinPredicates(level, tables, next)[0];
}

/**
 * A scan as a plan reads it, from the tables and indexes alone: shaping a
 * plan reads no counts, so the game can show a plan's shape before a run.
 */
interface ScanShape {
  readonly table: ScoredTable;
  /** An index scan's index; null for a seq scan. */
  readonly index: Index | null;
  /** The columns the output is in order of; none if it has no order. */
  readonly order: readonly string[];
  /** An index scan's first column; null for a seq scan. */
  readonly indexColumn: ColumnRef | null;
  /** The two columns of an index scan on two, whose order the output has; else null. */
  readonly pair: readonly [string, string] | null;
}

/** A scan with its counts: the operator, and the rows it returns. */
interface ScanResult {
  readonly operator: Operator & { readonly kind: 'seqScan' | 'indexScan' };
  readonly rows: number;
}

/** A step of a plan, checked and with its sorts known, before it is costed. */
type StepShape = {
  readonly table: string;
  /** The join column of the result so far, and of the new table. */
  readonly left: ColumnRef;
  readonly right: ColumnRef;
  readonly outer: readonly string[];
  readonly joined: readonly string[];
  /** A merge join whose outer input is not in order of its join column. */
  readonly sortLeft: boolean;
  /** A merge join whose inner scan is not in order of its join column. */
  readonly sortRight: boolean;
} & (
  | {
      readonly lookup: true;
      readonly step: Step & { readonly join: 'indexNestedLoop' };
      readonly index: Index;
    }
  | {
      readonly lookup: false;
      readonly step: Step & { readonly join: 'hash' | 'nestedLoop' | 'merge' };
      readonly scan: ScanShape;
    }
);

/**
 * The sorts around a plan's aggregate (ADR 0009, rule 3): of the rows under a
 * sorted aggregate, and of the groups for ORDER BY.
 */
export interface GroupSorts {
  readonly rows: boolean;
  readonly groups: boolean;
}

/** A plan's aggregate, with its sorts. */
interface Grouping extends GroupSorts {
  readonly method: AggregateMethod;
  readonly groupBy: GroupBy;
}

interface Shape {
  readonly first: ScanShape;
  readonly steps: readonly StepShape[];
  /** The ORDER BY column, if the result needs a sort for it; else null. */
  readonly sortFor: ColumnRef | null;
  /** The aggregate of a level with a GROUP BY; else null. */
  readonly grouping: Grouping | null;
}

/** Where a stream starts: a stop's start without its count. */
export type StreamStart =
  | { readonly kind: 'scan'; readonly scan: Scan }
  | { readonly kind: 'sort'; readonly before: string };

/** The stream a plan stops in, if a LIMIT stops it (ADR 0006, rule 3). */
export interface Stream {
  readonly order: readonly string[];
  readonly start: StreamStart;
  /**
   * The column the stream's order begins with: an index scan's column, or a
   * sort's; null for a seq scan, whose order is storage order (rule 3).
   */
  readonly startColumn: ColumnRef | null;
  /** The index in plan.steps of the first step in the stream. */
  readonly from: number;
  /** Each step in the stream: the table it joins after `outer`, on `outerColumn` = `column`. */
  readonly steps: readonly {
    readonly table: string;
    readonly outer: readonly string[];
    readonly column: string;
    readonly outerColumn: ColumnRef;
  }[];
  /** The steps of the stream, counted from `from`, that a merge join reads. */
  readonly merges: readonly number[];
}

const sameScan = (a: Scan, b: Scan): boolean =>
  a.table === b.table &&
  a.access === b.access &&
  (a.access === 'seq' || (b.access === 'index' && a.index === b.index));

/** Whether a stop's start is the stream's start. */
export const sameStart = (a: StopStart | StreamStart, b: StreamStart): boolean =>
  a.kind === 'scan'
    ? b.kind === 'scan' && sameScan(a.scan, b.scan)
    : b.kind === 'sort' && a.before === b.before;

const sameOrder = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((name, i) => name === b[i]);

/** The stream of a shaped plan, or null if it sorts for ORDER BY. */
function streamOf(plan: Plan, shape: Shape): Stream | null {
  if (shape.sortFor !== null) {
    return null;
  }
  // Everything before the last sorted outer input of a merge join runs in full.
  const sorted = shape.steps.map(({ sortLeft }) => sortLeft).lastIndexOf(true);
  const from = Math.max(sorted, 0);
  return {
    order: [plan.first.table, ...shape.steps.map(({ table }) => table)],
    start:
      sorted === -1
        ? { kind: 'scan', scan: plan.first }
        : { kind: 'sort', before: at(shape.steps, sorted).table },
    startColumn: sorted === -1 ? shape.first.indexColumn : at(shape.steps, sorted).left,
    from,
    steps: shape.steps.slice(from).map(({ table, outer, left, right }) => ({
      table,
      outer,
      column: right.column,
      outerColumn: left,
    })),
    merges: shape.steps.flatMap(({ step }, i) =>
      step.join === 'merge' && i >= from ? [i - from] : [],
    ),
  };
}

/** items[index], or an error naming what the level is missing. */
function at<T>(items: readonly T[], index: number, what = 'item'): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(`The level has no ${what}`);
  }
  return item;
}

class PlanCoster {
  private readonly operators: Operator[] = [];
  private readonly equal = new EqualColumns();
  private total = 0;
  private readonly level: Scoring;

  constructor(level: Scoring) {
    this.level = level;
  }

  /** Checks the plan and works out its orders and sorts. */
  shape(plan: Plan): Shape {
    const first = this.scan(plan.first);
    const tables = [plan.first.table];
    if (first.table.subquery === 'notExists') {
      throw new Error(`The plan starts from ${first.table.name}, which a NOT EXISTS reads`);
    }
    // Making the rows of an EXISTS unique leaves them in no order.
    let order = first.table.subquery === undefined ? first.order : [];
    let pair = first.table.subquery === undefined ? first.pair : null;
    const steps: StepShape[] = [];

    for (const step of plan.steps) {
      const table = step.join === 'indexNestedLoop' ? step.table : step.scan.table;
      if (tables.includes(table)) {
        throw new Error(`The plan joins ${table} twice`);
      }
      const predicates = this.predicates(tables, table);
      const [left, right] = at(predicates, 0, 'join predicate');
      const outer = [...tables];
      tables.push(table);
      const common = { table, left, right, outer, joined: [...tables] };

      if (step.join === 'indexNestedLoop') {
        // The lookup uses the predicates on the index's columns; any other
        // predicate of the join is checked on the rows it fetches, at no cost.
        const index = this.index(this.table(table), step.index);
        const columns = predicates.map(([, column]) => column.column);
        if (!canLookUp(index, columns)) {
          throw new Error(`The index ${index.name} ${noLookUp(table, index, columns)}`);
        }
        // Only a stream reads these, and a level with a LIMIT joins on one column.
        steps.push({
          ...common,
          lookup: true,
          step,
          index,
          sortLeft: false,
          sortRight: false,
        });
      } else {
        const scan = this.scan(step.scan);
        const merge = step.join === 'merge';
        const sortLeft = merge && !this.inOrder(order, left);
        const sortRight = merge && !this.inOrder(scan.order, right);
        if (step.join === 'hash') {
          order = [];
          pair = null;
        } else if (merge) {
          order = [key(left)];
          // A merge join returns its rows in the order of its outer input, so
          // it keeps the order of two columns unless it sorts that input.
          pair = sortLeft ? null : pair;
        }
        steps.push({ ...common, lookup: false, step, scan, sortLeft, sortRight });
      }
      // The rows a NOT EXISTS leaves have no match, so nothing is equal in them.
      if (this.table(table).subquery !== 'notExists') {
        for (const [outerColumn, column] of predicates) {
          this.equal.merge(key(outerColumn), key(column));
        }
      }
    }

    const orderBy = this.level.orderBy;
    return {
      first,
      steps,
      sortFor: orderBy !== null && !this.inOrder(order, orderBy) ? orderBy : null,
      grouping: this.grouping(plan, order, pair),
    };
  }

  /**
   * The plan's aggregate and the sorts it needs (ADR 0009, rules 3 to 5),
   * from the order of the rows that reach it: `order`, the columns they are in
   * order of each on its own, and `pair`, two columns they are in order of
   * together.
   */
  private grouping(
    plan: Plan,
    order: readonly string[],
    pair: readonly [string, string] | null,
  ): Grouping | null {
    const { groupBy } = this.level;
    const method = plan.aggregate;
    if (groupBy === undefined) {
      if (method !== undefined) {
        throw new Error('The plan groups its rows, but the level has no GROUP BY');
      }
      return null;
    }
    if (method === undefined) {
      throw new Error('The plan does not say how it groups its rows');
    }
    const { keys, ordered } = groupBy;
    // Rows are never in order of a key that divides a column (rule 5).
    const columns = keys.every(({ divideBy }) => divideBy === undefined) ? keys : [];
    const each = columns.every((column) => this.inOrder(order, column));
    const inPair = (a: ColumnRef, b: ColumnRef): boolean =>
      pair !== null && this.equal.of(pair[0]).has(key(a)) && this.equal.of(pair[1]).has(key(b));
    const [one, two] = columns;
    // In order of the keys as the GROUP BY lists them, or in the other order.
    const forward = one !== undefined && (each || (two !== undefined && inPair(one, two)));
    const backward = two !== undefined && one !== undefined && inPair(two, one);
    // A sorted aggregate sorts by the keys in their order, and returns its
    // groups in the order of its input; a hash aggregate returns no order.
    const rows = method === 'sorted' && !forward && !backward;
    const groups = ordered && (method === 'hash' || (!forward && !rows));
    return { method, groupBy, rows, groups };
  }

  stream(plan: Plan): Stream | null {
    return streamOf(plan, this.shape(plan));
  }

  cost(plan: Plan): PlanCost {
    const shape = this.shape(plan);
    const last = shape.steps.at(-1);
    const first = this.counted(shape.first);
    const result = last === undefined ? first.rows : this.joinRows(last.joined);
    const limit = this.level.limit;
    // A query that returns fewer rows than its limit never stops (rule 1).
    const stops = limit !== undefined && result >= limit;
    const stream = stops ? streamOf(plan, shape) : null;
    const stop = stream === null ? null : this.stop(stream);
    const from = stream?.from ?? shape.steps.length;

    if (stop?.start.kind === 'scan') {
      this.push(stopped(first, stop.start.scanned, at(stop.rows, 0, 'stop rows')));
    } else {
      this.push(first.operator);
    }
    let rows = first.rows;
    if (shape.first.table.subquery === 'exists') {
      const { name } = shape.first.table;
      const unique = this.scanCounts(name).unique;
      if (unique === undefined) {
        throw new Error(`The level has no count of the unique rows of ${name}`);
      }
      this.push({ kind: 'unique', table: name, rows: unique, cost: rows });
      rows = unique;
    }

    shape.steps.forEach((shaped, i) => {
      const { table, joined } = shaped;
      const counts = stop === null || i < from ? null : this.stopStep(stop, i - from, table);
      const outerRows = counts === null ? rows : counts.outerRows;
      const output = counts === null ? this.joinRows(joined) : counts.output;
      let joinCost: number;
      let indexOnly = false;

      if (shaped.lookup) {
        const { step } = shaped;
        indexOnly = shaped.index.covers === true;
        if (counts === null) {
          const entry = find(
            this.level.cardinalities.lookups,
            (entry) => entry.index === step.index && sameSet(entry.outer, shaped.outer),
            `lookup cardinality for ${step.index}`,
          );
          const visits = visited(shaped.index, entry.fetched, entry.visits);
          joinCost = RANDOM_ACCESS * (outerRows + visits) + (entry.fetched - visits);
        } else {
          const { fetched } = find(
            counts.step.fetched,
            (entry) => entry.index === step.index,
            `stop count for ${step.index}`,
          );
          joinCost = RANDOM_ACCESS * (outerRows + fetched);
        }
      } else {
        const { step } = shaped;
        const inner = this.counted(shaped.scan);
        if (step.join === 'merge') {
          joinCost = this.merge(shaped, inner, rows, counts?.step ?? null, outerRows);
        } else {
          this.push(inner.operator);
          joinCost =
            step.join === 'hash'
              ? outerRows + inner.rows
              : counts === null
                ? this.compared(shaped.scan.table, shaped.outer, rows, inner.rows)
                : (outerRows - 1) * inner.rows + counts.step.place;
        }
      }

      const mark = counts === null ? {} : { stopped: true as const };
      this.push({
        kind: 'join',
        method: shaped.step.join,
        tables: joined,
        rows: output,
        cost: joinCost,
        ...(indexOnly ? { indexOnly } : {}),
        ...mark,
      });
      this.push({ kind: 'joinOutput', tables: joined, rows: output, cost: output, ...mark });
      rows = output;
    });

    if (shape.sortFor !== null) {
      this.sort('orderBy', shape.sortFor, rows, stops ? limit : undefined);
    }
    if (shape.grouping !== null) {
      this.aggregate(shape.grouping, rows);
    }
    return { operators: this.operators, total: this.total };
  }

  /**
   * The aggregate over the `rows` of the last join, or of the only scan, with
   * its sorts (ADR 0009, rule 3). Each row costs 1 to group, by either method.
   */
  private aggregate(
    { method, groupBy, rows: sortRows, groups: sortGroups }: Grouping,
    rows: number,
  ) {
    const groups = this.level.cardinalities.groups;
    if (groups === undefined) {
      throw new Error('The level has no count of its groups');
    }
    const { keys } = groupBy;
    if (sortRows) {
      this.push({ kind: 'groupSort', reason: 'groupBy', keys, rows, cost: rows * ceilLog2(rows) });
    }
    this.push({ kind: 'aggregate', method, rows: groups, cost: rows });
    if (sortGroups) {
      const cost = groups * ceilLog2(groups);
      this.push({ kind: 'groupSort', reason: 'orderBy', keys, rows: groups, cost });
    }
  }

  /**
   * The pairs of rows a nested loop compares: every pair, unless it joins a
   * subquery's table, which it leaves at each outer row's first match.
   */
  private compared(
    table: ScoredTable,
    outer: readonly string[],
    rows: number,
    inner: number,
  ): number {
    if (table.subquery === undefined) {
      return rows * inner;
    }
    return find(
      this.level.cardinalities.searches ?? [],
      (entry) => entry.table === table.name && sameSet(entry.outer, outer),
      `search count for ${table.name} after ${outer.join(', ')}`,
    ).compared;
  }

  /** A merge join's inner scan and sorts; returns the join's own cost. */
  private merge(
    { left, right, sortLeft, sortRight }: StepShape,
    inner: ScanResult,
    rows: number,
    counts: StopStep | null,
    outerRows: number,
  ): number {
    const merge = counts === null ? null : counts.merge;
    if (counts !== null && merge === null) {
      throw new Error(`The level has no merge join counts for ${inner.operator.table} in its stop`);
    }
    if (merge === null || sortRight) {
      this.push(inner.operator);
    } else {
      // The inner scan is in order, so it stops at the stop's join value (rule 5).
      const scan = inner.operator;
      const scanned =
        scan.kind === 'seqScan'
          ? merge.scanned
          : find(
              merge.indexes,
              (entry) => entry.index === scan.index,
              `merge join count for ${scan.index}`,
            ).matched;
      if (scanned === null) {
        throw new Error(`The level has no merge join count of the rows of ${scan.table}`);
      }
      this.push(stopped(inner, scanned, merge.rows));
    }
    if (sortLeft) {
      this.sort('mergeLeft', left, rows);
    }
    if (sortRight) {
      this.sort('mergeRight', right, inner.rows);
    }
    return outerRows + (merge === null ? inner.rows : merge.rows);
  }

  /** The level's stop for a stream. */
  private stop(stream: Stream): Stop {
    return find(
      this.level.cardinalities.stops ?? [],
      (stop) => sameOrder(stop.order, stream.order) && sameStart(stop.start, stream.start),
      `stop for the join order ${stream.order.join(', ')}`,
    );
  }

  /** A stop's counts for its step `index`, which joins `table`. */
  private stopStep(stop: Stop, index: number, table: string) {
    const step = at(stop.steps, index, `stop counts for ${table}`);
    if (step.table !== table) {
      throw new Error(`The level's stop joins ${step.table} where the plan joins ${table}`);
    }
    return {
      step,
      outerRows: at(stop.rows, index, 'stop rows'),
      output: at(stop.rows, index + 1, 'stop rows'),
    };
  }

  /** Adds an operator, refusing a total that JSON cannot hold exactly. */
  private push(operator: Operator): void {
    const total = this.total + operator.cost;
    if (!Number.isSafeInteger(total)) {
      throw new RangeError(`The plan costs more than 2^53 - 1`);
    }
    this.operators.push(operator);
    this.total = total;
  }

  /** A sort, which keeps only the best `keep` rows under a LIMIT (rule 6). */
  private sort(reason: SortReason, column: ColumnRef, rows: number, keep?: number): void {
    if (keep === undefined) {
      this.push({ kind: 'sort', reason, column, rows, cost: rows * ceilLog2(rows) });
    } else {
      const cost = rows * ceilLog2(Math.min(rows, 2 * keep));
      this.push({ kind: 'sort', reason, column, rows, cost, keep });
    }
  }

  private inOrder(order: readonly string[], column: ColumnRef): boolean {
    return order.some((one) => this.equal.of(one).has(key(column)));
  }

  private table(name: string): ScoredTable {
    return find(this.level.tables, (table) => table.name === name, `table ${name}`);
  }

  private index(table: ScoredTable, name: string): Index {
    return find(table.indexes, (index) => index.name === name, `index ${name} on ${table.name}`);
  }

  private predicates(tables: readonly string[], next: string): (readonly [ColumnRef, ColumnRef])[] {
    const predicates = joinPredicates(this.level, tables, next);
    if (predicates.length === 0) {
      throw new Error(`The level has no join predicate between ${tables.join(', ')} and ${next}`);
    }
    return predicates;
  }

  private joinRows(tables: readonly string[]): number {
    return find(
      this.level.cardinalities.joins,
      (entry) => sameSet(entry.tables, tables),
      `join cardinality for ${tables.join(', ')}`,
    ).rows;
  }

  private scan(scan: Scan): ScanShape {
    const table = this.table(scan.table);
    if (scan.access === 'seq') {
      const order = table.storedOrder === null ? [] : [`${table.name}.${table.storedOrder}`];
      return { table, index: null, order, indexColumn: null, pair: null };
    }
    const index = this.index(table, scan.index);
    const pair = pairOrder(index);
    return {
      table,
      index,
      order: scanOrder(index).map((column) => `${table.name}.${column}`),
      indexColumn: { table: table.name, column: index.column },
      pair: pair === null ? null : [`${table.name}.${pair[0]}`, `${table.name}.${pair[1]}`],
    };
  }

  private scanCounts(table: string): ScanCardinality {
    return find(
      this.level.cardinalities.scans,
      (entry) => entry.table === table,
      `scan cardinality for ${table}`,
    );
  }

  /** A scan's operator and rows, from the level's counts. */
  private counted({ table, index }: ScanShape): ScanResult {
    const cardinality = this.scanCounts(table.name);
    const rows = cardinality.filtered;
    if (index === null) {
      return { operator: { kind: 'seqScan', table: table.name, rows, cost: table.rows }, rows };
    }
    const counts = find(
      cardinality.indexes,
      (entry) => entry.index === index.name,
      `index cardinality for ${index.name}`,
    );
    const { matched } = counts;
    const skips = isSkipScan(index);
    const visits = visited(index, matched, counts.visits);
    const inOrder = table.storedOrder === index.column;
    return {
      operator: {
        kind: 'indexScan',
        table: table.name,
        index: index.name,
        inOrder,
        ...(skips ? { skips } : {}),
        ...(index.covers === true ? { indexOnly: true } : {}),
        rows,
        cost:
          (skips ? skipCost(index, matched, counts.skip) : 0) +
          (matched - visits) +
          (inOrder ? 1 : RANDOM_ACCESS) * visits,
      },
      rows,
    };
  }
}

/**
 * How many of the `read` rows need a visit to the table (ADR 0007, rule 5):
 * all of them, unless the index has every column the query needs.
 */
function visited(index: Index, read: number, visits: number | undefined): number {
  if (index.covers !== true) {
    return read;
  }
  if (visits === undefined) {
    throw new Error(`The level has no count of the table visits through ${index.name}`);
  }
  return visits;
}

/**
 * What a skip scan pays to find its matches (ADR 0007, rule 3): one lookup for
 * each value of the first column, or reading past every entry that does not
 * match, whichever is cheaper.
 */
function skipCost(index: Index, matched: number, skip: IndexCardinality['skip']): number {
  if (skip === undefined) {
    throw new Error(`The level has no skip scan counts for ${index.name}`);
  }
  return Math.min(RANDOM_ACCESS * skip.groups, skip.entries - matched);
}

/** A scan that stopped after reading `read` rows or index matches, returning `rows`. */
function stopped(scan: ScanResult, read: number, rows: number): Operator {
  const { operator } = scan;
  const factor = operator.kind === 'indexScan' && !operator.inOrder ? RANDOM_ACCESS : 1;
  return { ...operator, rows, cost: factor * read, stopped: true };
}

/** The cost of a plan for a level, per operator and in total. */
export function planCost(level: Scoring, plan: Plan): PlanCost {
  return new PlanCoster(level).cost(plan);
}

/**
 * The stream a LIMIT would stop `plan` in, or null if the plan sorts for
 * ORDER BY and so reads everything (ADR 0006, rules 2 and 3). It reads only
 * the tables, indexes, joins and ORDER BY, never the counts, so the game can
 * show it before a run.
 */
export function planStream(level: Scoring, plan: Plan): Stream | null {
  return new PlanCoster(level).stream(plan);
}

/**
 * The sorts that `plan`'s aggregate needs (ADR 0009, rule 3), or null if the
 * level has no GROUP BY. Like planStream, it reads no counts, so the game can
 * say before a run whether a sorted aggregate has to sort its rows.
 */
export function groupSorts(level: Scoring, plan: Plan): GroupSorts | null {
  const grouping = new PlanCoster(level).shape(plan).grouping;
  return grouping === null ? null : { rows: grouping.rows, groups: grouping.groups };
}
