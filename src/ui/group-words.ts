/**
 * How the game names the ways to group rows for a GROUP BY (ADR 0009): what
 * each one does in plain words, and what the database calls it. The query and
 * the plan so far decide which sorts it needs (`groupSorts` in the engine), so
 * the plan builder can show them before a run.
 */
import {
  groupSorts,
  type AggregateMethod,
  type GroupKey,
  type Level,
  type Plan,
} from '../engine/index.ts';
import { el, type Child } from './dom.ts';
import { formatCount } from './format.ts';

/** What the database calls each way to group rows. */
export const AGGREGATES: Readonly<Record<AggregateMethod, string>> = {
  hash: 'Hash aggregate',
  sorted: 'Group aggregate',
};

/** A number of groups, such as `80,000 groups`. */
export const groupCount = (n: number): string =>
  `${formatCount(n)} ${n === 1 ? 'group' : 'groups'}`;

/** A key as the query writes it, such as `payments.amount_cents / 10000`. */
const keyName = ({ table, column, divideBy }: GroupKey): string =>
  `${table}.${column}${divideBy === undefined ? '' : ` / ${String(divideBy)}`}`;

/** The keys in code type, with `between` between them. */
export const keyNames = (keys: readonly GroupKey[], between: string): Child[] =>
  keys.flatMap((key, i) => [...(i === 0 ? [] : [between]), el('code', {}, keyName(key))]);

export interface GroupWords {
  /** Such as `Sort the rows, then count each run`. */
  readonly what: string;
  /** Such as `Sort, then group aggregate`. */
  readonly term: string;
}

/**
 * How `plan` groups its rows, with the sorts it needs; empty if the level has
 * no GROUP BY. Rows in order of two keys the other way round come group by
 * group, but the groups still need a sort for the ORDER BY (ADR 0009, rule 4).
 */
export function groupWords(level: Level, plan: Plan): GroupWords[] {
  const sorts = groupSorts(level, plan);
  if (sorts === null) return [];
  const [then, thenSort] = sorts.groups ? [', then sort the groups', ', then sort'] : ['', ''];
  if (plan.aggregate === 'hash') {
    return [
      { what: `Put each row in its group’s bucket${then}`, term: `${AGGREGATES.hash}${thenSort}` },
    ];
  }
  if (sorts.rows) {
    return [{ what: 'Sort the rows, then count each run', term: 'Sort, then group aggregate' }];
  }
  return [
    {
      what: `Count each run, the rows already come ${sorts.groups ? 'grouped' : 'in order'}${then}`,
      term: `${AGGREGATES.sorted}${thenSort}`,
    },
  ];
}
