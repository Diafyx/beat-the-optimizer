import { describe, expect, it } from 'vitest';
import type { ColumnSpec, StatisticsSpec } from './spec.ts';
import {
  EXTENDED_STATS_SQL,
  mapStats,
  statisticsField,
  statsSql,
  type StatsColumn,
} from './stats.ts';

const createdAt: StatsColumn = { table: 'orders', column: 'created_at', type: 'date', rows: 200 };
const amount: StatsColumn = { table: 'orders', column: 'amount', type: 'integer', rows: 200 };
const city: StatsColumn = { table: 'customers', column: 'city', type: 'text', rows: 20 };

/** pg_stats rows as statsSql returns them. */
const recorded = [
  {
    table: 'orders',
    column: 'created_at',
    nullFraction: 0,
    distinct: -0.835,
    mostCommonValues: ['2024-03-14', '2024-09-02'],
    mostCommonFrequencies: [0.015, 0.015],
    histogram: ['2024-01-01', '2024-04-17', '2024-08-30', '2024-12-31'],
    correlation: -0.04117281,
  },
  {
    table: 'orders',
    column: 'amount',
    nullFraction: 0.05,
    distinct: 101,
    mostCommonValues: null,
    mostCommonFrequencies: null,
    histogram: [0, 25, 50, 75, 100],
    correlation: null,
  },
];

describe('statsSql', () => {
  it("selects each column's pg_stats row, with arrays cast to the column's type", () => {
    const row = (type: string, table: string, column: string) =>
      [
        'SELECT json_build_object(',
        "  'table', tablename, 'column', attname,",
        "  'nullFraction', null_frac, 'distinct', n_distinct,",
        `  'mostCommonValues', most_common_vals::text::${type}[],`,
        "  'mostCommonFrequencies', most_common_freqs,",
        `  'histogram', histogram_bounds::text::${type}[],`,
        "  'correlation', correlation",
        ') AS entry FROM pg_stats',
        `WHERE schemaname = current_schema() AND NOT inherited AND tablename = '${table}' AND attname = '${column}'`,
      ].join('\n');
    expect(statsSql([createdAt, city])).toBe(
      `SELECT json_agg(entry) FROM (\n${row('date', 'orders', 'created_at')}\nUNION ALL\n${row('text', 'customers', 'city')}\n) AS stats`,
    );
  });

  it('needs a column', () => {
    expect(() => statsSql([])).toThrow('statsSql needs at least one column');
  });
});

describe('mapStats', () => {
  it('maps recorded rows in the order asked, with n_distinct as a count', () => {
    expect(mapStats(recorded, [amount, createdAt])).toEqual([
      {
        nullFraction: 0.05,
        distinct: 101,
        mostCommon: [],
        histogram: [0, 25, 50, 75, 100],
        correlation: null,
      },
      {
        nullFraction: 0,
        distinct: 167,
        mostCommon: [
          { value: '2024-03-14', frequency: 0.015 },
          { value: '2024-09-02', frequency: 0.015 },
        ],
        histogram: ['2024-01-01', '2024-04-17', '2024-08-30', '2024-12-31'],
        correlation: -0.04117281,
      },
    ]);
  });

  it('reads a missing histogram, as when every value is a most common one, as empty', () => {
    const [stats] = mapStats([{ ...recorded[1], histogram: null }], [amount]);
    expect(stats?.histogram).toEqual([]);
  });

  it.each([null, [], ['not a row', { table: 'orders' }]])(
    'fails when a column has no row, in %j',
    (output) => {
      expect(() => mapStats(output, [amount])).toThrow(
        'pg_stats has no row for orders.amount; was the table analysed?',
      );
    },
  );

  it('rejects output that is not an array', () => {
    expect(() => mapStats({ table: 'orders' }, [amount])).toThrow(
      'pg_stats output must be a JSON array',
    );
  });

  it.each([
    ['nullFraction', '0'],
    ['distinct', null],
    ['mostCommonValues', 'lisbon'],
    ['mostCommonValues', [{ value: 1 }]],
    ['mostCommonFrequencies', ['0.5']],
    ['histogram', [null]],
    ['correlation', '1'],
  ])('rejects a malformed %s, %j', (key, value) => {
    const row = { ...recorded[1], [key]: value };
    expect(() => mapStats([row], [amount])).toThrow(
      `The pg_stats row for orders.amount has a malformed "${key}"`,
    );
  });

  it('rejects most common values without a frequency each', () => {
    const row = { ...recorded[1], mostCommonValues: [1, 2], mostCommonFrequencies: [0.5] };
    expect(() => mapStats([row], [amount])).toThrow(
      'The pg_stats row for orders.amount has 2 most common values and 1 frequencies',
    );
  });
});

