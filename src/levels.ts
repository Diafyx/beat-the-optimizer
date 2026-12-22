/**
 * The game's levels. Each level file becomes its own chunk, loaded only when
 * it is played. The files are checked in CI (`npm run levels`), so the app
 * trusts their shape.
 */
import type { Level } from './engine/index.ts';

/** Every level, in the order the game introduces them. */
export const LEVEL_IDS = [
  'needle',
  'read-the-stats',
  'haystack',
  'pick-your-index',
  'one-customer',
  'every-shipped-order',
  'in-order',
  'signed-copies',
  'belt-and-braces',
  'last-nights-migration',
  // Added for puzzles #11 to #15 (#122). New levels go at the end, so the
  // earlier puzzles keep their levels.
  'a-short-list',
  'filed-by-date',
  'sorting-is-cheap',
  'read-it-whole',
  'start-in-the-middle',
  // Added for puzzles #16 to #20 (#124).
  'big-table-first',
  'sort-the-few',
  'oldest-first',
  'flagged-overnight',
  'keep-the-order',
  // Added for puzzles #21 to #23 (#128).
  'the-big-customer',
  'refunds-first',
  'said-twice',
  // Added for puzzles #24 to #27 (#132).
  'goes-together',
  'never-together',
  'books-in-kronur',
  'every-order-every-ticket',
  // Added for puzzles #28 to #30 (#133).
  'in-any-case',
  'in-cents',
  'two-guesses',
  // Added for puzzles #31 to #36 (#141): queries with a LIMIT.
  'still-pending',
  'ten-of-many',
  'nothing-to-find',
  'touched-last-night',
  'new-market',
  'hash-first',
  // Added for puzzles #37 to #41 (#146): joins of four tables, and on two columns.
  'from-the-far-end',
  'smallest-first',
  'the-error-grows',
  'a-small-country',
  'country-and-city',
  // Added for puzzle #42 (#178).
  'in-the-archive',
  // Added for puzzles #43 to #46 (#151): indexes on two columns.
  'already-sorted',
  'wrong-way-round',
  'too-many-to-skip',
  'not-only-the-index',
  'one-is-enough',
  'start-inside',
  'sixty-resellers',
  'closed-accounts',
] as const;

/** Puzzles #1 to #50 played the first 50 levels of `LEVEL_IDS`, in order. */
export const FIRST_ROUND = 50;

/** A level added after the first round, and the puzzle that first plays it. */
export interface AddedLevel {
  readonly level: string;
  readonly puzzle: number;
}

/**
 * The levels after the first 50 of `LEVEL_IDS`, in the same order. Each
 * puzzle is a day after the pull request that adds the level is deployed, so
 * no puzzle a player may already have seen changes.
 */
export const ADDED_LEVELS: readonly AddedLevel[] = [];

/**
 * The levels the other days rerun after the first round, in order, then again
 * from the start. It holds the first-round levels where PostgreSQL's plan
 * costs at least twice the best plan, strongest first, and changes the lesson
 * from one day to the next. Levels under 2× stay playable in practice.
 * Changing this list changes reruns already on the calendar, including
 * today's, so it needs its own issue.
 */
export const RERUN_ORDER = [
  'hash-first',
  'in-cents',
  'keep-the-order',
  'the-error-grows',
  'never-together',
  'wrong-way-round',
  'new-market',
  'start-inside',
  'two-guesses',
  'start-in-the-middle',
  'a-small-country',
  'goes-together',
  'nothing-to-find',
  'too-many-to-skip',
  'closed-accounts',
  'in-any-case',
  'country-and-city',
  'books-in-kronur',
  'still-pending',
  'big-table-first',
  'in-the-archive',
  'already-sorted',
  'sixty-resellers',
  'smallest-first',
  'every-order-every-ticket',
  'ten-of-many',
  'last-nights-migration',
  'from-the-far-end',
  'not-only-the-index',
  'one-is-enough',
  'touched-last-night',
  'flagged-overnight',
  'refunds-first',
  'belt-and-braces',
] as const;

export type LevelLoader = () => Promise<Level>;

const files = import.meta.glob<Level>('../levels/*.json', { import: 'default' });

/** A loader for each level file, by its id (the file name without `.json`). */
export const LEVEL_FILES: ReadonlyMap<string, LevelLoader> = new Map(
  Object.entries(files).map(([path, load]) => [path.replace(/^.*\/|\.json$/g, ''), load]),
);

/** The level with this id, or undefined if there is none. */
export async function loadLevel(
  id: string,
  loaders: ReadonlyMap<string, LevelLoader> = LEVEL_FILES,
): Promise<Level | undefined> {
  const load = (LEVEL_IDS as readonly string[]).includes(id) ? loaders.get(id) : undefined;
  return load === undefined ? undefined : load();
}
