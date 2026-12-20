// EXISTS and NOT EXISTS (ADR 0008): the worked examples, the plan space and
// the engine against a simulation over real rows.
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
import { planCost } from './cost.ts';
import type { JoinPredicate, Level, Plan, Scan, Subquery } from './level.ts';
import { bestPlan, enumeratePlans, joinOrder } from './plans.ts';
import { validateLevel, type LevelError } from './validate.ts';

type Mutable<T> = { -readonly [K in keyof T]: Mutable<T[K]> };

const fixture = (name: string): Level =>
  JSON.parse(
    readFileSync(new URL(`../../tests/fixtures/${name}.json`, import.meta.url), 'utf8'),
  ) as Level;
const example = fixture('exists-level');

function edited(level: Level, edit: (level: Mutable<Level>) => void): Level {
  const copy = structuredClone(level) as Mutable<Level>;
  edit(copy);
  return copy;
}

/** The item at `i`, which the example has. */
function at<T>(items: readonly T[] | undefined, i: number): T {
  const item = items?.[i];
  if (item === undefined) throw new Error(`No item ${String(i)}`);
  return item;
}

const customers: Scan = { table: 'customers', access: 'seq' };
const refunds: Scan = { table: 'orders', access: 'index', index: 'orders_status_idx' };
const lookUpOrders: Plan = {
  first: customers,
  steps: [{ join: 'indexNestedLoop', table: 'orders', index: 'orders_customer_id_idx' }],
};

describe('the worked example with EXISTS in docs/cost-model.md', () => {
  it('starts from the refunds, made unique: 23,500', () => {
    const plan: Plan = {
      first: refunds,
      steps: [{ join: 'indexNestedLoop', table: 'customers', index: 'customers_pkey' }],
    };
    const { operators, total } = planCost(example, plan);
    expect(operators[1]).toEqual({ kind: 'unique', table: 'orders', rows: 1500, cost: 2000 });
    expect(operators.map(({ cost }) => cost)).toEqual([8000, 2000, 12000, 1500]);
    expect(total).toBe(23500);
    expect(bestPlan(example).plan).toEqual(plan);
  });

  it.each<[string, Plan, number[], number]>([
    [
      'hashes the refunds',
      { first: customers, steps: [{ join: 'hash', scan: refunds }] },
      [100000, 8000, 102000, 1500],
      211500,
    ],
    [
      'looks up each customer’s orders, up to the first refund',
      lookUpOrders,
      [100000, 4328000, 1500],
      4429500,
    ],
    [
      'compares each customer with the refunds, up to the first match',
      { first: customers, steps: [{ join: 'nestedLoop', scan: refunds }] },
      [100000, 8000, 198500000, 1500],
      198609500,
    ],
  ])('%s', (_, plan, costs, total) => {
    const cost = planCost(example, plan);
    expect(cost.operators.map((operator) => operator.cost)).toEqual(costs);
    expect(cost.total).toBe(total);
  });

  it('is a valid level', () => {
    expect(validateLevel(example)).toEqual([]);
  });

  it('sorts the unique rows for a merge join, whatever order the scan had', () => {
    const { operators } = planCost(example, {
      first: { table: 'orders', access: 'index', index: 'orders_customer_id_idx' },
      steps: [{ join: 'merge', scan: customers }],
    });
    expect(operators.filter(({ kind }) => kind === 'sort')).toEqual([
      {
        kind: 'sort',
        reason: 'mergeLeft',
        column: { table: 'orders', column: 'customer_id' },
        rows: 1500,
        cost: 16500,
      },
    ]);
  });
});

/** The customers who never ordered, where the index on customer_id covers the subquery. */
const never = edited(example, (level) => {
  const orders = at(level.tables, 1);
  orders.subquery = 'notExists';
  orders.filter = null;
  at(orders.indexes, 0).covers = true;
  const counts = at(level.cardinalities.scans, 1);
  counts.filtered = 1000000;
  delete counts.unique;
  Object.assign(at(counts.indexes, 0), { visits: 0 });
  at(counts.indexes, 1).matched = 1000000;
  at(level.cardinalities.joins, 0).rows = 20000;
  level.cardinalities.lookups = [
    { outer: ['customers'], index: 'orders_customer_id_idx', fetched: 80000, visits: 0 },
  ];
  at(level.cardinalities.searches, 0).compared = 60000000000;
  const hash: Mutable<Plan> = {
    first: { table: 'customers', access: 'seq' },
    steps: [{ join: 'hash', scan: { table: 'orders', access: 'seq' } }],
  };
  level.optimizer.plan = hash;
  level.optimizer.explain.children = [customers, at(hash.steps, 0)].map((_, i) => ({
    ...at(level.optimizer.explain.children, 0),
    relation: at(level.tables, i).name,
  }));
  level.costs = { best: 600000, optimizer: 2220000, bestPlan: lookUpOrders as Mutable<Plan> };
});

