import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { planCost, planStream } from './cost.ts';
import type { Level, Plan, Scan, Step, Stop } from './level.ts';

const read = (name: string): Level =>
  JSON.parse(
    readFileSync(new URL(`../../tests/fixtures/${name}`, import.meta.url), 'utf8'),
  ) as Level;

const refunds = read('limit-level.json');
const example = read('example-level.json');

const seq = (table: string): Scan => ({ table, access: 'seq' });
const byIndex = (table: string, index: string): Scan => ({ table, access: 'index', index });
const plan = (first: Scan, ...steps: Step[]): Plan => ({ first, steps });
const hash = (scan: Scan): Step => ({ join: 'hash', scan });
const loop = (scan: Scan): Step => ({ join: 'nestedLoop', scan });
const merge = (scan: Scan): Step => ({ join: 'merge', scan });
const inl = (table: string, index: string): Step => ({ join: 'indexNestedLoop', table, index });

const total = (level: Level, p: Plan): number => planCost(level, p).total;

/** The level without its LIMIT: format 1, with no stops. */
function unlimited(level: Level): Level {
  const copy = structuredClone(level) as { -readonly [K in keyof Level]: Level[K] };
  Reflect.deleteProperty(copy, 'limit');
  const cardinalities = { ...copy.cardinalities };
  Reflect.deleteProperty(cardinalities, 'stops');
  return { ...copy, format: 1, cardinalities };
}

const byDate = byIndex('orders', 'orders_created_at_idx');
const byStatus = byIndex('orders', 'orders_status_idx');
const createdAt = { table: 'orders', column: 'created_at' };

describe('planCost with LIMIT: the worked example in docs/cost-model.md', () => {
  it('walks orders_created_at_idx to the tenth refund: 396,040', () => {
    expect(planCost(refunds, plan(byDate))).toEqual({
      operators: [
        {
          kind: 'indexScan',
          table: 'orders',
          index: 'orders_created_at_idx',
          inOrder: false,
          rows: 10,
          cost: 396040,
          stopped: true,
        },
      ],
      total: 396040,
    });
  });

  it('reads the refunds through orders_status_idx and keeps the best ten: 9,000', () => {
    expect(planCost(refunds, plan(byStatus))).toEqual({
      operators: [
        {
          kind: 'indexScan',
          table: 'orders',
          index: 'orders_status_idx',
          inOrder: false,
          rows: 1000,
          cost: 4000,
        },
        // 1,000 × ⌈log2 min(1,000, 20)⌉ = 1,000 × 5
        { kind: 'sort', reason: 'orderBy', column: createdAt, rows: 1000, cost: 5000, keep: 10 },
      ],
      total: 9000,
    });
  });

  it('seq scans and keeps the best ten: 105,000', () => {
    expect(total(refunds, plan(seq('orders')))).toBe(105000);
  });

  it('costs 400,000, 14,000 and 110,000 without the limit', () => {
    const level = unlimited(refunds);
    expect([plan(byDate), plan(byStatus), plan(seq('orders'))].map((p) => total(level, p))).toEqual(
      [400000, 14000, 110000],
    );
  });

  it('matches the stored costs of the example', () => {
    expect(total(refunds, refunds.costs.bestPlan)).toBe(refunds.costs.best);
    expect(total(refunds, refunds.optimizer.plan)).toBe(refunds.costs.optimizer);
  });
});

