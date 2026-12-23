import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Cardinalities, Index, Level, Scoring, Subquery } from '../src/engine/level.ts';
import { validateLevel } from '../src/engine/validate.ts';
import {
  checkMarked,
  measure,
  measureStops,
  unmarkedPagesSql,
  type Query,
  type QueryTable,
} from './counts.ts';

const example = JSON.parse(
  readFileSync(new URL('../tests/fixtures/example-level.json', import.meta.url), 'utf8'),
) as Level;

describe('the pages that VACUUM left unmarked', () => {
  it('counts those with rows in each table', () => {
    const table = (name: string) => ({
      name,
      rows: 1,
      order: 'shuffled',
      columns: [],
      indexes: [],
    });
    const spec = { seed: 1, tables: [table('a'), table('b')], afterAnalyze: [] };
    const pages = (name: string) =>
      `'${name}', (SELECT count(DISTINCT ("${name}".ctid::text::point)[0]::bigint) FROM "${name}" WHERE ("${name}".ctid::text::point)[0]::bigint IN (SELECT blkno FROM public.pg_visibility_map('"${name}"') WHERE NOT all_visible))`;
    expect(unmarkedPagesSql(spec)).toBe(`SELECT json_build_object(${pages('a')}, ${pages('b')})`);
  });

  it('accepts tables with every page marked', () => {
    expect(() => {
      checkMarked({ a: 0, b: 0 });
    }).not.toThrow();
  });

  it('fails if a page is not marked, naming only the tables with one', () => {
    expect(() => {
      checkMarked({ a: 0, payments: 23, b: 1 });
    }).toThrow(
      new Error(
        "VACUUM left pages unmarked in the visibility map (23 of payments, 1 of b), so the level's counts would not be repeatable. Run authoring again.",
      ),
    );
  });
});

/** Runs `measure` with each new query counting as its position, from 1. */
function record(query: Query): { sql: string[]; cardinalities: Cardinalities } {
  const sql: string[] = [];
  return { sql, cardinalities: measure(query, (text) => sql.push(text)) };
}

/** Each cardinality on one line: what it counts, then the count. */
const lines = ({ scans, joins, lookups }: Cardinalities): string[] => [
  ...scans.flatMap(({ table, filtered, indexes }) => [
    `${table}: ${String(filtered)}`,
    ...indexes.map(({ index, matched }) => `${index}: ${String(matched)}`),
  ]),
  ...joins.map(({ tables, rows }) => `${tables.join(', ')}: ${String(rows)}`),
  ...lookups.map(
    ({ outer, index, fetched }) => `${index} after ${outer.join(', ')}: ${String(fetched)}`,
  ),
];

/** Rule 4's errors for `query`'s tables and joins with `cardinalities`. */
const rule4 = (query: Query, cardinalities: Cardinalities) =>
  validateLevel({
    ...example,
    tables: query.tables.map(({ name, indexes }) => ({
      name,
      rows: 100,
      filter: null,
      storedOrder: null,
      columns: indexes.map(({ column }) => ({ name: column, type: 'integer', stats: null })),
      indexes,
    })),
    joins: query.joins,
    cardinalities,
  }).filter(({ rule }) => rule === 4);

const one: Query = {
  tables: [
    {
      name: 'orders',
      filters: [
        { column: 'amount', op: '>=', value: 50 },
        { column: 'status', op: 'in', values: ['paid', "o'k"] },
      ],
      indexes: [
        { name: 'orders_amount_idx', column: 'amount' },
        { name: 'orders_pkey', column: 'order_id' },
      ],
    },
  ],
  joins: [],
};

const two: Query = {
  tables: example.tables.map(({ name, indexes }) => ({
    name,
    filters: name === 'authors' ? [{ column: 'country', op: '=', value: 'NZ' }] : [],
    indexes,
  })),
  joins: example.joins,
};