describe('the customers who never ordered, in ADR 0008', () => {
  it('fetches one order for each customer who has one: 600,000', () => {
    expect(planCost(never, lookUpOrders).operators).toEqual([
      { kind: 'seqScan', table: 'customers', rows: 100000, cost: 100000 },
      {
        kind: 'join',
        method: 'indexNestedLoop',
        tables: ['customers', 'orders'],
        indexOnly: true,
        rows: 20000,
        cost: 480000,
      },
      { kind: 'joinOutput', tables: ['customers', 'orders'], rows: 20000, cost: 20000 },
    ]);
  });

  it('is a valid level: the lookup beats the hash join’s 2,220,000', () => {
    expect(validateLevel(never)).toEqual([]);
  });

  it('has no plan that starts from the orders', () => {
    const firsts = (level: Level) =>
      new Set(enumeratePlans(level).map((plan) => joinOrder(plan)[0]));
    expect(firsts(never)).toEqual(new Set(['customers']));
    expect(firsts(example)).toEqual(new Set(['customers', 'orders']));
    const plan: Plan = { first: refunds, steps: [{ join: 'hash', scan: customers }] };
    expect(() => planCost(never, plan)).toThrow(
      new Error('The plan starts from orders, which a NOT EXISTS reads'),
    );
    expect(validateLevel({ ...never, optimizer: { ...never.optimizer, plan } })).toContainEqual({
      rule: 5,
      message: 'optimizer.plan starts from orders, which a NOT EXISTS reads',
    });
  });
});

const COLUMNS = ['a', 'b', 'c'] as const;
const value = fc.nat({ max: 3 });
const filterArbitrary: fc.Arbitrary<DataFilter> = fc.oneof(
  fc.record({ column: fc.constantFrom(...COLUMNS), atMost: value }),
  fc.record({
    column: fc.constantFrom(...COLUMNS),
    oneOf: fc.uniqueArray(value, { minLength: 1, maxLength: 2 }),
  }),
);

const tableArbitrary = (name: string, subquery?: Subquery): fc.Arbitrary<DataTable> =>
  fc
    .record({
      rows: fc.array(fc.tuple(value, value, value), { maxLength: 8 }),
      storedOrder: fc.constantFrom(null, ...COLUMNS),
      pair: fc.shuffledSubarray([...COLUMNS], { minLength: 2, maxLength: 2 }),
      two: fc.boolean(),
      one: fc.option(fc.constantFrom(...COLUMNS)),
      filters: fc.uniqueArray(filterArbitrary, { maxLength: 2, selector: ({ column }) => column }),
      changed: fc.uniqueArray(fc.nat({ max: 7 }), { maxLength: 4 }),
    })
    .map(({ rows, storedOrder, pair: [first = 'a', second = 'b'], two, one, filters, changed }) => {
      const by = storedOrder === null ? -1 : COLUMNS.indexOf(storedOrder);
      return {
        name,
        columns: COLUMNS,
        rows: by === -1 ? rows : [...rows].sort((x, y) => (x[by] ?? 0) - (y[by] ?? 0)),
        storedOrder,
        indexes: [
          ...(two ? [{ name: `${name}_two_idx`, column: first, second }] : []),
          ...(one === null ? [] : [{ name: `${name}_one_idx`, column: one }]),
        ],
        filters,
        changed: changed.filter((row) => row < rows.length),
        ...(subquery === undefined ? {} : { subquery }),
      };
    });

