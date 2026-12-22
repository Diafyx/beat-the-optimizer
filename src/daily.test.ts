import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  LAUNCH_DATE,
  SCHEDULE,
  dailyPuzzle,
  daysBetween,
  localDate,
  puzzleLevel,
  type Schedule,
} from './daily.ts';
import { FIRST_ROUND, LEVEL_IDS, RERUN_ORDER } from './levels.ts';

// New York changes the clocks on 8 March and 1 November 2026, so those days
// have 23 and 25 hours. Node applies a change of TZ at once.
const zone = process.env['TZ'];
beforeAll(() => {
  process.env['TZ'] = 'America/New_York';
});
afterAll(() => {
  if (zone === undefined) Reflect.deleteProperty(process.env, 'TZ');
  else process.env['TZ'] = zone;
});

/** Local time in New York. */
const at = (y: number, m: number, d: number, h = 12, min = 0): Date =>
  new Date(y, m - 1, d, h, min);

describe('localDate', () => {
  it('is the calendar date where the player is', () => {
    expect(localDate(at(2026, 12, 31, 23, 59))).toBe('2026-12-31');
    expect(localDate(at(2027, 1, 1, 0, 0))).toBe('2027-01-01');
    // 04:59 UTC on 1 January is still New Year's Eve in New York.
    expect(localDate(new Date(Date.UTC(2027, 0, 1, 4, 59)))).toBe('2026-12-31');
  });
});

describe('daysBetween', () => {
  it('counts calendar days across months, years and leap days', () => {
    expect(daysBetween('2026-01-31', '2026-02-01')).toBe(1);
    expect(daysBetween('2026-12-31', '2027-01-01')).toBe(1);
    expect(daysBetween('2028-02-28', '2028-03-01')).toBe(2);
    expect(daysBetween('2027-02-28', '2027-03-01')).toBe(1);
    expect(daysBetween('2026-12-01', '2027-12-01')).toBe(365);
    expect(daysBetween('2026-12-02', '2026-12-01')).toBe(-1);
  });
});