/** ADR 0006, rule 4: Big Co, the 7th customer, has 200,000 orders, one in every five. */
const bigCo: Level = {
  ...example,
  format: 2,
  tables: [
    {
      name: 'customers',
      rows: 50000,
      filter: "name = 'Big Co'",
      storedOrder: 'customer_id',
      columns: [
        { name: 'customer_id', type: 'integer', stats: null },
        { name: 'name', type: 'text', stats: null },
      ],
      indexes: [],
    },
    {
      name: 'orders',
      rows: 1000000,
      filter: null,
      storedOrder: 'order_id',
      columns: [
        { name: 'order_id', type: 'integer', stats: null },
        { name: 'customer_id', type: 'integer', stats: null },
      ],
      indexes: [{ name: 'orders_customer_id_idx', column: 'customer_id' }],
    },
  ],
  joins: [
    {
      left: { table: 'customers', column: 'customer_id' },
      right: { table: 'orders', column: 'customer_id' },
    },
  ],
  orderBy: null,
  limit: 10,
  cardinalities: {
    scans: [
      { table: 'customers', filtered: 1, indexes: [] },
      {
        table: 'orders',
        filtered: 1000000,
        indexes: [{ index: 'orders_customer_id_idx', matched: 1000000 }],
      },
    ],
    joins: [{ tables: ['customers', 'orders'], rows: 200000 }],
    lookups: [{ outer: ['customers'], index: 'orders_customer_id_idx', fetched: 200000 }],
    stops: [
      {
        order: ['customers', 'orders'],
        start: { kind: 'scan', scan: seq('customers'), scanned: 7 },
        rows: [1, 10],
        steps: [
          {
            table: 'orders',
            fetched: [{ index: 'orders_customer_id_idx', fetched: 10 }],
            place: 50,
            merge: null,
          },
        ],
      },
      {
        order: ['orders', 'customers'],
        start: { kind: 'scan', scan: seq('orders'), scanned: 50 },
        rows: [50, 10],
        steps: [{ table: 'customers', fetched: [], place: 1, merge: null }],
      },
    ],
  },
};

const lookup = plan(seq('customers'), inl('orders', 'orders_customer_id_idx'));
const both = ['customers', 'orders'];

describe('planCost with LIMIT: the examples of ADR 0006, rule 4', () => {
  it('looks up Big Co once and fetches ten orders: 61', () => {
    expect(planCost(bigCo, lookup)).toEqual({
      operators: [
        { kind: 'seqScan', table: 'customers', rows: 1, cost: 7, stopped: true },
        {
          kind: 'join',
          method: 'indexNestedLoop',
          tables: both,
          rows: 10,
          cost: 44,
          stopped: true,
        },
        { kind: 'joinOutput', tables: both, rows: 10, cost: 10, stopped: true },
      ],
      total: 61,
    });
    expect(total(unlimited(bigCo), lookup)).toBe(1050004);
  });

  it('reads the inner input of a nested loop in full: 1,000,067', () => {
    expect(total(bigCo, plan(seq('customers'), loop(seq('orders'))))).toBe(1000067);
  });

  it('hashes customers in full and probes 50 orders: 50,111', () => {
    const cost = planCost(bigCo, plan(seq('orders'), hash(seq('customers'))));
    expect(cost.operators.map((operator) => [operator.cost, operator.stopped])).toEqual([
      [50, true],
      [50000, undefined],
      [51, true],
      [10, true],
    ]);
    expect(cost.total).toBe(50111);
  });

  it('hashes orders in full: 2,000,018', () => {
    expect(total(bigCo, plan(seq('customers'), hash(seq('orders'))))).toBe(2000018);
  });
});

/** ADR 0006, rule 5: customers 1, 2 and 3 have 4, 0 and 8 orders. */
const firstOrders: Level = {
  ...bigCo,
  tables: bigCo.tables.map((table) => ({ ...table, filter: null })),
  orderBy: { table: 'customers', column: 'customer_id' },
  cardinalities: {
    ...bigCo.cardinalities,
    scans: [
      { table: 'customers', filtered: 50000, indexes: [] },
      ...bigCo.cardinalities.scans.slice(1),
    ],
    joins: [{ tables: both, rows: 1000000 }],
    lookups: [{ outer: ['customers'], index: 'orders_customer_id_idx', fetched: 1000000 }],
    stops: [
      {
        order: both,
        start: { kind: 'scan', scan: seq('customers'), scanned: 3 },
        rows: [3, 10],
        steps: [
          {
            table: 'orders',
            fetched: [{ index: 'orders_customer_id_idx', fetched: 10 }],
            place: 312,
            merge: {
              rows: 12,
              scanned: null,
              indexes: [{ index: 'orders_customer_id_idx', matched: 12 }],
            },
          },
        ],
      },
    ],
  },
};

