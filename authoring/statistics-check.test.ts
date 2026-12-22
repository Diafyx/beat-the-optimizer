// The example with statistics objects (fixtures/statistics-spec.yaml) worked
// out twice: by PostgreSQL's ANALYZE in the authoring run, whose lists are in
// fixtures/statistics-level.json, and here, on the same generated rows, by
// ADR 0010's definitions. The two must agree.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Level, StatisticsObject } from '../src/engine/level.ts';
import { validateLevel } from '../src/engine/validate.ts';
import { generate, type TableData } from './generate.ts';
import { parseSpec, type Value } from './spec.ts';

const read = (name: string): string =>
  readFileSync(new URL(`fixtures/${name}`, import.meta.url), 'utf8');
const spec = parseSpec(read('statistics-spec.yaml'));
const authored = JSON.parse(read('statistics-level.json')) as Level;

type Row = readonly Value[];

/** The rows of `data` with only `columns`, in that order. */
const only = (data: TableData, columns: readonly string[]): Row[] => {
  const places = columns.map((column) => data.columns.indexOf(column));
  return data.rows.map((row) => places.map((place) => row[place] ?? ''));
};

/** How many rows have each combination of values. */
function counts(rows: readonly Row[]): Map<string, number> {
  const found = new Map<string, number>();
  for (const row of rows) {
    const key = JSON.stringify(row);
    found.set(key, (found.get(key) ?? 0) + 1);
  }
  return found;
}

/**
 * The share of the rows whose `from` values go with a single `to` value. With
 * six decimals, as PostgreSQL prints it.
 */
function degree(data: TableData, from: readonly string[], to: string): number {
  const groups = counts(only(data, from));
  const alone = [
    ...counts(
      [...counts(only(data, [...from, to])).keys()].map((key) =>
        (JSON.parse(key) as Row).slice(0, -1),
      ),
    ),
  ].filter(([, values]) => values === 1);
  const rows = alone.reduce((sum, [group]) => sum + (groups.get(group) ?? 0), 0);
  return Number((rows / data.rows.length).toFixed(6));
}

/** Every dependency between `columns` that holds for some row: one column first, then two. */
function dependencies(data: TableData, columns: readonly string[]) {
  const pairs = columns.flatMap((a, i) => columns.slice(i + 1).map((b) => [a, b]));
  return [...columns.map((column) => [column]), ...pairs].flatMap((from) =>
    columns
      .filter((to) => !from.includes(to))
      .map((to) => ({ from, to, degree: degree(data, from, to) }))
      .filter((dependency) => dependency.degree > 0),
  );
}

/** The most common combinations, at most `target` of them if there is one. */
function mostCommon(data: TableData, { columns, target }: StatisticsObject) {
  const rows = data.rows.length;
  const shares = columns.map((column) => counts(only(data, [column])));
  return [...counts(only(data, columns))]
    .sort(([, x], [, y]) => y - x)
    .slice(0, target ?? undefined)
    .map(([key, count]) => {
      const values = JSON.parse(key) as Row;
      return {
        values,
        frequency: count / rows,
        baseFrequency: values.reduce<number>(
          (product, value, i) => (product * (shares[i]?.get(JSON.stringify([value])) ?? 0)) / rows,
          1,
        ),
      };
    });
}

describe('the example with statistics objects', () => {
  const [data] = generate(spec);
  const objects = authored.tables[0]?.statistics ?? [];

  it('has the objects of the spec', () => {
    expect(
      objects.map(({ name, columns, kinds, target }) => ({ name, columns, kinds, target })),
    ).toEqual(
      spec.tables[0]?.statistics?.map(({ target = null, ...object }) => ({ ...object, target })),
    );
    expect(authored.tables[1]).not.toHaveProperty('statistics');
  });

  it.each(objects)('$name has what PostgreSQL built from the whole table', (object) => {
    if (data === undefined) throw new Error('The example has no table');
    // PostgreSQL lists the dependencies by the table's column order.
    const inTable = data.columns.filter((column) => object.columns.includes(column));
    expect(object.dependencies).toEqual(
      object.kinds.includes('dependencies') ? dependencies(data, inTable) : null,
    );
    const expected = object.kinds.includes('mcv') ? mostCommon(data, object) : null;
    expect(object.mostCommon?.map(({ values }) => values)).toEqual(
      expected?.map(({ values }) => values),
    );
    expected?.forEach(({ frequency, baseFrequency }, i) => {
      expect(object.mostCommon?.[i]?.frequency).toBeCloseTo(frequency, 12);
      expect(object.mostCommon?.[i]?.baseFrequency).toBeCloseTo(baseFrequency, 12);
    });
  });

  it('is a valid format 6 level', () => {
    expect(validateLevel(authored)).toEqual([]);
    expect(authored.format).toBe(6);
  });
});