/** a ← b ← c: b.a_id = a.id and c.b_id = b.id, with filters on a and c. */
const three: Query = {
  tables: [
    {
      name: 'a',
      filters: [{ column: 'id', op: '<', value: 10 }],
      indexes: [{ name: 'a_id_idx', column: 'id' }],
    },
    {
      name: 'b',
      filters: [],
      indexes: [
        { name: 'b_id_idx', column: 'id' },
        { name: 'b_a_id_idx', column: 'a_id' },
      ],
    },
    {
      name: 'c',
      filters: [{ column: 'day', op: '>', value: '2024-06-30' }],
      indexes: [{ name: 'c_b_id_idx', column: 'b_id' }],
    },
  ],
  joins: [
    { left: { table: 'a', column: 'id' }, right: { table: 'b', column: 'a_id' } },
    { left: { table: 'b', column: 'id' }, right: { table: 'c', column: 'b_id' } },
  ],
};

/** A star: sales joins customers, products and stores, each filtered. */
const four: Query = {
  tables: [
    {
      name: 'customers',
      filters: [{ column: 'country', op: '=', value: 'IS' }],
      indexes: [{ name: 'customers_pkey', column: 'customer_id' }],
    },
    {
      name: 'products',
      filters: [{ column: 'category', op: '=', value: 'books' }],
      indexes: [{ name: 'products_pkey', column: 'product_id' }],
    },
    {
      name: 'stores',
      filters: [{ column: 'city', op: '=', value: 'Reykjavik' }],
      indexes: [{ name: 'stores_pkey', column: 'store_id' }],
    },
    {
      name: 'sales',
      filters: [],
      indexes: [
        { name: 'sales_customer_id_idx', column: 'customer_id' },
        { name: 'sales_product_id_idx', column: 'product_id' },
        { name: 'sales_store_id_idx', column: 'store_id' },
      ],
    },
  ],
  joins: ['customer', 'product', 'store'].map((name) => ({
    left: { table: `${name}s`, column: `${name}_id` },
    right: { table: 'sales', column: `${name}_id` },
  })),
};

