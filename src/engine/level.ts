/**
 * Types for a level file, matching schema/level.schema.json (formats 1 to 6).
 * docs/level-format.md explains each field.
 */

export interface ColumnRef {
  readonly table: string;
  readonly column: string;
}

export type Scalar = string | number | boolean;

export interface ColumnStats {
  readonly nullFraction: number;
  readonly distinct: number;
  readonly mostCommon: readonly { readonly value: Scalar; readonly frequency: number }[];
  readonly histogram: readonly Scalar[];
  readonly correlation: number | null;
}

export interface Column {
  readonly name: string;
  readonly type: string;
  readonly stats: ColumnStats | null;
}

/** How the query filters a column: to one value, to a list of them, or to a range. */
export type FilterKind = '=' | 'in' | 'range';

/** A B-tree index on one column, or in formats 3 to 6 on one or two (ADR 0007). */
export interface Index {
  readonly name: string;
  /** Its only column, or its first. */
  readonly column: string;
  /** Formats 3 to 6 only: the second column. */
  readonly second?: {
    readonly column: string;
    /** The query's filter on the first column, then on the second; null for none. */
    readonly filters: readonly [FilterKind | null, FilterKind | null];
  };
  /** Formats 3 to 6 only: it has every column of its table that the query uses. */
  readonly covers?: boolean;
}

/** The subquery that reads a table: `EXISTS` or `NOT EXISTS` (ADR 0008). */
export type Subquery = 'exists' | 'notExists';

/** What a statistics object collects (ADR 0010). */
export type StatisticsKind = 'dependencies' | 'mcv';

/** A value in a list of common combinations: `null` for SQL's NULL. */
export type CombinationValue = Scalar | null;

/**
 * Extended statistics on two or three columns of one table, made with
 * `CREATE STATISTICS`, as `pg_stats_ext` has them after `ANALYZE` (ADR 0010).
 * They change PostgreSQL's estimates, never a cost.
 */
export interface StatisticsObject {
  readonly name: string;
  readonly columns: readonly string[];
  readonly kinds: readonly StatisticsKind[];
  /** The object's own statistics target, or null for the default. */
  readonly target: number | null;
  /** How far the `from` columns decide `to`; null without the kind `dependencies`. */
  readonly dependencies:
    | readonly { readonly from: readonly string[]; readonly to: string; readonly degree: number }[]
    | null;
  /**
   * The most common combinations, one value for each column, with their share
   * of rows and the product of each column's own share; null without the kind `mcv`.
   */
  readonly mostCommon:
    | readonly {
        readonly values: readonly CombinationValue[];
        readonly frequency: number;
        readonly baseFrequency: number;
      }[]
    | null;
}

export interface Table {
  readonly name: string;
  readonly rows: number;
  /** Formats 4 and 6, for a table that a subquery reads. */
  readonly subquery?: Subquery;
  readonly filter: string | null;
  readonly storedOrder: string | null;
  readonly columns: readonly Column[];
  readonly indexes: readonly Index[];
  /** Format 6 only: the table's statistics objects, at least one. */
  readonly statistics?: readonly StatisticsObject[];
}

/** An equality join predicate: left.column = right.column. */
export interface JoinPredicate {
  readonly left: ColumnRef;
  readonly right: ColumnRef;
}

export type Scan =
  | { readonly table: string; readonly access: 'seq' }
  | { readonly table: string; readonly access: 'index'; readonly index: string };

export type JoinMethod = 'hash' | 'nestedLoop' | 'merge' | 'indexNestedLoop';

/** Joins the next table to the result so far. */
export type Step =
  | { readonly join: 'hash' | 'nestedLoop' | 'merge'; readonly scan: Scan }
  | { readonly join: 'indexNestedLoop'; readonly table: string; readonly index: string };

/** How a plan groups its rows for a GROUP BY (ADR 0009): in a hash table, or by sorted runs. */
export type AggregateMethod = 'hash' | 'sorted';

/**
 * A left-deep plan: scan the first table, then join one table per step. In
 * format 5, it then groups the result of the last join.
 */
export interface Plan {
  readonly first: Scan;
  readonly steps: readonly Step[];
  /** Format 5 only: how the plan groups its rows. */
  readonly aggregate?: AggregateMethod;
}

export type Lock =
  | { readonly kind: 'joinOrder'; readonly tables: readonly string[] }
  | { readonly kind: 'joinMethod'; readonly method: JoinMethod }
  | { readonly kind: 'access'; readonly scan: Scan }
  | { readonly kind: 'aggregate'; readonly method: AggregateMethod };

/**
 * A key of a GROUP BY (ADR 0009, rule 5): a column, or an integer column
 * divided by a whole number `divideBy`, such as `amount_cents / 10000`.
 */
export interface GroupKey extends ColumnRef {
  readonly divideBy?: number;
}

/** An aggregate the query returns: `count(*)` when it has no column. */
export interface Aggregate {
  readonly fn: 'count' | 'sum' | 'min' | 'max' | 'avg';
  readonly column?: ColumnRef;
}

/** Format 5 only: the query's GROUP BY (ADR 0009, rule 1). */
export interface GroupBy {
  /** One or two keys, in the order of the GROUP BY. */
  readonly keys: readonly GroupKey[];
  readonly aggregates: readonly Aggregate[];
  /** Whether the query has ORDER BY on the keys, in the same order. */
  readonly ordered: boolean;
}

