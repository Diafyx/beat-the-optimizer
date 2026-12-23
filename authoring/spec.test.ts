import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import {
  dayNumber,
  hasStatistics,
  hasTwoColumnIndex,
  parseSpec,
  scoresIndexOnly,
  subqueryOf,
} from './spec.ts';

const exampleText = readFileSync(new URL('fixtures/example-spec.yaml', import.meta.url), 'utf8');

type Path = readonly (string | number)[];

/** The example spec as YAML, with the value at `path` replaced. */
function variant(path: Path, value: unknown): string {
  const spec = parse(exampleText) as Record<string | number, unknown>;
  let node = spec;
  for (const step of path.slice(0, -1)) node = node[step] as Record<string | number, unknown>;
  node[path[path.length - 1] ?? ''] = value;
  return stringify(spec);
}

/** Fails unless parsing `text` finds exactly these problems. */
const rejects = (text: string, ...found: string[]) => {
  expect(() => parseSpec(text)).toThrow(
    new Error(`Invalid level spec:\n${found.map((problem) => `  ${problem}`).join('\n')}`),
  );
};

const customers = ['tables', 0];
const orders = ['tables', 1];
const level = ['level'];
/** The example's join, and a second one between the same two tables. */
const byCustomer = {
  left: { table: 'customers', column: 'customer_id' },
  right: { table: 'orders', column: 'customer_id' },
};
const byCountry = {
  left: { table: 'customers', column: 'country' },
  right: { table: 'orders', column: 'currency' },
};

