import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Level } from '../engine/index.ts';
import { KEYWORDS, joinName, subqueryOf } from './subquery-words.ts';

const read = (file: string): Level => JSON.parse(readFileSync(file, 'utf8')) as Level;

describe('subqueryOf', () => {
  it('finds the subquery that reads a table, if one does', () => {
    const level = read('authoring/fixtures/not-exists-level.json');
    expect(subqueryOf(level, 'orders')).toBe('notExists');
    expect(subqueryOf(level, 'customers')).toBeUndefined();
    expect(subqueryOf(level, 'nope')).toBeUndefined();
    expect(subqueryOf(read('authoring/fixtures/exists-level.json'), 'orders')).toBe('exists');
  });
});

describe('KEYWORDS', () => {
  it('writes each kind of subquery as the query does', () => {
    expect(KEYWORDS).toEqual({ exists: 'EXISTS', notExists: 'NOT EXISTS' });
  });
});

describe('joinName', () => {
  it.each([
    ['hash', 'Hash join', 'Hash semi-join', 'Hash anti-join'],
    ['merge', 'Merge join', 'Merge semi-join', 'Merge anti-join'],
    ['nestedLoop', 'Nested loop', 'Nested loop semi-join', 'Nested loop anti-join'],
    [
      'indexNestedLoop',
      'Index nested loop',
      'Index nested loop semi-join',
      'Index nested loop anti-join',
    ],
  ] as const)('names a %s join, a semi-join and an anti-join', (method, alone, semi, anti) => {
    expect(joinName(method, undefined)).toBe(alone);
    expect(joinName(method, 'exists')).toBe(semi);
    expect(joinName(method, 'notExists')).toBe(anti);
  });
});
