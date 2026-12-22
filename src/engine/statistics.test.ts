// Extended statistics (ADR 0010): they change PostgreSQL's estimates, never a
// cost, and validation checks that each statistics object fits its table.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { planCost } from './cost.ts';
import type { Level, Plan, StatisticsObject } from './level.ts';
import { bestPlan, enumeratePlans } from './plans.ts';
import { validateLevel, type LevelError } from './validate.ts';

type Mutable<T> = { -readonly [K in keyof T]: Mutable<T[K]> };

const fixture = (name: string): Level =>
  JSON.parse(
    readFileSync(new URL(`../../tests/fixtures/${name}.json`, import.meta.url), 'utf8'),
  ) as Level;
const example = fixture('statistics-level');

function edited(level: Level, edit: (level: Mutable<Level>) => void): Level {
  const copy = structuredClone(level) as Mutable<Level>;
  edit(copy);
  return copy;
}

/** The example's only statistics object, to edit. */
const place = (level: Mutable<Level>): Mutable<StatisticsObject> => {
  const statistics = level.tables[0]?.statistics?.[0];
  if (statistics === undefined) throw new Error('The example has no statistics object');
  return statistics;
};

/** The example with every statistics object removed. */
const withoutStatistics = edited(example, (level) => {
  for (const table of level.tables) Reflect.deleteProperty(table, 'statistics');
});

describe('the example in ADR 0010', () => {
  const lines: Plan['steps'][number] = {
    join: 'indexNestedLoop',
    table: 'order_lines',
    index: 'order_lines_order_id_idx',
  };
  it.each<[string, Plan, number]>([
    [
      'the index on city, then a lookup of the lines',
      { first: { table: 'orders', access: 'index', index: 'orders_city_idx' }, steps: [lines] },
      80_648,
    ],
    [
      'a seq scan of the orders, then a lookup of the lines',
      { first: { table: 'orders', access: 'seq' }, steps: [lines] },
      100_648,
    ],
    [
      'seq scans of both, and a hash join',
      {
        first: { table: 'orders', access: 'seq' },
        steps: [{ join: 'hash', scan: { table: 'order_lines', access: 'seq' } }],
      },
      2_100_132,
    ],
  ])('costs %s: %i', (_, plan, total) => {
    expect(planCost(example, plan).total).toBe(total);
  });

  it('is a valid level', () => {
    expect(validateLevel(example)).toEqual([]);
  });
});

describe('statistics objects change no cost', () => {
  it('scores every plan of the example the same with and without them', () => {
    const plans = enumeratePlans(example);
    expect(plans).toEqual(enumeratePlans(withoutStatistics));
    expect(plans.length).toBeGreaterThan(1);
    for (const plan of plans) {
      expect(planCost(example, plan)).toEqual(planCost(withoutStatistics, plan));
    }
    expect(bestPlan(example)).toEqual(bestPlan(withoutStatistics));
  });

  it('leaves the example valid without them', () => {
    expect(validateLevel({ ...withoutStatistics, format: 4 })).toEqual([]);
  });
});