describe('parseSpec', () => {
  it('reads the example spec', () => {
    const spec = parseSpec(exampleText);
    expect(spec.seed).toBe(7);
    expect(spec.tables.map(({ name, rows }) => [name, rows])).toEqual([
      ['customers', 20],
      ['orders', 200],
    ]);
    expect(spec.afterAnalyze).toHaveLength(1);
    expect(spec.level.id).toBe('reykjavik-orders');
  });

  it('reads the four-table example spec, and rejects a fifth table', () => {
    const starText = readFileSync(new URL('fixtures/star-spec.yaml', import.meta.url), 'utf8');
    const star = parseSpec(starText);
    expect(star.tables.map(({ name }) => name)).toEqual([
      'customers',
      'products',
      'stores',
      'sales',
    ]);
    expect(star.level.joins).toHaveLength(3);
    const five = parse(starText) as { tables: { name: string }[] };
    five.tables.push({ ...structuredClone(five.tables[0]), name: 'regions' });
    expect(() => parseSpec(stringify(five))).toThrow('spec/tables must NOT have more than 4 items');
  });

  it('accepts a level without ORDER BY and with a join method lock', () => {
    const text = variant(['level', 'orderBy'], null);
    const spec = parseSpec(variant(['level', 'locks'], [{ kind: 'joinMethod', method: 'hash' }]));
    expect(parseSpec(text).level.orderBy).toBeNull();
    expect(spec.level.locks).toEqual([{ kind: 'joinMethod', method: 'hash' }]);
  });

  it('accepts a multiple of a bigint column', () => {
    const text = variant([...level, 'filters', 2], {
      table: 'orders',
      column: 'order_id',
      op: '>',
      value: 2000,
      expression: { kind: 'times', by: 2 },
    });
    expect(parseSpec(text).level.filters[2]).toMatchObject({
      expression: { kind: 'times', by: 2 },
    });
  });

  it('accepts an index on two columns', () => {
    const text = variant([...orders, 'indexes', 0, 'second'], 'created_at');
    expect(hasTwoColumnIndex(parseSpec(text))).toBe(true);
    expect(hasTwoColumnIndex(parseSpec(exampleText))).toBe(false);
  });

  it('rejects a multiple below 2', () => {
    expect(() => parseSpec(variant([...level, 'filters', 2, 'expression', 'by'], 1))).toThrow(
      'spec/level/filters/2/expression/by must be >= 2',
    );
  });

  it('lists every schema error', () => {
    const text = variant(['seed'], -1).replace('afterAnalyze', 'after');
    expect(() => parseSpec(text)).toThrow(
      [
        'Invalid level spec:',
        "  spec must have required property 'afterAnalyze'",
        '  spec must NOT have additional properties',
        '  spec/seed must be >= 0',
      ].join('\n'),
    );
  });

  it.each<[string, Path, unknown, string]>([
    [
      'a repeated table',
      ['tables', 1, 'name'],
      'customers',
      'The table customers is defined more than once',
    ],
    [
      'a repeated index',
      [...orders, 'indexes', 0, 'name'],
      'customers_pkey',
      'The index customers_pkey is defined more than once',
    ],
    [
      'a repeated column',
      [...customers, 'columns', 1, 'name'],
      'customer_id',
      'The column customers.customer_id is defined more than once',
    ],
    [
      'an insert order on a missing column',
      [...customers, 'order'],
      'id',
      'customers is inserted in order of id, which is not a column',
    ],
    [
      'an index on a missing column',
      [...orders, 'indexes', 0, 'column'],
      'customer',
      'The index orders_customer_id_idx is on customer, which is not a column',
    ],
    [
      'an index whose second column is missing',
      [...orders, 'indexes', 0, 'second'],
      'day',
      'The index orders_customer_id_idx is on day, which is not a column',
    ],
    [
      'an index on the same column twice',
      [...orders, 'indexes', 0, 'second'],
      'customer_id',
      'The index orders_customer_id_idx is on customer_id twice',
    ],
    [
      'a uniform range upside down',
      [...orders, 'columns', 2, 'values'],
      { kind: 'uniform', min: 5, max: 4 },
      'orders.amount has min 5 above max 4',
    ],
    [
      'a date that does not exist',
      [...orders, 'columns', 3, 'values', 'to'],
      '2024-02-30',
      'orders.created_at needs two real dates, from 2024-01-01 to 2024-02-30',
    ],
    [
      'a date that does not parse',
      [...orders, 'columns', 3, 'values', 'from'],
      '2024-13-01',
      'orders.created_at needs two real dates, from 2024-13-01 to 2024-12-31',
    ],
    [
      'a date range upside down',
      [...orders, 'columns', 3, 'values', 'from'],
      '2025-01-01',
      'orders.created_at needs two real dates, from 2025-01-01 to 2024-12-31',
    ],
    [
      'a reference to a later table',
      [...customers, 'columns', 1, 'values'],
      { kind: 'reference', table: 'orders', column: 'order_id' },
      'customers.name references orders.order_id, which is not a column of an earlier table',
    ],
    [
      'a reference to a missing column',
      [...orders, 'columns', 1, 'values', 'column'],
      'id',
      'orders.customer_id references customers.id, which is not a column of an earlier table',
    ],
    [
      'a column derived from a later column',
      [...customers, 'columns', 3, 'values', 'column'],
      'zone',
      'customers.country is derived from zone, which is not an earlier column',
    ],
    [
      'a column that follows through a column that does not exist',
      [...orders, 'columns', 4, 'values', 'through'],
      'customer',
      'orders.currency follows through customer, which is not an earlier reference column',
    ],
    [
      'a column that follows through a column that is not a reference',
      [...orders, 'columns', 4, 'values', 'through'],
      'amount',
      'orders.currency follows through amount, which is not an earlier reference column',
    ],
    [
      'a column that follows a column that does not exist',
      [...orders, 'columns', 4, 'values', 'column'],
      'zone',
      'orders.currency follows customers.zone, which is not a column',
    ],
    [
      'a selected column that does not exist',
      [...level, 'select', 0, 'column'],
      'nme',
      'select names customers.nme, which is not a column',
    ],
    [
      'a filter on a column that does not exist',
      [...level, 'filters', 0, 'table'],
      'shops',
      'A filter names shops.city, which is not a column',
    ],
    [
      'a text filter on an integer column',
      [...level, 'filters', 2, 'values', 1],
      '20',
      'The filter on orders.amount compares it with "20", which is not an integer',
    ],
    [
      'a number filter on a text column',
      [...level, 'filters', 0, 'value'],
      7,
      'The filter on customers.city compares it with 7, which is not a string',
    ],
    [
      'a date filter that is not a date',
      [...level, 'filters', 1, 'value'],
      'July',
      'The filter on orders.created_at compares it with "July", which is not a date',
    ],
    [
      'lower() of a column that is not text',
      [...level, 'filters', 1, 'expression'],
      { kind: 'lower' },
      'The filter on orders.created_at applies lower(), which needs a text column',
    ],
    [
      'a multiple of a column that is not an integer',
      [...level, 'filters', 0, 'expression'],
      { kind: 'times', by: 2 },
      'The filter on customers.city multiplies it, which needs an integer column',
    ],
    [
      'a join on a column that does not exist',
      [...level, 'joins', 0, 'right', 'column'],
      'customer',
      'The join customers.customer_id = orders.customer names orders.customer, which is not a column',
    ],
    [
      'an ORDER BY on a column that does not exist',
      [...level, 'orderBy', 'table'],
      'customers',
      'orderBy names customers.created_at, which is not a column',
    ],
    [
      'statistics of a column that does not exist',
      [...level, 'stats', 1, 'column'],
      'town',
      'stats names orders.town, which is not a column',
    ],
    [
      'a join order lock on a table that does not exist',
      [...level, 'locks', 0],
      { kind: 'joinOrder', tables: ['customers', 'shops'] },
      'A join order lock names shops, which is not a table',
    ],
    [
      'an access lock on a table that does not exist',
      [...level, 'locks', 0, 'scan', 'table'],
      'shops',
      'An access lock scans shops, which is not a table',
    ],
    [
      'an access lock through an index that does not exist',
      [...level, 'locks', 0, 'scan'],
      { table: 'customers', access: 'index', index: 'orders_customer_id_idx' },
      'An access lock scans customers through orders_customer_id_idx, which is not an index on customers',
    ],
    [
      'two tables without a join',
      [...level, 'joins'],
      [],
      'The joins must connect every table as a tree, with one joined pair of tables fewer than tables, each pair joined on one column or two different ones',
    ],
    [
      'a table joined to itself',
      [...level, 'joins', 0, 'right'],
      { table: 'customers', column: 'name' },
      'The joins must connect every table as a tree, with one joined pair of tables fewer than tables, each pair joined on one column or two different ones',
    ],
    [
      'three joins between two tables',
      [...level, 'joins'],
      [byCustomer, byCountry, { ...byCountry, right: { table: 'orders', column: 'amount' } }],
      'The joins must connect every table as a tree, with one joined pair of tables fewer than tables, each pair joined on one column or two different ones',
    ],
    [
      'the same join twice',
      [...level, 'joins'],
      [byCustomer, { left: byCustomer.right, right: byCustomer.left }],
      'The joins must connect every table as a tree, with one joined pair of tables fewer than tables, each pair joined on one column or two different ones',
    ],
  ])('rejects %s', (_, path, value, problem) => {
    expect(() => parseSpec(variant(path, value))).toThrow(`Invalid level spec:\n  ${problem}`);
  });

  it('accepts a join on two columns, but not with a LIMIT', () => {
    const twoColumns = variant([...level, 'joins'], [byCustomer, byCountry]);
    expect(parseSpec(twoColumns).level.joins).toEqual([byCustomer, byCountry]);
    const limited = parse(twoColumns) as { level: Record<string, unknown> };
    limited.level['limit'] = 5;
    expect(() => parseSpec(stringify(limited))).toThrow(
      'Invalid level spec:\n  A level with a LIMIT joins each pair of tables on one column',
    );
  });

  it('rejects an index on two columns with a LIMIT', () => {
    const spec = parse(variant([...orders, 'indexes', 0, 'second'], 'created_at')) as {
      level: Record<string, unknown>;
    };
    spec.level['limit'] = 5;
    expect(() => parseSpec(stringify(spec))).toThrow(
      new Error('Invalid level spec:\n  A level with a LIMIT has no index on two columns'),
    );
  });

  it('rejects a column that follows through a reference to a missing table', () => {
    expect(() => parseSpec(variant([...orders, 'columns', 1, 'values', 'table'], 'shops'))).toThrow(
      [
        'Invalid level spec:',
        '  orders.customer_id references shops.customer_id, which is not a column of an earlier table',
        '  orders.currency follows shops.country, which is not a column',
      ].join('\n'),
    );
  });
});

