import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { levelFrom, type Dataset } from '../../tests/engine/dataset.ts';
import type { Level, Stop } from './level.ts';
import { neededStops, stopKey } from './stops.ts';
import { validateLevel } from './validate.ts';

const fixture = (name: string): Level =>
  JSON.parse(
    readFileSync(new URL(`../../tests/fixtures/${name}.json`, import.meta.url), 'utf8'),
  ) as Level;
const refunds = fixture('limit-level');
/** Four tables: sales joins customers, products and stores. */
const star = fixture('star-level');

/** t0 stored by id, t1 stored by ref, joined on t0.id = t1.ref: every stream can merge. */
const ordered: Dataset = {
  tables: [
    {
      name: 't0',
      columns: ['id', 'ref'],
      rows: [
        [0, 1],
        [1, 0],
        [2, 1],
        [3, 0],
      ],
      storedOrder: 'id',
      indexes: [{ name: 't0_id_idx', column: 'id' }],
      filters: [],
    },
    {
      name: 't1',
      columns: ['id', 'ref'],
      rows: [
        [5, 0],
        [4, 0],
        [6, 1],
        [7, 2],
        [8, 3],
      ],
      storedOrder: 'ref',
      indexes: [{ name: 't1_ref_idx', column: 'ref' }],
      filters: [{ column: 'id', atMost: 7 }],
    },
  ],
  joins: [{ left: { table: 't0', column: 'id' }, right: { table: 't1', column: 'ref' } }],
  orderBy: { table: 't0', column: 'id' },
  limit: 2,
};

/** The same with t0 in no order and no index, so its seq scan cannot feed a merge join. */
const shuffled: Dataset = {
  ...ordered,
  tables: ordered.tables.map((table) =>
    table.name === 't0' ? { ...table, storedOrder: null, indexes: [] } : table,
  ),
  orderBy: null,
};

const rich = levelFrom(ordered);
const plain = levelFrom(shuffled);

type Mutable<T> = { -readonly [K in keyof T]: Mutable<T[K]> };

/** A copy of `level` whose stops `edit` changes. */
function withStops(level: Level, edit: (stops: Mutable<Stop>[]) => void): Level {
  const copy = structuredClone(level) as Mutable<Level>;
  edit(copy.cardinalities.stops ?? []);
  return copy;
}

/** The stop of `level` with this key. */
function stopOf(stops: Mutable<Stop>[], key: string): Mutable<Stop> {
  const stop = stops.find(({ order, start }) => stopKey(order, start) === key);
  if (stop === undefined) {
    throw new Error(`No stop ${key}`);
  }
  return stop;
}

const seqT0 = 't0, t1 from a seq scan of t0';
const seqT1 = 't1, t0 from a seq scan of t1';
const indexT0 = 't0, t1 from an index scan of t0 through t0_id_idx';

/** The first step of a stop, failing the test if it has none. */
function firstStep(stop: Mutable<Stop>) {
  const [step] = stop.steps;
  if (step === undefined) {
    throw new Error('The stop has no step');
  }
  return step;
}

/** The merge join counts of a stop's first step. */
function mergeOf(stop: Mutable<Stop>) {
  const { merge } = firstStep(stop);
  if (merge === null) {
    throw new Error('The step has no merge join counts');
  }
  return merge;
}

