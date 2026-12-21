/**
 * How the game names a join into the table of an EXISTS or a NOT EXISTS
 * (ADR 0008): a semi-join or an anti-join, which stops at the first match
 * when it is a nested loop or an index nested loop. The query alone decides
 * it, so the level screen and the plan builder can show it before a run.
 */
import type { JoinMethod, Level, Subquery } from '../engine/index.ts';

/** The query's words for each kind of subquery. */
export const KEYWORDS: Readonly<Record<Subquery, string>> = {
  exists: 'EXISTS',
  notExists: 'NOT EXISTS',
};

/** What the database calls a join into the table of each kind of subquery. */
const KINDS: Readonly<Record<Subquery, string>> = {
  exists: 'semi-join',
  notExists: 'anti-join',
};

/** Each join method's name, alone and before the kind of join. */
const NAMES: Readonly<Record<JoinMethod, readonly [string, string]>> = {
  hash: ['Hash join', 'Hash'],
  merge: ['Merge join', 'Merge'],
  nestedLoop: ['Nested loop', 'Nested loop'],
  indexNestedLoop: ['Index nested loop', 'Index nested loop'],
};

/** The subquery that reads `table`, or undefined if the outer query does. */
export const subqueryOf = (level: Pick<Level, 'tables'>, table: string): Subquery | undefined =>
  level.tables.find(({ name }) => name === table)?.subquery;

/**
 * What the database calls a join with `method` into a table that `subquery`
 * reads, such as `Hash semi-join`; with no subquery, `Hash join`.
 */
export function joinName(method: JoinMethod, subquery: Subquery | undefined): string {
  const [alone, before] = NAMES[method];
  return subquery === undefined ? alone : `${before} ${KINDS[subquery]}`;
}
