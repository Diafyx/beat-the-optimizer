import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { enumeratePlans, type Level } from './engine/index.ts';
import {
  ADDED_LEVELS,
  FIRST_ROUND,
  LEVEL_FILES,
  LEVEL_IDS,
  RERUN_ORDER,
  loadLevel,
} from './levels.ts';

const read = (id: string): Level => JSON.parse(readFileSync(`levels/${id}.json`, 'utf8')) as Level;

/** How many times the best plan PostgreSQL's plan costs. */
const ratio = (id: string): number => {
  const { costs } = read(id);
  return costs.optimizer / costs.best;
};

describe('levels', () => {
  it('lists every level file once, and nothing else', () => {
    const files = readdirSync('levels')
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.replace(/\.json$/, ''));
    expect([...LEVEL_IDS].sort()).toEqual(files.sort());
    expect(new Set(LEVEL_IDS).size).toBe(LEVEL_IDS.length);
    expect([...LEVEL_FILES.keys()].sort()).toEqual(files.sort());
  });

  it('loads each level, whose id is its file name', async () => {
    for (const id of LEVEL_IDS) {
      expect((await loadLevel(id))?.id).toBe(id);
    }
  });

  // The plan builder lists every plan when a level opens (src/ui/plan-choices.ts).
  // The four-table star example has 19,698.
  it('keeps every level within 50,000 plans, so the plan builder opens quickly', () => {
    const files = [...LEVEL_IDS.map((id) => `levels/${id}.json`), 'tests/fixtures/star-level.json'];
    for (const file of files) {
      const level = JSON.parse(readFileSync(file, 'utf8')) as Level;
      expect(enumeratePlans(level).length, file).toBeLessThanOrEqual(50_000);
    }
  });

  it('reruns every first-round level at 2× or more, once each, and no other level', () => {
    const strong = LEVEL_IDS.slice(0, FIRST_ROUND).filter((id) => ratio(id) >= 2);
    expect([...RERUN_ORDER].sort()).toEqual([...strong].sort());
    expect(new Set(RERUN_ORDER).size).toBe(RERUN_ORDER.length);
    expect(RERUN_ORDER).toHaveLength(34);
  });

  it('starts the reruns with the strongest level', () => {
    const first = ratio(RERUN_ORDER[0]);
    for (const id of RERUN_ORDER) expect(ratio(id)).toBeLessThanOrEqual(first);
  });

  it('gives every level after the first round its own later puzzle, in order', () => {
    expect(ADDED_LEVELS.map(({ level }) => level)).toEqual(LEVEL_IDS.slice(FIRST_ROUND));
    const puzzles = ADDED_LEVELS.map(({ puzzle }) => puzzle);
    expect(puzzles).toEqual([...puzzles].sort((a, b) => a - b));
    expect(new Set(puzzles).size).toBe(puzzles.length);
    for (const puzzle of puzzles) expect(puzzle).toBeGreaterThan(FIRST_ROUND);
  });

  // A GROUP BY doubles the plans (ADR 0009, rule 2): the star example has 39,396.
  it('keeps a four-table level with a GROUP BY within 50,000 plans', () => {
    const star = JSON.parse(readFileSync('tests/fixtures/star-level.json', 'utf8')) as Level;
    const groupBy: Level['groupBy'] = {
      keys: [
        { table: 'stores', column: 'store_id' },
        { table: 'products', column: 'product_id' },
      ],
      aggregates: [{ fn: 'count' }],
      ordered: true,
    };
    const level: Level = { ...star, format: 5, groupBy };
    const plans = enumeratePlans(level).length;
    expect(plans).toBe(39_396);
    expect(plans).toBeLessThanOrEqual(50_000);
  });

  it('has no level for an unknown id', async () => {
    expect(await loadLevel('no-such-level')).toBeUndefined();
  });

  it('loads only listed levels, even if a file exists', async () => {
    const level = { id: 'draft' } as Level;
    const loaders = new Map([['draft', () => Promise.resolve(level)]]);
    expect(await loadLevel('draft', loaders)).toBeUndefined();
  });

  it('has no level for a listed id without a file', async () => {
    expect(await loadLevel('needle', new Map())).toBeUndefined();
  });
});