describe('dailyPuzzle', () => {
  it('starts at puzzle #1 on the launch date, and stays there before it', () => {
    const [y = 0, m = 0, d = 0] = LAUNCH_DATE.split('-').map(Number);
    expect(dailyPuzzle(at(y, m, d, 0, 0))).toEqual({
      number: 1,
      date: LAUNCH_DATE,
      level: 'needle',
      rerunOf: null,
    });
    expect(dailyPuzzle(at(y, m, d - 30)).number).toBe(1);
  });

  it('says which puzzle a day repeats, once the first round is over (#135)', () => {
    const schedule: Schedule = {
      firstRound: LEVEL_IDS.slice(0, 23),
      added: [],
      reruns: ['said-twice', 'needle'],
    };
    const on = (month: number, d: number) => dailyPuzzle(at(2026, month, d), LAUNCH_DATE, schedule);
    expect(on(11, 23)).toMatchObject({ number: 1, rerunOf: null });
    expect(on(12, 15)).toMatchObject({ number: 23, level: 'said-twice', rerunOf: null });
    expect(on(12, 16)).toMatchObject({ number: 24, level: 'said-twice', rerunOf: 23 });
    expect(on(12, 17)).toMatchObject({ number: 25, level: 'needle', rerunOf: 1 });
    expect(on(12, 18)).toMatchObject({ number: 26, level: 'said-twice', rerunOf: 23 });
  });

  it('has no rerun while every level is new, then reruns the strongest first', () => {
    expect(dailyPuzzle(at(2027, 1, 11))).toMatchObject({
      number: FIRST_ROUND,
      level: 'closed-accounts',
      rerunOf: null,
    });
    expect(dailyPuzzle(at(2027, 1, 12))).toEqual({
      number: 51,
      date: '2027-01-12',
      level: 'hash-first',
      rerunOf: 36,
    });
    expect(dailyPuzzle(at(2027, 1, 13))).toMatchObject({ level: 'in-cents', rerunOf: 29 });
  });

  it('goes through the first round in order, then the reruns, then the reruns again', () => {
    const count = FIRST_ROUND + 2 * RERUN_ORDER.length + 1;
    const days = Array.from({ length: count }, (_, i) => dailyPuzzle(at(2026, 11, 23 + i)));
    expect(days.map(({ number }) => number)).toEqual(days.map((_, i) => i + 1));
    expect(days.map(({ level }) => level)).toEqual([
      ...LEVEL_IDS.slice(0, FIRST_ROUND),
      ...RERUN_ORDER,
      ...RERUN_ORDER,
      RERUN_ORDER[0],
    ]);
    for (const { level, rerunOf } of days.slice(FIRST_ROUND)) {
      expect(rerunOf).toBe(LEVEL_IDS.indexOf(level as (typeof LEVEL_IDS)[number]) + 1);
    }
  });

  it('plays an added level on its puzzle, and changes no puzzle before it', () => {
    const added: Schedule = { ...SCHEDULE, added: [{ level: 'group-by', puzzle: 60 }] };
    for (let number = 1; number < 60; number++) {
      expect(puzzleLevel(number, added)).toEqual(puzzleLevel(number, SCHEDULE));
    }
    expect(puzzleLevel(60, added)).toEqual({ level: 'group-by', rerunOf: null });
    // The reruns carry on where they stopped: puzzle #61 is the tenth rerun.
    expect(puzzleLevel(61, added)).toEqual(puzzleLevel(60, SCHEDULE));
    expect(puzzleLevel(61, added).level).toBe(RERUN_ORDER[9]);
  });

  it('names the puzzle that first played an added level, when it is rerun', () => {
    const schedule: Schedule = {
      firstRound: ['needle'],
      added: [{ level: 'group-by', puzzle: 3 }],
      reruns: ['needle', 'unlisted', 'group-by'],
    };
    expect([1, 2, 3, 4, 5, 6].map((number) => puzzleLevel(number, schedule))).toEqual([
      { level: 'needle', rerunOf: null },
      { level: 'needle', rerunOf: 1 },
      { level: 'group-by', rerunOf: null },
      // A level in no round has no first puzzle to name.
      { level: 'unlisted', rerunOf: null },
      { level: 'group-by', rerunOf: 3 },
      { level: 'needle', rerunOf: 1 },
    ]);
  });

  it('keeps the levels of puzzles already played when levels are added (#122, #124, #128, #132, #133, #141, #146, #178, #151, #155)', () => {
    const levels = Array.from({ length: 50 }, (_, i) => dailyPuzzle(at(2026, 11, 23 + i)).level);
    expect(levels).toEqual([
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
      'a-short-list',
      'filed-by-date',
      'sorting-is-cheap',
      'read-it-whole',
      'start-in-the-middle',
      'big-table-first',
      'sort-the-few',
      'oldest-first',
      'flagged-overnight',
      'keep-the-order',
      'the-big-customer',
      'refunds-first',
      'said-twice',
      'goes-together',
      'never-together',
      'books-in-kronur',
      'every-order-every-ticket',
      'in-any-case',
      'in-cents',
      'two-guesses',
      'still-pending',
      'ten-of-many',
      'nothing-to-find',
      'touched-last-night',
      'new-market',
      'hash-first',
      'from-the-far-end',
      'smallest-first',
      'the-error-grows',
      'a-small-country',
      'country-and-city',
      'in-the-archive',
      'already-sorted',
      'wrong-way-round',
      'too-many-to-skip',
      'not-only-the-index',
      'one-is-enough',
      'start-inside',
      'sixty-resellers',
      'closed-accounts',
    ]);
    expect(dailyPuzzle(at(2026, 12, 3)).number).toBe(11);
    expect(dailyPuzzle(at(2026, 12, 8))).toMatchObject({ number: 16, level: 'big-table-first' });
    expect(dailyPuzzle(at(2026, 12, 13))).toMatchObject({ number: 21, level: 'the-big-customer' });
    expect(dailyPuzzle(at(2026, 12, 16))).toMatchObject({ number: 24, level: 'goes-together' });
    expect(dailyPuzzle(at(2026, 12, 20))).toMatchObject({ number: 28, level: 'in-any-case' });
    expect(dailyPuzzle(at(2026, 12, 23))).toMatchObject({ number: 31, level: 'still-pending' });
    expect(dailyPuzzle(at(2026, 12, 29))).toMatchObject({ number: 37, level: 'from-the-far-end' });
    expect(dailyPuzzle(at(2027, 1, 3))).toMatchObject({ number: 42, level: 'in-the-archive' });
    expect(dailyPuzzle(at(2027, 1, 4))).toMatchObject({ number: 43, level: 'already-sorted' });
    expect(dailyPuzzle(at(2027, 1, 8))).toMatchObject({ number: 47, level: 'one-is-enough' });
  });

  it('changes puzzle at local midnight across a month and a year', () => {
    const number = (date: Date): number => dailyPuzzle(date, '2026-12-01').number;
    expect(number(at(2026, 12, 31, 23, 59))).toBe(31);
    expect(number(at(2027, 1, 1, 0, 0))).toBe(32);
    expect(number(at(2027, 1, 31, 23, 59))).toBe(62);
    expect(number(at(2027, 2, 1, 0, 0))).toBe(63);
  });

  it.each([
    ['the clocks go forward', 3, 8],
    ['the clocks go back', 11, 1],
  ])('gives one puzzle per calendar day when %s', (_, month, day) => {
    const launch = '2026-01-01';
    const puzzle = (h: number, min: number, d = day): number =>
      dailyPuzzle(at(2026, month, d, h, min), launch).number;
    const today = puzzle(0, 0);
    expect(puzzle(0, 0, day - 1)).toBe(today - 1);
    expect(puzzle(23, 59, day - 1)).toBe(today - 1);
    expect(puzzle(1, 30)).toBe(today);
    expect(puzzle(3, 30)).toBe(today);
    expect(puzzle(23, 59)).toBe(today);
    expect(puzzle(0, 0, day + 1)).toBe(today + 1);
    // The day really is not 24 hours long here.
    const length = at(2026, month, day + 1, 0, 0).getTime() - at(2026, month, day, 0, 0).getTime();
    expect(length / 3_600_000).not.toBe(24);
  });
});
