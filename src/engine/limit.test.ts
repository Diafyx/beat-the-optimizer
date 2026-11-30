import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { levelFrom, simulate, type Dataset, type DataTable } from '../../tests/engine/dataset.ts';
import { planCost } from './cost.ts';
import type { JoinPredicate } from './level.ts';
import { enumeratePlans } from './plans.ts';
import { validateLevel } from './validate.ts';

const COLUMNS = ['id', 'ref'] as const;

/**
 * A table of up to 7 rows with values 0 to 3, so values repeat and joins fan
 * out, and up to `indexes` indexes.
 */
const tableArbitrary = (name: string, indexes = 2): fc.Arbitrary<DataTable> =>
  fc
    .record({
      rows: fc.array(fc.tuple(fc.nat({ max: 3 }), fc.nat({ max: 3 })), { maxLength: 7 }),
      storedOrder: fc.constantFrom(null, ...COLUMNS),
      indexed: fc.subarray([...COLUMNS], { maxLength: indexes }),
      filter: fc.option(
        fc.record({ column: fc.constantFrom(...COLUMNS), atMost: fc.nat({ max: 3 }) }),
      ),
    })
    .map(({ rows, storedOrder, indexed, filter }) => {
      const at = storedOrder === null ? -1 : COLUMNS.indexOf(storedOrder);
      // A table stored in order of a column really is: sort its rows, stably.
      const stored = at === -1 ? rows : [...rows].sort((a, b) => (a[at] ?? 0) - (b[at] ?? 0));
      return {
        name,
        columns: COLUMNS,
        rows: stored,
        storedOrder,
        indexes: indexed.map((column) => ({ name: `${name}_${column}_idx`, column })),
        filters: filter === null ? [] : [filter],
      };
    });

/**
 * A dataset of `min` to `max` tables joined in a tree, with a limit or
 * without. With four tables, each has at most one index, as in
 * property.test.ts, so that validation, which costs every plan, stays fast.
 */
const datasetArbitrary = (withLimit: boolean, min = 1, max = 3): fc.Arbitrary<Dataset> =>
  fc.integer({ min, max }).chain((size) => {
    const names = ['t0', 't1', 't2', 't3'].slice(0, size);
    // Table i joins an earlier table, on one column pair, or without a LIMIT
    // sometimes on both: the other column of each side too (docs/level-format.md, rule 3).
    const other = (column: (typeof COLUMNS)[number]) => (column === 'id' ? 'ref' : 'id');
    const join = (i: number) =>
      fc
        .record({
          to: fc.nat({ max: i - 1 }),
          left: fc.constantFrom(...COLUMNS),
          right: fc.constantFrom(...COLUMNS),
          both: withLimit ? fc.constant(false) : fc.boolean(),
        })
        .map(({ to, left, right, both }): JoinPredicate[] => {
          const pair = (l: string, r: string): JoinPredicate => ({
            left: { table: `t${String(to)}`, column: l },
            right: { table: `t${String(i)}`, column: r },
          });
          return both ? [pair(left, right), pair(other(left), other(right))] : [pair(left, right)];
        });
    return fc
      .record({
        tables: fc.tuple(...names.map((name) => tableArbitrary(name, size === 4 ? 1 : 2))),
        joins: fc.tuple(...names.slice(1).map((_, i) => join(i + 1))).map((all) => all.flat()),
        orderBy: fc.option(
          fc.record({ table: fc.constantFrom(...names), column: fc.constantFrom(...COLUMNS) }),
        ),
        limit: withLimit ? fc.integer({ min: 1, max: 6 }) : fc.constant(undefined),
      })
      .map(({ limit, ...rest }) => (limit === undefined ? rest : { ...rest, limit }));
  });

const runs = { numRuns: 300 };

describe('LIMIT: the engine against a simulation over real rows (ADR 0006)', () => {
  it('scores every plan as a row-at-a-time run that stops at the limit', () => {
    fc.assert(
      fc.property(datasetArbitrary(true), (data) => {
        const level = levelFrom(data);
        for (const plan of enumeratePlans(level)) {
          const costs = planCost(level, plan).operators.map(({ cost }) => cost);
          expect(costs).toEqual(simulate(data, plan).costs);
        }
      }),
      runs,
    );
  }, 60_000);

  it('scores every plan as a full run without a limit', () => {
    fc.assert(
      fc.property(datasetArbitrary(false), (data) => {
        const level = levelFrom(data);
        for (const plan of enumeratePlans(level)) {
          const costs = planCost(level, plan).operators.map(({ cost }) => cost);
          expect(costs).toEqual(simulate(data, plan).costs);
        }
      }),
      runs,
    );
  }, 60_000);

  it('measures level files that pass validation', () => {
    fc.assert(
      fc.property(fc.boolean().chain(datasetArbitrary), (data) => {
        expect(validateLevel(levelFrom(data))).toEqual([]);
      }),
      runs,
    );
  }, 60_000);

  it('never costs more with a limit, nor with a larger one', () => {
    fc.assert(
      fc.property(datasetArbitrary(true), (data) => {
        const unlimited = { ...data };
        Reflect.deleteProperty(unlimited, 'limit');
        const without = levelFrom(unlimited);
        const smaller = levelFrom(data);
        const larger = levelFrom({ ...data, limit: (data.limit ?? 0) + 1 });
        for (const plan of enumeratePlans(without)) {
          const [a, b, c] = [smaller, larger, without].map((level) => planCost(level, plan).total);
          expect(a).toBeLessThanOrEqual(b ?? 0);
          expect(b).toBeLessThanOrEqual(c ?? 0);
        }
      }),
      runs,
    );
  }, 60_000);
});

// A dataset of four tables can have thousands of plans, and each simulation
// runs the plan row by row. So each run checks 100 of its plans, picked at
// random, which keeps these tests fast enough for mutation testing.
const fourTables = { numRuns: 50 };
const picks = fc.array(fc.nat(), { minLength: 100, maxLength: 100 });

describe('LIMIT with four tables: the engine against a simulation over real rows', () => {
  it.each([
    ['that stops at the limit', true],
    ['without a limit', false],
  ])(
    'scores plans as a row-at-a-time run %s',
    (_, limit) => {
      fc.assert(
        fc.property(datasetArbitrary(limit, 4, 4), picks, (data, chosen) => {
          const level = levelFrom(data);
          const plans = enumeratePlans(level);
          for (const pick of chosen) {
            const plan = plans[pick % plans.length];
            if (plan === undefined) throw new Error('A tree of four tables has plans');
            const costs = planCost(level, plan).operators.map(({ cost }) => cost);
            expect(costs).toEqual(simulate(data, plan).costs);
          }
        }),
        fourTables,
      );
    },
    60_000,
  );

  it('measures level files that pass validation', () => {
    fc.assert(
      fc.property(
        fc.boolean().chain((limit) => datasetArbitrary(limit, 4, 4)),
        (data) => {
          expect(validateLevel(levelFrom(data))).toEqual([]);
        },
      ),
      { numRuns: 20 },
    );
  }, 60_000);
});