describe('measure', () => {
  it('counts one table: its filters, and each index on the filters on its column', () => {
    const { sql, cardinalities } = record(one);
    expect(sql).toEqual([
      `SELECT count(*) FROM "orders" WHERE "orders"."amount" >= 50 AND "orders"."status" IN ('paid', 'o''k')`,
      'SELECT count(*) FROM "orders" WHERE "orders"."amount" >= 50',
      'SELECT count(*) FROM "orders"',
    ]);
    expect(cardinalities.joins).toEqual([]);
    expect(lines(cardinalities)).toEqual(['orders: 1', 'orders_amount_idx: 2', 'orders_pkey: 3']);
  });

  it('counts an index on a column filtered through an expression as matching every row', () => {
    const { sql, cardinalities } = record({
      tables: [
        {
          name: 'customers',
          filters: [
            { column: 'country', op: '=', value: 'is', expression: { kind: 'lower' } },
            { column: 'age', op: 'in', values: [60, 80], expression: { kind: 'times', by: 2 } },
          ],
          indexes: [
            { name: 'customers_country_idx', column: 'country' },
            { name: 'customers_age_idx', column: 'age' },
          ],
        },
      ],
      joins: [],
    });
    expect(sql).toEqual([
      `SELECT count(*) FROM "customers" WHERE lower("customers"."country") = 'is' AND "customers"."age" * 2 IN (60, 80)`,
      'SELECT count(*) FROM "customers"',
    ]);
    expect(lines(cardinalities)).toEqual([
      'customers: 1',
      'customers_country_idx: 2',
      'customers_age_idx: 2',
    ]);
  });

  it("counts the example level's two tables, running each distinct query once", () => {
    const { sql, cardinalities } = record(two);
    expect(sql).toEqual([
      `SELECT count(*) FROM "authors" WHERE "authors"."country" = 'NZ'`,
      'SELECT count(*) FROM "authors"',
      'SELECT count(*) FROM "books"',
      `SELECT count(*) FROM "authors", "books" WHERE "authors"."author_id" = "books"."author_id" AND "authors"."country" = 'NZ'`,
      'SELECT count(*) FROM "books", "authors" WHERE "books"."author_id" = "authors"."author_id"',
    ]);
    expect(lines(cardinalities)).toEqual([
      'authors: 1',
      'authors_pkey: 2',
      'books: 3',
      'books_pkey: 3',
      'books_author_id_idx: 3',
      'authors, books: 4',
      'books_author_id_idx after authors: 4',
      'authors_pkey after books: 5',
    ]);
  });

  it("counts three tables; a lookup leaves out the inner table's filters", () => {
    const { sql, cardinalities } = record(three);
    expect(sql).toEqual([
      'SELECT count(*) FROM "a" WHERE "a"."id" < 10',
      'SELECT count(*) FROM "b"',
      `SELECT count(*) FROM "c" WHERE "c"."day" > '2024-06-30'`,
      'SELECT count(*) FROM "c"',
      'SELECT count(*) FROM "a", "b" WHERE "a"."id" = "b"."a_id" AND "a"."id" < 10',
      `SELECT count(*) FROM "b", "c" WHERE "b"."id" = "c"."b_id" AND "c"."day" > '2024-06-30'`,
      `SELECT count(*) FROM "a", "b", "c" WHERE "a"."id" = "b"."a_id" AND "b"."id" = "c"."b_id" AND "a"."id" < 10 AND "c"."day" > '2024-06-30'`,
      'SELECT count(*) FROM "b", "a" WHERE "b"."a_id" = "a"."id"',
      'SELECT count(*) FROM "b", "c" WHERE "b"."id" = "c"."b_id"',
      'SELECT count(*) FROM "a", "b", "c" WHERE "a"."id" = "b"."a_id" AND "b"."id" = "c"."b_id" AND "a"."id" < 10',
      `SELECT count(*) FROM "c", "b" WHERE "c"."b_id" = "b"."id" AND "c"."day" > '2024-06-30'`,
      `SELECT count(*) FROM "b", "c", "a" WHERE "b"."id" = "c"."b_id" AND "b"."a_id" = "a"."id" AND "c"."day" > '2024-06-30'`,
    ]);
    expect(lines(cardinalities)).toEqual([
      'a: 1',
      'a_id_idx: 1',
      'b: 2',
      'b_id_idx: 2',
      'b_a_id_idx: 2',
      'c: 3',
      'c_b_id_idx: 4',
      'a, b: 5',
      'b, c: 6',
      'a, b, c: 7',
      'b_a_id_idx after a: 5',
      'a_id_idx after b: 8',
      'c_b_id_idx after b: 9',
      'c_b_id_idx after a, b: 10',
      'b_id_idx after c: 11',
      'a_id_idx after b, c: 12',
    ]);
  });

  it.each([
    ['one table', one],
    ['two tables', two],
    ['three tables', three],
    ['four tables', four],
  ])('measures every cardinality rule 4 requires, for %s', (_, query) => {
    expect(rule4(query, record(query).cardinalities)).toEqual([]);
  });

  it('counts a join on two columns with both, and a lookup with its index column only', () => {
    const twoColumns: Query = {
      tables: [
        {
          name: 'shops',
          filters: [{ column: 'opened_on', op: '>=', value: '2026-01-01' }],
          indexes: [{ name: 'shops_city_idx', column: 'city' }],
        },
        { name: 'orders', filters: [], indexes: [{ name: 'orders_city_idx', column: 'city' }] },
      ],
      joins: ['country', 'city'].map((column) => ({
        left: { table: 'shops', column },
        right: { table: 'orders', column },
      })),
    };
    const { sql, cardinalities } = record(twoColumns);
    expect(sql.slice(3)).toEqual([
      `SELECT count(*) FROM "shops", "orders" WHERE "shops"."country" = "orders"."country" AND "shops"."city" = "orders"."city" AND "shops"."opened_on" >= '2026-01-01'`,
      `SELECT count(*) FROM "shops", "orders" WHERE "shops"."city" = "orders"."city" AND "shops"."opened_on" >= '2026-01-01'`,
      'SELECT count(*) FROM "orders", "shops" WHERE "orders"."city" = "shops"."city"',
    ]);
    expect(lines(cardinalities).slice(-3)).toEqual([
      'shops, orders: 4',
      'orders_city_idx after shops: 5',
      'shops_city_idx after orders: 6',
    ]);
    expect(rule4(twoColumns, cardinalities)).toEqual([]);
  });

  it('counts four tables: every connected set, and every lookup after one, once', () => {
    const { sql, cardinalities } = record(four);
    // sales with any of the 7 non-empty sets of the others; a lookup into
    // sales after each other table, and into each other table after each of
    // the 4 sets that hold sales and not it.
    expect(cardinalities.joins).toHaveLength(7);
    expect(cardinalities.lookups).toHaveLength(3 + 3 * 4);
    expect(new Set(sql).size).toBe(sql.length);
    expect(sql).toContain(
      `SELECT count(*) FROM "customers", "products", "stores", "sales" WHERE "customers"."customer_id" = "sales"."customer_id" AND "products"."product_id" = "sales"."product_id" AND "stores"."store_id" = "sales"."store_id" AND "customers"."country" = 'IS' AND "products"."category" = 'books' AND "stores"."city" = 'Reykjavik'`,
    );
  });

  it.each([-1, 1.5, Number.NaN, 2 ** 53])('rejects a count of %s', (rows) => {
    expect(() => measure(one, () => rows)).toThrow(
      `SELECT count(*) FROM "orders" WHERE "orders"."amount" >= 50 AND "orders"."status" IN ('paid', 'o''k') returned ${String(rows)}, which is not a row count`,
    );
  });
});

