import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ExplainNode, Level } from '../engine/index.ts';
import { describeGrouping, describeMiss, worstMiss } from './reveal.ts';

// True counts: authors 20 after its filter, books 20,000, the join 400.
const example = JSON.parse(readFileSync('tests/fixtures/example-level.json', 'utf8')) as Level;

const node = (
  nodeType: string,
  relation: string | null,
  estimatedRows: number,
  children: ExplainNode[] = [],
): ExplainNode => ({ nodeType, relation, index: null, estimatedRows, estimatedCost: 1, children });

const withExplain = (explain: ExplainNode): Level => ({
  ...example,
  optimizer: { ...example.optimizer, explain },
});

describe('worstMiss', () => {
  it('finds nothing when every estimate is within 3×', () => {
    // The example's EXPLAIN: authors 20 (true 20), the join 400 (true 400).
    expect(worstMiss(example)).toBeNull();
    const close = node('Hash Join', null, 134, [
      node('Seq Scan', 'books', 20_000),
      node('Hash', null, 7, [node('Seq Scan', 'authors', 7)]),
    ]);
    expect(worstMiss(withExplain(close))).toBeNull();
  });

  it('finds the furthest-off scan or join, either way', () => {
    const join = node('Hash Join', null, 40, [
      node('Seq Scan', 'books', 20_000),
      node('Hash', null, 2, [node('Seq Scan', 'authors', 2)]),
    ]);
    // The join is 10× too low, authors 10× too low: on a tie, the deeper one.
    expect(worstMiss(withExplain(join))).toEqual({ what: 'authors', expected: 2, actual: 20 });
    const high = node('Merge Join', null, 40_000, [
      node('Index Scan', 'books', 20_000),
      node('Sort', null, 20, [node('Seq Scan', 'authors', 20)]),
    ]);
    expect(worstMiss(withExplain(high))).toEqual({
      what: 'books and authors',
      expected: 40_000,
      actual: 400,
    });
  });

  it('leaves out the inner side of a nested loop, where estimates are per loop', () => {
    const loop = node('Nested Loop', null, 400, [
      node('Seq Scan', 'authors', 20),
      node('Index Scan', 'books', 1),
    ]);
    expect(worstMiss(withExplain(loop))).toBeNull();
  });

  it('counts an estimate of 0 as 1', () => {
    const zero = node('Seq Scan', 'authors', 0);
    expect(worstMiss(withExplain(zero))).toEqual({ what: 'authors', expected: 0, actual: 20 });
  });
});

describe('worstMiss with a GROUP BY (ADR 0009)', () => {
  // True counts: orders 1,000,000 rows, in 80,000 groups.
  const grouped = JSON.parse(readFileSync('tests/fixtures/group-by-level.json', 'utf8')) as Level;
  const explained = (groups: number, orders: number): Level => ({
    ...grouped,
    optimizer: {
      ...grouped.optimizer,
      explain: node('Aggregate', null, groups, [node('Seq Scan', 'orders', orders)]),
    },
  });

  it('compares the groups that PostgreSQL expected with the true ones', () => {
    // The example's EXPLAIN has the true number of groups.
    expect(worstMiss(grouped)).toBeNull();
    expect(worstMiss(explained(800_000, 1_000_000))).toEqual({
      what: null,
      expected: 800_000,
      actual: 80_000,
    });
  });

  it('shows the scan if it was as far off, or further', () => {
    expect(worstMiss(explained(8000, 100_000))?.what).toBe('orders');
    expect(worstMiss(explained(8000, 200_000))?.what).toBeNull();
  });

  it('leaves out an Aggregate of a level without a GROUP BY', () => {
    const unique = node('Aggregate', null, 2, [node('Seq Scan', 'authors', 20)]);
    expect(worstMiss(withExplain(unique))).toBeNull();
  });

  it('says how the Optimizer grouped the rows', () => {
    expect(describeGrouping(grouped)).toEqual([
      'It grouped the rows like this: put each row in its group’s bucket, then sort the groups (hash aggregate, then sort).',
    ]);
    expect(describeGrouping(example)).toEqual([]);
  });
});

describe('describeMiss', () => {
  it('counts groups, not rows, for a GROUP BY', () => {
    expect(describeMiss({ what: null, expected: 1_000_000, actual: 60 })).toBe(
      'The Optimizer expected 1,000,000 groups. It got 60: 16,667× fewer.',
    );
    expect(describeMiss({ what: null, expected: 1, actual: 60 })).toBe(
      'The Optimizer expected 1 group. It got 60: 60× more.',
    );
  });

  it('says what the Optimizer expected, what it got, and how far off it was', () => {
    expect(describeMiss({ what: 'orders', expected: 10, actual: 10_000 })).toBe(
      'The Optimizer expected 10 rows from orders. It got 10,000: 1,000× more.',
    );
    expect(describeMiss({ what: 'orders', expected: 149, actual: 60_333 })).toBe(
      'The Optimizer expected 149 rows from orders. It got 60,333: 405× more.',
    );
    expect(describeMiss({ what: 'books and authors', expected: 40_000, actual: 1 })).toBe(
      'The Optimizer expected 40,000 rows from books and authors. It got 1: 40,000× fewer.',
    );
    expect(describeMiss({ what: 'authors', expected: 1, actual: 20 })).toBe(
      'The Optimizer expected 1 row from authors. It got 20: 20× more.',
    );
  });
});