describe('EXTENDED_STATS_SQL', () => {
  it('reads what ANALYZE built for each object, in a stable order', () => {
    // Combinations by their place in PostgreSQL's list, columns by number.
    expect(EXTENDED_STATS_SQL).toContain(
      "'values', m.values, 'frequency', m.frequency, 'baseFrequency', m.base_frequency) ORDER BY m.index)",
    );
    expect(EXTENDED_STATS_SQL).toContain('ORDER BY a.attnum)');
    expect(EXTENDED_STATS_SQL).toContain("'dependencies', d.stxddependencies::text::json");
    expect(EXTENDED_STATS_SQL).toContain('FROM pg_mcv_list_items(d.stxdmcv) AS m');
    expect(EXTENDED_STATS_SQL).toMatch(
      /WHERE s\.stxnamespace = current_schema\(\)::regnamespace AND NOT d\.stxdinherit$/,
    );
  });
});

describe('statisticsField', () => {
  const values = { kind: 'sequence' } as const;
  const columns: ColumnSpec[] = [
    { name: 'order_id', type: 'bigint', values },
    { name: 'city', type: 'text', values },
    { name: 'priority', type: 'integer', values },
    { name: 'ships_on', type: 'date', values },
  ];
  const place: StatisticsSpec = {
    name: 'orders_place',
    columns: ['priority', 'ships_on', 'city'],
    kinds: ['dependencies', 'mcv'],
    target: 7,
  };
  /** The object as EXTENDED_STATS_SQL returns it: PostgreSQL has the table's column order. */
  const built = {
    name: 'orders_place',
    columns: [
      { number: 2, name: 'city' },
      { number: 3, name: 'priority' },
      { number: 4, name: 'ships_on' },
    ],
    dependencies: JSON.parse('{"2 => 3": 1.000000, "3, 4 => 2": 0.073636}') as unknown,
    mostCommon: [
      { values: ['42', '1', '2026-03-02'], frequency: 0.5, baseFrequency: 0.25 },
      { values: ['NULL', null, null], frequency: 0.125, baseFrequency: 0.0625 },
    ],
  };
  const map = (output: unknown, object: StatisticsSpec = place) =>
    statisticsField(output, columns, [object]).statistics;

  it('names the columns of each dependency, and gives values their type and the order of columns', () => {
    expect(map([{ name: 'other' }, built])).toEqual([
      {
        name: 'orders_place',
        columns: ['priority', 'ships_on', 'city'],
        kinds: ['dependencies', 'mcv'],
        target: 7,
        dependencies: [
          { from: ['city'], to: 'priority', degree: 1 },
          { from: ['priority', 'ships_on'], to: 'city', degree: 0.073636 },
        ],
        mostCommon: [
          { values: [1, '2026-03-02', '42'], frequency: 0.5, baseFrequency: 0.25 },
          // A NULL is null, and the text NULL is a string.
          { values: [null, null, 'NULL'], frequency: 0.125, baseFrequency: 0.0625 },
        ],
      },
    ]);
  });

  it('has a list only for the kinds of the object, and null for the default target', () => {
    const { name, columns: on } = place;
    const nothing = { ...built, dependencies: null, mostCommon: null };
    expect(map([nothing], { name, columns: on, kinds: ['dependencies'] })).toEqual([
      {
        name,
        columns: on,
        kinds: ['dependencies'],
        target: null,
        dependencies: [],
        mostCommon: null,
      },
    ]);
    expect(map([nothing], { name, columns: on, kinds: ['mcv'] })).toEqual([
      { name, columns: on, kinds: ['mcv'], target: null, dependencies: null, mostCommon: [] },
    ]);
  });

  it('is not there for a table without statistics objects', () => {
    expect(statisticsField(null, columns, undefined)).toEqual({});
  });

  it.each([null, [], ['not a row', { name: 'other' }]])(
    'fails when PostgreSQL has nothing for an object, in %j',
    (output) => {
      expect(() => map(output)).toThrow(
        'PostgreSQL has built nothing for the statistics object orders_place; was the table analysed?',
      );
    },
  );

  it('rejects output that is not an array', () => {
    expect(() => map(built)).toThrow('The extended statistics must be a JSON array');
  });

  it.each([
    ['fewer columns', built.columns.slice(1), 'priority, ships_on'],
    [
      'another column',
      [{ number: 1, name: 'order_id' }, ...built.columns.slice(1)],
      'order_id, priority, ships_on',
    ],
    [
      'one more',
      [{ number: 1, name: 'order_id' }, ...built.columns],
      'order_id, city, priority, ships_on',
    ],
    ['none', null, ''],
  ])('fails when PostgreSQL has the object on %s', (_, found, names) => {
    expect(() => map([{ ...built, columns: found }])).toThrow(
      `The statistics object orders_place is on ${names} in PostgreSQL, not on priority, ships_on, city`,
    );
  });

  it.each([
    [{ '2 -> 3': 1 }, '{"2 -> 3":1}'],
    [{ '2 => 9': 1 }, '{"2 => 9":1}'],
    [{ '1, 2 => 3': 1 }, '{"1, 2 => 3":1}'],
    [{ '2 => 3': '1' }, '{"2 => 3":"1"}'],
  ])('rejects the dependency %j', (dependencies, printed) => {
    expect(() => map([{ ...built, dependencies }])).toThrow(
      `The statistics object orders_place has a dependency that authoring cannot read: ${printed}`,
    );
  });

  it.each([
    [['Oslo', 'one', '2026-03-02'], '"one"', 'integer'],
    [['Oslo', '1', '02.03.2026'], '"02.03.2026"', 'date'],
  ])('rejects a combination %j', (found, value, type) => {
    const mostCommon = [{ values: found, frequency: 0.5, baseFrequency: 0.5 }];
    expect(() => map([{ ...built, mostCommon }])).toThrow(
      `The statistics object orders_place has the value ${value}, which is not of type ${type}`,
    );
  });

  it('reads a bigint as a number, but not one that a number cannot hold', () => {
    const ids: StatisticsSpec = { name: 'ids', columns: ['order_id', 'city'], kinds: ['mcv'] };
    const row = (id: string) => ({
      name: 'ids',
      columns: [
        { number: 1, name: 'order_id' },
        { number: 2, name: 'city' },
      ],
      dependencies: null,
      mostCommon: [{ values: [id, 'Oslo'], frequency: 0.5, baseFrequency: 0.5 }],
    });
    expect(map([row('1000')], ids)?.[0]?.mostCommon?.[0]?.values).toEqual([1000, 'Oslo']);
    expect(() => map([row('9007199254740993')], ids)).toThrow(
      'The statistics object ids has the value "9007199254740993", which is not of type bigint',
    );
  });

  it.each([
    ['columns', [{ number: '2', name: 'city' }]],
    ['columns', [{ number: 2 }]],
    ['columns', ['city']],
    ['dependencies', '{"2 => 3": 1}'],
    ['mostCommon', ['Oslo']],
    ['values', null],
    ['values', ['Oslo', '1']],
    ['values', ['Oslo', 1, '2026-03-02']],
    ['frequency', '0.5'],
    ['baseFrequency', null],
  ])('rejects a malformed %s, %j', (key, value) => {
    const [item] = built.mostCommon;
    const row =
      key in built
        ? { ...built, [key]: value }
        : { ...built, mostCommon: [{ ...item, [key]: value }] };
    expect(() => map([row])).toThrow(`The statistics object orders_place has a malformed "${key}"`);
  });
});