describe('measure with indexes on two columns (ADR 0007, rule 9)', () => {
  const day = { column: 'day', op: '>=', value: 20 } as const;
  const status = { column: 'status', op: '=', value: 3 } as const;
  const index = (
    name: string,
    column: string,
    second: NonNullable<Index['second']>,
    covers = false,
  ): Index => ({ name, column, second, covers });
  const orders = (filters: QueryTable['filters'], ...indexes: Index[]): QueryTable => ({
    name: 'orders',
    filters,
    indexes,
  });
  const unmarked = (table: string) =>
    `("${table}".ctid::text::point)[0]::bigint IN (SELECT blkno FROM public.pg_visibility_map('"${table}"') WHERE NOT all_visible)`;

  it('counts a skip scan: its matches, its entries and their different first values', () => {
    const { sql, cardinalities } = record({
      tables: [
        orders(
          [day, status],
          index('day_status', 'day', { column: 'status', filters: ['range', '='] }),
        ),
      ],
      joins: [],
    });
    expect(sql).toEqual([
      'SELECT count(*) FROM "orders" WHERE "orders"."day" >= 20 AND "orders"."status" = 3',
      'SELECT count(*) FROM "orders" WHERE "orders"."day" >= 20',
      'SELECT count(DISTINCT "orders"."day") FROM "orders" WHERE "orders"."day" >= 20',
    ]);
    expect(cardinalities.scans[0]?.indexes).toEqual([
      { index: 'day_status', matched: 1, skip: { entries: 2, groups: 3 } },
    ]);
  });

  it('counts only the matches when the first column leads straight to them', () => {
    const { sql, cardinalities } = record({
      tables: [
        orders(
          [status, day],
          index('status_day', 'status', { column: 'day', filters: ['=', 'range'] }),
        ),
      ],
      joins: [],
    });
    expect(sql).toHaveLength(1);
    expect(cardinalities.scans[0]?.indexes).toEqual([{ index: 'status_day', matched: 1 }]);
  });

  it('counts the visits of an index that covers the query, on one column or two', () => {
    const { sql, cardinalities } = record({
      tables: [
        orders(
          [status],
          index('status_day', 'status', { column: 'day', filters: ['=', null] }, true),
          { name: 'status', column: 'status', covers: true },
        ),
      ],
      joins: [],
    });
    expect(sql).toEqual([
      'SELECT count(*) FROM "orders" WHERE "orders"."status" = 3',
      `SELECT count(*) FROM "orders" WHERE "orders"."status" = 3 AND ${unmarked('orders')}`,
    ]);
    expect(cardinalities.scans[0]?.indexes).toEqual([
      { index: 'status_day', matched: 1, visits: 2 },
      { index: 'status', matched: 1, visits: 2 },
    ]);
  });

  /** customers joined to orders on `columns`, with the indexes on orders. */
  const joined = (
    columns: readonly string[],
    filters: QueryTable['filters'],
    ...indexes: Index[]
  ): Query => ({
    tables: [
      { name: 'customers', filters: [{ column: 'tier', op: '=', value: 2 }], indexes: [] },
      orders(filters, ...indexes),
    ],
    joins: columns.map((column) => ({
      left: { table: 'customers', column },
      right: { table: 'orders', column },
    })),
  });
  const JOIN = '"customers"."customer_id" = "orders"."customer_id"';
  const TIER = '"customers"."tier" = 2';
  const lookups = (query: Query) => {
    const { sql, cardinalities } = record(query);
    return cardinalities.lookups.map(({ index: name, fetched, visits }) => ({
      name,
      fetched: sql[fetched - 1],
      ...(visits === undefined ? {} : { visits: sql[visits - 1] }),
    }));
  };

  it('looks up the join column, with the filters on the other column', () => {
    const query = joined(
      ['customer_id'],
      [status, day],
      index('customer_status', 'customer_id', { column: 'status', filters: [null, '='] }, true),
      index('status_customer', 'status', { column: 'customer_id', filters: ['=', null] }),
      { name: 'customer', column: 'customer_id', covers: false },
    );
    const from = 'SELECT count(*) FROM "customers", "orders" WHERE';
    const both = `${from} ${JOIN} AND ${TIER} AND "orders"."status" = 3`;
    expect(lookups(query)).toEqual([
      { name: 'customer_status', fetched: both, visits: `${both} AND ${unmarked('orders')}` },
      { name: 'status_customer', fetched: both },
      { name: 'customer', fetched: `${from} ${JOIN} AND ${TIER}` },
    ]);
  });

  it('looks up two join columns together, without the filters on either', () => {
    const query = joined(
      ['customer_id', 'shop_id'],
      [{ column: 'shop_id', op: '<', value: 9 }],
      index('customer_shop', 'customer_id', { column: 'shop_id', filters: [null, 'range'] }),
    );
    expect(lookups(query)).toEqual([
      {
        name: 'customer_shop',
        fetched: `SELECT count(*) FROM "customers", "orders" WHERE ${JOIN} AND "customers"."shop_id" = "orders"."shop_id" AND ${TIER}`,
      },
    ]);
  });

  it('has no lookup when each one would have to search in many places', () => {
    const query = joined(
      ['customer_id'],
      [day],
      index('day_customer', 'day', { column: 'customer_id', filters: ['range', null] }),
      index('day_status', 'day', { column: 'status', filters: ['range', null] }),
    );
    expect(lookups(query)).toEqual([]);
  });
});

