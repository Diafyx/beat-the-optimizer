/**
 * What an index can do for a query (ADR 0007), from the index alone: the game
 * can say how an index will be read before a run, without any hidden count.
 */
import type { Index } from './level.ts';

/** The index's columns, in order: one or two. */
export const indexColumns = ({ column, second }: Index): string[] =>
  second === undefined ? [column] : [column, second.column];

/**
 * Whether an index scan skips from one value of the first column to the next
 * (rule 3): the second column has a filter, and the first has neither `=` nor
 * IN, which would lead straight to the matches.
 */
export const isSkipScan = ({ second }: Index): boolean =>
  second !== undefined &&
  second.filters[1] !== null &&
  second.filters[0] !== '=' &&
  second.filters[0] !== 'in';

/**
 * The columns an index scan returns its rows in order of (rule 6): the first,
 * and the second too when a filter fixes the first to one value.
 */
export const scanOrder = (index: Index): string[] =>
  index.second?.filters[0] === '=' ? indexColumns(index) : [index.column];

/**
 * Whether an index nested loop can look rows up through the index, when the
 * join is on `joinColumns` of its table (rule 7). Each lookup goes to one
 * place, so the first column needs a join predicate or a filter that fixes it
 * to one value, and a join predicate must be on one of the columns.
 */
export const canLookUp = (index: Index, joinColumns: readonly string[]): boolean =>
  joinColumns.includes(index.column) ||
  (index.second?.filters[0] === '=' && joinColumns.includes(index.second.column));

/** Why `canLookUp` is false, for an error: where the index is, and the join columns it misses. */
export function noLookUp(table: string, index: Index, joinColumns: readonly string[]): string {
  const join = joinColumns.map((column) => `${table}.${column}`).join(' or ');
  return index.second === undefined
    ? `is on ${table}.${index.column}, not on the join column ${join}`
    : `is on ${table}.(${indexColumns(index).join(', ')}), which cannot look up the join column ${join}`;
}

/**
 * The two columns an index scan returns its rows in order of, the first and
 * then the second within each value of the first (ADR 0009, rule 4); null for
 * an index on one column. A sorted aggregate on those two keys needs no sort.
 */
export const pairOrder = ({ column, second }: Index): readonly [string, string] | null =>
  second === undefined ? null : [column, second.column];