describe('validateLevel with statistics objects', () => {
  const error = (message: string): LevelError => ({ rule: 12, message });
  const WHERE = 'The statistics object orders_place';

  it.each<[string, (level: Mutable<Level>) => void, LevelError[]]>([
    [
      'a column the table does not have',
      (level) => {
        place(level).columns = ['city', 'zip'];
        place(level).dependencies = [];
      },
      [error(`${WHERE} names orders.zip, which is not a column`)],
    ],
    [
      'a column twice',
      (level) => {
        place(level).columns = ['city', 'city'];
        place(level).dependencies = [];
        place(level).mostCommon = [];
      },
      [error(`${WHERE} has the column city more than once`)],
    ],
    [
      'a name used twice',
      (level) => {
        const table = level.tables[1];
        if (table === undefined) throw new Error('The example has two tables');
        table.statistics = [
          {
            name: 'orders_place',
            columns: ['order_id', 'item'],
            kinds: ['mcv'],
            target: null,
            dependencies: null,
            mostCommon: [],
          },
        ];
      },
      [error(`${WHERE} is defined more than once`)],
    ],
    [
      'the kind dependencies without its list',
      (level) => (place(level).dependencies = null),
      [error(`${WHERE} has the kind dependencies, but no list for it`)],
    ],
    [
      'the kind mcv without its list',
      (level) => (place(level).mostCommon = null),
      [error(`${WHERE} has the kind mcv, but no list for it`)],
    ],
    [
      'dependencies without that kind',
      (level) => (place(level).kinds = ['mcv']),
      [error(`${WHERE} has a list for the kind dependencies, which it does not have`)],
    ],
    [
      'a list of combinations without the kind mcv',
      (level) => (place(level).kinds = ['dependencies']),
      [error(`${WHERE} has a list for the kind mcv, which it does not have`)],
    ],
    [
      'a dependency on a column outside the object',
      (level) =>
        (place(level).dependencies = [{ from: ['city', 'order_id'], to: 'country', degree: 1 }]),
      [
        error(
          `${WHERE} has the dependency city, order_id → country on order_id, not one of its columns`,
        ),
      ],
    ],
    [
      'a dependency of a column on itself',
      (level) => (place(level).dependencies = [{ from: ['city'], to: 'city', degree: 1 }]),
      [error(`${WHERE} has the dependency city → city, which repeats a column`)],
    ],
    [
      'a combination with too few values',
      (level) => {
        place(level).target = null;
        place(level).mostCommon?.push({ values: ['Bergen'], frequency: 0.1, baseFrequency: 0.03 });
      },
      [error(`${WHERE} has the combination ["Bergen"], not one value for each of its 2 columns`)],
    ],
    [
      'shares that add up to more than 1',
      (level) => {
        place(level).target = null;
        place(level).mostCommon?.push(
          { values: ['Bergen', 'NO'], frequency: 0.1, baseFrequency: 0.03 },
          { values: ['Gothenburg', 'SE'], frequency: 0.11, baseFrequency: 0.035 },
        );
      },
      [error(`${WHERE} has combinations whose shares add up to 1.01, above 1`)],
    ],
    [
      'more combinations than its target',
      (level) => (place(level).target = 3),
      [error(`${WHERE} has 4 combinations, more than its target 3 allows`)],
    ],
    [
      'more combinations than the default target',
      (level) => {
        place(level).target = null;
        place(level).mostCommon = Array.from({ length: 10_001 }, (_, i) => ({
          values: [`city ${String(i)}`, 'SE'],
          frequency: 0,
          baseFrequency: 0,
        }));
      },
      [error(`${WHERE} has 10001 combinations, more than its target 10000 allows`)],
    ],
  ])('reports %s', (_, edit, expected) => {
    expect(validateLevel(edited(example, edit))).toEqual(expected);
  });

  it.each<[string, (level: Mutable<Level>) => void]>([
    ['as many combinations as its target', (level) => (place(level).target = 4)],
    [
      'the default target, with up to 10,000 combinations',
      (level) => {
        place(level).target = null;
        place(level).mostCommon = Array.from({ length: 10_000 }, (_, i) => ({
          values: [`city ${String(i)}`, 'SE'],
          frequency: 0,
          baseFrequency: 0,
        }));
      },
    ],
    [
      'shares that add up to 1, give or take rounding',
      (level) => {
        place(level).target = null;
        place(level).mostCommon?.push(
          { values: ['Bergen', 'NO'], frequency: 0.1, baseFrequency: 0.03 },
          { values: ['Gothenburg', 'SE'], frequency: 0.1, baseFrequency: 0.035 },
        );
      },
    ],
    [
      'only the kind dependencies',
      (level) => {
        place(level).kinds = ['dependencies'];
        place(level).mostCommon = null;
      },
    ],
    [
      'only the kind mcv, on three columns, with nulls',
      (level) => {
        Object.assign(place(level), {
          columns: ['city', 'country', 'order_id'],
          kinds: ['mcv'],
          dependencies: null,
          mostCommon: [{ values: ['Oslo', null, 1], frequency: 0.5, baseFrequency: 0.25 }],
        });
      },
    ],
    [
      'a dependency on two columns',
      (level) => {
        Object.assign(place(level), {
          columns: ['order_id', 'city', 'country'],
          dependencies: [{ from: ['order_id', 'city'], to: 'country', degree: 1 }],
          mostCommon: [],
        });
      },
    ],
    [
      'objects on two tables',
      (level) => {
        const table = level.tables[1];
        if (table === undefined) throw new Error('The example has two tables');
        table.statistics = [
          {
            name: 'order_lines_item',
            columns: ['order_id', 'item'],
            kinds: ['dependencies'],
            target: 100,
            dependencies: [],
            mostCommon: null,
          },
        ];
      },
    ],
  ])('accepts %s', (_, edit) => {
    expect(validateLevel(edited(example, edit))).toEqual([]);
  });
});