describe('measureStops (ADR 0006, rule 8)', () => {
  /** t: 10 rows in no order, an index on v, `WHERE v <= 5 ORDER BY v LIMIT 2`. */
  const single: Query = {
    tables: [
      {
        name: 't',
        filters: [{ column: 'v', op: '<=', value: 5 }],
        indexes: [{ name: 't_v_idx', column: 'v' }],
      },
    ],
    joins: [],
  };
  const scoringOf = (query: Query, limit?: number): Scoring => ({
    tables: query.tables.map(({ name, indexes }) => ({
      name,
      rows: 10,
      storedOrder: null,
      indexes,
    })),
    joins: query.joins,
    orderBy: { table: 't', column: 'v' },
    ...(limit === undefined ? {} : { limit }),
    cardinalities: measure(query, () => 10),
  });
  /** Runs measureStops, answering the stop query with `stop` and each count with its position. */
  function stops(query: Query, scoring: Scoring, stop: unknown) {
    const sql: string[] = [];
    const json: string[] = [];
    const result = measureStops(scoring, query, {
      count: (text) => sql.push(text),
      json: (text) => {
        json.push(text);
        return stop;
      },
    });
    return { sql, json, result };
  }

  it('measures nothing without a limit', () => {
    expect(stops(single, scoringOf(single), {}).result).toEqual([]);
  });

  it('finds the stop in stream order, then counts each operator up to it', () => {
    const { sql, json, result } = stops(single, scoringOf(single, 2), { k: 1, c0: '(0,7)' });
    // Only the index scan returns v order; the seq scan needs a sort and reads everything.
    expect(json).toEqual([
      'SELECT row_to_json(stop) FROM (SELECT "t"."v" AS k, "t".ctid::text AS c0 FROM "t" WHERE true AND "t"."v" <= 5 ORDER BY "t"."v", "t".ctid OFFSET 1 LIMIT 1) AS stop',
    ]);
    expect(sql).toEqual([
      `SELECT count(*) FROM "t" WHERE "t"."v" <= 5 AND ("t"."v", "t".ctid) <= (1, '(0,7)'::tid)`,
    ]);
    // The index condition and the filter are the same, so one query counts both.
    expect(result).toEqual([
      {
        order: ['t'],
        start: {
          kind: 'scan',
          scan: { table: 't', access: 'index', index: 't_v_idx' },
          scanned: 1,
        },
        rows: [1],
        steps: [],
      },
    ]);
  });

  it('counts the joined table up to the stop, for every join method', () => {
    const two: Query = {
      tables: [
        { name: 't', filters: [], indexes: [] },
        {
          name: 'u',
          filters: [{ column: 'w', op: '<=', value: 3 }],
          indexes: [{ name: 'u_t_v_idx', column: 't_v' }],
        },
      ],
      joins: [{ left: { table: 't', column: 'v' }, right: { table: 'u', column: 't_v' } }],
    };
    const scoring: Scoring = {
      ...scoringOf(two, 2),
      tables: [
        { name: 't', rows: 10, storedOrder: 'v', indexes: [] },
        { name: 'u', rows: 10, storedOrder: null, indexes: [{ name: 'u_t_v_idx', column: 't_v' }] },
      ],
      orderBy: null,
    };
    const { sql, json, result } = stops(two, scoring, { c0: '(0,3)', c1: '(1,2)', v0: 4, k: 4 });
    expect(json[0]).toBe(
      'SELECT row_to_json(stop) FROM (SELECT "t".ctid::text AS c0, "u".ctid::text AS c1, "u"."t_v" AS v0 FROM "t", "u" WHERE true AND "t"."v" = "u"."t_v" AND "u"."w" <= 3 ORDER BY "t".ctid, "u".ctid OFFSET 1 LIMIT 1) AS stop',
    );
    expect(sql).toEqual(
      expect.arrayContaining([
        // The seq scan of t, in storage order.
        `SELECT count(*) FROM "t" WHERE "t".ctid <= '(0,3)'::tid`,
        // The join's rows up to the stop.
        `SELECT count(*) FROM "t", "u" WHERE "t"."v" = "u"."t_v" AND "u"."w" <= 3 AND ("t".ctid, "u".ctid) <= ('(0,3)'::tid, '(1,2)'::tid)`,
        // An index nested loop's lookups, before u's filter.
        `SELECT count(*) FROM "t", "u" WHERE "t"."v" = "u"."t_v" AND ("t".ctid, "u".ctid) <= ('(0,3)'::tid, '(1,2)'::tid)`,
        // The nested loop's place among u's rows.
        `SELECT count(*) FROM "u" WHERE "u"."w" <= 3 AND "u".ctid <= '(1,2)'::tid`,
        // The merge join's inner input, up to the stop's join value.
        `SELECT count(*) FROM "u" WHERE "u"."w" <= 3 AND "u"."t_v" <= 4`,
        `SELECT count(*) FROM "u" WHERE "u"."t_v" <= 4`,
      ]),
    );
    const first = result[0];
    expect(first?.steps[0]?.merge).toMatchObject({ scanned: null });
    expect(first?.steps[0]?.fetched.map(({ index }) => index)).toEqual(['u_t_v_idx']);
  });

  it.each<[string, unknown, string]>([
    ['no row', null, 'did not return the stop'],
    ['a list', [], 'did not return the stop'],
    [
      'a value that is not a number or a string',
      { k: true, c0: '(0,1)' },
      'The stop query returned true for k',
    ],
    ['a missing value', { k: 1 }, 'The stop query returned undefined for c0'],
  ])('fails when the stop query returns %s', (_, stop, message) => {
    expect(() => stops(single, scoringOf(single, 2), stop)).toThrow(message);
  });
});