const merged = plan(seq('customers'), merge(byIndex('orders', 'orders_customer_id_idx')));

describe('planCost with LIMIT: the merge join of ADR 0006, rule 5', () => {
  it("reads the orders of customers 1 to 3, all of customer 3's: 76", () => {
    expect(planCost(firstOrders, merged).operators.map(({ cost }) => cost)).toEqual([
      3, 48, 15, 10,
    ]);
    expect(total(firstOrders, merged)).toBe(76);
  });

  it('sorts a merge join input that is not in order in full, then reads it to the stop', () => {
    const sortedInner = plan(seq('customers'), merge(seq('orders')));
    const operators = planCost(firstOrders, sortedInner).operators;
    // ceilLog2(1,000,000) = 20
    expect(operators.map(({ kind, cost }) => [kind, cost])).toEqual([
      ['seqScan', 3],
      ['seqScan', 1000000],
      ['sort', 20000000],
      ['join', 15],
      ['joinOutput', 10],
    ]);
  });
});

describe('planCost with LIMIT: the limit and the result', () => {
  const oneTable = (filtered: number, limit: number, stops: readonly Stop[]): Level => ({
    ...refunds,
    limit,
    cardinalities: {
      ...refunds.cardinalities,
      scans: refunds.cardinalities.scans.map((scan) => ({ ...scan, filtered })),
      stops,
    },
  });

  it('stops at the last row when the query returns exactly the limit', () => {
    const [stop] = refunds.cardinalities.stops ?? [];
    expect(total(oneTable(10, 10, stop === undefined ? [] : [stop]), plan(byDate))).toBe(396040);
  });

  it('runs every plan in full when the query returns fewer rows than the limit', () => {
    const level = oneTable(9, 10, []);
    expect(total(level, plan(byDate))).toBe(400000);
    // A full sort of 9 rows: 9 × ⌈log2 9⌉ = 36, with no rows to drop.
    expect(planCost(level, plan(byStatus)).operators.at(-1)).toEqual({
      kind: 'sort',
      reason: 'orderBy',
      column: createdAt,
      rows: 9,
      cost: 36,
    });
  });

  it('charges a full sort when the result is at most twice the limit', () => {
    const level = oneTable(15, 10, refunds.cardinalities.stops ?? []);
    // 15 × ⌈log2 min(15, 20)⌉ = 15 × 4
    expect(planCost(level, plan(byStatus)).operators.at(-1)?.cost).toBe(60);
  });
});

describe('planStream', () => {
  it('is null for a plan that sorts for ORDER BY', () => {
    expect(planStream(refunds, plan(byStatus))).toBeNull();
  });

  it('starts at the first scan, or at the last sorted outer input of a merge join', () => {
    expect(planStream(bigCo, lookup)).toEqual({
      order: both,
      start: { kind: 'scan', scan: seq('customers') },
      startColumn: null,
      from: 0,
      steps: [
        {
          table: 'orders',
          outer: ['customers'],
          column: 'customer_id',
          outerColumn: { table: 'customers', column: 'customer_id' },
        },
      ],
      merges: [],
    });
    expect(planStream(bigCo, plan(seq('orders'), merge(seq('customers'))))).toEqual({
      order: ['orders', 'customers'],
      start: { kind: 'sort', before: 'customers' },
      startColumn: { table: 'orders', column: 'customer_id' },
      from: 0,
      steps: [
        {
          table: 'customers',
          outer: ['orders'],
          column: 'customer_id',
          outerColumn: { table: 'orders', column: 'customer_id' },
        },
      ],
      merges: [0],
    });
    expect(planStream(firstOrders, merged)?.merges).toEqual([0]);
  });

  // The game shows whether a plan can stop before the run, so it must not read the counts.
  it('reads no counts: only the tables, indexes, joins and ORDER BY', () => {
    const blind = (level: Level): Level => ({
      ...level,
      cardinalities: { scans: [], joins: [], lookups: [], stops: [] },
    });
    for (const [level, p] of [
      [refunds, plan(byStatus)],
      [refunds, plan(byDate)],
      [bigCo, lookup],
      [bigCo, plan(seq('orders'), merge(seq('customers')))],
      [firstOrders, merged],
    ] as const) {
      expect(planStream(blind(level), p)).toEqual(planStream(level, p));
    }
  });
});