describe('parseSpec with subqueries (ADR 0008)', () => {
  const fixtureText = (name: string) =>
    readFileSync(new URL(`fixtures/${name}-spec.yaml`, import.meta.url), 'utf8');
  type LevelYaml = Record<string, unknown> & { joins: unknown[] };
  /** The NOT EXISTS example (regions, customers and orders) with its level changed. */
  const changed = (change: (level: LevelYaml) => void): string => {
    const spec = parse(fixtureText('not-exists')) as { level: LevelYaml };
    change(spec.level);
    return stringify(spec);
  };
  const reads = (...tables: string[]) => tables.map((table) => ({ table, kind: 'exists' }));

  it('reads which table is in an EXISTS and which in a NOT EXISTS', () => {
    expect(subqueryOf(parseSpec(fixtureText('exists')).level, 'orders')).toBe('exists');
    const { level: other } = parseSpec(fixtureText('not-exists'));
    expect(['regions', 'customers', 'orders'].map((table) => subqueryOf(other, table))).toEqual([
      undefined,
      undefined,
      'notExists',
    ]);
    expect(subqueryOf(parseSpec(exampleText).level, 'orders')).toBeUndefined();
  });

  it('scores index-only scans with a subquery or an index on two columns', () => {
    const scores = (text: string) => scoresIndexOnly(parseSpec(text));
    expect(scores(exampleText)).toBe(false);
    expect(scores(fixtureText('two-column-index'))).toBe(true);
    expect(scores(fixtureText('exists'))).toBe(true);
  });

  it.each<[string, (level: LevelYaml) => void, string[]]>([
    [
      'an empty list of subqueries',
      (spec) => (spec['subqueries'] = []),
      ['spec/level/subqueries must NOT have fewer than 1 items'],
    ],
    [
      'two subqueries on one table',
      (spec) => (spec['subqueries'] = reads('orders', 'orders')),
      ['More than one subquery reads orders'],
    ],
    [
      'a subquery on a missing table',
      (spec) => (spec['subqueries'] = reads('returns')),
      ['A subquery reads returns, which is not a table'],
    ],
    [
      'a subquery in the middle of the joins, with columns the query returns and sorts by',
      (spec) => {
        spec['subqueries'] = reads('customers');
        spec['orderBy'] = { table: 'customers', column: 'customer_id' };
      },
      [
        'A subquery reads customers, so it is joined to one table, not 2',
        'select names customers.customer_id, which only a subquery reads',
        'orderBy names customers.customer_id, which only a subquery reads',
      ],
    ],
    [
      'two subqueries joined to each other',
      (spec) => {
        spec['subqueries'] = reads('orders', 'customers');
        spec['select'] = [{ table: 'regions', column: 'region_id' }];
      },
      [
        'A subquery reads orders, so it cannot be joined to customers, which another reads',
        'A subquery reads customers, so it is joined to one table, not 2',
        'A subquery reads customers, so it cannot be joined to orders, which another reads',
      ],
    ],
  ])('rejects %s', (_, change, found) => {
    expect(() => parseSpec(changed(change))).toThrow(
      new Error(`Invalid level spec:\n${found.map((problem) => `  ${problem}`).join('\n')}`),
    );
  });

  it('rejects a subquery with a LIMIT', () => {
    const spec = parse(fixtureText('exists')) as { level: LevelYaml };
    spec.level['limit'] = 5;
    expect(() => parseSpec(stringify(spec))).toThrow(
      new Error('Invalid level spec:\n  A level with a LIMIT has no subquery'),
    );
  });
});

