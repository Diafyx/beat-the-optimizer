// The example with indexes on two columns (fixtures/two-column-index-spec.yaml)
// measured twice: by PostgreSQL in the authoring run, whose counts are in
// fixtures/two-column-index-level.json, and here, on the same generated rows,
// by ADR 0007's definitions. The two must agree.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Level } from '../src/engine/level.ts';
import { validateLevel } from '../src/engine/validate.ts';
import { datasetOf, levelFrom, type Dataset } from '../tests/engine/dataset.ts';
import { parseSpec } from './spec.ts';

const spec = parseSpec(
  readFileSync(new URL('fixtures/two-column-index-spec.yaml', import.meta.url), 'utf8'),
);
const authored = JSON.parse(
  readFileSync(new URL('fixtures/two-column-index-level.json', import.meta.url), 'utf8'),
) as Level;

/**
 * The rows of orders on one 8 kB page of the table: 24 bytes of page header,
 * then for each row a 4-byte line pointer, a 24-byte header and five 4-byte
 * integers, padded to a multiple of 8.
 */
const ROWS_PER_PAGE = Math.floor((8192 - 24) / (4 + 48));

/**
 * After VACUUM, the spec updates order 1000. PostgreSQL writes the row again,
 * on the last page, which has room. So the rows on the page it left and on the
 * page it went to are the ones an index-only scan has to visit.
 */
function afterUpdate(data: Dataset): Dataset {
  return {
    ...data,
    tables: data.tables.map((table) => {
      if (table.name !== 'orders') return table;
      const pageOf = (row: number) => Math.floor(row / ROWS_PER_PAGE);
      const pages = [
        pageOf(table.rows.findIndex(([orderId]) => orderId === 1000)),
        pageOf(table.rows.length - 1),
      ];
      const changed = table.rows.flatMap((_, row) => (pages.includes(pageOf(row)) ? [row] : []));
      return { ...table, changed };
    }),
  };
}

describe('the example with indexes on two columns', () => {
  const measured = levelFrom(afterUpdate(datasetOf(spec)));

  it('has the counts PostgreSQL measured, visits to changed pages included', () => {
    expect(authored.cardinalities).toEqual(measured.cardinalities);
  });

  it('has a skip scan, and index-only scans that visit some rows and not others', () => {
    const counts = authored.cardinalities.scans.flatMap(({ indexes }) => indexes);
    expect(counts.some(({ skip }) => skip !== undefined)).toBe(true);
    expect(counts.some(({ matched, visits = 0 }) => visits > 0 && visits < matched)).toBe(true);
    expect(counts.some(({ matched, visits }) => visits === 0 && matched > 0)).toBe(true);
  });

  it('is a valid format 3 level', () => {
    expect(validateLevel(authored)).toEqual([]);
    expect(authored.format).toBe(3);
  });
});
