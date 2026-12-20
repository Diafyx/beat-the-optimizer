/**
 * The stops a level with a LIMIT needs (ADR 0006, rule 8): one per stream that
 * some plan in the plan space stops in, with what each count can be at most.
 */
import { planStream, type Stream, type StreamStart } from './cost.ts';
import type { ColumnRef, ScoredTable, Scoring, StopStart } from './level.ts';
import { enumeratePlans } from './plans.ts';

/** A step of a needed stop: the counts it needs, and their values without the limit. */
export interface NeededStep {
  readonly table: string;
  /** The tables joined before it. */
  readonly outer: readonly string[];
  /** The join column: the table's, and the one of `outer` it equals. */
  readonly column: string;
  readonly outerColumn: ColumnRef;
  /** The indexes on its join column: one fetched count each, and one merge count. */
  readonly indexes: readonly string[];
  /** Whether a plan reads this step with a merge join, so the stop needs its counts. */
  readonly merge: boolean;
  /** Whether the table is stored in order of the join column, so a seq scan of it stops too. */
  readonly storedInOrder: boolean;
  readonly most: {
    /** The rows of the join of `outer` and the table. */
    readonly rows: number;
    /** Each index's lookups for all of `outer`, in the order of `indexes`. */
    readonly fetched: readonly number[];
    /** The table's filtered rows, which bound `place` and the merge rows. */
    readonly filtered: number;
    readonly tableRows: number;
    /** Each index's matches, in the order of `indexes`. */
    readonly matched: readonly number[];
  };
}

export interface NeededStop {
  readonly order: readonly string[];
  readonly start: StreamStart;
  /** The column the stream's order begins with, or null for storage order. */
  readonly startColumn: ColumnRef | null;
  readonly steps: readonly NeededStep[];
  readonly most: {
    /** What the start scan reads without the limit; null for a sort start. */
    readonly scanned: number | null;
    /** The rows the start returns without the limit. */
    readonly rows: number;
  };
}

function find<T>(items: readonly T[], match: (item: T) => boolean, what: string): T {
  const found = items.find(match);
  if (found === undefined) {
    throw new Error(`The level has no ${what}`);
  }
  return found;
}

/** A level's counts without its limit, which bound the stops. Throws on one that is missing. */
export class Counts {
  private readonly level: Scoring;

  constructor(level: Scoring) {
    this.level = level;
  }

  table(name: string): ScoredTable {
    return find(this.level.tables, (table) => table.name === name, `table ${name}`);
  }

  scan(name: string) {
    return find(
      this.level.cardinalities.scans,
      (entry) => entry.table === name,
      `scan cardinality for ${name}`,
    );
  }

  matched(table: string, index: string): number {
    return find(
      this.scan(table).indexes,
      (entry) => entry.index === index,
      `index cardinality for ${index}`,
    ).matched;
  }

  /** The rows of the join of `tables`, or of the one table's scan. */
  rows(tables: readonly string[]): number {
    const [only] = tables;
    if (tables.length === 1 && only !== undefined) {
      return this.scan(only).filtered;
    }
    return find(
      this.level.cardinalities.joins,
      (entry) =>
        entry.tables.length === tables.length &&
        tables.every((name) => entry.tables.includes(name)),
      `join cardinality for ${tables.join(', ')}`,
    ).rows;
  }

  fetched(outer: readonly string[], index: string): number {
    return find(
      this.level.cardinalities.lookups,
      (entry) =>
        entry.index === index &&
        entry.outer.length === outer.length &&
        outer.every((name) => entry.outer.includes(name)),
      `lookup cardinality for ${index}`,
    ).fetched;
  }
}

/** A stop's identity, as text: its join order and its start. */
export function stopKey(order: readonly string[], start: StopStart | StreamStart): string {
  const from =
    start.kind === 'sort'
      ? `a sort before ${start.before}`
      : start.scan.access === 'seq'
        ? `a seq scan of ${start.scan.table}`
        : `an index scan of ${start.scan.table} through ${start.scan.index}`;
  return `${order.join(', ')} from ${from}`;
}

/**
 * Every stop the level needs, in plan enumeration order. None without a
 * LIMIT, or when the query returns fewer rows than the limit, since then
 * nothing stops. Throws if the level lacks a count without the limit.
 */
export function neededStops(level: Scoring): NeededStop[] {
  const counts = new Counts(level);
  const all = level.tables.map(({ name }) => name);
  if (level.limit === undefined || counts.rows(all) < level.limit) {
    return [];
  }
  const streams = new Map<string, Stream & { readonly needs: Set<number> }>();
  for (const plan of enumeratePlans(level)) {
    const stream = planStream(level, plan);
    if (stream !== null) {
      const key = stopKey(stream.order, stream.start);
      const found = streams.get(key) ?? { ...stream, needs: new Set<number>() };
      for (const merge of stream.merges) {
        found.needs.add(merge);
      }
      streams.set(key, found);
    }
  }
  return [...streams.values()].map(({ order, start, startColumn, steps, needs }) => {
    const from = order.length - steps.length;
    const first = start.kind === 'scan' ? start.scan : null;
    return {
      order,
      start,
      startColumn,
      most: {
        scanned:
          first === null
            ? null
            : first.access === 'seq'
              ? counts.table(first.table).rows
              : counts.matched(first.table, first.index),
        rows: counts.rows(order.slice(0, from)),
      },
      steps: steps.map(({ table: name, outer, column, outerColumn }, i): NeededStep => {
        const table = counts.table(name);
        const indexes = table.indexes
          .filter((index) => index.column === column)
          .map(({ name: index }) => index);
        return {
          table: name,
          outer,
          column,
          outerColumn,
          indexes,
          merge: needs.has(i),
          storedInOrder: table.storedOrder === column,
          most: {
            rows: counts.rows([...outer, name]),
            fetched: indexes.map((index) => counts.fetched(outer, index)),
            filtered: counts.scan(name).filtered,
            tableRows: table.rows,
            matched: indexes.map((index) => counts.matched(name, index)),
          },
        };
      }),
    };
  });
}