describe('parseSpec with statistics objects (ADR 0010)', () => {
  const place = { name: 'customers_place', columns: ['city', 'country'], kinds: ['dependencies'] };
  /** The example spec with these statistics objects on customers. */
  const withObjects = (...objects: object[]): string =>
    variant([...customers, 'statistics'], objects);

  it('reads each object, and scores index-only scans with one', () => {
    const objects = [place, { ...place, name: 'other', kinds: ['mcv', 'dependencies'], target: 1 }];
    const spec = parseSpec(withObjects(...objects));
    expect(spec.tables.map(({ statistics }) => statistics)).toEqual([objects, undefined]);
    expect([hasStatistics(spec), scoresIndexOnly(spec)]).toEqual([true, true]);
    expect(hasStatistics(parseSpec(exampleText))).toBe(false);
  });

  it('accepts three columns and the largest target', () => {
    const wide = { ...place, columns: ['name', 'city', 'country'], target: 10_000 };
    expect(parseSpec(withObjects(wide)).tables[0]?.statistics).toEqual([wide]);
  });

  const AT = 'spec/tables/0/statistics/0';
  it.each<[string, object, string[]]>([
    [
      'a column of another table',
      { columns: ['city', 'amount'] },
      ['The statistics object customers_place is on amount, which is not a column of customers'],
    ],
    [
      'a repeated column',
      { columns: ['city', 'country', 'city'] },
      ['The statistics object customers_place has the column city more than once'],
    ],
    ['one column', { columns: ['city'] }, [`${AT}/columns must NOT have fewer than 2 items`]],
    [
      'four columns',
      { columns: ['customer_id', 'name', 'city', 'country'] },
      [`${AT}/columns must NOT have more than 3 items`],
    ],
    ['no kinds', { kinds: undefined }, [`${AT} must have required property 'kinds'`]],
    ['an empty list of kinds', { kinds: [] }, [`${AT}/kinds must NOT have fewer than 1 items`]],
    [
      'a repeated kind',
      { kinds: ['mcv', 'mcv'] },
      [`${AT}/kinds must NOT have duplicate items (items ## 0 and 1 are identical)`],
    ],
    [
      'the kind ndistinct',
      { kinds: ['ndistinct'] },
      [`${AT}/kinds/0 must be equal to one of the allowed values`],
    ],
    ['a target of 0', { target: 0 }, [`${AT}/target must be >= 1`]],
    ['a target above 10,000', { target: 10_001 }, [`${AT}/target must be <= 10000`]],
  ])('rejects %s', (_, change, found) => {
    rejects(withObjects({ ...place, ...change }), ...found);
  });

  it('rejects an empty list of statistics objects', () => {
    rejects(withObjects(), 'spec/tables/0/statistics must NOT have fewer than 1 items');
  });

  it('rejects a repeated name, on one table or on two', () => {
    const repeated = 'The statistics object customers_place is defined more than once';
    rejects(withObjects(place, place), repeated);
    const spec = parse(withObjects(place)) as { tables: Record<string, unknown>[] };
    Object.assign(spec.tables[1] ?? {}, {
      statistics: [{ ...place, columns: ['amount', 'currency'] }],
    });
    rejects(stringify(spec), repeated);
  });

  it('rejects a statistics object with a LIMIT', () => {
    const spec = parse(withObjects(place)) as { level: Record<string, unknown> };
    spec.level['limit'] = 5;
    rejects(stringify(spec), 'A level with a LIMIT has no statistics object');
  });
});