describe('planCost with LIMIT: a level that lacks a stop count', () => {
  const withStop = (level: Level, i: number, change: (stop: Stop) => Stop): Level => ({
    ...level,
    cardinalities: {
      ...level.cardinalities,
      stops: (level.cardinalities.stops ?? []).map((stop, j) => (j === i ? change(stop) : stop)),
    },
  });
  const firstStep = (stop: Stop, change: object): Stop => ({
    ...stop,
    steps: stop.steps.map((step, i) => (i === 0 ? { ...step, ...change } : step)),
  });

  it.each<[string, Level, Plan, string]>([
    [
      'no stops at all',
      { ...refunds, cardinalities: unlimited(refunds).cardinalities },
      plan(byDate),
      'The level has no stop for the join order orders',
    ],
    [
      'no stop for the plan',
      withStop(refunds, 0, (stop) => ({ ...stop, start: { kind: 'sort', before: 'orders' } })),
      plan(byDate),
      'The level has no stop for the join order orders',
    ],
    [
      'no row counts',
      withStop(refunds, 0, (stop) => ({ ...stop, rows: [] })),
      plan(byDate),
      'The level has no stop rows',
    ],
    [
      'no counts for a step',
      withStop(bigCo, 0, (stop) => ({ ...stop, steps: [] })),
      lookup,
      'The level has no stop counts for orders',
    ],
    [
      'counts for another table',
      withStop(bigCo, 0, (stop) => firstStep(stop, { table: 'customers' })),
      lookup,
      "The level's stop joins customers where the plan joins orders",
    ],
    [
      'no fetched count for the index',
      withStop(bigCo, 0, (stop) => firstStep(stop, { fetched: [] })),
      lookup,
      'The level has no stop count for orders_customer_id_idx',
    ],
    [
      'no merge join counts',
      withStop(firstOrders, 0, (stop) => firstStep(stop, { merge: null })),
      merged,
      'The level has no merge join counts for orders in its stop',
    ],
    [
      'no merge join count for the index',
      withStop(firstOrders, 0, (stop) =>
        firstStep(stop, { merge: { rows: 12, scanned: null, indexes: [] } }),
      ),
      merged,
      'The level has no merge join count for orders_customer_id_idx',
    ],
    [
      'no merge join count of the rows of a table stored in order',
      {
        ...firstOrders,
        cardinalities: {
          ...firstOrders.cardinalities,
          stops: [
            {
              order: ['orders', 'customers'],
              start: {
                kind: 'scan',
                scan: byIndex('orders', 'orders_customer_id_idx'),
                scanned: 10,
              },
              rows: [10, 10],
              steps: [
                {
                  table: 'customers',
                  fetched: [],
                  place: 3,
                  merge: { rows: 3, scanned: null, indexes: [] },
                },
              ],
            },
          ],
        },
      },
      plan(byIndex('orders', 'orders_customer_id_idx'), merge(seq('customers'))),
      'The level has no merge join count of the rows of customers',
    ],
  ])('throws on %s', (_, level, badPlan, message) => {
    expect(() => planCost(level, badPlan)).toThrow(new Error(message));
  });
});
