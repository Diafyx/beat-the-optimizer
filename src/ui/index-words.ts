/**
 * How the game names the ways to read an index (ADR 0007): the index's
 * columns, and the database's name for each scan. Both follow from the query
 * and the index alone, so the plan builder can show them before a run.
 */
import { indexColumns, type Index, type Level } from '../engine/index.ts';
import { el } from './dom.ts';

/** The level's index called `name`; index names are unique in a level (docs/level-format.md). */
export function findIndex(level: Level, name: string): Index {
  const found = level.tables.flatMap(({ indexes }) => indexes).find((index) => index.name === name);
  if (found === undefined) throw new Error(`The level has no index ${name}`);
  return found;
}

/** The index's columns in order, such as `status, then created_at`. */
export const columnsInOrder = (index: Index): (Node | string)[] =>
  indexColumns(index).flatMap((column, i) => [
    ...(i === 0 ? [] : [', then ']),
    el('code', {}, column),
  ]);

/** The database's name for a scan that skips, that is index-only, both or neither. */
export function scanName(skips: boolean, indexOnly: boolean): string {
  if (skips) return indexOnly ? 'Index-only skip scan' : 'Skip scan';
  return indexOnly ? 'Index-only scan' : 'Index scan';
}