describe('measure with subqueries (ADR 0008, rule 8)', () => {
  /** c is joined to b, and a subquery reads b, where only rows with x = 1 match. */
  const withSubquery = (subquery: Subquery): Query => ({
    tables: [
      { name: 'c', filters: [{ column: 'city', op: '=', value: 'X' }], indexes: [] },
      {
        name: 'b',
        subquery,
        filters: [{ column: 'x', op: '=', value: 1 }],
        indexes: [{ name: 'b_c_id_idx', column: 'c_id', covers: false }],
      },
    ],
    joins: [{ left: { table: 'b', column: 'c_id' }, right: { table: 'c', column: 'id' } }],
  });
  const inside = 'SELECT 1 FROM "b" WHERE "c"."id" = "b"."c_id" AND "b"."x" = 1';
  const firstMatch =
    'SELECT coalesce(sum("b"."first match"), 0) FROM "c", (SELECT "b"."c_id", min("row place") AS "first match" FROM (SELECT "b"."c_id", row_number() OVER (ORDER BY "b".ctid) AS "row place" FROM "b" WHERE "b"."x" = 1) AS "b" GROUP BY "b"."c_id") AS "b" WHERE "c"."id" = "b"."c_id" AND "c"."city" = \'X\'';
  const lookup =
    'SELECT count(*) FROM (SELECT count(*) FILTER (WHERE "c"."id" = "b"."c_id" AND "b"."x" = 1) OVER (PARTITION BY "c".ctid ORDER BY "b"."c_id", "b".ctid ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS "matches before" FROM "c", "b" WHERE "c"."id" = "b"."c_id" AND "c"."city" = \'X\') AS "entries" WHERE "matches before" = 0';
  const filteredC = 'SELECT count(*) FROM "c" WHERE "c"."city" = \'X\'';

  it.each<[Subquery, string, number]>([
    // 10 rows of c, of which 4 have a match in the 7 filtered rows of b, at
    // places that add up to 9: 4 stop there, and 6 read all 7.
    ['exists', `${filteredC} AND EXISTS (${inside})`, 4],
    ['notExists', `${filteredC} AND NOT EXISTS (${inside})`, 6],
  ])('counts the first matches of a table in %s', (subquery, joined, rows) => {
    const results = new Map([
      [filteredC, 10],
      ['SELECT count(*) FROM "b" WHERE "b"."x" = 1', 7],
      ['SELECT count(*) FROM "b"', 20],
      ['SELECT count(*) FROM (SELECT DISTINCT "b"."c_id" FROM "b" WHERE "b"."x" = 1) AS "b"', 5],
      [joined, rows],
      [lookup, 12],
      [firstMatch, 9],
    ]);
    const { scans, joins, lookups, searches } = measure(
      withSubquery(subquery),
      (sql) => results.get(sql) ?? NaN,
    );
    expect(scans[1]).toEqual({
      table: 'b',
      filtered: 7,
      ...(subquery === 'exists' ? { unique: 5 } : {}),
      indexes: [{ index: 'b_c_id_idx', matched: 20 }],
    });
    expect(joins).toEqual([{ tables: ['c', 'b'], rows }]);
    expect(lookups).toEqual([{ outer: ['c'], index: 'b_c_id_idx', fetched: 12 }]);
    expect(searches).toEqual([{ outer: ['c'], table: 'b', compared: 9 + 6 * 7 }]);
  });

  it('looks up from the unique rows of an EXISTS, but from no NOT EXISTS alone', () => {
    const lookups = (subquery: Subquery) => {
      const [c, b] = withSubquery(subquery).tables;
      const { joins } = withSubquery(subquery);
      const indexed = { ...c, indexes: [{ name: 'c_pkey', column: 'id', covers: true }] };
      const { sql, cardinalities } = record({ tables: [indexed, b] as QueryTable[], joins });
      return { sql, outers: cardinalities.lookups.map(({ outer }) => outer.join(', ')) };
    };
    const exists = lookups('exists');
    const fromUnique =
      'SELECT count(*) FROM (SELECT DISTINCT "b"."c_id" FROM "b" WHERE "b"."x" = 1) AS "b", "c" WHERE "b"."c_id" = "c"."id"';
    expect(exists.outers).toEqual(['c', 'b']);
    expect(exists.sql).toContain(fromUnique);
    expect(exists.sql).toContain(
      `${fromUnique} AND ("c".ctid::text::point)[0]::bigint IN (SELECT blkno FROM public.pg_visibility_map('"c"') WHERE NOT all_visible)`,
    );
    expect(lookups('notExists').outers).toEqual(['c']);
  });

  it('counts the visits up to the first match, in index order', () => {
    const [c, b] = withSubquery('exists').tables;
    const index: Index = {
      name: 'b_c_id_x_idx',
      column: 'c_id',
      second: { column: 'x', filters: [null, '='] },
      covers: true,
    };
    const { sql } = record({
      tables: [c, { ...b, indexes: [index] }] as QueryTable[],
      joins: withSubquery('exists').joins,
    });
    expect(sql).toContain(
      'SELECT count(*) FROM (SELECT count(*) FILTER (WHERE "c"."id" = "b"."c_id" AND "b"."x" = 1) OVER (PARTITION BY "c".ctid ORDER BY "b"."c_id", "b"."x", "b".ctid ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS "matches before", ("b".ctid::text::point)[0]::bigint IN (SELECT blkno FROM public.pg_visibility_map(\'"b"\') WHERE NOT all_visible) AS "visited" FROM "c", "b" WHERE "c"."id" = "b"."c_id" AND "c"."city" = \'X\' AND "b"."x" = 1) AS "entries" WHERE "matches before" = 0 AND "visited"',
    );
  });

  it('matches two join columns together, and one column only once', () => {
    const { tables, joins } = withSubquery('exists');
    const on = (column: string) => ({
      left: { table: 'b', column },
      right: { table: 'c', column: 'region' },
    });
    const uniqueOn = (column: string) =>
      record({ tables, joins: [...joins, on(column)] }).sql.find((sql) => sql.includes('DISTINCT'));
    expect(uniqueOn('region')).toContain('(SELECT DISTINCT "b"."c_id", "b"."region" FROM "b"');
    expect(uniqueOn('c_id')).toContain('(SELECT DISTINCT "b"."c_id" FROM "b"');
  });
});

