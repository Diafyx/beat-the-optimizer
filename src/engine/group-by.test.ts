// GROUP BY (ADR 0009): the worked examples, the order of the rows that reach
// the aggregate, the plan space, validation, and the engine against a
// simulation over real rows.
import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  levelFrom,
  simulate,
  type DataFilter,
  type Dataset,
  type DataTable,
} from '../../tests/engine/dataset.ts';
import { groupSorts, planCost } from './cost.ts';
import type { GroupBy, GroupKey, JoinPredicate, Level, Plan, Step } from './level.ts';
import { allowedByLocks, bestPlan, enumeratePlans } from './plans.ts';
import { validateLevel, type LevelError } from './validate.ts';

type Mutable<T> = { -readonly [K in keyof T]: Mutable<T[K]> };

const fixture = (name: string): Level =>
  JSON.parse(
    readFileSync(new URL(`../../tests/fixtures/${name}.json`, import.meta.url), 'utf8'),
  ) as Level;
const example = fixture('group-by-level');

function edited(level: Level, edit: (level: Mutable<Level>) => void): Level {
  const copy = structuredClone(level) as Mutable<Level>;
  edit(copy);
  return copy;
}

/** The item at `i`, which the level has. */
function at<T>(items: readonly T[] | undefined, i: number): T {
  const item = items?.[i];
  if (item === undefined) throw new Error(`No item ${String(i)}`);
  return item;
}

/** The GROUP BY of a level or a dataset that has one. */
function groupByOf(level: { readonly groupBy?: GroupBy }): GroupBy {
  if (level.groupBy === undefined) throw new Error('No GROUP BY');
  return level.groupBy;
}

const costsOf = (level: Level, plan: Plan): number[] =>
  planCost(level, plan).operators.map(({ cost }) => cost);

const seq: Plan = { first: { table: 'orders', access: 'seq' }, steps: [] };
const index: Plan = {
  first: { table: 'orders', access: 'index', index: 'orders_customer_id_idx' },
  steps: [],
};
const customerId: GroupKey = { table: 'orders', column: 'customer_id' };

describe('the worked example with GROUP BY in docs/cost-model.md', () => {
  it('index-only scan, sorted aggregate: 2,000,000', () => {
    expect(planCost(example, { ...index, aggregate: 'sorted' })).toEqual({
      operators: [
        {
          kind: 'indexScan',
          table: 'orders',
          index: 'orders_customer_id_idx',
          inOrder: false,
          indexOnly: true,
          rows: 1000000,
          cost: 1000000,
        },
        { kind: 'aggregate', method: 'sorted', rows: 80000, cost: 1000000 },
      ],
      total: 2000000,
    });
  });

  it('seq scan, hash aggregate, sort of the groups: 3,360,000', () => {
    const { operators, total } = planCost(example, { ...seq, aggregate: 'hash' });
    expect(operators.slice(1)).toEqual([
      { kind: 'aggregate', method: 'hash', rows: 80000, cost: 1000000 },
      { kind: 'groupSort', reason: 'orderBy', keys: [customerId], rows: 80000, cost: 1360000 },
    ]);
    expect(total).toBe(3360000);
  });

  it('seq scan, sort, sorted aggregate: 22,000,000', () => {
    const { operators, total } = planCost(example, { ...seq, aggregate: 'sorted' });
    expect(operators.slice(1)).toEqual([
      { kind: 'groupSort', reason: 'groupBy', keys: [customerId], rows: 1000000, cost: 20000000 },
      { kind: 'aggregate', method: 'sorted', rows: 80000, cost: 1000000 },
    ]);
    expect(total).toBe(22000000);
  });

  it('index-only scan, hash aggregate, sort of the groups: 3,360,000', () => {
    expect(costsOf(example, { ...index, aggregate: 'hash' })).toEqual([1000000, 1000000, 1360000]);
  });

  it('is a valid level whose best plan is the index-only scan', () => {
    expect(validateLevel(example)).toEqual([]);
    expect(bestPlan(example).plan).toEqual({ ...index, aggregate: 'sorted' });
  });

  it('lets the hash aggregate win when the index no longer covers the query', () => {
    // sum(amount) reads a column the index doesn't have, so each match costs a visit.
    const level = edited(example, (level) => {
      at(level.tables, 0).indexes = [
        { name: 'orders_customer_id_idx', column: 'customer_id', covers: false },
      ];
      at(level.cardinalities.scans, 0).indexes = [
        { index: 'orders_customer_id_idx', matched: 1000000 },
      ];
      level.groupBy = {
        ...level.groupBy,
        aggregates: [{ fn: 'sum', column: { table: 'orders', column: 'amount' } }],
      } as Mutable<GroupBy>;
      level.costs.best = 3360000;
      level.costs.bestPlan = { ...seq, aggregate: 'hash' } as Mutable<Plan>;
    });
    expect(planCost(level, { ...index, aggregate: 'sorted' }).total).toBe(5000000);
    expect(bestPlan(level).cost.total).toBe(3360000);
    expect(validateLevel(level)).toEqual([]);
  });

  it('ties the first two plans without ORDER BY', () => {
    const level = edited(example, (level) => {
      (level.groupBy as Mutable<GroupBy>).ordered = false;
    });
    expect(planCost(level, { ...index, aggregate: 'sorted' }).total).toBe(2000000);
    expect(planCost(level, { ...index, aggregate: 'hash' }).total).toBe(2000000);
    expect(planCost(level, { ...seq, aggregate: 'hash' }).total).toBe(2000000);
    // On a tie, the first plan in enumeration order: the seq scan comes first.
    expect(bestPlan(level).plan).toEqual({ ...seq, aggregate: 'hash' });
    const read = edited(level, (level) => {
      level.locks = [{ kind: 'access', scan: index.first as Mutable<Plan['first']> }];
    });
    const allowed = enumeratePlans(read).filter((one) => allowedByLocks(read, one));
    expect(allowed.map(({ aggregate }) => aggregate)).toEqual(['sorted', 'hash']);
  });
});

