import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { GroupBy } from '../src/engine/level.ts';
import { at } from './generate.ts';
import { hashAggregateSql, levelIndexes, levelSql, query, scoring, tableFilter } from './query.ts';
import { parseSpec, type Spec } from './spec.ts';

const example = parseSpec(
  readFileSync(new URL('fixtures/example-spec.yaml', import.meta.url), 'utf8'),
);
const [customers, orders] = [at(example.tables, 0), at(example.tables, 1)];

/** Only customers, with no ORDER BY. */
const one: Spec = {
  ...example,
  tables: [customers],
  level: {
    ...example.level,
    select: [{ table: 'customers', column: 'name' }],
    filters: [{ table: 'customers', column: 'country', op: 'in', values: ['IS', "o'k"] }],
    joins: [],
    orderBy: null,
  },
};

/** items, customers and orders, listed so that the second table does not join the first. */
const three: Spec = {
  ...example,
  tables: [
    {
      name: 'items',
      rows: 10,
      order: 'shuffled',
      columns: [{ name: 'order_id', type: 'bigint', values: { kind: 'sequence' } }],
      indexes: [],
    },
    customers,
    orders,
  ],
  level: {
    ...example.level,
    filters: [],
    joins: [
      ...example.level.joins,
      {
        left: { table: 'orders', column: 'order_id' },
        right: { table: 'items', column: 'order_id' },
      },
    ],
  },
};

describe('levelIndexes', () => {
  const twoColumns = parseSpec(
    readFileSync(new URL('fixtures/two-column-index-spec.yaml', import.meta.url), 'utf8'),
  );
  const orders = at(twoColumns.tables, 1);

  it('has only names and columns when every index has one column', () => {
    expect(levelIndexes(example, customers)).toEqual([
      { name: 'customers_pkey', column: 'customer_id' },
    ]);
  });

  it('says how the query filters both columns, and which indexes cover it', () => {
    expect(twoColumns.tables.flatMap((table) => levelIndexes(twoColumns, table))).toEqual([
      { name: 'customers_pkey', column: 'customer_id', covers: false },
      {
        name: 'customers_tier_customer_id_idx',
        column: 'tier',
        second: { column: 'customer_id', filters: ['=', null] },
        covers: true,
      },
      { name: 'orders_status_idx', column: 'status', covers: false },
      {
        name: 'orders_customer_id_status_idx',
        column: 'customer_id',
        second: { column: 'status', filters: [null, '='] },
        covers: true,
      },
      {
        name: 'orders_status_customer_id_idx',
        column: 'status',
        second: { column: 'customer_id', filters: ['=', null] },
        covers: true,
      },
      {
        name: 'orders_day_status_idx',
        column: 'day',
        second: { column: 'status', filters: [null, '='] },
        covers: false,
      },
    ]);
    expect(query(twoColumns).tables[1]?.indexes).toEqual(levelIndexes(twoColumns, orders));
  });

  type Filters = Spec['level']['filters'];
  const day = { table: 'orders', column: 'day' } as const;
  it.each<[string, Filters, string | null]>([
    ['no filter', [], null],
    ['a range', [{ ...day, op: '>=', value: 3 }], 'range'],
    [
      'a list and a range',
      [
        { ...day, op: '<', value: 9 },
        { ...day, op: 'in', values: [1, 2] },
      ],
      'in',
    ],
    [
      'one value, a list and a range',
      [
        { ...day, op: '<', value: 9 },
        { ...day, op: 'in', values: [1, 2] },
        { ...day, op: '=', value: 2 },
      ],
      '=',
    ],
    [
      'a filter on an expression',
      [{ ...day, op: '=', value: 4, expression: { kind: 'times', by: 2 } }],
      null,
    ],
    [
      'a filter on the same column of another table',
      [{ ...day, table: 'x', op: '=', value: 1 }],
      null,
    ],
  ])('reads %s', (_, filters, kind) => {
    const spec = { ...twoColumns, level: { ...twoColumns.level, filters } };
    expect(levelIndexes(spec, orders)[3]?.second?.filters).toEqual([kind, null]);
  });

  it.each<[string, Partial<Spec['level']>]>([
    ['SELECT', { select: [{ table: 'orders', column: 'amount' }] }],
    ['a filter', { filters: [{ table: 'orders', column: 'amount', op: '<', value: 3 }] }],
    [
      'a filter on an expression',
      {
        filters: [
          {
            table: 'orders',
            column: 'amount',
            op: '<',
            value: 3,
            expression: { kind: 'times', by: 2 },
          },
        ],
      },
    ],
    ['ORDER BY', { orderBy: { table: 'orders', column: 'amount' } }],
    [
      'a join',
      {
        joins: [
          {
            left: { table: 'customers', column: 'tier' },
            right: { table: 'orders', column: 'amount' },
          },
        ],
      },
    ],
  ])('covers nothing when %s uses a column no index has', (_, changed) => {
    const spec = { ...twoColumns, level: { ...twoColumns.level, ...changed } };
    expect(levelIndexes(spec, orders).map(({ covers }) => covers)).toEqual(
      orders.indexes.map(() => false),
    );
  });

  it('covers a query with one column on an index of one column, and with no ORDER BY', () => {
    const spec: Spec = {
      ...twoColumns,
      level: {
        ...twoColumns.level,
        select: [{ table: 'orders', column: 'status' }],
        joins: [],
        orderBy: null,
      },
    };
    expect(levelIndexes(spec, orders)[0]).toEqual({
      name: 'orders_status_idx',
      column: 'status',
      covers: true,
    });
  });
});

