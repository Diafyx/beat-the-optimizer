/**
 * Writes a level file (docs/level-format.md) from a spec and what PostgreSQL
 * reported for it. The costs come from the engine, and the level must pass
 * validation.
 */
import type { Cardinalities, Level, Subquery } from '../src/engine/level.ts';
import { planCost } from '../src/engine/cost.ts';
import { bestPlan } from '../src/engine/plans.ts';
import { validateLevel } from '../src/engine/validate.ts';
import { mapExplain } from './explain.ts';
import { at } from './generate.ts';
import { groupByField, levelIndexes, levelSql, subqueryField, tableFilter } from './query.ts';
import { checkSettings } from './settings.ts';
import { hasStatistics, hasTwoColumnIndex, type Spec } from './spec.ts';
import { mapStats, statisticsField, type StatsColumn } from './stats.ts';

/** What authoring read from PostgreSQL, parsed where it is JSON. */
export interface Measured {
  /** `SHOW server_version_num`, such as `180001`. */
  readonly version: string;
  /** The result of `showSettingsSql()`. */
  readonly settings: unknown;
  /** The result of `statsSql(statsColumns(spec))`, or anything if there are none. */
  readonly stats: unknown;
  /** The result of `EXTENDED_STATS_SQL`, or anything if the spec has no statistics objects. */
  readonly extendedStats: unknown;
  /** The result of `EXPLAIN (FORMAT JSON)` on `levelSql(spec)`. */
  readonly explain: unknown;
  readonly cardinalities: Cardinalities;
}

/** `major.minor` from `server_version_num`, which is major × 10000 + minor. */
export function postgresVersion(number: string): string {
  if (!/^[1-9][0-9]{5}$/.test(number)) {
    throw new Error(`server_version_num ${number} is not a PostgreSQL 10 or later version`);
  }
  const value = Number(number);
  return `${String(Math.floor(value / 10_000))}.${String(value % 10_000)}`;
}

/** The columns whose statistics the level shows, as `statsSql` takes them. */
export function statsColumns({ tables, level }: Spec): StatsColumn[] {
  return level.stats.flatMap(({ table, column }) =>
    tables
      .filter(({ name }) => name === table)
      .flatMap(({ rows, columns }) =>
        columns
          .filter(({ name }) => name === column)
          .map(({ type }) => ({ table, column, type, rows })),
      ),
  );
}

/** The lowest level format that has every part of the level (docs/level-format.md). */
function formatOf(spec: Spec): Level['format'] {
  if (hasStatistics(spec)) return 6;
  if (spec.level.groupBy !== undefined) return 5;
  return spec.level.subqueries !== undefined
    ? 4
    : hasTwoColumnIndex(spec)
      ? 3
      : spec.level.limit !== undefined
        ? 2
        : 1;
}

/** The level file for `spec`. Throws if PostgreSQL's settings or the level are wrong. */
export function writeLevel(spec: Spec, measured: Measured): Level {
  const { level } = spec;
  const wanted = statsColumns(spec);
  const stats = mapStats(measured.stats, wanted);
  const indexes = spec.tables.map((table) => levelIndexes(spec, table));
  const { plan, explain, bitmaps } = mapExplain(
    measured.explain,
    level.limit !== undefined,
    new Set(
      indexes
        .flat()
        .filter(({ covers }) => covers === true)
        .map(({ name }) => name),
    ),
    new Map<string, Subquery>((level.subqueries ?? []).map(({ table, kind }) => [table, kind])),
    level.groupBy?.keys,
  );
  const withoutCosts: Level = {
    format: formatOf(spec),
    id: level.id,
    title: level.title,
    story: level.story,
    sql: levelSql(spec),
    tables: spec.tables.map(({ name, rows, order, columns, statistics }, t) => ({
      name,
      rows,
      ...subqueryField(spec, name),
      filter: tableFilter(spec, name),
      storedOrder: order === 'shuffled' ? null : order,
      columns: columns.map((column) => {
        const i = wanted.findIndex((ref) => ref.table === name && ref.column === column.name);
        return { name: column.name, type: column.type, stats: stats[i] ?? null };
      }),
      indexes: at(indexes, t),
      ...statisticsField(measured.extendedStats, columns, statistics),
    })),
    joins: level.joins,
    orderBy: level.orderBy,
    ...groupByField(spec),
    ...(level.limit === undefined ? {} : { limit: level.limit }),
    locks: level.locks,
    cardinalities: measured.cardinalities,
    optimizer: {
      postgres: postgresVersion(measured.version),
      settings: checkSettings(measured.settings),
      plan,
      explain,
    },
    costs: { best: 0, optimizer: 0, bestPlan: plan },
    explanation: level.explanation,
  };
  const best = bestPlan(withoutCosts);
  const chosen = planCost(withoutCosts, plan);
  // A Bitmap Heap Scan returns its rows in storage order, not in its index's
  // order, so the cost model cannot say where it stops (ADR 0006, rule 9).
  for (const operator of chosen.operators) {
    if (
      operator.kind === 'indexScan' &&
      operator.stopped === true &&
      bitmaps.includes(operator.table)
    ) {
      throw new Error(
        `PostgreSQL reads ${operator.table} with a Bitmap Heap Scan that the LIMIT stops, but it returns rows in storage order, not in the order of ${operator.index}`,
      );
    }
  }
  const written: Level = {
    ...withoutCosts,
    costs: {
      best: best.cost.total,
      optimizer: chosen.total,
      bestPlan: best.plan,
    },
  };
  const errors = validateLevel(written);
  if (errors.length > 0) {
    throw new Error(
      `The level ${level.id} is invalid:\n${errors.map(({ rule, message }) => `  rule ${String(rule)}: ${message}`).join('\n')}`,
    );
  }
  return written;
}