/**
 * ADR 0009, rule 4: the customers who signed up in December, with what each
 * spent. 2,000 signed up, they have 6,000 orders, and 1,800 of them ordered.
 */
const december: Level = edited(example, (level) => {
  level.id = 'example-december-customers';
  level.sql =
    "SELECT c.customer_id, sum(o.amount) FROM customers c JOIN orders o ON o.customer_id = c.customer_id WHERE c.signed_up >= '2026-12-01' GROUP BY c.customer_id ORDER BY c.customer_id";
  const orders = at(level.tables, 0);
  at(orders.indexes, 0).covers = false;
  level.tables = [
    {
      name: 'customers',
      rows: 100000,
      filter: "signed_up >= '2026-12-01'",
      storedOrder: 'customer_id',
      columns: [
        { name: 'customer_id', type: 'integer', stats: null },
        { name: 'signed_up', type: 'date', stats: null },
      ],
      indexes: [{ name: 'customers_pkey', column: 'customer_id', covers: false }],
    },
    orders,
  ];
  level.joins = [
    {
      left: { table: 'customers', column: 'customer_id' },
      right: { table: 'orders', column: 'customer_id' },
    },
  ];
  level.groupBy = {
    keys: [{ table: 'customers', column: 'customer_id' }],
    aggregates: [{ fn: 'sum', column: { table: 'orders', column: 'amount' } }],
    ordered: true,
  };
  level.cardinalities = {
    scans: [
      {
        table: 'customers',
        filtered: 2000,
        indexes: [{ index: 'customers_pkey', matched: 100000 }],
      },
      {
        table: 'orders',
        filtered: 1000000,
        indexes: [{ index: 'orders_customer_id_idx', matched: 1000000 }],
      },
    ],
    joins: [{ tables: ['customers', 'orders'], rows: 6000 }],
    lookups: [
      { outer: ['customers'], index: 'orders_customer_id_idx', fetched: 6000 },
      { outer: ['orders'], index: 'customers_pkey', fetched: 1000000 },
    ],
    groups: 1800,
  };
  level.optimizer.plan = {
    first: { table: 'customers', access: 'seq' },
    steps: [{ join: 'hash', scan: { table: 'orders', access: 'seq' } }],
    aggregate: 'hash',
  };
  level.optimizer.explain.children[0]?.children.push({
    nodeType: 'Seq Scan',
    relation: 'customers',
    index: null,
    estimatedRows: 2000,
    estimatedCost: 1800,
    children: [],
  });
  level.costs = {
    best: 144000,
    optimizer: 2133800,
    bestPlan: {
      first: { table: 'customers', access: 'seq' },
      steps: [{ join: 'indexNestedLoop', table: 'orders', index: 'orders_customer_id_idx' }],
      aggregate: 'sorted',
    },
  };
});

