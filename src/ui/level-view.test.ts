// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Level, Lock, StatisticsObject } from '../engine/index.ts';
import { LEVEL_IDS, loadLevel } from '../levels.ts';
import { renderLevel } from './level-view.ts';
import { renderPlanBuilder } from './plan-builder.ts';
import { renderRun } from './run.ts';

const example = JSON.parse(readFileSync('tests/fixtures/example-level.json', 'utf8')) as Level;
/** The authored example with a LIMIT: five small orders, in customer order. */
const limited = JSON.parse(readFileSync('authoring/fixtures/limit-level.json', 'utf8')) as Level;

/** The authored example with indexes on two columns. */
const twoColumns = JSON.parse(
  readFileSync('authoring/fixtures/two-column-index-level.json', 'utf8'),
) as Level;

/** The hand-written example with extended statistics, from ADR 0010. */
const placed = JSON.parse(readFileSync('tests/fixtures/statistics-level.json', 'utf8')) as Level;
// The hand-written example with a GROUP BY (ADR 0009).
const grouped = JSON.parse(readFileSync('tests/fixtures/group-by-level.json', 'utf8')) as Level;

const text = (element: HTMLElement): string => element.textContent.replace(/\s+/g, ' ');

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('missing');
  return value;
}

const headings = (element: HTMLElement, tag: string): string[] =>
  [...element.querySelectorAll<HTMLElement>(tag)].map(text);

