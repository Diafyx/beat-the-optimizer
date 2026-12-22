// The level format's JSON Schema (schema/level.schema.json, docs/level-format.md)
// and the hand-written example level in tests/fixtures.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';

const exampleText = readFileSync('tests/fixtures/example-level.json', 'utf8');
const example: unknown = JSON.parse(exampleText);
const schema = JSON.parse(readFileSync('schema/level.schema.json', 'utf8')) as {
  $schema: string;
};

// Strict mode rejects unknown keywords and ambiguous schemas.
const validate = new Ajv2020({ strict: true, allErrors: true }).compile(schema);

type Path = readonly (string | number)[];

/** A copy of the example with the value at `path` replaced, or deleted if undefined. */
function variant(path: Path, value: unknown): unknown {
  const level = structuredClone(example);
  const keys = [...path];
  const last = keys.pop();
  let node = level as Record<string | number, unknown>;
  for (const key of keys) node = node[key] as Record<string | number, unknown>;
  if (last === undefined) throw new Error('empty path');
  if (value === undefined) {
    Reflect.deleteProperty(node, last);
  } else {
    node[last] = value;
  }
  return level;
}

const tables = (example as { tables: unknown[] }).tables;
const authors = ['tables', 0];
const plan = ['costs', 'bestPlan'];
const step = (example as { costs: { bestPlan: { steps: unknown[] } } }).costs.bestPlan.steps[0];