describe('the example of ADR 0009, rule 4', () => {
  it('keeps the order of the customers through an index nested loop: 144,000', () => {
    expect(costsOf(december, december.costs.bestPlan)).toEqual([100000, 32000, 6000, 6000]);
    expect(bestPlan(december).cost.total).toBe(144000);
  });

  it('hashes after a hash join, then sorts the groups: 2,133,800', () => {
    expect(costsOf(december, december.optimizer.plan)).toEqual([
      100000, 1000000, 1002000, 6000, 6000, 19800,
    ]);
  });

  it('is a valid level', () => {
    expect(validateLevel(december)).toEqual([]);
  });
});

/** One table, `name`, read by a seq scan or by a scan of `index` that covers the query. */
function oneTable(
  name: string,
  rows: number,
  index: { readonly name: string; readonly column: string; readonly second?: string },
  groupBy: GroupBy,
  groups: number,
): Level {
  return edited(example, (level) => {
    const columns = [index.column, ...(index.second === undefined ? [] : [index.second])];
    level.tables = [
      {
        name,
        rows,
        filter: null,
        storedOrder: null,
        columns: columns.map((column) => ({ name: column, type: 'integer', stats: null })),
        indexes: [
          {
            name: index.name,
            column: index.column,
            ...(index.second === undefined
              ? {}
              : { second: { column: index.second, filters: [null, null] } }),
            covers: true,
          },
        ],
      },
    ];
    level.groupBy = groupBy as Mutable<GroupBy>;
    level.cardinalities = {
      scans: [
        {
          table: name,
          filtered: rows,
          indexes: [{ index: index.name, matched: rows, visits: 0 }],
        },
      ],
      joins: [],
      lookups: [],
      groups,
    };
    const scan = at(at(level.optimizer.explain.children, 0).children, 0);
    scan.relation = name;
    level.optimizer.plan = { first: { table: name, access: 'seq' }, steps: [], aggregate: 'hash' };
    level.costs.bestPlan = {
      first: { table: name, access: 'index', index: index.name },
      steps: [],
      aggregate: 'sorted',
    };
  });
}

describe('the examples of ADR 0009 with two keys, and with a key that divides a column', () => {
  const salesIndex = { name: 'sales_region_store_idx', column: 'region_id', second: 'store_id' };
  const byKeys = (first: string, second: string): GroupBy => ({
    keys: [ref('sales', first), ref('sales', second)],
    aggregates: [{ fn: 'count' }],
    ordered: true,
  });
  const sales = oneTable('sales', 2000000, salesIndex, byKeys('region_id', 'store_id'), 20000);
  const reordered = oneTable('sales', 2000000, salesIndex, byKeys('store_id', 'region_id'), 20000);
  const read = (level: Level, aggregate: 'sorted' | 'hash', access: 'seq' | 'index') =>
    planCost(level, {
      first:
        access === 'seq'
          ? { table: 'sales', access }
          : { table: 'sales', access, index: salesIndex.name },
      steps: [],
      aggregate,
    }).total;

  it('reads the groups of (region_id, store_id) in order from the index: 4,000,000', () => {
    expect(read(sales, 'sorted', 'index')).toBe(4000000);
    expect(read(sales, 'sorted', 'seq')).toBe(46000000);
    expect(
      validateLevel({ ...sales, costs: { ...sales.costs, best: 4000000, optimizer: 4300000 } }),
    ).toEqual([]);
  });

  it('sorts the groups of (store_id, region_id) for the ORDER BY: 4,300,000', () => {
    expect(read(reordered, 'sorted', 'index')).toBe(4300000);
    expect(read(reordered, 'hash', 'index')).toBe(4300000);
    expect(read(reordered, 'sorted', 'seq')).toBe(46000000);
  });

  it('always sorts the rows for a band of amounts: 22,000,000 against 2,010,000', () => {
    const bands = oneTable(
      'payments',
      1000000,
      { name: 'payments_amount_cents_idx', column: 'amount_cents' },
      {
        keys: [ref('payments', 'amount_cents', 10000)],
        aggregates: [{ fn: 'count' }],
        ordered: true,
      },
      1000,
    );
    const best = bestPlan(bands);
    expect(best.plan).toEqual({
      first: { table: 'payments', access: 'seq' },
      steps: [],
      aggregate: 'hash',
    });
    expect(best.cost.total).toBe(2010000);
    expect(
      planCost(bands, {
        first: { table: 'payments', access: 'index', index: 'payments_amount_cents_idx' },
        steps: [],
        aggregate: 'sorted',
      }).total,
    ).toBe(22000000);
  });
});

