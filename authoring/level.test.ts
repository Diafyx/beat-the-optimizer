import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { levelChecker } from '../scripts/lib/levels.ts';
import { measure } from './counts.ts';
import { postgresVersion, statsColumns, writeLevel, type Measured } from './level.ts';
import { levelIndexes, query } from './query.ts';
import { datasetOf, levelFrom } from '../tests/engine/dataset.ts';
import { SETTINGS } from './settings.ts';
import { parseSpec, type Spec } from './spec.ts';

const example = parseSpec(
  readFileSync(new URL('fixtures/example-spec.yaml', import.meta.url), 'utf8'),
);
const check = levelChecker(
  readFileSync(new URL('../schema/level.schema.json', import.meta.url), 'utf8'),
);

const scan = (table: string, rows: number, cost: number) => ({
  'Node Type': 'Seq Scan',
  'Relation Name': table,
  Alias: table,
  'Plan Rows': rows,
  'Total Cost': cost,
});

/** What PostgreSQL might report for the example spec: a hash join from orders. */
const measured: Measured = {
  version: '180001',
  settings: { ...SETTINGS },
  stats: [
    {
      table: 'customers',
      column: 'city',
      nullFraction: 0,
      distinct: -0.1,
      mostCommonValues: ['lisbon', 'reykjavik'],
      mostCommonFrequencies: [0.75, 0.25],
      histogram: null,
      correlation: 0.61,
    },
    {
      table: 'orders',
      column: 'customer_id',
      nullFraction: 0,
      distinct: 20,
      mostCommonValues: null,
      mostCommonFrequencies: null,
      histogram: [1, 5, 10, 15, 20],
      correlation: 0.02,
    },
  ],
  explain: [
    {
      Plan: {
        'Node Type': 'Hash Join',
        'Plan Rows': 3,
        'Total Cost': 6.9,
        Plans: [
          scan('orders', 12, 5.5),
          {
            'Node Type': 'Hash',
            'Plan Rows': 5,
            'Total Cost': 1.25,
            Plans: [scan('customers', 5, 1.25)],
          },
        ],
      },
    },
  ],
  extendedStats: null,
  // Any counts will do; each query's length is a stable one.
  cardinalities: measure(query(example), (sql) => sql.length),
};

describe('writeLevel', () => {
  it('writes a level that passes the schema and every rule', () => {
    const level = writeLevel(example, measured);
    expect(check(JSON.stringify(level))).toEqual([]);
    expect(level).toMatchObject({
      format: 1,
      id: 'reykjavik-orders',
      title: 'Orders from Reykjavik',
      story: example.level.story,
      joins: example.level.joins,
      orderBy: { table: 'orders', column: 'created_at' },
      locks: example.level.locks,
      cardinalities: measured.cardinalities,
      explanation: example.level.explanation,
    });
    expect(level.sql).toMatch(/^SELECT customers\.name, orders\.amount\nFROM customers\n/);
    expect(level.optimizer).toMatchObject({
      postgres: '18.1',
      settings: SETTINGS,
      plan: {
        first: { table: 'orders', access: 'seq' },
        steps: [{ join: 'hash', scan: { table: 'customers', access: 'seq' } }],
      },
    });
    expect(level.costs.best).toBeLessThanOrEqual(level.costs.optimizer);
  });

  it("describes each table, with statistics only for the level's stats columns", () => {
    const [customers, orders] = writeLevel(example, measured).tables;
    expect(customers).toEqual({
      name: 'customers',
      rows: 20,
      filter: "lower(city) = 'reykjavik'",
      storedOrder: 'customer_id',
      columns: [
        { name: 'customer_id', type: 'integer', stats: null },
        { name: 'name', type: 'text', stats: null },
        {
          name: 'city',
          type: 'text',
          stats: {
            nullFraction: 0,
            distinct: 2,
            mostCommon: [
              { value: 'lisbon', frequency: 0.75 },
              { value: 'reykjavik', frequency: 0.25 },
            ],
            histogram: [],
            correlation: 0.61,
          },
        },
        { name: 'country', type: 'text', stats: null },
      ],
      indexes: [{ name: 'customers_pkey', column: 'customer_id' }],
    });
    expect(orders?.storedOrder).toBeNull();
    expect(orders?.columns.map(({ stats }) => stats?.distinct ?? null)).toEqual([
      null,
      20,
      null,
      null,
      null,
    ]);
  });

  it('fails when the level breaks a rule', () => {
    const locked: Spec = {
      ...example,
      level: {
        ...example.level,
        locks: [
          {
            kind: 'access',
            scan: { table: 'customers', access: 'index', index: 'customers_pkey' },
          },
        ],
      },
    };
    expect(() => writeLevel(locked, measured)).toThrow(
      'The level reykjavik-orders is invalid:\n  rule 7: The locks do not allow optimizer.plan, so the player cannot match it',
    );
  });

  it('fails when PostgreSQL does not have the authoring settings', () => {
    expect(() =>
      writeLevel(example, { ...measured, settings: { ...SETTINGS, jit: 'on' } }),
    ).toThrow('jit is "on", not off');
  });
});

