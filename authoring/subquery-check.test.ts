// The examples with an EXISTS and a NOT EXISTS (fixtures/exists-spec.yaml and
// fixtures/not-exists-spec.yaml) measured twice: by PostgreSQL in the authoring
// run, whose counts are in their level files, and here, on the same generated
// rows, by ADR 0008's definitions. The two must agree.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Level } from '../src/engine/level.ts';
import { validateLevel } from '../src/engine/validate.ts';
import { datasetOf, levelFrom, type Dataset } from '../tests/engine/dataset.ts';
import { parseSpec } from './spec.ts';

const read = (name: string): string =>
  readFileSync(new URL(`fixtures/${name}`, import.meta.url), 'utf8');

/**
 * The rows of orders on one 8 kB page of the table: 24 bytes of page header,
 * then for each row a 4-byte line pointer, a 24-byte header and five 4-byte
 * integers, padded to a multiple of 8.
 */
const ROWS_PER_PAGE = Math.floor((8192 - 24) / (4 + 48));

/**
 * After VACUUM, both specs update order 100. PostgreSQL writes the row again at
 * the end of the last page, which has room. So the row is now last in storage
 * order, and the rows on the page it left and on the last page are the ones an
 * index-only scan has to visit.
 */
function afterUpdate(data: Dataset): Dataset {
  return {
    ...data,
    tables: data.tables.map((table) => {
      if (table.name !== 'orders') return table;
      const pageOf = (row: number) => Math.floor(row / ROWS_PER_PAGE);
      const moved = table.rows.findIndex(([orderId]) => orderId === 100);
      const last = table.rows.length - 1;
      const order = [...table.rows.keys()].filter((row) => row !== moved);
      return {
        ...table,
        rows: [...order, moved].map((row) => table.rows[row] ?? []),
        changed: [
          ...order.flatMap((row, place) =>
            [pageOf(moved), pageOf(last)].includes(pageOf(row)) ? [place] : [],
          ),
          last,
        ],
      };
    }),
  };
}

/**
 * With an EXISTS, orders has 300 rows on two pages, and the update changes
 * both, so a lookup visits every row it fetches. With a NOT EXISTS, orders has
 * 2,000 rows on 13 pages, and only the rows on the two changed pages are
 * visited.
 */
describe.each([
  { name: 'exists', partly: false },
  { name: 'not-exists', partly: true },
])('the example with $name', ({ name, partly }) => {
  const measured = levelFrom(afterUpdate(datasetOf(parseSpec(read(`${name}-spec.yaml`)))));
  const authored = JSON.parse(read(`${name}-level.json`)) as Level;

  it('has the counts PostgreSQL measured, each search up to its first match', () => {
    expect(authored.cardinalities).toEqual(measured.cardinalities);
  });

  it('has lookups that visit the rows on changed pages', () => {
    const visiting = authored.cardinalities.lookups.filter(({ visits = 0 }) => visits > 0);
    expect(visiting).not.toEqual([]);
    expect(visiting.some(({ fetched, visits = 0 }) => visits < fetched)).toBe(partly);
  });

  it('is a valid format 4 level', () => {
    expect(validateLevel(authored)).toEqual([]);
    expect(authored.format).toBe(4);
  });
});