const COLUMNS = ['a', 'b', 'c'] as const;
const ROWS = [
  [1, 2, 3],
  [2, 1, 1],
  [1, 1, 2],
  [3, 3, 1],
  [2, 2, 2],
];

/** t, stored in no order with an index on (a, b) and one on c, joined to u on u.a = t.c. */
const twoTables = (filters: readonly DataFilter[] = []): Dataset => ({
  tables: [
    {
      name: 't',
      columns: COLUMNS,
      rows: ROWS,
      storedOrder: null,
      indexes: [
        { name: 't_ab_idx', column: 'a', second: 'b' },
        { name: 't_c_idx', column: 'c' },
      ],
      filters,
    },
    {
      name: 'u',
      columns: COLUMNS,
      rows: [...ROWS].sort((x, y) => (x[0] ?? 0) - (y[0] ?? 0)),
      storedOrder: 'a',
      indexes: [{ name: 'u_a_idx', column: 'a' }],
      filters: [],
    },
  ],
  joins: [{ left: { table: 't', column: 'c' }, right: { table: 'u', column: 'a' } }],
  orderBy: null,
});

const ref = (table: string, column: string, divideBy?: number): GroupKey => ({
  table,
  column,
  ...(divideBy === undefined ? {} : { divideBy }),
});
const grouped = (keys: readonly GroupKey[], data = twoTables()): Level =>
  levelFrom({ ...data, groupBy: { keys, aggregates: [{ fn: 'count' }], ordered: true } });

const tab: Plan['first'] = { table: 't', access: 'index', index: 't_ab_idx' };
const tSeq: Plan['first'] = { table: 't', access: 'seq' };
const uSeq: Plan['first'] = { table: 'u', access: 'seq' };
const plan = (
  first: Plan['first'],
  steps: Step[] = [],
  aggregate: 'sorted' | 'hash' = 'sorted',
) => ({
  first,
  steps,
  aggregate,
});
const toU = (join: 'hash' | 'nestedLoop' | 'merge'): Step => ({ join, scan: uSeq });
const lookUpU: Step = { join: 'indexNestedLoop', table: 'u', index: 'u_a_idx' };