describe('levelSql', () => {
  it('builds the example query, one clause per line', () => {
    expect(levelSql(example)).toBe(
      [
        'SELECT customers.name, orders.amount',
        'FROM customers',
        'JOIN orders ON orders.customer_id = customers.customer_id',
        "WHERE lower(customers.city) = 'reykjavik'",
        "  AND orders.created_at >= '2024-07-01'",
        '  AND orders.amount * 10 IN (100, 200, 300)',
        'ORDER BY orders.created_at',
      ].join('\n'),
    );
  });

  it('ends a query with a LIMIT', () => {
    const limited = { ...example, level: { ...example.level, limit: 10 } };
    expect(levelSql(limited).split('\n').slice(-2)).toEqual([
      'ORDER BY orders.created_at',
      'LIMIT 10',
    ]);
  });

  it('builds a query on one table without ORDER BY', () => {
    expect(levelSql(one)).toBe(
      "SELECT customers.name\nFROM customers\nWHERE customers.country IN ('IS', 'o''k')",
    );
  });

  it('joins three tables in an order where each joins an earlier one', () => {
    expect(levelSql(three)).toBe(
      [
        'SELECT customers.name, orders.amount',
        'FROM items',
        'JOIN orders ON orders.order_id = items.order_id',
        'JOIN customers ON customers.customer_id = orders.customer_id',
        'ORDER BY orders.created_at',
      ].join('\n'),
    );
  });
  it('joins two tables on two columns in one JOIN, with each predicate', () => {
    const twoColumns: Spec = {
      ...example,
      level: {
        ...example.level,
        filters: [],
        joins: [
          ...example.level.joins,
          {
            left: { table: 'customers', column: 'country' },
            right: { table: 'orders', column: 'currency' },
          },
        ],
        orderBy: null,
      },
    };
    expect(levelSql(twoColumns)).toBe(
      [
        'SELECT customers.name, orders.amount',
        'FROM customers',
        'JOIN orders ON orders.customer_id = customers.customer_id AND orders.currency = customers.country',
      ].join('\n'),
    );
  });
});

describe('tableFilter', () => {
  it("writes each table's filters without the table name, or null", () => {
    expect(tableFilter(example, 'customers')).toBe("lower(city) = 'reykjavik'");
    expect(tableFilter(example, 'orders')).toBe(
      "created_at >= '2024-07-01' AND amount * 10 IN (100, 200, 300)",
    );
    expect(tableFilter(three, 'items')).toBeNull();
  });
});

describe('query', () => {
  it('gives measure each table with its filters and indexes, and the joins', () => {
    expect(query(example)).toEqual({
      tables: [
        {
          name: 'customers',
          filters: [at(example.level.filters, 0)],
          indexes: [{ name: 'customers_pkey', column: 'customer_id' }],
        },
        {
          name: 'orders',
          filters: example.level.filters.slice(1),
          indexes: [{ name: 'orders_customer_id_idx', column: 'customer_id' }],
        },
      ],
      joins: example.level.joins,
    });
  });
});

describe('scoring', () => {
  const cardinalities = { scans: [], joins: [], lookups: [] };

  it('gives the cost model the tables, joins, ORDER BY and counts', () => {
    expect(scoring(example, cardinalities)).toEqual({
      tables: [
        {
          name: 'customers',
          rows: 20,
          storedOrder: 'customer_id',
          indexes: [{ name: 'customers_pkey', column: 'customer_id' }],
        },
        {
          name: 'orders',
          rows: 200,
          storedOrder: null,
          indexes: [{ name: 'orders_customer_id_idx', column: 'customer_id' }],
        },
      ],
      joins: example.level.joins,
      orderBy: example.level.orderBy,
      cardinalities,
    });
  });

  it('gives it the limit too', () => {
    expect(
      scoring({ ...example, level: { ...example.level, limit: 3 } }, cardinalities).limit,
    ).toBe(3);
  });
});

