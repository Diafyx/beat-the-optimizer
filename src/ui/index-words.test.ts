// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Level } from '../engine/index.ts';
import { columnsInOrder, findIndex, scanName } from './index-words.ts';

const level = JSON.parse(
  readFileSync('authoring/fixtures/two-column-index-level.json', 'utf8'),
) as Level;

describe('findIndex', () => {
  it('finds an index of any table by its name', () => {
    expect(findIndex(level, 'customers_pkey').column).toBe('customer_id');
    expect(findIndex(level, 'orders_day_status_idx').column).toBe('day');
  });

  it('fails for a name the level does not have', () => {
    expect(() => findIndex(level, 'nope')).toThrow('The level has no index nope');
  });
});

describe('columnsInOrder', () => {
  const shown = (name: string): string =>
    columnsInOrder(findIndex(level, name))
      .map((part) => (typeof part === 'string' ? part : part.textContent))
      .join('');

  it('lists one column or two', () => {
    expect(shown('orders_status_idx')).toBe('status');
    expect(shown('orders_day_status_idx')).toBe('day, then status');
  });
});

describe('scanName', () => {
  it('names each way to read an index', () => {
    expect(scanName(false, false)).toBe('Index scan');
    expect(scanName(true, false)).toBe('Skip scan');
    expect(scanName(false, true)).toBe('Index-only scan');
    expect(scanName(true, true)).toBe('Index-only skip scan');
  });
});