describe('which rows reach the aggregate in order of the keys (ADR 0009, rule 4)', () => {
  const inIndexOrder = grouped([ref('t', 'a'), ref('t', 'b')]);
  const inOtherOrder = grouped([ref('t', 'b'), ref('t', 'a')]);

  it('reads two keys in order from an index on both, in either order', () => {
    expect(groupSorts(inIndexOrder, plan(tab))).toEqual({ rows: false, groups: false });
    // The groups come in the index's order, (a, b), so ORDER BY b, a sorts them.
    expect(groupSorts(inOtherOrder, plan(tab))).toEqual({ rows: false, groups: true });
    expect(groupSorts(inIndexOrder, plan(tSeq))).toEqual({ rows: true, groups: false });
    expect(groupSorts(inIndexOrder, plan(tab, [], 'hash'))).toEqual({ rows: false, groups: true });
  });

  it('sorts no groups without ORDER BY', () => {
    const level = { ...inOtherOrder, groupBy: { ...groupByOf(inOtherOrder), ordered: false } };
    expect(groupSorts(level, plan(tab))).toEqual({ rows: false, groups: false });
    expect(groupSorts(level, plan(tab, [], 'hash'))).toEqual({ rows: false, groups: false });
  });

  it('keeps that order through a nested loop and an index nested loop, not a hash join', () => {
    expect(groupSorts(inIndexOrder, plan(tab, [toU('nestedLoop')]))?.rows).toBe(false);
    expect(groupSorts(inIndexOrder, plan(tab, [lookUpU]))?.rows).toBe(false);
    expect(groupSorts(inIndexOrder, plan(tab, [toU('hash')]))?.rows).toBe(true);
  });

  it('keeps it through a merge join only if the merge join needs no sort of the rows so far', () => {
    // The merge join is on t.c, so it sorts the rows of t_ab_idx.
    expect(groupSorts(inIndexOrder, plan(tab, [toU('merge')]))?.rows).toBe(true);
    // Joined on t.a instead, the rows so far are already in order.
    const onA = grouped([ref('t', 'a'), ref('t', 'b')], {
      ...twoTables(),
      joins: [{ left: { table: 't', column: 'a' }, right: { table: 'u', column: 'a' } }],
    });
    expect(groupSorts(onA, plan(tab, [toU('merge')]))).toEqual({ rows: false, groups: false });
  });

  it('counts a key in order when a join made it equal to a column in order', () => {
    // u is stored in order of u.a, which the join makes equal to t.c.
    const level = grouped([ref('t', 'c')]);
    expect(groupSorts(level, plan(uSeq, [{ join: 'nestedLoop', scan: tSeq }]))).toEqual({
      rows: false,
      groups: false,
    });
    expect(groupSorts(level, plan(tab, [toU('merge')]))).toEqual({ rows: false, groups: false });
  });

  it('never has rows in order of a key that divides a column', () => {
    const level = grouped([ref('t', 'a', 2)]);
    expect(groupSorts(level, plan(tab))).toEqual({ rows: true, groups: false });
    const two = grouped([ref('t', 'a'), ref('t', 'b', 2)]);
    expect(groupSorts(two, plan(tab))).toEqual({ rows: true, groups: false });
  });

  it('has rows in order of the second column of an index whose first one a filter fixes', () => {
    const level = grouped([ref('t', 'b')], twoTables([{ column: 'a', oneOf: [1] }]));
    expect(groupSorts(level, plan(tab))).toEqual({ rows: false, groups: false });
    // Both columns are in order on their own, so the groups are in order of (b, a) too.
    const both = grouped([ref('t', 'b'), ref('t', 'a')], twoTables([{ column: 'a', oneOf: [1] }]));
    expect(groupSorts(both, plan(tab))).toEqual({ rows: false, groups: false });
  });

  it('is null without a GROUP BY', () => {
    expect(groupSorts(levelFrom(twoTables()), { first: tSeq, steps: [toU('hash')] })).toBeNull();
  });
});

describe('the plan space with a GROUP BY (ADR 0009, rule 2)', () => {
  it('has every join plan with a sorted and then a hash aggregate', () => {
    const level = grouped([ref('t', 'a')]);
    const plain = enumeratePlans(levelFrom(twoTables()));
    expect(enumeratePlans(level)).toEqual(
      plain.flatMap((one) => [
        { ...one, aggregate: 'sorted' },
        { ...one, aggregate: 'hash' },
      ]),
    );
  });

  it('doubles the four-table star example to 39,396 plans', () => {
    const star = fixture('star-level');
    expect(enumeratePlans(star)).toHaveLength(19698);
    const groupBy: GroupBy = {
      keys: [{ table: 'stores', column: 'store_id' }],
      aggregates: [{ fn: 'count' }],
      ordered: false,
    };
    expect(enumeratePlans({ ...star, groupBy })).toHaveLength(39396);
  });

  it('allows only the locked aggregate', () => {
    const level: Level = { ...example, locks: [{ kind: 'aggregate', method: 'hash' }] };
    const allowed = enumeratePlans(level).filter((one) => allowedByLocks(level, one));
    expect(allowed).toEqual([
      { ...seq, aggregate: 'hash' },
      { ...index, aggregate: 'hash' },
    ]);
  });
});

describe('levels with a GROUP BY that the engine cannot score', () => {
  it('refuses a plan that does not say how it groups', () => {
    expect(() => planCost(example, seq)).toThrow(
      new Error('The plan does not say how it groups its rows'),
    );
  });

  it('refuses a plan that groups without a GROUP BY', () => {
    const level = fixture('example-level');
    expect(() => planCost(level, { ...level.costs.bestPlan, aggregate: 'hash' })).toThrow(
      new Error('The plan groups its rows, but the level has no GROUP BY'),
    );
  });

  it('refuses a level without a count of its groups', () => {
    const level = edited(example, (level) => {
      delete level.cardinalities.groups;
    });
    expect(() => planCost(level, { ...seq, aggregate: 'hash' })).toThrow(
      new Error('The level has no count of its groups'),
    );
  });
});

