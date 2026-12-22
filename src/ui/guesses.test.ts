import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ExplainNode, Level } from '../engine/index.ts';
import { groupGuess, optimizerGuesses } from './guesses.ts';

const example = JSON.parse(readFileSync('tests/fixtures/example-level.json', 'utf8')) as Level;

const scan = (relation: string, estimatedRows: number): ExplainNode => ({
  nodeType: 'Seq Scan',
  relation,
  index: null,
  estimatedRows,
  estimatedCost: 1,
  children: [],
});

const join = (nodeType: string, outer: ExplainNode, inner: ExplainNode): ExplainNode => ({
  nodeType,
  relation: null,
  index: null,
  estimatedRows: 1,
  estimatedCost: 1,
  children: [outer, inner],
});

/** The example level with `books` filtered too, and this EXPLAIN. */
const withExplain = (explain: ExplainNode): Level => ({
  ...example,
  tables: example.tables.map((t) => (t.name === 'books' ? { ...t, filter: 'price > 10' } : t)),
  optimizer: { ...example.optimizer, explain },
});

/** `level`, which throws on a read of a hidden field other than the EXPLAIN. */
const guard = (level: Level): Level => {
  const optimizer = new Proxy(level.optimizer, {
    get(target, key, receiver) {
      if (key !== 'explain') throw new Error(`read optimizer.${String(key)}`);
      return Reflect.get(target, key, receiver) as unknown;
    },
  });
  return new Proxy(
    { ...level, optimizer },
    {
      get(target, key, receiver) {
        if (key === 'cardinalities' || key === 'costs' || key === 'explanation') {
          throw new Error(`read ${key}`);
        }
        return Reflect.get(target, key, receiver) as unknown;
      },
    },
  );
};

describe('optimizerGuesses', () => {
  it('gives the estimate of each filtered table, and none for the others', () => {
    // authors has a filter; books, read on the inner side, has none.
    expect(optimizerGuesses(example)).toEqual(new Map([['authors', 20]]));
  });

  it('leaves out a scan on the inner side of a nested loop', () => {
    const level = withExplain(join('Nested Loop', scan('authors', 20), scan('books', 3)));
    expect(optimizerGuesses(level)).toEqual(new Map([['authors', 20]]));
  });

  it('keeps both sides of other joins, and the first scan of a table', () => {
    const hash = join('Hash Join', scan('books', 700), {
      ...scan('authors', 0),
      nodeType: 'Hash',
      relation: null,
      children: [scan('authors', 20), scan('authors', 99)],
    });
    expect(optimizerGuesses(withExplain(hash))).toEqual(
      new Map([
        ['books', 700],
        ['authors', 20],
      ]),
    );
  });

  // docs/level-format.md: of the hidden fields, only the estimates are read.
  it('reads nothing hidden but the EXPLAIN estimates', () => {
    expect(optimizerGuesses(guard(example))).toEqual(new Map([['authors', 20]]));
  });
});

describe('groupGuess', () => {
  const grouped = JSON.parse(readFileSync('tests/fixtures/group-by-level.json', 'utf8')) as Level;
  const aggregate = (estimatedRows: number, ...children: ExplainNode[]): ExplainNode => ({
    ...scan('orders', estimatedRows),
    nodeType: 'Aggregate',
    relation: null,
    children,
  });
  const explained = (explain: ExplainNode): Level => ({
    ...grouped,
    optimizer: { ...grouped.optimizer, explain },
  });

  it('gives the estimate of the topmost Aggregate, under a sort or not', () => {
    // The example's EXPLAIN: a Sort of 80,000 rows over the Aggregate.
    expect(groupGuess(grouped)).toBe(80_000);
    const nested = aggregate(12, aggregate(34, scan('orders', 1000)));
    expect(groupGuess(explained(nested))).toBe(12);
    // On the second side of a join too, and an estimate of 0 is one.
    expect(groupGuess(explained(join('Hash Join', scan('orders', 5), aggregate(0))))).toBe(0);
  });

  it('gives none without an Aggregate, or without a GROUP BY', () => {
    expect(groupGuess(explained(scan('orders', 1000)))).toBeNull();
    // PostgreSQL can make the rows of an EXISTS unique with an Aggregate.
    expect(groupGuess(withExplain(aggregate(20, scan('authors', 20))))).toBeNull();
  });

  it('reads nothing hidden but the EXPLAIN estimates', () => {
    expect(groupGuess(guard(grouped))).toBe(80_000);
  });
});
