/**
 * The puzzle of the day: the same for everyone on the same calendar date.
 * Days are counted between calendar dates, never by subtracting times, so a
 * day with a daylight-saving change is still one day.
 */
import { ADDED_LEVELS, FIRST_ROUND, LEVEL_IDS, RERUN_ORDER, type AddedLevel } from './levels.ts';

/** The date of puzzle #1. */
export const LAUNCH_DATE = '2026-11-23';

/** Which level each day plays. */
export interface Schedule {
  /** The levels of puzzles #1, #2, and so on: every one is new. */
  readonly firstRound: readonly string[];
  /** Levels added later, each new on its own puzzle after the first round. */
  readonly added: readonly AddedLevel[];
  /** The levels that the other days after the first round rerun, in order, then again. */
  readonly reruns: readonly string[];
}

export const SCHEDULE: Schedule = {
  firstRound: LEVEL_IDS.slice(0, FIRST_ROUND),
  added: ADDED_LEVELS,
  reruns: RERUN_ORDER,
};

const DAY_MS = 86_400_000;

/** A calendar date as a day count, from its year, month and day alone. */
const dayOf = (year: number, month: number, day: number): number =>
  Date.UTC(year, month - 1, day) / DAY_MS;

/** The local calendar date of `now`, as YYYY-MM-DD. */
export function localDate(now: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${String(now.getFullYear())}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** Days from `from` to `to`, both YYYY-MM-DD. */
export function daysBetween(from: string, to: string): number {
  const [fy = 0, fm = 0, fd = 0] = from.split('-').map(Number);
  const [ty = 0, tm = 0, td = 0] = to.split('-').map(Number);
  return dayOf(ty, tm, td) - dayOf(fy, fm, fd);
}

export interface Daily {
  /** Days since the launch, plus one; puzzle #1 until the launch. */
  readonly number: number;
  /** The player's local date, YYYY-MM-DD. */
  readonly date: string;
  readonly level: string;
  /** The puzzle that first played today's level; null while it is new. */
  readonly rerunOf: number | null;
}

/**
 * The level of puzzle `number`, and the puzzle that first played it if this
 * is a rerun. A level added at puzzle N changes no puzzle before N: the
 * reruns skip the days of added levels and carry on after them.
 */
export function puzzleLevel(
  number: number,
  { firstRound, added, reruns }: Schedule = SCHEDULE,
): Pick<Daily, 'level' | 'rerunOf'> {
  if (number <= firstRound.length) {
    return { level: String(firstRound[number - 1]), rerunOf: null };
  }
  const fresh = added.find(({ puzzle }) => puzzle === number);
  if (fresh !== undefined) return { level: fresh.level, rerunOf: null };
  const before = added.filter(({ puzzle }) => puzzle < number).length;
  const level = String(reruns[(number - firstRound.length - 1 - before) % reruns.length]);
  const first = firstRound.indexOf(level);
  return {
    level,
    rerunOf:
      first >= 0 ? first + 1 : (added.find((entry) => entry.level === level)?.puzzle ?? null),
  };
}

/** Today's puzzle, for the player's local date at `now`. */
export function dailyPuzzle(
  now: Date,
  launch: string = LAUNCH_DATE,
  schedule: Schedule = SCHEDULE,
): Daily {
  const date = localDate(now);
  const number = Math.max(daysBetween(launch, date), 0) + 1;
  return { number, date, ...puzzleLevel(number, schedule) };
}