describe('validateLevel with a GROUP BY (rule 13)', () => {
  const error = (rule: number, message: string): LevelError => ({ rule, message });

  it.each<[string, Level, (level: Mutable<Level>) => void, LevelError[]]>([
    [
      'a GROUP BY key that is not a column',
      example,
      (level) => {
        at(level.groupBy?.keys, 0).column = 'customer';
      },
      [error(2, 'A GROUP BY key names orders.customer, which is not a column')],
    ],
    [
      'an aggregate that reads no column',
      example,
      (level) => {
        level.groupBy?.aggregates.push({ fn: 'max', column: { table: 'order', column: 'amount' } });
      },
      [error(2, 'The aggregate max names order.amount, which is not a column')],
    ],
    [
      'an index that covers the query without a key',
      example,
      (level) => {
        at(level.groupBy?.keys, 0).column = 'order_id';
      },
      [
        error(
          10,
          'The index orders_customer_id_idx does not cover the query, which uses orders.order_id',
        ),
      ],
    ],
    [
      'an index that covers the query without the column an aggregate reads',
      example,
      (level) => {
        level.groupBy?.aggregates.push({
          fn: 'avg',
          column: { table: 'orders', column: 'amount' },
        });
      },
      [
        error(
          10,
          'The index orders_customer_id_idx does not cover the query, which uses orders.amount',
        ),
      ],
    ],
    [
      'plans that do not say how they group',
      example,
      (level) => {
        delete level.optimizer.plan.aggregate;
        delete level.costs.bestPlan.aggregate;
      },
      [
        error(13, 'optimizer.plan does not say how it groups its rows'),
        error(13, 'costs.bestPlan does not say how it groups its rows'),
      ],
    ],
    [
      'two keys that the join makes equal',
      december,
      (level) => {
        level.groupBy?.keys.push({ table: 'orders', column: 'customer_id' });
      },
      [
        error(
          13,
          'The GROUP BY keys customers.customer_id and orders.customer_id are always equal',
        ),
      ],
    ],
    [
      'a key that divides a column that is not an integer',
      december,
      (level) => {
        level.groupBy?.keys.push({ table: 'customers', column: 'signed_up', divideBy: 7 });
      },
      [error(13, 'The GROUP BY key customers.signed_up divides a date column, not an integer')],
    ],
    [
      'a sum of a column that is not a number',
      december,
      (level) => {
        level.groupBy?.aggregates.push({
          fn: 'sum',
          column: { table: 'customers', column: 'signed_up' },
        });
      },
      [error(13, 'The aggregate sum reads customers.signed_up, a date column')],
    ],
    [
      'no count of the groups',
      example,
      (level) => {
        delete level.cardinalities.groups;
      },
      [error(13, 'cardinalities has no count of the groups')],
    ],
    [
      'more groups than rows',
      example,
      (level) => {
        level.cardinalities.groups = 1000001;
      },
      [error(13, 'The query has 1000001 groups of its 1000000 rows')],
    ],
    [
      'no groups of some rows',
      example,
      (level) => {
        level.cardinalities.groups = 0;
      },
      [error(13, 'The query has 0 groups of its 1000000 rows')],
    ],
    [
      'a stored order on a key without an index that starts with it',
      december,
      (level) => {
        at(level.tables, 0).indexes = [];
        at(level.cardinalities.scans, 0).indexes = [];
        level.cardinalities.lookups = level.cardinalities.lookups.slice(0, 1);
      },
      [
        error(
          13,
          'customers is stored in order of customers.customer_id, which a GROUP BY key is equal to, but no index starts with it',
        ),
      ],
    ],
    [
      'a stored order on a column that a join makes equal to a key, without such an index',
      december,
      (level) => {
        at(level.groupBy?.keys, 0).table = 'orders';
        at(level.tables, 0).indexes = [];
        at(level.cardinalities.scans, 0).indexes = [];
        level.cardinalities.lookups = level.cardinalities.lookups.slice(0, 1);
      },
      [
        error(
          13,
          'customers is stored in order of customers.customer_id, which a GROUP BY key is equal to, but no index starts with it',
        ),
      ],
    ],
  ])('rejects %s', (_, level, edit, errors) => {
    expect(validateLevel(edited(level, edit))).toEqual(errors);
  });

  it('accepts no groups of no rows, and a count with a column', () => {
    const level = edited(example, (level) => {
      level.cardinalities.groups = 0;
      at(level.cardinalities.scans, 0).filtered = 0;
      at(level.tables, 0).filter = 'customer_id < 0';
      level.groupBy?.aggregates.push({ fn: 'count', column: customerId });
    });
    expect(validateLevel(level).filter(({ rule }) => rule === 13)).toEqual([]);
  });

  it('accepts a stored order on a column that no key is equal to', () => {
    const level = edited(example, (level) => {
      at(level.tables, 0).storedOrder = 'order_id';
    });
    expect(validateLevel(level)).toEqual([]);
  });

  it('accepts a key that divides an integer column, and a sum of a number', () => {
    const level = edited(december, (level) => {
      level.groupBy?.keys.push({ table: 'orders', column: 'order_id', divideBy: 1000 });
      at(level.tables, 1).columns[2] = { name: 'amount', type: 'bigint', stats: null };
      level.cardinalities.groups = 2000;
      // Rows are never in order of a key that divides a column, so the hash aggregate wins.
      level.costs.best = 166000;
      level.costs.bestPlan.aggregate = 'hash';
      level.costs.optimizer = 2136000;
    });
    expect(validateLevel(level)).toEqual([]);
  });

  it.each<[string, (level: Mutable<Level>) => void, LevelError]>([
    [
      'a plan that groups',
      (level) => {
        level.optimizer.plan.aggregate = 'hash';
      },
      error(13, 'optimizer.plan groups its rows, but the query has no GROUP BY'),
    ],
    [
      'an aggregate lock',
      (level) => {
        level.locks.push({ kind: 'aggregate', method: 'sorted' });
      },
      error(13, 'An aggregate lock is set, but the query has no GROUP BY'),
    ],
  ])('rejects %s in a level without a GROUP BY', (_, edit, expected) => {
    expect(validateLevel(edited(fixture('example-level'), edit))).toContainEqual(expected);
  });
});