describe('schema/level.schema.json', () => {
  it('is a draft 2020-12 schema', () => {
    expect(schema.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
  });

  it('accepts the hand-written example level', () => {
    expect(validate(example), JSON.stringify(validate.errors, null, 2)).toBe(true);
  });

  it('accepts the hand-written example with four tables', () => {
    const star: unknown = JSON.parse(readFileSync('tests/fixtures/star-level.json', 'utf8'));
    expect(validate(star), JSON.stringify(validate.errors, null, 2)).toBe(true);
  });

  it('uses only plain JSON: the example survives a round trip unchanged', () => {
    expect(JSON.parse(JSON.stringify(example))).toEqual(JSON.parse(exampleText));
  });

  it.each<[string, Path, unknown]>([
    ['another format version', ['format'], 2],
    ['a missing field', ['orderBy'], undefined],
    ['an unknown field', ['difficulty'], 'hard'],
    ['an id that is not a slug', ['id'], 'Example Level'],
    ['an empty story', ['story'], []],
    ['five tables', ['tables'], [...tables, ...tables, ...tables.slice(0, 1)]],
    ['a negative row count', [...authors, 'rows'], -1],
    ['a fractional row count', [...authors, 'rows'], 1.5],
    ['a cost above 2^53 - 1', ['costs', 'best'], 2 ** 53],
    ['a frequency above 1', [...authors, 'columns', 2, 'stats', 'mostCommon', 0, 'frequency'], 1.5],
    ['a null in a histogram', [...authors, 'columns', 0, 'stats', 'histogram', 1], null],
    ['an index scan without its index', [...plan, 'first'], { table: 'authors', access: 'index' }],
    [
      'an index nested loop with a scan',
      [...plan, 'steps', 0, 'scan'],
      { table: 'books', access: 'seq' },
    ],
    ['an unknown join method', [...plan, 'steps', 0, 'join'], 'sortMerge'],
    ['a plan of four steps', [...plan, 'steps'], Array.from({ length: 4 }, () => step)],
    ['an unknown lock', ['locks'], [{ kind: 'sort' }]],
    ['a join cardinality for one table', ['cardinalities', 'joins', 0, 'tables'], ['authors']],
    ['a PostgreSQL version that is not major.minor', ['optimizer', 'postgres'], '18'],
    ['a setting that is not a string', ['optimizer', 'settings', 'jit'], false],
  ])('rejects %s', (_, path, value) => {
    expect(validate(variant(path, value))).toBe(false);
  });

  describe('format 2, for a query with a LIMIT', () => {
    const limited: unknown = JSON.parse(readFileSync('tests/fixtures/limit-level.json', 'utf8'));
    const changed = (edit: (level: Record<string, unknown>) => void): unknown => {
      const level = structuredClone(limited) as Record<string, unknown>;
      edit(level);
      return level;
    };
    const cardinalities = (level: Record<string, unknown>) =>
      level['cardinalities'] as Record<string, unknown>;

    it('accepts the hand-written example with LIMIT', () => {
      expect(validate(limited), JSON.stringify(validate.errors, null, 2)).toBe(true);
    });

    it.each<[string, (level: Record<string, unknown>) => void]>([
      ['format 2 without a limit', (level) => Reflect.deleteProperty(level, 'limit')],
      ['format 2 without stops', (level) => Reflect.deleteProperty(cardinalities(level), 'stops')],
      ['a limit in format 1', (level) => (level['format'] = 1)],
      [
        'stops in format 1',
        (level) => {
          level['format'] = 1;
          Reflect.deleteProperty(level, 'limit');
        },
      ],
      ['a limit of 0', (level) => (level['limit'] = 0)],
      [
        'a stop with an unknown start',
        (level) => {
          const [stop] = cardinalities(level)['stops'] as Record<string, unknown>[];
          if (stop !== undefined) stop['start'] = { kind: 'hash' };
        },
      ],
    ])('rejects %s', (_, edit) => {
      expect(validate(changed(edit))).toBe(false);
    });
  });

  describe('format 3, for indexes on two columns', () => {
    const twoColumns: unknown = JSON.parse(
      readFileSync('tests/fixtures/two-column-index-level.json', 'utf8'),
    );
    type Json = Record<string, unknown>;
    const changed = (edit: (level: Json, indexes: Json[]) => void): unknown => {
      const level = structuredClone(twoColumns) as Json & { tables: { indexes: Json[] }[] };
      edit(level, level.tables[0]?.indexes ?? []);
      return level;
    };
    const second = { column: 'created_at', filters: ['=', null] };

    it('accepts the hand-written example with two-column indexes', () => {
      expect(validate(twoColumns), JSON.stringify(validate.errors, null, 2)).toBe(true);
    });

    it.each<[string, (level: Json, indexes: Json[]) => void]>([
      ['two-column indexes in format 1', (level) => (level['format'] = 1)],
      ['a limit in format 3', (level) => (level['limit'] = 10)],
      ['format 3 with one-column indexes only', (_, indexes) => indexes.splice(1)],
      [
        'an index that does not say whether it covers the query',
        (_, indexes) => Reflect.deleteProperty(indexes[0] ?? {}, 'covers'),
      ],
      [
        'an unknown kind of filter',
        (_, indexes) =>
          Object.assign(indexes[1] ?? {}, { second: { ...second, filters: ['<', null] } }),
      ],
      [
        'a filter for one column of two',
        (_, indexes) => Object.assign(indexes[1] ?? {}, { second: { ...second, filters: ['='] } }),
      ],
    ])('rejects %s', (_, edit) => {
      expect(validate(changed(edit))).toBe(false);
    });

    it('rejects covers in format 1', () => {
      const level = structuredClone(example) as { tables: { indexes: Json[] }[] };
      Object.assign(level.tables[0]?.indexes[0] ?? {}, { covers: true });
      expect(validate(level)).toBe(false);
    });
  });

  describe('format 4, for EXISTS and NOT EXISTS', () => {
    type Json = Record<string, unknown>;
    type Parts = Json & {
      tables: Json[];
      cardinalities: Json & { scans: Json[] };
    };
    const exists = JSON.parse(readFileSync('tests/fixtures/exists-level.json', 'utf8')) as Parts;
    const changed = (edit: (level: Parts) => void): unknown => {
      const level = structuredClone(exists);
      edit(level);
      return level;
    };

    it('accepts the hand-written example with EXISTS', () => {
      expect(validate(exists), JSON.stringify(validate.errors, null, 2)).toBe(true);
    });

    it.each<[string, (level: Parts) => void]>([
      ['a subquery in format 3', (level) => (level['format'] = 3)],
      ['a limit in format 4', (level) => (level['limit'] = 10)],
      [
        'format 4 without a subquery',
        (level) => Reflect.deleteProperty(level.tables[1] ?? {}, 'subquery'),
      ],
      [
        'an unknown kind of subquery',
        (level) => Object.assign(level.tables[1] ?? {}, { subquery: 'in' }),
      ],
      [
        'format 4 without searches',
        (level) => Reflect.deleteProperty(level.cardinalities, 'searches'),
      ],
      [
        'an index that does not say whether it covers the query',
        (level) =>
          Object.assign(level.tables[0] ?? {}, {
            indexes: [{ name: 'customers_pkey', column: 'customer_id' }],
          }),
      ],
      [
        'a negative count of unique rows',
        (level) => Object.assign(level.cardinalities.scans[1] ?? {}, { unique: -1 }),
      ],
    ])('rejects %s', (_, edit) => {
      expect(validate(changed(edit))).toBe(false);
    });

    it('rejects a subquery or searches in format 1', () => {
      expect(validate(variant(['tables', 0, 'subquery'], 'exists'))).toBe(false);
      expect(validate(variant(['cardinalities', 'searches'], []))).toBe(false);
    });
  });

  describe('format 6, for extended statistics', () => {
    type Json = Record<string, unknown>;
    type Parts = Json & {
      tables: (Json & { statistics?: Json[] })[];
      cardinalities: Json;
    };
    const statistics = JSON.parse(
      readFileSync('tests/fixtures/statistics-level.json', 'utf8'),
    ) as Parts;
    const exists = JSON.parse(readFileSync('tests/fixtures/exists-level.json', 'utf8')) as Parts;
    const changed = (edit: (level: Parts, object: Json) => void, from = statistics): unknown => {
      const level = structuredClone(from);
      edit(level, statistics.tables[0]?.statistics?.[0] ?? {});
      return level;
    };
    /** The example's statistics object, changed, on its first table. */
    const withObject =
      (change: Json) =>
      (level: Parts, object: Json): void => {
        Object.assign(level.tables[0] ?? {}, { statistics: [{ ...object, ...change }] });
      };
    const subquery = (level: Parts, object: Json): void => {
      level['format'] = 6;
      Object.assign(level.tables[0] ?? {}, {
        statistics: [{ ...object, columns: ['customer_id', 'name'] }],
      });
    };

    it('accepts the hand-written example with extended statistics', () => {
      expect(validate(statistics), JSON.stringify(validate.errors, null, 2)).toBe(true);
    });

    it('accepts a subquery in format 6, with its searches', () => {
      expect(validate(changed(subquery, exists)), JSON.stringify(validate.errors, null, 2)).toBe(
        true,
      );
    });

    it.each<[string, (level: Parts, object: Json) => void, Parts?]>([
      ['statistics in format 1', withObject({ columns: ['author_id', 'name'] }), example as Parts],
      ['statistics in format 4', (level) => (level['format'] = 4)],
      [
        'statistics in format 4, with a subquery',
        withObject({ columns: ['customer_id', 'name'] }),
        exists,
      ],
      [
        'format 6 without statistics',
        (level) => Reflect.deleteProperty(level.tables[0] ?? {}, 'statistics'),
      ],
      [
        'an empty list of statistics objects',
        (level) => Object.assign(level.tables[0] ?? {}, { statistics: [] }),
      ],
      ['a limit in format 6', (level) => (level['limit'] = 10)],
      [
        'a subquery in format 6 without searches',
        (level, object) => {
          subquery(level, object);
          Reflect.deleteProperty(level.cardinalities, 'searches');
        },
        exists,
      ],
      [
        'searches in format 6 without a subquery',
        (level) => (level.cardinalities['searches'] = []),
      ],
      [
        'an index that does not say whether it covers the query',
        (level) =>
          Reflect.deleteProperty((level.tables[1]?.['indexes'] as Json[])[0] ?? {}, 'covers'),
      ],
      ['a statistics object on one column', withObject({ columns: ['city'] })],
      ['a statistics object on four columns', withObject({ columns: ['a', 'b', 'c', 'd'] })],
      ['no kind', withObject({ kinds: [] })],
      ['the kind ndistinct', withObject({ kinds: ['ndistinct'] })],
      ['a kind twice', withObject({ kinds: ['mcv', 'mcv'] })],
      ['a target of 0', withObject({ target: 0 })],
      ['a target above 10,000', withObject({ target: 10_001 })],
      ['a fractional target', withObject({ target: 1.5 })],
      ['a missing target', withObject({ target: undefined })],
      [
        'a degree above 1',
        withObject({ dependencies: [{ from: ['city'], to: 'country', degree: 1.5 }] }),
      ],
      [
        'a dependency from three columns',
        withObject({ dependencies: [{ from: ['a', 'b', 'c'], to: 'd', degree: 1 }] }),
      ],
      [
        'a share above 1',
        withObject({ mostCommon: [{ values: ['Oslo', 'NO'], frequency: 1.5, baseFrequency: 0 }] }),
      ],
      [
        'a negative base share',
        withObject({ mostCommon: [{ values: ['Oslo', 'NO'], frequency: 0, baseFrequency: -0.1 }] }),
      ],
      [
        'a combination with an array as a value',
        withObject({ mostCommon: [{ values: ['Oslo', ['NO']], frequency: 0, baseFrequency: 0 }] }),
      ],
      ['an unknown field', withObject({ ndistinct: [] })],
    ])('rejects %s', (_, edit, from) => {
      expect(validate(changed(edit, from))).toBe(false);
    });
  });

  describe('format 5, for GROUP BY', () => {
    type Json = Record<string, unknown>;
    type Parts = Json & {
      tables: (Json & { indexes: Json[] })[];
      groupBy: Json & { keys: Json[]; aggregates: Json[] };
      cardinalities: Json;
      optimizer: Json & { plan: Json };
      costs: Json & { bestPlan: Json };
      locks: Json[];
    };
    const grouped = JSON.parse(readFileSync('tests/fixtures/group-by-level.json', 'utf8')) as Parts;
    const changed = (edit: (level: Parts) => void): unknown => {
      const level = structuredClone(grouped);
      edit(level);
      return level;
    };

    it('accepts the hand-written example with GROUP BY', () => {
      expect(validate(grouped), JSON.stringify(validate.errors, null, 2)).toBe(true);
    });

    it('rejects a GROUP BY together with extended statistics, in either format', () => {
      const { statistics } = (
        JSON.parse(readFileSync('tests/fixtures/statistics-level.json', 'utf8')) as Parts
      ).tables[0] as Json;
      const both = (format: number): unknown =>
        changed((level) => {
          level['format'] = format;
          Object.assign(level.tables[0] ?? {}, { statistics });
        });
      expect(validate(both(5))).toBe(false);
      expect(validate(both(6))).toBe(false);
    });

    it('accepts an aggregate lock, a key that divides its column and two keys', () => {
      const level = changed((level) => {
        level.locks.push({ kind: 'aggregate', method: 'sorted' });
        level.groupBy.keys = [
          { table: 'orders', column: 'customer_id', divideBy: 10 },
          { table: 'orders', column: 'order_id' },
        ];
        level.groupBy.aggregates.push({ fn: 'sum', column: { table: 'orders', column: 'amount' } });
      });
      expect(validate(level), JSON.stringify(validate.errors, null, 2)).toBe(true);
    });

    it.each<[string, (level: Parts) => void]>([
      ['a GROUP BY in format 4', (level) => (level['format'] = 4)],
      ['format 5 without a GROUP BY', (level) => Reflect.deleteProperty(level, 'groupBy')],
      ['format 5 without groups', (level) => Reflect.deleteProperty(level.cardinalities, 'groups')],
      [
        'an ORDER BY column',
        (level) => (level['orderBy'] = { table: 'orders', column: 'order_id' }),
      ],
      ['a limit', (level) => (level['limit'] = 10)],
      ['a subquery', (level) => Object.assign(level.tables[0] ?? {}, { subquery: 'exists' })],
      [
        "PostgreSQL's plan without an aggregate",
        (level) => Reflect.deleteProperty(level.optimizer.plan, 'aggregate'),
      ],
      [
        'a best plan without an aggregate',
        (level) => Reflect.deleteProperty(level.costs.bestPlan, 'aggregate'),
      ],
      ['an unknown aggregate method', (level) => (level.costs.bestPlan['aggregate'] = 'mixed')],
      ['no keys', (level) => (level.groupBy.keys = [])],
      [
        'three keys',
        (level) =>
          (level.groupBy.keys = ['order_id', 'customer_id', 'amount'].map((column) => ({
            table: 'orders',
            column,
          }))),
      ],
      ['no aggregates', (level) => (level.groupBy.aggregates = [])],
      ['a sum without a column', (level) => (level.groupBy.aggregates = [{ fn: 'sum' }])],
      ['an unknown aggregate', (level) => (level.groupBy.aggregates = [{ fn: 'median' }])],
      [
        'a key divided by 1',
        (level) => Object.assign(level.groupBy.keys[0] ?? {}, { divideBy: 1 }),
      ],
      [
        'a key divided by a fraction',
        (level) => Object.assign(level.groupBy.keys[0] ?? {}, { divideBy: 2.5 }),
      ],
      ['no ordered', (level) => Reflect.deleteProperty(level.groupBy, 'ordered')],
      [
        'an index that does not say whether it covers the query',
        (level) => Reflect.deleteProperty(level.tables[0]?.indexes[0] ?? {}, 'covers'),
      ],
    ])('rejects %s', (_, edit) => {
      expect(validate(changed(edit))).toBe(false);
    });

    it('rejects a GROUP BY, groups, an aggregate or an aggregate lock in format 1', () => {
      expect(validate(variant(['groupBy'], grouped.groupBy))).toBe(false);
      expect(validate(variant(['cardinalities', 'groups'], 1))).toBe(false);
      expect(validate(variant([...plan, 'aggregate'], 'hash'))).toBe(false);
      expect(validate(variant(['optimizer', 'plan', 'aggregate'], 'hash'))).toBe(false);
      expect(validate(variant(['locks'], [{ kind: 'aggregate', method: 'hash' }]))).toBe(false);
    });
  });

  it('accepts each kind of lock', () => {
    const locks = [
      { kind: 'joinOrder', tables: ['authors', 'books'] },
      { kind: 'joinMethod', method: 'hash' },
      { kind: 'access', scan: { table: 'books', access: 'index', index: 'books_pkey' } },
    ];
    expect(validate(variant(['locks'], locks))).toBe(true);
  });
});
