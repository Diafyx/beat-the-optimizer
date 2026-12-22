import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  groupSorts,
  type AggregateMethod,
  type GroupKey,
  type Level,
  type Plan,
} from '../engine/index.ts';
import { AGGREGATES, groupCount, groupWords } from './group-words.ts';

const read = (file: string): Level => JSON.parse(readFileSync(file, 'utf8')) as Level;
const grouped = read('tests/fixtures/group-by-level.json');
const pairs = read('authoring/fixtures/two-column-index-level.json');
// Without the example's filter on status: one status would put the rows in order of both columns.
const twoColumns: Level = {
  ...pairs,
  tables: pairs.tables.map((table) => ({
    ...table,
    indexes: table.indexes.map(({ second, ...index }) =>
      second === undefined
        ? index
        : { ...index, second: { ...second, filters: [null, null] as const } },
    ),
  })),
};

const by = (level: Level, keys: readonly GroupKey[], ordered: boolean): Level => ({
  ...level,
  orderBy: null,
  groupBy: { keys, aggregates: [{ fn: 'count' }], ordered },
});

const plan = (index: string | null, aggregate: AggregateMethod): Plan => ({
  first:
    index === null
      ? { table: 'orders', access: 'seq' }
      : { table: 'orders', access: 'index', index },
  steps: [],
  aggregate,
});

const customer: GroupKey = { table: 'orders', column: 'customer_id' };
const status: GroupKey = { table: 'orders', column: 'status' };
const INDEX = 'orders_customer_id_idx';
const PAIR = 'orders_status_customer_id_idx';

describe('groupWords', () => {
  it.each<[string, Level, Plan, string, string]>([
    [
      'hash',
      by(grouped, [customer], false),
      plan(null, 'hash'),
      'Put each row in its group’s bucket',
      'Hash aggregate',
    ],
    [
      'hash, with an ORDER BY',
      by(grouped, [customer], true),
      plan(null, 'hash'),
      'Put each row in its group’s bucket, then sort the groups',
      'Hash aggregate, then sort',
    ],
    [
      'hash over rows in order, with an ORDER BY',
      by(grouped, [customer], true),
      plan(INDEX, 'hash'),
      'Put each row in its group’s bucket, then sort the groups',
      'Hash aggregate, then sort',
    ],
    [
      'sorted, rows in no order',
      by(grouped, [customer], true),
      plan(null, 'sorted'),
      'Sort the rows, then count each run',
      'Sort, then group aggregate',
    ],
    [
      'sorted, rows in order',
      by(grouped, [customer], true),
      plan(INDEX, 'sorted'),
      'Count each run, the rows already come in order',
      'Group aggregate',
    ],
    [
      'sorted, a key divided by a number',
      by(grouped, [{ ...customer, divideBy: 100 }], true),
      plan(INDEX, 'sorted'),
      'Sort the rows, then count each run',
      'Sort, then group aggregate',
    ],
    [
      'sorted, two keys in the order of an index',
      by(twoColumns, [status, customer], true),
      plan(PAIR, 'sorted'),
      'Count each run, the rows already come in order',
      'Group aggregate',
    ],
    [
      'sorted, two keys in the other order of an index, with an ORDER BY',
      by(twoColumns, [customer, status], true),
      plan(PAIR, 'sorted'),
      'Count each run, the rows already come grouped, then sort the groups',
      'Group aggregate, then sort',
    ],
    [
      'sorted, two keys in the other order of an index, without an ORDER BY',
      by(twoColumns, [customer, status], false),
      plan(PAIR, 'sorted'),
      'Count each run, the rows already come in order',
      'Group aggregate',
    ],
  ])('%s', (_, level, one, what, term) => {
    expect(groupWords(level, one)).toEqual([{ what, term }]);
    // The words name a sort of the rows and of the groups exactly when the engine adds one.
    const sorts = groupSorts(level, one);
    expect(what.startsWith('Sort the rows')).toBe(sorts?.rows);
    expect(what.endsWith('sort the groups')).toBe(sorts?.groups);
  });

  it('says nothing without a GROUP BY', () => {
    const level = read('tests/fixtures/example-level.json');
    expect(groupWords(level, level.costs.bestPlan)).toEqual([]);
  });
});

describe('groupCount', () => {
  it('counts groups, one in the singular', () => {
    expect([0, 1, 80_000].map(groupCount)).toEqual(['0 groups', '1 group', '80,000 groups']);
  });
});

describe('AGGREGATES', () => {
  it('names each way to group rows as the database does', () => {
    expect(AGGREGATES).toEqual({ hash: 'Hash aggregate', sorted: 'Group aggregate' });
  });
});