describe('a query with subqueries', () => {
  const read = (name: string): Spec =>
    parseSpec(readFileSync(new URL(`fixtures/${name}-spec.yaml`, import.meta.url), 'utf8'));
  const [exists, notExists] = [read('exists'), read('not-exists')];

  it('puts the join and the filters of each subquery inside it, after the other filters', () => {
    expect(levelSql(exists)).toBe(
      [
        'SELECT customers.customer_id',
        'FROM customers',
        'WHERE customers.tier = 2',
        '  AND EXISTS (',
        '    SELECT 1 FROM orders',
        '    WHERE orders.customer_id = customers.customer_id',
        '  )',
        'ORDER BY customers.customer_id',
      ].join('\n'),
    );
    expect(levelSql(notExists)).toBe(
      [
        'SELECT customers.customer_id, regions.region_id',
        'FROM regions',
        'JOIN customers ON customers.region_id = regions.region_id',
        'WHERE regions.zone = 1',
        '  AND NOT EXISTS (',
        '    SELECT 1 FROM orders',
        '    WHERE orders.customer_id = customers.customer_id',
        '      AND orders.status = 2',
        '  )',
      ].join('\n'),
    );
  });

  it('starts FROM the first table outside the subqueries, and WHERE with the first of them', () => {
    const spec: Spec = {
      ...exists,
      tables: [...exists.tables].reverse(),
      level: {
        ...exists.level,
        filters: [],
        joins: [
          ...exists.level.joins,
          {
            left: { table: 'customers', column: 'tier' },
            right: { table: 'orders', column: 'status' },
          },
        ],
        orderBy: null,
      },
    };
    expect(levelSql(spec)).toBe(
      [
        'SELECT customers.customer_id',
        'FROM customers',
        'WHERE EXISTS (',
        '  SELECT 1 FROM orders',
        '  WHERE orders.customer_id = customers.customer_id',
        '    AND orders.status = customers.tier',
        ')',
      ].join('\n'),
    );
  });

  it('says which indexes cover the query, with one column each', () => {
    expect(exists.tables.map((table) => levelIndexes(exists, table))).toEqual([
      [{ name: 'customers_pkey', column: 'customer_id', covers: false }],
      [{ name: 'orders_customer_id_idx', column: 'customer_id', covers: true }],
    ]);
  });

  it('tells measure and the cost model which table a subquery reads', () => {
    const subqueries = [undefined, undefined, 'notExists'];
    const counts = { scans: [], joins: [], lookups: [] };
    expect(query(notExists).tables.map(({ subquery }) => subquery)).toEqual(subqueries);
    expect(scoring(notExists, counts).tables.map(({ subquery }) => subquery)).toEqual(subqueries);
  });
});

describe('a query with a GROUP BY', () => {
  const spec = parseSpec(
    readFileSync(new URL('fixtures/group-by-spec.yaml', import.meta.url), 'utf8'),
  );
  /** The example with another GROUP BY. */
  const groupedBy = (groupBy: GroupBy): Spec => ({ ...spec, level: { ...spec.level, groupBy } });
  const store = { table: 'sales', column: 'store_id' };
  const lines = [
    'SELECT stores.region, sales.amount_cents / 1000, count(*), sum(sales.amount_cents)',
    'FROM stores',
    'JOIN sales ON sales.store_id = stores.store_id',
    'WHERE stores.region <= 3',
    'GROUP BY stores.region, sales.amount_cents / 1000',
  ];

  it('selects the keys, then the aggregates, and orders by the keys', () => {
    const ordered = [...lines, 'ORDER BY stores.region, sales.amount_cents / 1000'];
    expect(levelSql(spec)).toBe(ordered.join('\n'));
  });

  it('writes each aggregate, and no ORDER BY without one', () => {
    const functions = ['count', 'sum', 'min', 'max', 'avg'] as const;
    const aggregates = functions.map((fn) => ({ fn, column: store }));
    const sql = levelSql(groupedBy({ keys: [store], aggregates, ordered: false })).split('\n');
    expect(sql[0]).toBe(
      'SELECT sales.store_id, count(sales.store_id), sum(sales.store_id), min(sales.store_id), max(sales.store_id), avg(sales.store_id)',
    );
    expect(sql.at(-1)).toBe('GROUP BY sales.store_id');
  });

  it('hashes with sorts and index scans off, and without the ORDER BY', () => {
    expect(hashAggregateSql(spec)).toEqual([
      'SET enable_sort = off',
      'SET enable_indexscan = off',
      `EXPLAIN (ANALYZE, FORMAT JSON) ${lines.join('\n')}`,
    ]);
  });

  it('covers the query only with every key and every column an aggregate reads', () => {
    const covers = (changed: Spec) =>
      changed.tables.flatMap((table) => levelIndexes(changed, table).map((index) => index.covers));
    // stores_pkey, then sales on (store_id, amount_cents) and on store_id.
    expect(covers(spec)).toEqual([false, true, false]);
    const count = { fn: 'count' } as const;
    const key = { table: 'stores', column: 'store_id' };
    const one = groupedBy({ keys: [key], aggregates: [count], ordered: true });
    expect(covers({ ...one, level: { ...one.level, filters: [] } })).toEqual([true, true, true]);
    const id = { fn: 'max', column: { table: 'sales', column: 'sale_id' } } as const;
    expect(covers(groupedBy({ keys: [key], aggregates: [id], ordered: true }))).toEqual([
      false,
      false,
      false,
    ]);
  });

  it('tells measure and the cost model how the query groups', () => {
    const counts = { scans: [], joins: [], lookups: [], groups: 1 };
    expect(query(spec).groupBy).toEqual(spec.level.groupBy);
    expect(scoring(spec, counts).groupBy).toEqual(spec.level.groupBy);
  });
});