describe('measure with a GROUP BY', () => {
  it('counts the different keys of the rows of the join, dividing as the query does', () => {
    const groupBy = {
      keys: [
        { table: 'c', column: 'day' },
        { table: 'a', column: 'id', divideBy: 100 },
      ],
      aggregates: [{ fn: 'count' as const }],
      ordered: true,
    };
    const { sql, cardinalities } = record({ ...three, groupBy });
    const [last] = sql.slice(-1);
    expect(last).toBe(
      'SELECT count(*) FROM (SELECT DISTINCT "c"."day", "a"."id" / 100 FROM "a", "b", "c"' +
        ' WHERE "a"."id" = "b"."a_id" AND "b"."id" = "c"."b_id"' +
        ` AND "a"."id" < 10 AND "c"."day" > '2024-06-30') AS "groups"`,
    );
    expect(cardinalities.groups).toBe(sql.length);
    expect(record(three).cardinalities).not.toHaveProperty('groups');
  });

  it('counts the groups of one table with no filter', () => {
    const { sql } = record({
      tables: [{ name: 'a', filters: [], indexes: [] }],
      joins: [],
      groupBy: {
        keys: [{ table: 'a', column: 'id' }],
        aggregates: [{ fn: 'count' }],
        ordered: false,
      },
    });
    expect(sql).toEqual([
      'SELECT count(*) FROM "a"',
      'SELECT count(*) FROM (SELECT DISTINCT "a"."id" FROM "a") AS "groups"',
    ]);
  });
});
