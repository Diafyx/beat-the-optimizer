// Indexes on two columns (ADR 0007): the worked examples, the plan space and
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
import { canLookUp, isSkipScan, scanOrder } from './indexes.ts';
import type { FilterKind, Index, JoinPredicate, Level, Plan, Scoring } from './level.ts';
import { bestPlan, enumeratePlans } from './plans.ts';
import { validateLevel, type LevelError } from './validate.ts';

const example = JSON.parse(
  readFileSync(
    new URL('../../tests/fixtures/two-column-index-level.json', import.meta.url),
    'utf8',
  ),
) as Level;

type Mutable<T> = { -readonly [K in keyof T]: Mutable<T[K]> };

function exampleWith(edit: (level: Mutable<Level>) => void): Level {
  const level = structuredClone(example) as Mutable<Level>;
  edit(level);
  return level;
}

const STATUS = 'orders_status_idx';
const STATUS_DATE = 'orders_status_created_at_idx';
const DATE_STATUS = 'orders_created_at_status_idx';
const scan = (index: string): Plan => ({
  first: { table: 'orders', access: 'index', index },
  steps: [],
});
const seq: Plan = { first: { table: 'orders', access: 'seq' }, steps: [] };

/** `level.tables[0].indexes[i]` and its scan count. */
function parts(level: Mutable<Level>, i: number) {
  const index = level.tables[0]?.indexes[i];
  const count = level.cardinalities.scans[0]?.indexes[i];
  if (index === undefined || count === undefined) throw new Error(`No index ${String(i)}`);
  return { index, count };
}

describe('the worked example with two-column indexes in docs/cost-model.md', () => {
  it('index-only scan of (status, created_at): 2,000', () => {
    expect(planCost(example, scan(STATUS_DATE))).toEqual({
      operators: [
        {
          kind: 'indexScan',
          table: 'orders',
          index: STATUS_DATE,
          inOrder: false,
          indexOnly: true,
          rows: 2000,
          cost: 2000,
        },
      ],
      total: 2000,
    });
  });

  it('index-only skip scan of (created_at, status): 3,460', () => {
    expect(planCost(example, scan(DATE_STATUS))).toEqual({
      operators: [
        {
          kind: 'indexScan',
          table: 'orders',
          index: DATE_STATUS,
          inOrder: false,
          skips: true,
          indexOnly: true,
          rows: 2000,
          cost: 3460,
        },
      ],
      total: 3460,
    });
  });

  it('index scan of (status), then a sort: 30,000', () => {
    const { operators, total } = planCost(example, scan(STATUS));
    expect(operators[0]).toEqual({
      kind: 'indexScan',
      table: 'orders',
      index: STATUS,
      inOrder: false,
      rows: 2000,
      cost: 8000,
    });
    expect(operators.map(({ cost }) => cost)).toEqual([8000, 22000]);
    expect(total).toBe(30000);
  });

  it('seq scan, then a sort: 1,022,000', () => {
    expect(planCost(example, seq).total).toBe(1022000);
  });

  it('is a valid level whose best plan is the index-only scan', () => {
    expect(validateLevel(example)).toEqual([]);
    expect(bestPlan(example).plan).toEqual(scan(STATUS_DATE));
  });

  it('costs 8,000 and 9,460 when the query also returns order_id', () => {
    const level = exampleWith((copy) => {
      for (const i of [1, 2]) {
        const { index, count } = parts(copy, i);
        index.covers = false;
        delete count.visits;
      }
    });
    expect(planCost(level, scan(STATUS_DATE)).total).toBe(8000);
    expect(planCost(level, scan(DATE_STATUS)).total).toBe(9460);
  });
});