/** One outer table with one or two subqueries, or two outer tables with one. */
const datasetArbitrary: fc.Arbitrary<Dataset> = fc
  .integer({ min: 1, max: 2 })
  .chain((outer) =>
    fc.record({
      outer: fc.constant(outer),
      subqueries: fc.array(fc.constantFrom<Subquery>('exists', 'notExists'), {
        minLength: 1,
        maxLength: 3 - outer,
      }),
    }),
  )
  .chain(({ outer, subqueries }) => {
    const outers = ['t0', 't1'].slice(0, outer);
    const ref = fc.record({
      table: fc.constantFrom(...outers),
      column: fc.constantFrom(...COLUMNS),
    });
    const join = (table: string, to: readonly string[]): fc.Arbitrary<JoinPredicate[]> =>
      fc
        .record({
          to: fc.constantFrom(...to),
          left: fc.shuffledSubarray([...COLUMNS], { minLength: 2, maxLength: 2 }),
          right: fc.shuffledSubarray([...COLUMNS], { minLength: 2, maxLength: 2 }),
          predicates: fc.constantFrom(1, 2),
        })
        .map(({ to, left, right, predicates }) =>
          left.slice(0, predicates).map((column, j) => ({
            left: { table: to, column },
            right: { table, column: right[j] ?? 'a' },
          })),
        );
    return fc.record({
      tables: fc.tuple(
        ...outers.map((name) => tableArbitrary(name)),
        ...subqueries.map((subquery, i) => tableArbitrary(`s${String(i)}`, subquery)),
      ),
      joins: fc
        .tuple(
          ...outers.slice(1).map((name) => join(name, ['t0'])),
          ...subqueries.map((_, i) => join(`s${String(i)}`, outers)),
        )
        .map((all) => all.flat()),
      orderBy: fc.option(ref),
      select: fc.array(ref, { maxLength: 2 }),
    });
  });

const picks = fc.array(fc.nat(), { minLength: 60, maxLength: 60 });