describe('writeLevel with a LIMIT', () => {
  const limited = parseSpec(
    readFileSync(new URL('fixtures/limit-spec.yaml', import.meta.url), 'utf8'),
  );
  // True counts from the generated rows, measured as authoring would (ADR 0006, rule 8).
  const { cardinalities } = levelFrom(datasetOf(limited));
  const explain: unknown = JSON.parse(
    readFileSync(new URL('fixtures/explain/limit.json', import.meta.url), 'utf8'),
  );
  const withLimit: Measured = { ...measured, stats: null, explain, cardinalities };

  it('writes a format 2 level with the limit and its stops', () => {
    const level = writeLevel(limited, withLimit);
    expect(check(JSON.stringify(level))).toEqual([]);
    expect(level).toMatchObject({ format: 2, limit: 5, id: 'first-small-orders' });
    expect(level.sql.split('\n').at(-1)).toBe('LIMIT 5');
    expect(level.cardinalities.stops).toHaveLength(4);
    expect(level.optimizer.plan.steps).toEqual([
      { join: 'indexNestedLoop', table: 'orders', index: 'orders_customer_id_idx' },
    ]);
  });

  it('fails when a Bitmap Heap Scan is a scan the limit stops', () => {
    const bitmap = [
      {
        Plan: {
          'Node Type': 'Limit',
          'Plan Rows': 5,
          'Total Cost': 3,
          Plans: [
            {
              'Node Type': 'Nested Loop',
              'Plan Rows': 39,
              'Total Cost': 26,
              Plans: [
                {
                  'Node Type': 'Bitmap Heap Scan',
                  'Relation Name': 'customers',
                  Alias: 'customers',
                  'Plan Rows': 24,
                  'Total Cost': 2,
                  Plans: [
                    {
                      'Node Type': 'Bitmap Index Scan',
                      'Index Name': 'customers_pkey',
                      'Plan Rows': 30,
                      'Total Cost': 1,
                    },
                  ],
                },
                {
                  'Node Type': 'Index Scan',
                  'Relation Name': 'orders',
                  Alias: 'orders',
                  'Index Name': 'orders_customer_id_idx',
                  'Index Cond': '(customer_id = customers.customer_id)',
                  'Plan Rows': 2,
                  'Total Cost': 1,
                },
              ],
            },
          ],
        },
      },
    ];
    expect(() => writeLevel(limited, { ...withLimit, explain: bitmap })).toThrow(
      new Error(
        'PostgreSQL reads customers with a Bitmap Heap Scan that the LIMIT stops, but it returns rows in storage order, not in the order of customers_pkey',
      ),
    );
  });

  it('keeps a Bitmap Heap Scan that reads everything', () => {
    // Under a hash join's Hash, the scan reads all of its rows before the first probe.
    const hashed = [
      {
        Plan: {
          'Node Type': 'Limit',
          'Plan Rows': 5,
          'Total Cost': 3,
          Plans: [
            {
              'Node Type': 'Hash Join',
              'Plan Rows': 39,
              'Total Cost': 26,
              Plans: [
                {
                  'Node Type': 'Seq Scan',
                  'Relation Name': 'customers',
                  Alias: 'customers',
                  'Plan Rows': 24,
                  'Total Cost': 2,
                },
                {
                  'Node Type': 'Hash',
                  'Plan Rows': 59,
                  'Total Cost': 5,
                  Plans: [
                    {
                      'Node Type': 'Bitmap Heap Scan',
                      'Relation Name': 'orders',
                      Alias: 'orders',
                      'Plan Rows': 59,
                      'Total Cost': 5,
                      Plans: [
                        {
                          'Node Type': 'Bitmap Index Scan',
                          'Index Name': 'orders_amount_idx',
                          'Plan Rows': 59,
                          'Total Cost': 1,
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    ];
    expect(writeLevel(limited, { ...withLimit, explain: hashed }).optimizer.plan.steps).toEqual([
      { join: 'hash', scan: { table: 'orders', access: 'index', index: 'orders_amount_idx' } },
    ]);
  });
});

describe('writeLevel with an index on two columns', () => {
  const twoColumns = parseSpec(
    readFileSync(new URL('fixtures/two-column-index-spec.yaml', import.meta.url), 'utf8'),
  );
  const { cardinalities } = levelFrom(datasetOf(twoColumns));
  /** A nested loop that looks orders up through `index`, for each customer. */
  const lookUp = (type: string, index: string, cond: string): Measured => ({
    ...measured,
    stats: null,
    cardinalities,
    explain: [
      {
        Plan: {
          'Node Type': 'Nested Loop',
          'Plan Rows': 8,
          'Total Cost': 30,
          Plans: [
            scan('customers', 8, 1.5),
            {
              'Node Type': type,
              'Relation Name': 'orders',
              Alias: 'orders',
              'Index Name': index,
              'Index Cond': cond,
              'Plan Rows': 1,
              'Total Cost': 4.3,
            },
          ],
        },
      },
    ],
  });

  it('writes a format 3 level, with what the query does with each index', () => {
    const name = 'orders_customer_id_status_idx';
    const level = writeLevel(
      twoColumns,
      lookUp('Index Only Scan', name, '((customer_id = customers.customer_id) AND (status = 3))'),
    );
    expect(check(JSON.stringify(level))).toEqual([]);
    expect(level.format).toBe(3);
    expect(level.optimizer.plan.steps).toEqual([
      { join: 'indexNestedLoop', table: 'orders', index: name },
    ]);
    expect(level.tables.map(({ indexes }) => indexes)).toEqual(
      twoColumns.tables.map((table) => levelIndexes(twoColumns, table)),
    );
  });

  it('fails when PostgreSQL visits the table through an index that covers the query', () => {
    const name = 'orders_status_customer_id_idx';
    expect(() =>
      writeLevel(twoColumns, lookUp('Index Scan', name, '(customer_id = customers.customer_id)')),
    ).toThrow(`PostgreSQL reads orders through ${name} with an Index Scan`);
  });

  it('fails on a lookup that skips through the index for every outer row', () => {
    // Only the second column is joined, and the first has no filter.
    const indexes = [{ name: 'orders_day_customer_id_idx', column: 'day', second: 'customer_id' }];
    const tables = twoColumns.tables.map((table) =>
      table.name === 'orders' ? { ...table, indexes } : table,
    );
    const spec: Spec = { ...twoColumns, tables };
    expect(() =>
      writeLevel(spec, {
        ...lookUp(
          'Index Scan',
          'orders_day_customer_id_idx',
          '(customer_id = customers.customer_id)',
        ),
        cardinalities: levelFrom(datasetOf(spec)).cardinalities,
      }),
    ).toThrow(
      'The index orders_day_customer_id_idx is on orders.(day, customer_id), which cannot look up the join column orders.customer_id',
    );
  });
});

describe('writeLevel with a subquery', () => {
  const exists = parseSpec(
    readFileSync(new URL('fixtures/exists-spec.yaml', import.meta.url), 'utf8'),
  );

  /** A hash join from the rows of orders, made unique. */
  const fromUnique: Measured = {
    ...measured,
    stats: null,
    cardinalities: levelFrom(datasetOf(exists)).cardinalities,
    explain: [
      {
        Plan: {
          'Node Type': 'Hash Join',
          'Join Type': 'Inner',
          'Plan Rows': 40,
          'Total Cost': 12.5,
          Plans: [
            scan('customers', 50, 4.5),
            {
              'Node Type': 'Aggregate',
              'Plan Rows': 160,
              'Total Cost': 7.3,
              Plans: [scan('orders', 300, 5)],
            },
          ],
        },
      },
    ],
  };

  it('writes a format 4 level that starts from the rows the EXISTS made unique', () => {
    const level = writeLevel(exists, fromUnique);
    expect(check(JSON.stringify(level))).toEqual([]);
    expect(level.format).toBe(4);
    expect(level.tables.map(({ subquery }) => subquery)).toEqual([undefined, 'exists']);
    expect(level.optimizer.plan).toEqual({
      first: { table: 'orders', access: 'seq' },
      steps: [{ join: 'hash', scan: { table: 'customers', access: 'seq' } }],
    });
  });

  it('writes a format 6 level when a table also has a statistics object', () => {
    const object = { name: 'orders_stats', columns: ['status', 'day'], kinds: ['mcv'] as const };
    const tables = exists.tables.map((table) =>
      table.name === 'orders' ? { ...table, statistics: [object] } : table,
    );
    const columns = [
      { number: 3, name: 'status' },
      { number: 4, name: 'day' },
    ];
    const level = writeLevel(
      { ...exists, tables },
      {
        ...fromUnique,
        extendedStats: [{ name: object.name, columns, dependencies: null, mostCommon: null }],
      },
    );
    expect(check(JSON.stringify(level))).toEqual([]);
    expect(level.format).toBe(6);
    expect(level.cardinalities.searches).toHaveLength(1);
  });
});

describe('writeLevel with a GROUP BY', () => {
  const read = (name: string) => readFileSync(new URL(`fixtures/${name}`, import.meta.url), 'utf8');
  const grouped = parseSpec(read('group-by-spec.yaml'));
  const { cardinalities } = levelFrom(datasetOf(grouped));

  it('writes a format 5 level, with how each plan groups', () => {
    const level = writeLevel(grouped, {
      ...measured,
      stats: null,
      cardinalities,
      explain: JSON.parse(read('explain/sorted-aggregate.json')),
    });
    expect(check(JSON.stringify(level))).toEqual([]);
    expect(level).toMatchObject({ format: 5, orderBy: null, groupBy: grouped.level.groupBy });
    expect(level.cardinalities.groups).toBe(27);
    expect([level.optimizer.plan.aggregate, level.costs.bestPlan.aggregate]).toEqual([
      'sorted',
      'hash',
    ]);
  });
});

describe('writeLevel with statistics objects', () => {
  const spec = parseSpec(
    readFileSync(new URL('fixtures/statistics-spec.yaml', import.meta.url), 'utf8'),
  );
  /** A column's pg_stats row, with one value in every row. */
  const column = (name: string) => ({
    table: 'orders',
    column: name,
    nullFraction: 0,
    distinct: 1,
    mostCommonValues: ['Oslo'],
    mostCommonFrequencies: [1],
    histogram: null,
    correlation: 1,
  });
  /** What PostgreSQL might report: a hash join, and little in each object. */
  const withObjects: Measured = {
    ...measured,
    stats: [column('city'), column('country')],
    extendedStats: [
      {
        name: 'orders_place',
        columns: [
          { number: 2, name: 'city' },
          { number: 3, name: 'country' },
        ],
        dependencies: { '2 => 3': 1 },
        mostCommon: [{ values: ['Stockholm', 'SE'], frequency: 0.25, baseFrequency: 0.0875 }],
      },
      {
        name: 'orders_place_priority',
        columns: [
          { number: 2, name: 'city' },
          { number: 3, name: 'country' },
          { number: 4, name: 'priority' },
        ],
        dependencies: null,
        mostCommon: null,
      },
      {
        name: 'orders_shipping',
        columns: [
          { number: 4, name: 'priority' },
          { number: 5, name: 'ships_on' },
        ],
        dependencies: null,
        mostCommon: [{ values: ['2', '2026-03-02'], frequency: 0.5, baseFrequency: 0.5 }],
      },
    ],
    explain: [
      {
        Plan: {
          'Node Type': 'Hash Join',
          'Plan Rows': 300,
          'Total Cost': 120,
          Plans: [
            scan('order_lines', 5500, 90),
            {
              'Node Type': 'Hash',
              'Plan Rows': 60,
              'Total Cost': 25,
              Plans: [scan('orders', 60, 25)],
            },
          ],
        },
      },
    ],
    cardinalities: measure(query(spec), (sql) => sql.length),
  };

  it('writes a format 6 level, with the objects on their table and what each index covers', () => {
    const level = writeLevel(spec, withObjects);
    expect(check(JSON.stringify(level))).toEqual([]);
    expect(level.format).toBe(6);
    const [orders, lines] = level.tables;
    expect(orders?.statistics?.map(({ name, target }) => [name, target])).toEqual([
      ['orders_place', 4],
      ['orders_shipping', null],
      ['orders_place_priority', null],
    ]);
    expect(orders?.statistics?.[0]?.mostCommon?.[0]?.values).toEqual(['SE', 'Stockholm']);
    expect(orders?.indexes).toEqual([{ name: 'orders_city_idx', column: 'city', covers: false }]);
    expect(lines).not.toHaveProperty('statistics');
  });
});

describe('statsColumns', () => {
  it("gives each stats column's type and its table's rows", () => {
    expect(statsColumns(example)).toEqual([
      { table: 'customers', column: 'city', type: 'text', rows: 20 },
      { table: 'orders', column: 'customer_id', type: 'integer', rows: 200 },
    ]);
  });
});

describe('postgresVersion', () => {
  it.each([
    ['180001', '18.1'],
    ['100023', '10.23'],
  ])('reads %s as %s', (number, version) => {
    expect(postgresVersion(number)).toBe(version);
  });

  it.each(['90605', '18.1', '0180001', ''])('rejects %j', (number) => {
    expect(() => postgresVersion(number)).toThrow(
      `server_version_num ${number} is not a PostgreSQL 10 or later version`,
    );
  });
});