describe('the examples of ADR 0007', () => {
  it('reads on past the entries when the first column has too many values: 1,006,000', () => {
    const level = exampleWith((copy) => {
      const { index, count } = parts(copy, 2);
      index.covers = false;
      delete count.visits;
      count.skip = { entries: 1000000, groups: 250000 };
      copy.orderBy = null;
    });
    expect(planCost(level, scan(DATE_STATUS)).total).toBe(1006000);
    expect(planCost(level, seq).total).toBe(1000000);
  });

  it('skips within a range on the first column: 804', () => {
    const level = exampleWith((copy) => {
      const { index, count } = parts(copy, 2);
      index.covers = false;
      index.second = { column: 'status', filters: ['range', '='] };
      count.matched = 170;
      delete count.visits;
      count.skip = { entries: 85000, groups: 31 };
    });
    expect(planCost(level, scan(DATE_STATUS)).total).toBe(804);
  });

  it('visits the table for the matches on changed pages: 3,500', () => {
    const changed = exampleWith((copy) => (parts(copy, 1).count.visits = 500));
    expect(planCost(changed, scan(STATUS_DATE)).total).toBe(3500);
  });

  it('charges 1 for a visit when the table is stored in order of the first column', () => {
    const stored = exampleWith((copy) => {
      parts(copy, 1).count.visits = 500;
      const [orders] = copy.tables;
      if (orders !== undefined) orders.storedOrder = 'status';
    });
    expect(planCost(stored, scan(STATUS_DATE)).operators[0]).toMatchObject({
      inOrder: true,
      cost: 2000,
    });
  });

  it.each<[string, Index, { fetched: number; visits?: number }, number]>([
    [
      '(customer_id)',
      { name: 'i', column: 'customer_id', covers: false },
      { fetched: 4000 },
      16080,
    ],
    [
      '(customer_id, status)',
      {
        name: 'i',
        column: 'customer_id',
        second: { column: 'status', filters: [null, '='] },
        covers: false,
      },
      { fetched: 60 },
      320,
    ],
    [
      '(customer_id, status) when it covers the query',
      {
        name: 'i',
        column: 'customer_id',
        second: { column: 'status', filters: [null, '='] },
        covers: true,
      },
      { fetched: 60, visits: 0 },
      140,
    ],
    [
      '(customer_id, status) when 10 of the rows need a visit',
      {
        name: 'i',
        column: 'customer_id',
        second: { column: 'status', filters: [null, '='] },
        covers: true,
      },
      { fetched: 60, visits: 10 },
      170,
    ],
  ])('looks up orders through %s', (_, index, counts, cost) => {
    const level: Scoring = {
      tables: [
        { name: 'customers', rows: 20, storedOrder: null, indexes: [] },
        { name: 'orders', rows: 1000000, storedOrder: null, indexes: [index] },
      ],
      joins: [
        {
          left: { table: 'customers', column: 'customer_id' },
          right: { table: 'orders', column: 'customer_id' },
        },
      ],
      orderBy: null,
      cardinalities: {
        scans: [{ table: 'customers', filtered: 20, indexes: [] }],
        joins: [{ tables: ['customers', 'orders'], rows: 60 }],
        lookups: [{ outer: ['customers'], index: 'i', ...counts }],
      },
    };
    const join = planCost(level, {
      first: { table: 'customers', access: 'seq' },
      steps: [{ join: 'indexNestedLoop', table: 'orders', index: 'i' }],
    }).operators[1];
    expect(join).toEqual({
      kind: 'join',
      method: 'indexNestedLoop',
      tables: ['customers', 'orders'],
      ...(index.covers === true ? { indexOnly: true } : {}),
      rows: 60,
      cost,
    });
  });
});

describe('what an index can do', () => {
  const index = (first: FilterKind | null, second: FilterKind | null): Index => ({
    name: 'i',
    column: 'a',
    second: { column: 'b', filters: [first, second] },
  });

  it.each<[FilterKind | null, FilterKind | null, boolean]>([
    [null, null, false],
    ['range', null, false],
    ['=', '=', false],
    ['in', 'range', false],
    [null, '=', true],
    [null, 'in', true],
    [null, 'range', true],
    ['range', '=', true],
  ])('with the filters %s and %s, skips: %s', (first, second, skips) => {
    expect(isSkipScan(index(first, second))).toBe(skips);
  });

  it('never skips through one column', () => {
    expect(isSkipScan({ name: 'i', column: 'a' })).toBe(false);
  });

  it('returns rows in order of the second column only when the first has one value', () => {
    expect(scanOrder(index('=', null))).toEqual(['a', 'b']);
    expect(scanOrder(index('in', null))).toEqual(['a']);
    expect(scanOrder(index('range', '='))).toEqual(['a']);
    expect(scanOrder({ name: 'i', column: 'a' })).toEqual(['a']);
  });

  it.each<[string, Index, string[], boolean]>([
    ['the first column', index(null, null), ['a'], true],
    ['both columns', index(null, null), ['b', 'a'], true],
    ['the second, with the first fixed', index('=', null), ['b'], true],
    ['the second, with a list on the first', index('in', null), ['b'], false],
    ['the second alone', index(null, null), ['b'], false],
    ['neither, with the first fixed', index('=', null), ['c'], false],
    ['the only column', { name: 'i', column: 'a' }, ['a'], true],
    ['another column than the only one', { name: 'i', column: 'a' }, ['b'], false],
  ])('looks up a join on %s', (_, candidate, columns, able) => {
    expect(canLookUp(candidate, columns)).toBe(able);
  });
});