describe('EXISTS and NOT EXISTS: the engine against a simulation over real rows', () => {
  it('scores plans as a row-at-a-time run', () => {
    fc.assert(
      fc.property(datasetArbitrary, picks, (data, chosen) => {
        const level = levelFrom(data);
        const plans = enumeratePlans(level);
        for (const pick of chosen) {
          const plan = at(plans, pick % plans.length);
          const costs = planCost(level, plan).operators.map(({ cost }) => cost);
          expect(costs).toEqual(simulate(data, plan).costs);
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
});

describe('order after a subquery whose one column both join columns equal', () => {
  const ref = (table: string, column: string) => ({ table, column });
  const data = (subquery: Subquery): Dataset => ({
    tables: [
      {
        name: 't',
        columns: ['a', 'b'],
        rows: [
          [1, 1],
          [2, 3],
          [3, 2],
          [4, 4],
        ],
        storedOrder: 'a',
        indexes: [],
        filters: [],
      },
      {
        name: 's',
        columns: ['x'],
        rows: [[1], [4]],
        storedOrder: null,
        indexes: [],
        filters: [],
        subquery,
      },
    ],
    joins: [
      { left: ref('t', 'a'), right: ref('s', 'x') },
      { left: ref('t', 'b'), right: ref('s', 'x') },
    ],
    orderBy: ref('t', 'b'),
  });
  const plan: Plan = {
    first: { table: 't', access: 'seq' },
    steps: [{ join: 'nestedLoop', scan: { table: 's', access: 'seq' } }],
  };

  it.each<[Subquery, number[]]>([
    // a = x = b in each row that EXISTS leaves, so order on a is order on b.
    ['exists', [4, 2, 7, 2]],
    // NOT EXISTS leaves (2, 3) and (3, 2), which a sort has to swap.
    ['notExists', [4, 2, 7, 2, 2]],
  ])('%s', (subquery, costs) => {
    const { operators } = planCost(levelFrom(data(subquery)), plan);
    expect(operators.map(({ cost }) => cost)).toEqual(costs);
    expect(simulate(data(subquery), plan).costs).toEqual(costs);
  });
});

describe('levels with a subquery it cannot score', () => {
  it('throws without the unique rows', () => {
    const level = edited(example, (copy) => delete at(copy.cardinalities.scans, 1).unique);
    expect(() => bestPlan(level)).toThrow(
      new Error('The level has no count of the unique rows of orders'),
    );
  });

  it.each<[string, (level: Mutable<Level>) => void]>([
    ['any searches', (level) => delete level.cardinalities.searches],
    ['the search of the table', (level) => (at(level.cardinalities.searches, 0).table = 'x')],
    ['the search after the tables', (level) => (at(level.cardinalities.searches, 0).outer = [])],
  ])('throws without %s', (_, edit) => {
    expect(() => bestPlan(edited(example, edit))).toThrow(
      new Error('The level has no search count for orders after customers'),
    );
  });
});

describe('validateLevel with a subquery', () => {
  const error = (rule: number, message: string): LevelError => ({ rule, message });
  /** Every error but those of the costs, which a changed count changes too. */
  const errors = (level: Level): LevelError[] =>
    validateLevel(level).filter(({ rule }) => rule !== 6 && rule !== 7);
  const SEARCH = 'The search of orders after customers compares';

  it.each<[string, Level, (level: Mutable<Level>) => void, LevelError[]]>([
    [
      'a missing search',
      example,
      (level) => (level.cardinalities.searches = []),
      [error(4, 'cardinalities.searches is missing orders after customers')],
    ],
    [
      'lookups after the table of a NOT EXISTS',
      never,
      (level) =>
        level.cardinalities.lookups.push({
          outer: ['orders'],
          index: 'customers_pkey',
          fetched: 1,
        }),
      [error(4, 'cardinalities.lookups has an unexpected entry customers_pkey after orders')],
    ],
    [
      'ORDER BY a subquery’s column',
      example,
      (level) => (level.orderBy = { table: 'orders', column: 'customer_id' }),
      [error(11, 'ORDER BY names orders.customer_id, which only a subquery reads')],
    ],
    [
      'an EXISTS without its unique rows',
      example,
      (level) => delete at(level.cardinalities.scans, 1).unique,
      [error(11, 'The scan count of orders has no unique rows, but an EXISTS reads it')],
    ],
    [
      'unique rows of a NOT EXISTS',
      never,
      (level) => (at(level.cardinalities.scans, 1).unique = 80000),
      [error(11, 'The scan count of orders has unique rows, but no EXISTS reads it')],
    ],
    [
      'more unique rows than rows',
      example,
      (level) => (at(level.cardinalities.scans, 1).unique = 2001),
      [error(11, 'orders has 2001 unique rows among 2000')],
    ],
    [
      'no unique rows among some',
      example,
      (level) => (at(level.cardinalities.scans, 1).unique = 0),
      [error(11, 'orders has 0 unique rows among 2000')],
    ],
    [
      'a subquery that adds rows',
      example,
      (level) => (at(level.cardinalities.joins, 0).rows = 100001),
      [
        error(
          11,
          'orders after customers returns 100001 rows, but a subquery only removes rows from 100000',
        ),
      ],
    ],
    [
      'a search that stops before a customer without a refund has seen them all',
      example,
      (level) => (at(level.cardinalities.searches, 0).compared = 197001499),
      [error(11, `${SEARCH} 197001499 rows, not 197001500 to 200000000`)],
    ],
    [
      'a search that compares more than every pair',
      example,
      (level) => (at(level.cardinalities.searches, 0).compared = 200000001),
      [error(11, `${SEARCH} 200000001 rows, not 197001500 to 200000000`)],
    ],
    [
      'a NOT EXISTS lookup that misses a match',
      never,
      (level) => (at(level.cardinalities.lookups, 0).fetched = 79999),
      [
        error(
          11,
          'The lookup count of orders_customer_id_idx after customers is 79999, below the 80000 rows with a match',
        ),
      ],
    ],
  ])('rejects %s', (_, level, edit, expected) => {
    expect(errors(edited(level, edit))).toEqual(expected);
  });

  it.each<[number, number]>([
    [197001500, 1500],
    [200000000, 1500],
  ])('accepts a search that compares %i rows, and %i fetched', (compared, fetched) => {
    const level = edited(example, (copy) => {
      at(copy.cardinalities.searches, 0).compared = compared;
      at(copy.cardinalities.lookups, 0).fetched = fetched;
      at(copy.cardinalities.scans, 1).unique = 2000;
    });
    expect(errors(level)).toEqual([]);
  });

  it('keeps a subquery at the edge of the join tree, and without a LIMIT', () => {
    const rule11 = (level: Level): string[] =>
      validateLevel(level).flatMap(({ rule, message }) => (rule === 11 ? [message] : []));
    const sales = edited(fixture('star-level'), (level) => {
      for (const table of level.tables) if (table.name === 'sales') table.subquery = 'exists';
    });
    expect(rule11(sales)).toEqual(['A subquery reads sales, so it is joined to one table, not 3']);
    expect(rule11(edited(example, (level) => (level.joins = [])))).toEqual([
      'A subquery reads orders, so it is joined to one table, not 0',
    ]);
    const both = edited(example, (level) => (at(level.tables, 0).subquery = 'notExists'));
    expect(rule11(both)).toEqual([
      'A subquery reads customers, so it cannot be joined to orders, which another reads',
      'A subquery reads orders, so it cannot be joined to customers, which another reads',
    ]);
    expect(rule11(edited(example, (level) => (level.limit = 10)))).toEqual([
      'A subquery reads orders, but a level with a LIMIT has no subquery',
    ]);
  });
});