const value = fc.nat({ max: 3 });
const filterArbitrary: fc.Arbitrary<DataFilter> = fc.oneof(
  fc.record({ column: fc.constantFrom(...COLUMNS), atMost: value }),
  fc.record({
    column: fc.constantFrom(...COLUMNS),
    oneOf: fc.uniqueArray(value, { minLength: 1, maxLength: 2 }),
  }),
);

/**
 * A table of up to 8 rows, with an index on one column or two. A table stored
 * in order of a column has an index on it, as rule 13 asks when a key is equal
 * to that column.
 */
const tableArbitrary = (name: string): fc.Arbitrary<DataTable> =>
  fc
    .record({
      rows: fc.array(fc.tuple(value, value, value), { maxLength: 8 }),
      storedOrder: fc.constantFrom(null, ...COLUMNS),
      pair: fc.shuffledSubarray([...COLUMNS], { minLength: 2, maxLength: 2 }),
      two: fc.boolean(),
      filters: fc.uniqueArray(filterArbitrary, { maxLength: 2, selector: ({ column }) => column }),
      changed: fc.uniqueArray(fc.nat({ max: 7 }), { maxLength: 4 }),
    })
    .map(({ rows, storedOrder, pair: [first = 'a', second = 'b'], two, filters, changed }) => {
      const by = storedOrder === null ? -1 : COLUMNS.indexOf(storedOrder);
      return {
        name,
        columns: COLUMNS,
        rows: by === -1 ? rows : [...rows].sort((x, y) => (x[by] ?? 0) - (y[by] ?? 0)),
        storedOrder,
        indexes: [
          ...(two ? [{ name: `${name}_two_idx`, column: first, second }] : []),
          ...(storedOrder === null ? [] : [{ name: `${name}_stored_idx`, column: storedOrder }]),
        ],
        filters,
        changed: changed.filter((row) => row < rows.length),
      };
    });

/** Every key of `data` that no join predicate makes equal to another. */
function distinctKeys(data: Dataset): boolean {
  const [one, two] = data.groupBy?.keys ?? [];
  if (one === undefined || two === undefined) return true;
  const name = ({ table, column }: { table: string; column: string }) => `${table}.${column}`;
  // The columns equal to the first key, through any chain of join predicates.
  const equal = new Set([name(one)]);
  for (let grew = true; grew;) {
    grew = false;
    for (const { left, right } of data.joins) {
      if (equal.has(name(left)) !== equal.has(name(right))) {
        equal.add(name(left)).add(name(right));
        grew = true;
      }
    }
  }
  return !equal.has(name(two));
}