describe('levels it cannot score', () => {
  it.each<[string, (level: Mutable<Level>) => void, string]>([
    [
      'a covering index without its visits',
      (level) => delete parts(level, 1).count.visits,
      `The level has no count of the table visits through ${STATUS_DATE}`,
    ],
    [
      'a skip scan without its counts',
      (level) => delete parts(level, 2).count.skip,
      `The level has no skip scan counts for ${DATE_STATUS}`,
    ],
  ])('throws on %s', (_, edit, message) => {
    const level = exampleWith(edit);
    expect(() => bestPlan(level)).toThrow(new Error(message));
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

/** A table of up to 9 rows; `t0` always has an index on two columns. */
const tableArbitrary = (name: string): fc.Arbitrary<DataTable> =>
  fc
    .record({
      rows: fc.array(fc.tuple(value, value, value), { maxLength: 9 }),
      storedOrder: fc.constantFrom(null, ...COLUMNS),
      pair: fc.shuffledSubarray([...COLUMNS], { minLength: 2, maxLength: 2 }),
      two: name === 't0' ? fc.constant(true) : fc.boolean(),
      one: fc.option(fc.constantFrom(...COLUMNS)),
      filters: fc.uniqueArray(filterArbitrary, { maxLength: 2, selector: ({ column }) => column }),
      changed: fc.uniqueArray(fc.nat({ max: 8 }), { maxLength: 4 }),
    })
    .map(({ rows, storedOrder, pair: [first = 'a', second = 'b'], two, one, filters, changed }) => {
      const at = storedOrder === null ? -1 : COLUMNS.indexOf(storedOrder);
      return {
        name,
        columns: COLUMNS,
        rows: at === -1 ? rows : [...rows].sort((x, y) => (x[at] ?? 0) - (y[at] ?? 0)),
        storedOrder,
        indexes: [
          ...(two ? [{ name: `${name}_two_idx`, column: first, second }] : []),
          ...(one === null ? [] : [{ name: `${name}_one_idx`, column: one }]),
        ],
        filters,
        changed: changed.filter((row) => row < rows.length),
      };
    });

/** One to three tables joined in a tree, each pair on one column or two. */
const datasetArbitrary: fc.Arbitrary<Dataset> = fc.integer({ min: 1, max: 3 }).chain((size) => {
  const names = ['t0', 't1', 't2'].slice(0, size);
  const ref = fc.record({ table: fc.constantFrom(...names), column: fc.constantFrom(...COLUMNS) });
  const join = (i: number): fc.Arbitrary<JoinPredicate[]> =>
    fc
      .record({
        to: fc.nat({ max: i - 1 }),
        left: fc.shuffledSubarray([...COLUMNS], { minLength: 2, maxLength: 2 }),
        right: fc.shuffledSubarray([...COLUMNS], { minLength: 2, maxLength: 2 }),
        predicates: fc.constantFrom(1, 2),
      })
      .map(({ to, left, right, predicates }) =>
        left.slice(0, predicates).map((column, j) => ({
          left: { table: `t${String(to)}`, column },
          right: { table: `t${String(i)}`, column: right[j] ?? 'a' },
        })),
      );
  return fc.record({
    tables: fc.tuple(...names.map(tableArbitrary)),
    joins: fc.tuple(...names.slice(1).map((_, i) => join(i + 1))).map((all) => all.flat()),
    orderBy: fc.option(ref),
    select: fc.array(ref, { maxLength: 2 }),
  });
});

const picks = fc.array(fc.nat(), { minLength: 60, maxLength: 60 });

describe('two-column indexes: the engine against a simulation over real rows', () => {
  it('scores plans as a row-at-a-time run', () => {
    fc.assert(
      fc.property(datasetArbitrary, picks, (data, chosen) => {
        const level = levelFrom(data);
        const plans = enumeratePlans(level);
        for (const pick of chosen) {
          const plan = plans[pick % plans.length];
          if (plan === undefined) throw new Error('A tree of tables has plans');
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
      { numRuns: 100 },
    );
  }, 60_000);
});

describe('validateLevel with two-column indexes', () => {
  const error = (rule: number, message: string): LevelError => ({ rule, message });

  it.each<[string, (level: Mutable<Level>) => void, LevelError[]]>([
    [
      'an index with one column twice',
      (level) => (parts(level, 1).index.second = { column: 'status', filters: ['=', '='] }),
      [error(1, `The index ${STATUS_DATE} has the column status twice`)],
    ],
    [
      'a second column that does not exist',
      (level) => (parts(level, 1).index.second = { column: 'city', filters: ['=', null] }),
      [error(2, `The index ${STATUS_DATE} names orders.city, which is not a column`)],
    ],
    [
      'a covering index without the ORDER BY column',
      (level) => {
        const { index, count } = parts(level, 0);
        index.covers = true;
        count.visits = 0;
      },
      [error(10, `The index ${STATUS} does not cover the query, which uses orders.created_at`)],
    ],
    [
      'a covering index without its visits',
      (level) => delete parts(level, 1).count.visits,
      [error(10, `The scan count of ${STATUS_DATE} has no visits, but the index covers the query`)],
    ],
    [
      'visits through an index that does not cover the query',
      (level) => (parts(level, 0).count.visits = 0),
      [error(10, `The scan count of ${STATUS} has visits, but the index does not cover the query`)],
    ],
    [
      'more visits than matches',
      (level) => (parts(level, 1).count.visits = 2001),
      [
        error(
          10,
          `The scan count of ${STATUS_DATE} has more visits than rows read: 2001, above 2000`,
        ),
      ],
    ],
    [
      'a skip scan without its counts',
      (level) => delete parts(level, 2).count.skip,
      [
        error(
          10,
          `The scan count of ${DATE_STATUS} has no skip counts, but the query skips through the index`,
        ),
      ],
    ],
    [
      'skip counts where nothing is skipped',
      (level) => (parts(level, 1).count.skip = { entries: 2000, groups: 1 }),
      [
        error(
          10,
          `The scan count of ${STATUS_DATE} has skip counts, but the query does not skip through the index`,
        ),
      ],
    ],
    [
      'more entries than rows, and fewer than matches or groups',
      (level) => (parts(level, 2).count.skip = { entries: 1000001, groups: 1000002 }),
      [
        error(
          10,
          `The scan count of ${DATE_STATUS} has more entries than table rows: 1000001, above 1000000`,
        ),
        error(
          10,
          `The scan count of ${DATE_STATUS} has more groups than entries: 1000002, above 1000001`,
        ),
      ],
    ],
    [
      'fewer entries than matches',
      (level) => (parts(level, 2).count.skip = { entries: 1999, groups: 365 }),
      [
        error(
          10,
          `The scan count of ${DATE_STATUS} has more matches than entries: 2000, above 1999`,
        ),
      ],
    ],
    [
      'entries without groups',
      (level) => (parts(level, 2).count.skip = { entries: 2000, groups: 0 }),
      [error(10, `The scan count of ${DATE_STATUS} has entries but no groups`)],
    ],
    [
      'index filters on a table without a filter',
      (level) => {
        const [orders] = level.tables;
        if (orders !== undefined) orders.filter = null;
      },
      [
        error(10, `The index ${STATUS_DATE} has a filter, but orders has none`),
        error(10, `The index ${DATE_STATUS} has a filter, but orders has none`),
      ],
    ],
  ])('rejects %s', (_, edit, errors) => {
    const found = validateLevel(exampleWith(edit));
    // A changed count can change the costs too, which rule 6 covers.
    expect(found.filter(({ rule }) => rule !== 6 && rule !== 7)).toEqual(errors);
  });

  it('accepts a skip scan through no entries', () => {
    const level = exampleWith((copy) => {
      const { count } = parts(copy, 2);
      count.matched = 0;
      count.skip = { entries: 0, groups: 0 };
    });
    expect(validateLevel(level).filter(({ rule }) => rule === 10)).toEqual([]);
  });
});

describe('validateLevel with lookups through two-column indexes', () => {
  /** customers joins orders on customer_id, and orders has an index on (status, customer_id). */
  const data = (status: DataFilter, select: Dataset['select'] = []): Dataset => ({
    tables: [
      {
        name: 'customers',
        columns: ['customer_id'],
        rows: [[1], [2]],
        storedOrder: null,
        indexes: [],
        filters: [],
      },
      {
        name: 'orders',
        columns: ['customer_id', 'status', 'amount'],
        rows: [
          [1, 0, 5],
          [1, 1, 5],
          [2, 0, 5],
          [2, 0, 5],
        ],
        storedOrder: null,
        indexes: [{ name: 'i', column: 'status', second: 'customer_id' }],
        filters: [status],
        changed: [2],
      },
    ],
    joins: [
      {
        left: { table: 'customers', column: 'customer_id' },
        right: { table: 'orders', column: 'customer_id' },
      },
    ],
    orderBy: null,
    select,
  });
  const fixed = levelFrom(data({ column: 'status', oneOf: [0] }));
  const lookup: Plan = {
    first: { table: 'customers', access: 'seq' },
    steps: [{ join: 'indexNestedLoop', table: 'orders', index: 'i' }],
  };

  it('counts the lookup through both columns, and its visits', () => {
    expect(fixed.cardinalities.lookups).toEqual([
      { outer: ['customers'], index: 'i', fetched: 3, visits: 1 },
    ]);
    expect(planCost(fixed, lookup).operators[1]?.cost).toBe(4 * 2 + 2 + 4 * 1);
  });

  it('checks the visits of a lookup', () => {
    const [entry] = fixed.cardinalities.lookups;
    if (entry === undefined) throw new Error('No lookup');
    const changed = (visits: number) =>
      validateLevel({
        ...fixed,
        cardinalities: { ...fixed.cardinalities, lookups: [{ ...entry, visits }] },
      }).filter(({ rule }) => rule === 10);
    expect(changed(3)).toEqual([]);
    expect(changed(4)).toEqual([
      error10('The lookup count of i after customers has more visits than rows read: 4, above 3'),
    ]);
  });

  it('rejects a covering index without a join column', () => {
    const status = { name: 'status_idx', column: 'status' };
    const base = data({ column: 'status', oneOf: [0] });
    const [customers, orders] = base.tables;
    if (customers === undefined || orders === undefined) throw new Error('No tables');
    const level = levelFrom({
      ...base,
      tables: [customers, { ...orders, indexes: [...orders.indexes, status] }],
    });
    const wrong = structuredClone(level) as Mutable<Level>;
    const index = wrong.tables[1]?.indexes[1];
    const count = wrong.cardinalities.scans[1]?.indexes[1];
    if (index === undefined || count === undefined) throw new Error('No index');
    index.covers = true;
    count.visits = 0;
    expect(validateLevel(wrong).filter(({ rule }) => rule === 10)).toEqual([
      error10('The index status_idx does not cover the query, which uses orders.customer_id'),
    ]);
  });

  it('has no lookup through a first column that a filter does not fix', () => {
    const listed = levelFrom(data({ column: 'status', oneOf: [0, 1] }));
    expect(listed.cardinalities.lookups).toEqual([]);
    const message =
      'is on orders.(status, customer_id), which cannot look up the join column orders.customer_id';
    expect(() => planCost(listed, lookup)).toThrow(new Error(`The index i ${message}`));
    expect(
      validateLevel({ ...listed, optimizer: { ...listed.optimizer, plan: lookup } }),
    ).toContainEqual({
      rule: 5,
      message: `optimizer.plan looks up orders through i, which ${message}`,
    });
  });

  const error10 = (message: string): LevelError => ({ rule: 10, message });
});