describe('validateLevel: levels with LIMIT', () => {
  it('accepts the worked example and measured levels', () => {
    expect(validateLevel(refunds)).toEqual([]);
    expect(validateLevel(rich)).toEqual([]);
    expect(validateLevel(plain)).toEqual([]);
  });

  it.each<[string, Level, number, string]>([
    [
      'a missing stop',
      withStops(rich, (stops) => {
        stops.splice(0, 1);
      }),
      4,
      `cardinalities.stops is missing ${seqT0}`,
    ],
    [
      'a stop no plan stops in',
      withStops(rich, (stops) => {
        stops.push({ ...stopOf(stops, seqT0), start: { kind: 'sort', before: 't1' } });
      }),
      4,
      'cardinalities.stops has an unexpected entry t0, t1 from a sort before t1',
    ],
    [
      'a stop listed twice',
      withStops(rich, (stops) => {
        stops.push(stopOf(stops, seqT0));
      }),
      4,
      `cardinalities.stops lists ${seqT0} more than once`,
    ],
    [
      'a stop without its steps',
      withStops(rich, (stops) => {
        stopOf(stops, seqT0).steps = [];
      }),
      4,
      `The stop ${seqT0} needs counts for the start and for the steps [t1], but has 2 row counts and the steps []`,
    ],
    [
      'a stop with too few row counts',
      withStops(rich, (stops) => {
        stopOf(stops, seqT0).rows = [2];
      }),
      4,
      `The stop ${seqT0} needs counts for the start and for the steps [t1], but has 1 row counts and the steps [t1]`,
    ],
    [
      'a step for another table',
      withStops(rich, (stops) => {
        firstStep(stopOf(stops, seqT0)).table = 't0';
      }),
      4,
      `The stop ${seqT0} needs counts for the start and for the steps [t1], but has 2 row counts and the steps [t0]`,
    ],
    [
      'a step too many',
      withStops(rich, (stops) => {
        const stop = stopOf(stops, seqT0);
        stop.steps.push(firstStep(stop));
        stop.rows.push(2);
      }),
      4,
      `The stop ${seqT0} needs counts for the start and for the steps [t1], but has 3 row counts and the steps [t1, t1]`,
    ],
    [
      'a fetched count for an index off the join column',
      withStops(rich, (stops) => {
        firstStep(stopOf(stops, seqT0)).fetched.push({ index: 't0_id_idx', fetched: 1 });
      }),
      4,
      `The stop ${seqT0}, step t1, fetched has an unexpected entry t0_id_idx`,
    ],
    [
      'a merge join count for an index off the join column',
      withStops(rich, (stops) => {
        mergeOf(stopOf(stops, seqT0)).indexes.push({ index: 't0_id_idx', matched: 1 });
      }),
      4,
      `The stop ${seqT0}, step t1, merge indexes has an unexpected entry t0_id_idx`,
    ],
    [
      'a missing fetched count',
      withStops(rich, (stops) => {
        firstStep(stopOf(stops, seqT0)).fetched = [];
      }),
      4,
      `The stop ${seqT0}, step t1, fetched is missing t1_ref_idx`,
    ],
    [
      'missing merge join counts',
      withStops(rich, (stops) => {
        firstStep(stopOf(stops, seqT0)).merge = null;
      }),
      4,
      `The stop ${seqT0}, step t1 has no merge join counts, which a plan reads`,
    ],
    [
      'merge join counts no plan reads',
      withStops(plain, (stops) => {
        firstStep(stopOf(stops, seqT0)).merge = { rows: 1, scanned: null, indexes: [] };
      }),
      4,
      `The stop ${seqT0}, step t1 has merge join counts, which no plan reads`,
    ],
    [
      'a missing merge join count for an index',
      withStops(rich, (stops) => {
        mergeOf(stopOf(stops, seqT0)).indexes = [];
      }),
      4,
      `The stop ${seqT0}, step t1, merge indexes is missing t1_ref_idx`,
    ],
    [
      'no merge join count of the rows of a table stored in order',
      withStops(rich, (stops) => {
        mergeOf(stopOf(stops, seqT0)).scanned = null;
      }),
      4,
      `The stop ${seqT0}, step t1 has no merge join count of the table's rows, though it is stored in join column order`,
    ],
    [
      'a merge join count of the rows of a table in no order',
      withStops(plain, (stops) => {
        mergeOf(stopOf(stops, seqT1)).scanned = 1;
      }),
      4,
      `The stop ${seqT1}, step t0 counts the table's rows for a merge join, though it is not stored in join column order`,
    ],
    [
      'a seq scan that reads more than the table',
      withStops(rich, (stops) => {
        const { start } = stopOf(stops, seqT0);
        if (start.kind === 'scan') start.scanned = 5;
      }),
      9,
      `The stop ${seqT0}: scanned is 5, more than 4 without the limit`,
    ],
    [
      'an index scan that reads nothing',
      withStops(rich, (stops) => {
        const { start } = stopOf(stops, indexT0);
        if (start.kind === 'scan') start.scanned = 0;
      }),
      9,
      `The stop ${indexT0}: scanned is 0, but the stop's row is one of them`,
    ],
    [
      'more rows than without the limit',
      withStops(rich, (stops) => {
        stopOf(stops, seqT0).rows = [9, 2];
      }),
      9,
      `The stop ${seqT0}: the rows of the start is 9, more than 4 without the limit`,
    ],
    [
      'a join that returns nothing',
      withStops(rich, (stops) => {
        stopOf(stops, seqT0).rows = [1, 0];
      }),
      9,
      `The stop ${seqT0}: the rows of step 1 is 0, but the stop's row is one of them`,
    ],
    [
      'a last row count that is not the limit',
      withStops(rich, (stops) => {
        stopOf(stops, seqT0).rows = [1, 1];
      }),
      9,
      `The stop ${seqT0}: the last row count is 1, not the limit 2`,
    ],
    [
      'more rows fetched than without the limit',
      withStops(rich, (stops) => {
        firstStep(stopOf(stops, seqT0)).fetched = [{ index: 't1_ref_idx', fetched: 99 }];
      }),
      9,
      `The stop ${seqT0}: fetched through t1_ref_idx is 99, more than 5 without the limit`,
    ],
    [
      'a place past the filtered rows',
      withStops(rich, (stops) => {
        firstStep(stopOf(stops, seqT0)).place = 5;
      }),
      9,
      `The stop ${seqT0}: the place among t1 is 5, more than 4 without the limit`,
    ],
    [
      'more merge join rows than without the limit',
      withStops(rich, (stops) => {
        mergeOf(stopOf(stops, seqT0)).rows = 5;
      }),
      9,
      `The stop ${seqT0}: the merge join rows of t1 is 5, more than 4 without the limit`,
    ],
    [
      'a merge join scan past the table',
      withStops(rich, (stops) => {
        mergeOf(stopOf(stops, seqT0)).scanned = 6;
      }),
      9,
      `The stop ${seqT0}: the merge join scan of t1 is 6, more than 5 without the limit`,
    ],
    [
      'more merge join matches than without the limit',
      withStops(rich, (stops) => {
        mergeOf(stopOf(stops, seqT0)).indexes = [{ index: 't1_ref_idx', matched: 6 }];
      }),
      9,
      `The stop ${seqT0}: the merge join matches of t1_ref_idx is 6, more than 5 without the limit`,
    ],
  ])('reports %s', (_, level, rule, message) => {
    expect(validateLevel(level)).toContainEqual({ rule, message });
  });
});