describe('renderLevel', () => {
  it('shows the title, story and query', () => {
    const view = renderLevel(example);
    expect(view.querySelector('h2')?.textContent).toBe('Books by New Zealand authors');
    expect([...view.querySelectorAll('.story')].map((p) => p.textContent)).toEqual(example.story);
    expect(view.querySelector('pre code')?.textContent).toBe(example.sql);
  });

  it('shows each table with its rows, storage, filter, columns and indexes', () => {
    const view = renderLevel(example);
    expect(headings(view, 'h4')).toEqual(['authors', 'books']);
    const shown = text(must(view.querySelector<HTMLElement>('[aria-labelledby="table-authors"]')));
    expect(shown).toContain('1,000 rows, stored in order of author_id.');
    expect(shown).toContain("Filter: country = 'NZ'");
    expect(shown).toContain('author_id integer');
    expect(shown).toContain('authors_pkey on author_id');
  });

  it('shows both columns of an index on two, in order', () => {
    const shown = text(renderLevel(twoColumns));
    expect(shown).toContain('orders_status_idx on status');
    expect(shown).toContain('orders_day_status_idx on day, then status');
  });

  it('shows the statistics of the columns that have them', () => {
    const view = renderLevel(example);
    expect(headings(view, 'h5')).toEqual([
      'Statistics on author_id',
      'Statistics on country',
      'Statistics on author_id',
    ]);
    const [authorId, country] = [...view.querySelectorAll<HTMLElement>('.stats')].map(must);
    expect(text(must(authorId))).toContain('Distinct values1,000Nulls0%');
    expect(text(must(authorId))).toContain('Correlation with the stored order1.00');
    expect(text(must(authorId))).toContain(
      'The other values are split into 4 ranges with the same number of rows, from 1 to 1000.',
    );
    expect(authorId?.querySelector('table')).toBeNull();
    const rows = [...(country?.querySelectorAll('tbody tr') ?? [])].map((row) =>
      [...row.children].map((cell) => cell.textContent),
    );
    expect(rows).toEqual([
      ["'US'", '30%'],
      ["'GB'", '15%'],
      ["'NZ'", '2%'],
    ]);
    expect(country?.querySelector('caption')?.textContent).toBe('Most common values');
    expect(text(must(country))).not.toContain('ranges');
  });

  describe('with extended statistics (ADR 0010)', () => {
    const [orders] = placed.tables;
    const object = must(orders?.statistics?.[0]);
    /** The panels of `orders` when it has these statistics objects. */
    const panels = (...statistics: StatisticsObject[]): HTMLElement[] =>
      [
        ...renderLevel({
          ...placed,
          tables: [{ ...must(orders), statistics }],
        }).querySelectorAll<HTMLElement>('.stats'),
      ].slice(2);
    const panel = (change: Partial<StatisticsObject>): HTMLElement =>
      must(panels({ ...object, ...change })[0]);
    const cells = (element: HTMLElement, row: string): string[][] =>
      [...element.querySelectorAll(row)].map((tr) =>
        [...tr.children].map((cell) => cell.textContent),
      );
    const pairs = (count: number): NonNullable<StatisticsObject['mostCommon']> =>
      Array.from({ length: count }, (_, i) => ({
        values: [`City ${String(i)}`, 'NO'],
        frequency: 0.08,
        baseFrequency: 0.02,
      }));

    it('shows them after the column statistics of their table only', () => {
      const view = renderLevel(placed);
      expect(headings(view, 'h5')).toEqual([
        'Statistics on city',
        'Statistics on country',
        'Statistics on city and country together',
      ]);
      const lines = must(view.querySelector('[aria-labelledby="table-order_lines"]'));
      expect(lines.querySelector('.stats')).toBeNull();
    });

    it('shows the name, the kinds, the target, the dependencies and the combinations', () => {
      const shown = panel({});
      expect([...shown.querySelectorAll('dt, dd')].map((item) => item.textContent)).toEqual([
        'Extended statistics',
        'orders_place',
        'Kinds',
        'dependencies, mcv',
        'Statistics target',
        '4',
      ]);
      expect(text(shown)).toContain('The target is the most combinations the list below can hold.');
      expect([...shown.querySelectorAll<HTMLElement>('li')].map(text)).toEqual([
        'When city is known, country follows in 100% of rows.Degree 1.00',
      ]);
      expect(shown.querySelector('caption')?.textContent).toBe(
        'Most common combinations (mcv)The base share is what PostgreSQL would assume without this list: the share of each value on its own, multiplied together.',
      );
      expect(cells(shown, 'thead tr')).toEqual([['city, country', 'Share of rows', 'Base share']]);
      expect(cells(shown, 'tbody tr')).toEqual([
        ["'Stockholm', 'SE'", '25%', '8.75%'],
        ["'Copenhagen', 'DK'", '20%', '7%'],
        ["'Oslo', 'NO'", '20%', '6%'],
        ["'Aarhus', 'DK'", '15%', '5.25%'],
      ]);
      expect(shown.querySelector('details')).toBeNull();
    });

    it('shows three columns, with NULL as SQL writes it', () => {
      const shown = panel({
        columns: ['city', 'country', 'currency'],
        dependencies: [
          { from: ['city'], to: 'country', degree: 0.9 },
          { from: ['city', 'currency'], to: 'country', degree: 0.955 },
        ],
        mostCommon: [{ values: [null, 'NULL', 7], frequency: 0.5, baseFrequency: 0.125 }],
      });
      expect(headings(shown, 'h5')).toEqual(['Statistics on city, country and currency together']);
      expect([...shown.querySelectorAll<HTMLElement>('li')].map(text)).toEqual([
        'When city is known, country follows in 90% of rows.Degree 0.90',
        'When city and currency are known, country follows in 95.5% of rows.Degree 0.96',
      ]);
      expect(cells(shown, 'tr')).toEqual([
        ['city, country, currency', 'Share of rows', 'Base share'],
        ["NULL, 'NULL', 7", '50%', '12.5%'],
      ]);
    });

    it('shows one kind only', () => {
      const dependencies = panel({ kinds: ['dependencies'], mostCommon: null });
      expect(text(dependencies)).toContain('Kindsdependencies');
      expect(text(dependencies)).toContain('Statistics target4');
      // No list, so nothing about its size.
      expect(text(dependencies)).not.toContain('combinations');
      expect(dependencies.querySelector('table')).toBeNull();

      const list = panel({ kinds: ['mcv'], dependencies: null, target: null });
      expect(text(list)).toContain('Kindsmcv');
      expect(text(list)).not.toContain('target');
      expect(list.querySelector('ul')).toBeNull();
      expect(list.querySelectorAll('tbody tr')).toHaveLength(4);
    });

    it('says when no column decides another', () => {
      const shown = panel({ dependencies: [] });
      expect(text(shown)).toContain('How far columns decide each other (dependencies)None.');
    });

    it('starts a list of more than ten combinations closed, under its size', () => {
      expect(panel({ target: null, mostCommon: pairs(10) }).querySelector('details')).toBeNull();
      const long = must(panel({ target: null, mostCommon: pairs(11) }).querySelector('details'));
      expect(long.open).toBe(false);
      expect(long.querySelector('summary')?.textContent).toBe(
        'The 11 most common combinations, which cover 88% of the rows',
      );
      expect(long.querySelectorAll('tbody tr')).toHaveLength(11);
    });

    it('shows each object of a table', () => {
      const shown = panels(object, { ...object, name: 'orders_again' });
      expect(shown.map((one) => one.querySelector('dd')?.textContent)).toEqual([
        'orders_place',
        'orders_again',
      ]);
    });
  });

  it('shows the joins and the order of the result', () => {
    const view = renderLevel(example);
    expect(headings(view, 'h3')).toEqual(['The query', 'The tables', 'Joins', 'Order']);
    // Every part folds away until the player opens it.
    expect([...view.querySelectorAll('details')].map(({ open }) => open)).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(text(view)).toContain('authors.author_id = books.author_id');
    expect(text(view)).toContain('The result is sorted by authors.author_id, ascending.');
  });

  describe('with a subquery (ADR 0008)', () => {
    const read = (name: string): Level =>
      JSON.parse(readFileSync(`authoring/fixtures/${name}-level.json`, 'utf8')) as Level;
    const joins = (level: Level): string[] =>
      [...renderLevel(level).querySelectorAll<HTMLElement>('details:nth-of-type(3) li')].map(text);
    const table = (level: Level, name: string): string =>
      text(
        must(renderLevel(level).querySelector<HTMLElement>(`[aria-labelledby="table-${name}"]`)),
      );

    it('says which table only the subquery reads', () => {
      const level = read('exists');
      expect(table(level, 'orders')).toContain(
        '300 rows, in no particular order.Read only in the EXISTS.',
      );
      expect(table(level, 'customers')).not.toContain('Read only');
      expect(table(read('not-exists'), 'orders')).toContain('Read only in the NOT EXISTS.');
    });

    it('says which rows a join into the subquery keeps', () => {
      expect(joins(read('exists'))).toEqual([
        'customers.customer_id = orders.customer_id, in the EXISTS: each row of customers with a match is kept once.',
      ]);
      expect(joins(read('not-exists'))).toEqual([
        'regions.region_id = customers.region_id',
        'customers.customer_id = orders.customer_id, in the NOT EXISTS: each row of customers with no match is kept.',
      ]);
    });

    it('finds the subquery on either side of a join', () => {
      const level = read('exists');
      const swapped = level.joins.map(({ left, right }) => ({ left: right, right: left }));
      expect(joins({ ...level, joins: swapped })).toEqual([
        'orders.customer_id = customers.customer_id, in the EXISTS: each row of customers with a match is kept once.',
      ]);
    });
  });

  it('shows a lone table without joins, order or locks', () => {
    const [authors] = example.tables;
    const view = renderLevel({
      ...example,
      tables: [
        {
          ...must(authors),
          filter: null,
          storedOrder: null,
          indexes: [],
          columns: [
            {
              name: 'author_id',
              type: 'integer',
              stats: {
                nullFraction: 0.25,
                distinct: 3,
                mostCommon: [],
                histogram: [],
                correlation: null,
              },
            },
          ],
        },
      ],
      joins: [],
      orderBy: null,
      locks: [],
    });
    expect(headings(view, 'h3')).toEqual(['The query', 'The table']);
    const shown = text(view);
    expect(shown).toContain('1,000 rows, in no particular order.');
    expect(shown).not.toContain('Filter');
    expect(shown).toContain('IndexesNone.');
    expect(shown).toContain('Distinct values3Nulls25%');
    expect(shown).not.toContain('Correlation');
  });

  it('shows what the LIMIT means for a plan, after the order', () => {
    const view = renderLevel(limited);
    expect(view.querySelector('pre code')?.textContent).toMatch(/\nLIMIT 5$/);
    expect(headings(view, 'h3')).toEqual(['The query', 'The tables', 'Joins', 'Order', 'Limit']);
    const part = must(view.querySelectorAll<HTMLDetailsElement>('details')[4]);
    expect(part.open).toBe(false);
    expect([...part.querySelectorAll('p')].map((p) => text(p))).toEqual([
      'The query returns the first 5 rows in order of customers.customer_id. A plan whose rows come out in that order stops as soon as it has 5.',
      'A sort, the hashed side of a hash join and the inner side of a nested loop still read all of their input first.',
    ]);
  });

  it.each<[string, Partial<Level>, string]>([
    [
      'without an ORDER BY',
      { orderBy: null },
      'The query returns any 5 rows. A plan stops as soon as it has 5.',
    ],
    [
      'of one row',
      { orderBy: null, limit: 1 },
      'The query returns any 1 row. A plan stops as soon as it has 1.',
    ],
    [
      'of one row in order',
      { limit: 1 },
      'The query returns the first row in order of customers.customer_id. A plan whose rows come out in that order stops as soon as it has 1.',
    ],
  ])('shows a LIMIT %s', (_, change, shown) => {
    const view = renderLevel({ ...limited, ...change });
    expect(headings(view, 'h3').at(-1)).toBe('Limit');
    expect(text(must(view.querySelector<HTMLElement>('details:last-of-type p')))).toBe(shown);
  });

  it('describes every kind of lock', () => {
    const locks: Lock[] = [
      { kind: 'joinOrder', tables: ['books', 'authors'] },
      { kind: 'joinMethod', method: 'hash' },
      { kind: 'joinMethod', method: 'nestedLoop' },
      { kind: 'joinMethod', method: 'merge' },
      { kind: 'joinMethod', method: 'indexNestedLoop' },
      { kind: 'access', scan: { table: 'authors', access: 'seq' } },
      { kind: 'access', scan: { table: 'books', access: 'index', index: 'books_pkey' } },
      { kind: 'aggregate', method: 'hash' },
      { kind: 'aggregate', method: 'sorted' },
    ];
    const view = renderLevel({ ...example, locks });
    const sections = view.querySelectorAll(':scope > section');
    const items = [...(sections[sections.length - 1]?.querySelector('ul')?.children ?? [])].map(
      (item) => item.textContent,
    );
    expect(headings(view, 'h3').at(-1)).toBe('Fixed for this level');
    expect(items).toEqual([
      'The tables are joined in this order: books, then authors.',
      'Every join is a hash join.',
      'Every join is a nested loop.',
      'Every join is a merge join.',
      'Every join is an index nested loop.',
      'authors is read with a seq scan.',
      'books is read through books_pkey.',
      'The rows are grouped with a hash aggregate.',
      'The rows are grouped with a group aggregate.',
    ]);
  });

  // docs/level-format.md: these give away the answer before the run.
  it('never reads before a run what PostgreSQL chose, the true counts, the costs or the explanation', async () => {
    const levels = [
      ...(await Promise.all(LEVEL_IDS.map(async (id) => must(await loadLevel(id))))),
      limited,
      twoColumns,
      placed,
      grouped,
    ];
    for (const level of levels) {
      const hidden = ['cardinalities', 'optimizer', 'costs', 'explanation'];
      const guarded = new Proxy(level, {
        get(target, key, receiver) {
          if (typeof key === 'string' && hidden.includes(key)) throw new Error(`read ${key}`);
          return Reflect.get(target, key, receiver) as unknown;
        },
      });
      expect(renderLevel(guarded).querySelector('h2')?.textContent).toBe(level.title);
      const builder = renderPlanBuilder(guarded);
      // Up to the review, which says whether the plan can stop at a LIMIT.
      for (let i = 0; i < 12 && builder.querySelector('.summary') === null; i += 1) {
        builder.querySelector<HTMLButtonElement>('.answer:not(:disabled)')?.click();
      }
      expect(builder.querySelector('.summary')).not.toBeNull();
      // Until the player presses Run.
      renderRun(guarded).setPlan(level.costs.bestPlan);
    }
  });
});