describe('dayNumber', () => {
  it.each([
    ['1970-01-01', 0],
    ['2024-02-29', 19_782],
    ['2023-02-29', NaN],
    ['2023-13-01', NaN],
  ])('gives %s day %d', (date, day) => {
    expect(dayNumber(date)).toBe(day);
  });
});

describe('parseSpec with a GROUP BY (ADR 0009)', () => {
  const text = readFileSync(new URL('fixtures/group-by-spec.yaml', import.meta.url), 'utf8');
  interface Yaml {
    tables: object[];
    level: LevelYaml;
  }
  type LevelYaml = Record<string, unknown> & { filters: object[]; groupBy?: object };
  /** The GROUP BY example, changed. */
  const changed = (change: (level: LevelYaml, spec: Yaml) => void): string => {
    const spec = parse(text) as Yaml;
    change(spec.level, spec);
    return stringify(spec);
  };
  const ref = (table: string, column: string, divideBy?: number) => ({
    table,
    column,
    ...(divideBy === undefined ? {} : { divideBy }),
  });
  const region = ref('stores', 'region');
  const count = { fn: 'count' };
  const by = (keys: object[], aggregates: object[] = [count]) => ({
    keys,
    aggregates,
    ordered: false,
  });
  const customer = ref('customers', 'customer_id');
  /** The example spec with a GROUP BY and no filter, ORDER BY or select. */
  const example = (groupBy: object, filters: object[] = []): string => {
    const spec = parse(exampleText) as { level: Record<string, unknown> };
    delete spec.level['select'];
    Object.assign(spec.level, { filters, orderBy: null, groupBy });
    return stringify(spec);
  };

  it('reads the keys and the aggregates, and scores index-only scans', () => {
    const spec = parseSpec(text);
    expect(spec.level.groupBy).toEqual({
      keys: [region, ref('sales', 'amount_cents', 1000)],
      aggregates: [count, { fn: 'sum', column: ref('sales', 'amount_cents') }],
      ordered: true,
    });
    const oneColumn = spec.tables.map((table) => ({ ...table, indexes: [] }));
    expect(scoresIndexOnly({ ...spec, tables: oneColumn })).toBe(true);
  });

  it.each<[string, string]>([
    [
      'keys on text and date columns, which an aggregate can count and compare too',
      example(
        by(
          [ref('customers', 'city'), ref('orders', 'created_at')],
          ['count', 'min', 'max'].map((fn) => ({ fn, column: ref('customers', 'city') })),
        ),
      ),
    ],
    [
      'a unique key next to a divided one, which PostgreSQL keeps',
      changed(
        (spec) => (spec.groupBy = by([ref('stores', 'store_id'), ref('stores', 'region', 2)])),
      ),
    ],
    ['a unique key next to one of another table', example(by([customer, ref('orders', 'amount')]))],
    [
      'filters that leave a key more than one value, or are on an expression of it',
      example(by([ref('orders', 'amount')]), [
        { ...ref('orders', 'amount'), op: 'in', values: [1, 2] },
        { ...ref('orders', 'amount'), op: '>', value: 1 },
        { ...ref('orders', 'amount'), op: '=', value: 4, expression: { kind: 'times', by: 2 } },
        { ...ref('orders', 'currency'), op: '=', value: 'EUR' },
      ]),
    ],
  ])('accepts %s', (_, spec) => {
    expect(() => parseSpec(spec)).not.toThrow();
  });

  const [storeId, saleStore] = [ref('stores', 'store_id'), ref('sales', 'store_id')];
  const oneValue = (key: string, filter: string) =>
    `The GROUP BY key ${key} has one value in every row, from the filter on ${filter}`;
  it.each<[string, (level: LevelYaml, spec: Yaml) => void, string[]]>([
    [
      'a select, an orderBy, a LIMIT and a subquery',
      (level) => {
        Object.assign(level, { select: [region], orderBy: region, limit: 5 });
        level['subqueries'] = [{ table: 'sales', kind: 'exists' }];
      },
      [
        'A level with a LIMIT has no index on two columns',
        'A level with a LIMIT has no subquery',
        'A level with a GROUP BY has no select: the query returns the keys, then the aggregates',
        'A level with a GROUP BY has "orderBy: null": groupBy.ordered says whether the query orders by the keys',
        'A level with a GROUP BY has no LIMIT',
        'A level with a GROUP BY has no subquery',
      ],
    ],
    [
      'a subquery alone',
      (level) => (level['subqueries'] = [{ table: 'sales', kind: 'exists' }]),
      ['A level with a GROUP BY has no subquery'],
    ],
    [
      'a statistics object',
      (_, { tables }) => {
        const object = { name: 's', columns: ['store_id', 'amount_cents'], kinds: ['mcv'] };
        Object.assign(tables[1] ?? {}, { statistics: [object] });
      },
      ['A level with a GROUP BY has no statistics object'],
    ],
    [
      'three keys',
      (level) => (level.groupBy = by([region, storeId, saleStore])),
      ['spec/level/groupBy/keys must NOT have more than 2 items'],
    ],
    [
      'no aggregate',
      (level) => (level.groupBy = by([region], [])),
      ['spec/level/groupBy/aggregates must NOT have fewer than 1 items'],
    ],
    [
      'columns that do not exist',
      (level) => {
        const sum = { fn: 'sum', column: ref('sales', 'price') };
        level.groupBy = by([ref('shops', 'region', 2)], [sum]);
      },
      [
        'A GROUP BY key names shops.region, which is not a column',
        'The aggregate sum names sales.price, which is not a column',
      ],
    ],
    [
      'the same key twice, once divided',
      (level) => (level.groupBy = by([region, { ...region, divideBy: 2 }])),
      ['The GROUP BY keys stores.region and stores.region are always equal'],
    ],
    [
      'two keys that a join makes equal',
      (level) => (level.groupBy = by([saleStore, storeId])),
      ['The GROUP BY keys sales.store_id and stores.store_id are always equal'],
    ],
    [
      'a unique key next to another key of its table',
      (level) => (level.groupBy = by([region, storeId])),
      [
        'The GROUP BY keys stores.region and stores.store_id need only stores.store_id, which has the unique index stores_pkey, so PostgreSQL 18 drops the other key',
      ],
    ],
    [
      'a key with a filter = value',
      (level) => (level.filters = [{ ...region, op: '=', value: 3 }]),
      [oneValue('stores.region', 'stores.region')],
    ],
    [
      'a key that a join makes equal to a column with one value in IN',
      (level) => {
        level.groupBy = by([saleStore]);
        level.filters = [{ ...storeId, op: 'in', values: [3] }];
      },
      [oneValue('sales.store_id', 'stores.store_id')],
    ],
    [
      'an aggregate lock without a GROUP BY',
      (level) => {
        delete level.groupBy;
        Object.assign(level, { select: [region], locks: [{ kind: 'aggregate', method: 'hash' }] });
      },
      ['An aggregate lock is set, but the query has no GROUP BY'],
    ],
  ])('rejects %s', (_, change, found) => {
    rejects(changed(change), ...found);
  });

  it('rejects a division of a text or date column, and a sum or avg of one', () => {
    const read = (fn: string, column: string) => ({ fn, column: ref('orders', column) });
    const keys = [ref('customers', 'city', 2), ref('orders', 'created_at', 2)];
    rejects(
      example(by(keys, [read('sum', 'currency'), read('avg', 'created_at')])),
      'The GROUP BY key customers.city is divided, which needs an integer column',
      'The GROUP BY key orders.created_at is divided, which needs an integer column',
      'The aggregate sum reads orders.currency, which is not a number column',
      'The aggregate avg reads orders.created_at, which is not a number column',
    );
  });

  it('needs a select without a GROUP BY', () => {
    expect(() => parseSpec(changed((level) => delete level.groupBy))).toThrow(
      "spec/level must have required property 'select'",
    );
  });
});