describe('neededStops', () => {
  it('needs none without a limit, or when the query returns fewer rows than it', () => {
    expect(neededStops(levelFrom({ ...ordered, limit: 99 }))).toEqual([]);
    const { cardinalities } = levelFrom({ ...ordered, limit: 99 });
    expect(cardinalities.stops).toEqual([]);
    expect(neededStops({ ...rich, format: 1, limit: undefined } as unknown as Level)).toEqual([]);
  });

  it('names the counts each stop needs, and their values without the limit', () => {
    const [first] = neededStops(rich);
    expect(first).toEqual({
      order: ['t0', 't1'],
      start: { kind: 'scan', scan: { table: 't0', access: 'seq' } },
      startColumn: null,
      most: { scanned: 4, rows: 4 },
      steps: [
        {
          table: 't1',
          outer: ['t0'],
          column: 'ref',
          outerColumn: { table: 't0', column: 'id' },
          indexes: ['t1_ref_idx'],
          merge: true,
          storedInOrder: true,
          most: { rows: 4, fetched: [5], filtered: 4, tableRows: 5, matched: [5] },
        },
      ],
    });
  });

  it('finds each count of four tables by its exact set of tables', () => {
    // Every count is different, and listed in reverse, so a set that holds
    // the one looked for, or shares a table with it, comes before it:
    // {customers, products, sales} before {customers, sales}, and
    // {products, sales} before {customers, sales}.
    const { joins, lookups } = star.cardinalities;
    const level: Level = {
      ...star,
      format: 2,
      limit: 10,
      cardinalities: {
        ...star.cardinalities,
        joins: joins.map((entry, i) => ({ ...entry, rows: 100 + i })).reverse(),
        lookups: lookups.map((entry, i) => ({ ...entry, fetched: 100 + i })).reverse(),
      },
    };
    const same = (a: readonly string[], b: readonly string[]): boolean =>
      [...a].sort().join() === [...b].sort().join();
    const rows = (tables: readonly string[]): number | undefined =>
      level.cardinalities.joins.find((entry) => same(entry.tables, tables))?.rows;
    const fetched = (outer: readonly string[], index: string): number | undefined =>
      level.cardinalities.lookups.find((entry) => entry.index === index && same(entry.outer, outer))
        ?.fetched;

    const steps = neededStops(level).flatMap((stop) => stop.steps);
    expect(steps.some(({ outer }) => outer.length === 3)).toBe(true);
    for (const { table, outer, indexes, most } of steps) {
      expect(most.rows).toBe(rows([...outer, table]));
      expect(most.fetched).toEqual(indexes.map((index) => fetched(outer, index)));
    }
  });

  it('throws when the level lacks a count without the limit', () => {
    const level = { ...rich, cardinalities: { ...rich.cardinalities, joins: [] } };
    expect(() => neededStops(level)).toThrow(
      new Error('The level has no join cardinality for t0, t1'),
    );
  });
});