/** One to three tables joined in a tree, with a GROUP BY on one or two keys. */
const datasetArbitrary: fc.Arbitrary<Dataset> = fc
  .integer({ min: 1, max: 3 })
  .chain((size) => {
    const names = ['t0', 't1', 't2'].slice(0, size);
    const ref = fc.record({
      table: fc.constantFrom(...names),
      column: fc.constantFrom(...COLUMNS),
    });
    const key = fc
      .record({ ref, divideBy: fc.option(fc.constant(2), { freq: 4 }) })
      .map(({ ref: column, divideBy }): GroupKey =>
        divideBy === null ? column : { ...column, divideBy },
      );
    const join = (i: number): fc.Arbitrary<JoinPredicate> =>
      fc
        .record({
          to: fc.nat({ max: i - 1 }),
          left: fc.constantFrom(...COLUMNS),
          right: fc.constantFrom(...COLUMNS),
        })
        .map(({ to, left, right }) => ({
          left: { table: `t${String(to)}`, column: left },
          right: { table: `t${String(i)}`, column: right },
        }));
    return fc.record({
      tables: fc.tuple(...names.map(tableArbitrary)),
      joins: fc.tuple(...names.slice(1).map((_, i) => join(i + 1))),
      orderBy: fc.constant(null),
      groupBy: fc.record({
        keys: fc.array(key, { minLength: 1, maxLength: 2 }),
        aggregates: fc.array(
          fc.oneof(
            fc.constant({ fn: 'count' as const }),
            fc.record({ fn: fc.constantFrom('sum' as const, 'max' as const), column: ref }),
          ),
          { minLength: 1, maxLength: 2 },
        ),
        ordered: fc.boolean(),
      }),
    });
  })
  // Half the time, the keys are the columns of an index on two, in either
  // order, so that plans reach the aggregate in order of both.
  .chain((data) => {
    const pairs = data.tables.flatMap(({ name, indexes }) =>
      indexes.flatMap(({ column, second }) =>
        second === undefined ? [] : [[ref(name, column), ref(name, second)]],
      ),
    );
    if (pairs.length === 0) return fc.constant(data);
    return fc.oneof(
      fc.constant(data),
      fc.record({ keys: fc.constantFrom(...pairs), flip: fc.boolean() }).map(({ keys, flip }) => ({
        ...data,
        groupBy: { ...groupByOf(data), keys: flip ? [...keys].reverse() : keys },
      })),
    );
  })
  .filter(distinctKeys);

const picks = fc.array(fc.nat(), { minLength: 40, maxLength: 40 });

describe('GROUP BY: the engine against a simulation over real rows', () => {
  it('scores plans as a row-at-a-time run', () => {
    fc.assert(
      fc.property(datasetArbitrary, picks, (data, chosen) => {
        const level = levelFrom(data);
        const plans = enumeratePlans(level);
        for (const pick of chosen) {
          const one = at(plans, pick % plans.length);
          expect(costsOf(level, one)).toEqual(simulate(data, one).costs);
        }
      }),
      { numRuns: 300 },
    );
  }, 60_000);

  it('measures level files that pass validation', () => {
    fc.assert(
      fc.property(datasetArbitrary, (data) => {
        expect(validateLevel(levelFrom(data))).toEqual([]);
      }),
      { numRuns: 200 },
    );
  }, 60_000);

  it('never charges a hash aggregate more than a sorted one without ORDER BY', () => {
    fc.assert(
      fc.property(datasetArbitrary, (generated) => {
        const groupBy = { ...groupByOf(generated), ordered: false };
        const level = levelFrom({ ...generated, groupBy });
        const plans = enumeratePlans(level);
        for (let i = 0; i < plans.length; i += 2) {
          const [sorted, hash] = [at(plans, i), at(plans, i + 1)];
          expect(planCost(level, hash).total).toBeLessThanOrEqual(planCost(level, sorted).total);
        }
      }),
      { numRuns: 100 },
    );
  }, 60_000);
});