export interface IndexCardinality {
  readonly index: string;
  readonly matched: number;
  /** An index that covers the query: the matches on pages changed since VACUUM. */
  readonly visits?: number;
  /** A skip scan: the entries its first column's filter leaves, and their different values. */
  readonly skip?: { readonly entries: number; readonly groups: number };
}

export interface ScanCardinality {
  readonly table: string;
  readonly filtered: number;
  /** A table in an EXISTS: the different join column values among the filtered rows. */
  readonly unique?: number;
  readonly indexes: readonly IndexCardinality[];
}

export interface JoinCardinality {
  readonly tables: readonly string[];
  readonly rows: number;
}

export interface LookupCardinality {
  readonly outer: readonly string[];
  readonly index: string;
  readonly fetched: number;
  /** An index that covers the query: the fetched rows on pages changed since VACUUM. */
  readonly visits?: number;
}

/**
 * A nested loop that looks for the first match of each `outer` row among the
 * filtered rows of a subquery's table (ADR 0008, rule 3).
 */
export interface SearchCardinality {
  readonly outer: readonly string[];
  readonly table: string;
  readonly compared: number;
}

/**
 * Where a plan that stops at the limit streams from (ADR 0006, rule 3): its
 * first scan, or the sort before the merge join that joins `before`.
 */
export type StopStart =
  | {
      readonly kind: 'scan';
      readonly scan: Scan;
      /** Rows the scan reads before the stop: table rows, or index matches. */
      readonly scanned: number;
    }
  | { readonly kind: 'sort'; readonly before: string };

/** A merge join's inner input, up to the stop's join value (ADR 0006, rule 5). */
export interface StopMerge {
  /** The inner table's filtered rows. */
  readonly rows: number;
  /** The table's rows, if it is stored in order of the join column; else null. */
  readonly scanned: number | null;
  /** The matches of each index on the join column. */
  readonly indexes: readonly { readonly index: string; readonly matched: number }[];
}

/** One step of a stream: the table it joins, counted up to the stop. */
export interface StopStep {
  readonly table: string;
  /** Rows an index nested loop fetches through each index on the join column. */
  readonly fetched: readonly { readonly index: string; readonly fetched: number }[];
  /** The stop row's place among the table's filtered rows, in storage order. */
  readonly place: number;
  /** Null when no plan reads this step with a merge join without sorting. */
  readonly merge: StopMerge | null;
}

/** The true counts of one stream, up to its stop (ADR 0006, rule 8). */
export interface Stop {
  /** The join order: every table, as a plan joins them. */
  readonly order: readonly string[];
  readonly start: StopStart;
  /** Rows the start, then each join after it, return before the stop. */
  readonly rows: readonly number[];
  /**
   * One per join in the stream: every table after the first for a scan
   * start, or the merge join's table and every one after it for a sort.
   */
  readonly steps: readonly StopStep[];
}

export interface Cardinalities {
  readonly scans: readonly ScanCardinality[];
  readonly joins: readonly JoinCardinality[];
  readonly lookups: readonly LookupCardinality[];
  /** Formats 4 and 6 only: one per subquery's table and set of tables it can join. */
  readonly searches?: readonly SearchCardinality[];
  /** Format 2 only: one stop per stream a plan can stop in. */
  readonly stops?: readonly Stop[];
  /** Format 5 only: the groups of the GROUP BY, the rows the query returns. */
  readonly groups?: number;
}

export interface ExplainNode {
  readonly nodeType: string;
  readonly relation: string | null;
  readonly index: string | null;
  readonly estimatedRows: number;
  readonly estimatedCost: number;
  readonly children: readonly ExplainNode[];
}

export interface Optimizer {
  readonly postgres: string;
  readonly settings: Readonly<Record<string, string>>;
  readonly plan: Plan;
  readonly explain: ExplainNode;
}

export interface Costs {
  readonly best: number;
  readonly optimizer: number;
  readonly bestPlan: Plan;
}

/** A table as the cost model reads it. */
export type ScoredTable = Pick<Table, 'name' | 'rows' | 'subquery' | 'storedOrder' | 'indexes'>;

/**
 * What the cost model reads from a level: enough to score any plan, before
 * the level file has its text, its statistics or PostgreSQL's plan.
 */
export interface Scoring {
  readonly tables: readonly ScoredTable[];
  readonly joins: readonly JoinPredicate[];
  readonly orderBy: ColumnRef | null;
  readonly limit?: number;
  readonly groupBy?: GroupBy;
  readonly cardinalities: Cardinalities;
}

export interface Level {
  /**
   * 6 when a table has a statistics object, else 5 when the query has a GROUP
   * BY, 4 when it has an EXISTS or a NOT EXISTS, 3 when an index has two
   * columns, 2 when the query has a LIMIT, else 1.
   */
  readonly format: 1 | 2 | 3 | 4 | 5 | 6;
  readonly id: string;
  readonly title: string;
  readonly story: readonly string[];
  readonly sql: string;
  readonly tables: readonly Table[];
  readonly joins: readonly JoinPredicate[];
  readonly orderBy: ColumnRef | null;
  /** Format 2 only: the query's LIMIT. */
  readonly limit?: number;
  /** Format 5 only: the query's GROUP BY. Its ORDER BY, if any, is in `groupBy.ordered`. */
  readonly groupBy?: GroupBy;
  readonly locks: readonly Lock[];
  readonly cardinalities: Cardinalities;
  readonly optimizer: Optimizer;
  readonly costs: Costs;
  readonly explanation: readonly string[];
}
