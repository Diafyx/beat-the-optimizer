// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { GroupKey, Level, Plan } from '../engine/index.ts';
import { renderPlanBuilder } from './plan-builder.ts';

const example = JSON.parse(readFileSync('tests/fixtures/example-level.json', 'utf8')) as Level;
const guesses = new Map([['authors', 20]]);

const text = (node: Element | null | undefined): string =>
  (node?.textContent ?? '').replace(/\s+/g, ' ').trim();

const buttons = (builder: HTMLElement, selector: string): HTMLButtonElement[] => [
  ...builder.querySelectorAll<HTMLButtonElement>(selector),
];

/** The screen: its step, its title, then each answer, marked if chosen or locked. */
const screen = (builder: HTMLElement): string[] => [
  text(builder.querySelector('.step')),
  text(builder.querySelector('h3')),
  ...buttons(builder, '.answer').map(
    (b) =>
      `${b.getAttribute('aria-pressed') === 'true' ? '(x)' : '( )'}${b.disabled ? ' locked' : ''} ${text(b)}`,
  ),
];

const summary = (builder: HTMLElement): string[] =>
  [...builder.querySelectorAll('.summary li')].map(text);

function click(builder: HTMLElement, selector: string, name: string): void {
  const found = buttons(builder, selector).find((b) => text(b) === name);
  if (found === undefined) throw new Error(`no ${name} in ${selector}`);
  found.click();
}

/** Taps the answer whose plain words are `what`. */
function tap(builder: HTMLElement, what: string): void {
  const found = buttons(builder, '.answer').find((b) => text(b.querySelector('.what')) === what);
  if (found === undefined) throw new Error(`no answer ${what}`);
  found.click();
}

const controls = (builder: HTMLElement): HTMLElement | null =>
  builder.querySelector<HTMLElement>('.run-controls');

describe('renderPlanBuilder', () => {
  it('asks the first question, with each table’s rows and the Optimizer’s guess', () => {
    const onChange = vi.fn<(plan: Plan | null) => void>();
    const builder = renderPlanBuilder(example, onChange, guesses);
    expect(screen(builder)).toEqual([
      'Question 1',
      'Which table do you start with?',
      '( ) authors 1,000 rows The Optimizer guesses 20 rows match',
      '( ) books 20,000 rows',
    ]);
    expect(builder.querySelector('.answers')?.getAttribute('role')).toBe('group');
    expect(controls(builder)?.hidden).toBe(false);
    expect(buttons(builder, '.back-button')[0]?.hidden).toBe(true);
    expect(buttons(builder, '.run-controls .run-button')[0]?.disabled).toBe(true);
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it('moves on with each answer, skips a question with one answer, and reviews the plan', () => {
    const onChange = vi.fn<(plan: Plan | null) => void>();
    const builder = renderPlanBuilder(example, onChange, guesses);
    tap(builder, 'authors');
    expect(screen(builder)).toEqual([
      'Question 2',
      'How do you read authors?',
      '( ) Read every row Seq scan',
      '( ) Jump to rows by author_id Index scan on authors_pkey',
    ]);
    tap(builder, 'Read every row');
    // books is the only table left, so the next question is how to join it.
    expect(screen(builder)).toEqual([
      'Question 3',
      'How do you join books?',
      '( ) Match them in one pass Hash join',
      '( ) Compare every pair Nested loop',
      '( ) Sort both sides and zip them Merge join',
      '( ) Look each one up Index nested loop through books_author_id_idx',
    ]);
    tap(builder, 'Sort both sides and zip them');
    expect(text(builder.querySelector('h3'))).toBe('How do you read books?');
    expect(onChange).toHaveBeenLastCalledWith(null);
    tap(builder, 'Jump to rows by author_id');
    const plan: Plan = {
      first: { table: 'authors', access: 'seq' },
      steps: [
        { join: 'merge', scan: { table: 'books', access: 'index', index: 'books_author_id_idx' } },
      ],
    };
    expect(onChange).toHaveBeenLastCalledWith(plan);
    expect(screen(builder).slice(0, 2)).toEqual(['On the grid', 'Your plan']);
    expect(summary(builder)).toEqual([
      'Read every row of authors Seq scan',
      'Join books: sort both sides and zip them Merge join',
      'Jump into books by author_id Index scan on books_author_id_idx',
    ]);
    expect(controls(builder)?.hidden).toBe(true);
  });

  it('describes an index nested loop, and an index scan of the first table', () => {
    const builder = renderPlanBuilder(example);
    tap(builder, 'authors');
    tap(builder, 'Jump to rows by author_id');
    tap(builder, 'Look each one up');
    expect(summary(builder)).toEqual([
      'Jump into authors by author_id Index scan on authors_pkey',
      'Join books: look each one up Index nested loop through books_author_id_idx',
    ]);
  });

  it('goes back, keeps the answers, and changes the plan from the review', () => {
    const onChange = vi.fn<(plan: Plan | null) => void>();
    const builder = renderPlanBuilder(example, onChange);
    tap(builder, 'books');
    tap(builder, 'Read every row');
    tap(builder, 'Match them in one pass');
    tap(builder, 'Read every row');
    expect(summary(builder)[1]).toBe('Join authors: match them in one pass Hash join');

    click(builder, '.link-button', 'Change your plan');
    expect(onChange).toHaveBeenLastCalledWith(null);
    expect(screen(builder)[1]).toBe('How do you read authors?');
    expect(screen(builder)[2]).toBe('(x) Read every row Seq scan');
    click(builder, '.back-button', 'Back');
    click(builder, '.back-button', 'Back');
    expect(screen(builder)[0]).toBe('Question 2');
    expect(screen(builder)[2]).toBe('(x) Read every row Seq scan');
    click(builder, '.run-button', 'Next');
    tap(builder, 'Compare every pair');
    tap(builder, 'Read every row');
    expect(summary(builder)[1]).toBe('Join authors: compare every pair Nested loop');
  });

  it('shows locked answers, and answers for the player when only one is left', () => {
    const builder = renderPlanBuilder({
      ...example,
      locks: [{ kind: 'access', scan: { table: 'authors', access: 'seq' } }],
    });
    tap(builder, 'authors');
    expect(screen(builder).slice(2)).toEqual([
      '(x) Read every row Seq scan',
      '( ) locked Jump to rows by author_id Index scan on authors_pkey Locked by this level',
    ]);
    click(builder, '.run-button', 'Next');
    expect(screen(builder)[1]).toBe('How do you join books?');
  });

  it('asks which table joins next in a three-table level', () => {
    const level = JSON.parse(readFileSync('levels/signed-copies.json', 'utf8')) as Level;
    const builder = renderPlanBuilder(level);
    tap(builder, 'orders');
    tap(builder, 'Read every row');
    expect(screen(builder).slice(1, 2)).toEqual(['Which table do you join to it?']);
    tap(builder, 'customers');
    tap(builder, 'Match them in one pass');
    tap(builder, 'Read every row');
    // order_lines is the only table left.
    expect(screen(builder)[1]).toBe('How do you join order_lines?');
  });

  it('builds a plan of four tables, asking twice which table joins next', () => {
    const level = JSON.parse(readFileSync('authoring/fixtures/star-level.json', 'utf8')) as Level;
    const onChange = vi.fn<(plan: Plan | null) => void>();
    const builder = renderPlanBuilder(level, onChange);
    tap(builder, 'sales');
    tap(builder, 'Read every row');
    expect(screen(builder)[1]).toBe('Which table do you join to it?');
    tap(builder, 'customers');
    tap(builder, 'Look each one up');
    expect(screen(builder)[1]).toBe('Which table do you join next?');
    tap(builder, 'stores');
    tap(builder, 'Look each one up');
    // products is the only table left.
    expect(screen(builder)[1]).toBe('How do you join products?');
    tap(builder, 'Look each one up');
    expect(screen(builder)[1]).toBe('Your plan');
    expect(summary(builder)).toEqual([
      'Read every row of sales Seq scan',
      'Join customers: look each one up Index nested loop through customers_pkey',
      'Join stores: look each one up Index nested loop through stores_pkey',
      'Join products: look each one up Index nested loop through products_pkey',
    ]);
    expect(onChange).toHaveBeenLastCalledWith({
      first: { table: 'sales', access: 'seq' },
      steps: [
        { join: 'indexNestedLoop', table: 'customers', index: 'customers_pkey' },
        { join: 'indexNestedLoop', table: 'stores', index: 'stores_pkey' },
        { join: 'indexNestedLoop', table: 'products', index: 'products_pkey' },
      ],
    });
  });

  it('goes straight to the review when the level leaves no choice', () => {
    const [authors] = example.tables;
    if (authors === undefined) throw new Error('no table');
    const builder = renderPlanBuilder({
      ...example,
      tables: [{ ...authors, indexes: [] }],
      joins: [],
      orderBy: null,
    });
    expect(summary(builder)).toEqual(['Read every row of authors Seq scan']);
    expect(buttons(builder, '.link-button')[0]?.hidden).toBe(true);
  });

  it('adds nothing to the review of a level without a LIMIT', () => {
    const builder = renderPlanBuilder(example);
    tap(builder, 'authors');
    tap(builder, 'Read every row');
    tap(builder, 'Look each one up');
    expect(builder.querySelector('.stops')).toBeNull();
  });

  it('moves the focus to the title of each new screen', () => {
    const builder = renderPlanBuilder(example);
    document.body.replaceChildren(builder);
    expect(document.activeElement).not.toBe(builder.querySelector('h3'));
    tap(builder, 'books');
    expect(document.activeElement).toBe(builder.querySelector('h3'));
  });
});

describe('renderPlanBuilder with two-column indexes (ADR 0007)', () => {
  const level = JSON.parse(
    readFileSync('authoring/fixtures/two-column-index-level.json', 'utf8'),
  ) as Level;
  const answers = (builder: HTMLElement): string[] => buttons(builder, '.answer').map(text);

  it('names how the query reads each index, once for each index', () => {
    const builder = renderPlanBuilder(level);
    tap(builder, 'orders');
    expect(answers(builder)).toEqual([
      'Read every row Seq scan',
      'Jump to rows by status Index scan on orders_status_idx',
      'Stay in the index: skip through each customer_id to find status Index-only skip scan on orders_customer_id_status_idx',
      'Stay in the index: jump by status, then customer_id Index-only scan on orders_status_customer_id_idx',
      'Skip through each day to find status Skip scan on orders_day_status_idx',
    ]);
  });

  it('says which columns an index nested loop looks up, and whether it stays in the index', () => {
    const builder = renderPlanBuilder(level);
    tap(builder, 'orders');
    tap(builder, 'Read every row');
    expect(answers(builder).slice(-2)).toEqual([
      'Look each one up by customer_id Index nested loop through customers_pkey',
      'Look each one up by tier, then customer_id, staying in the index Index nested loop, index-only, through customers_tier_customer_id_idx',
    ]);
  });

  it.each([
    [
      'Skip through each day to find status',
      'Skip through each day of orders to find status Skip scan on orders_day_status_idx',
    ],
    [
      'Stay in the index: skip through each customer_id to find status',
      'Stay in the index of orders: skip through each customer_id to find status Index-only skip scan on orders_customer_id_status_idx',
    ],
    [
      'Stay in the index: jump by status, then customer_id',
      'Stay in the index of orders: jump by status, then customer_id Index-only scan on orders_status_customer_id_idx',
    ],
  ])('lists on the review: %s', (answer, reviewed) => {
    const builder = renderPlanBuilder(level);
    tap(builder, 'orders');
    tap(builder, answer);
    tap(builder, 'Look each one up by tier, then customer_id, staying in the index');
    expect(summary(builder)).toEqual([
      reviewed,
      'Join customers: look each one up by tier, then customer_id, staying in the index Index nested loop, index-only, through customers_tier_customer_id_idx',
    ]);
  });

  it('shows both columns of an index that the query needs more than', () => {
    const builder = renderPlanBuilder({
      ...level,
      tables: level.tables.map((table) => ({
        ...table,
        indexes: table.indexes.map((index) => ({ ...index, covers: false })),
      })),
    });
    tap(builder, 'orders');
    expect(answers(builder)[3]).toBe(
      'Jump to rows by status, then customer_id Index scan on orders_status_customer_id_idx',
    );
  });
});

describe('renderPlanBuilder with a LIMIT (ADR 0006)', () => {
  const limited = JSON.parse(readFileSync('authoring/fixtures/limit-level.json', 'utf8')) as Level;
  const review = (...answers: string[]): string => {
    const builder = renderPlanBuilder(limited);
    for (const what of answers) tap(builder, what);
    expect(text(builder.querySelector('h3'))).toBe('Your plan');
    return text(builder.querySelector('.summary + .stops'));
  };

  it('says on the review whether the plan can stop at the LIMIT', () => {
    // customers is stored in order of customer_id, the ORDER BY.
    expect(review('customers', 'Read every row', 'Look each one up')).toBe(
      'It can stop early. It stops as soon as it has 5 rows.',
    );
    expect(review('customers', 'Read every row', 'Match them in one pass', 'Read every row')).toBe(
      'It reads everything. It sorts every row for the ORDER BY before it returns the first, so it cannot stop at 5 rows.',
    );
    // orders is in no order, so the merge join sorts it before it can stream.
    expect(
      review('orders', 'Read every row', 'Sort both sides and zip them', 'Read every row'),
    ).toBe(
      'It can stop early. It reads in full up to the sort for the merge join with customers. From there, it stops as soon as it has 5 rows.',
    );
  });

  it('says a LIMIT of one row in the singular', () => {
    const builder = renderPlanBuilder({ ...limited, limit: 1 });
    for (const what of ['customers', 'Read every row', 'Look each one up']) tap(builder, what);
    expect(text(builder.querySelector('.stops'))).toBe(
      'It can stop early. It stops as soon as it has 1 row.',
    );
  });
});

describe('renderPlanBuilder with a subquery (ADR 0008)', () => {
  const read = (name: string): Level =>
    JSON.parse(readFileSync(`authoring/fixtures/${name}-level.json`, 'utf8')) as Level;
  const exists = read('exists');
  const notExists = read('not-exists');
  const answers = (builder: HTMLElement): string[] => buttons(builder, '.answer').map(text);
  const play = (level: Level, ...what: string[]): HTMLElement => {
    const builder = renderPlanBuilder(level);
    for (const answer of what) tap(builder, answer);
    return builder;
  };

  it('says which table the subquery reads', () => {
    expect(answers(renderPlanBuilder(exists))).toEqual([
      'customers 200 rows',
      'orders 300 rows, in the EXISTS',
    ]);
    // A plan cannot start from the table of a NOT EXISTS (ADR 0008, rule 5).
    expect(answers(renderPlanBuilder(notExists))).toEqual([
      'regions 10 rows',
      'customers 200 rows',
    ]);
    expect(answers(play(notExists, 'customers', 'Read every row'))).toEqual([
      'regions 10 rows',
      'orders 2,000 rows, in the NOT EXISTS',
    ]);
  });

  it('asks how to look for a match, and says which joins stop at the first match', () => {
    const builder = play(exists, 'customers', 'Read every row');
    expect(text(builder.querySelector('h3'))).toBe('How do you look for a match in orders?');
    expect(answers(builder)).toEqual([
      'Match them in one pass Hash semi-join',
      'Compare pairs until the first match Nested loop semi-join',
      'Sort both sides and zip them Merge semi-join',
      'Look each one up by customer_id, staying in the index, until the first match Index nested loop semi-join, index-only, through orders_customer_id_idx',
    ]);
  });

  it('names an anti-join for a NOT EXISTS', () => {
    const builder = play(
      notExists,
      'regions',
      'Read every row',
      'Match them in one pass',
      'Read every row',
    );
    expect(text(builder.querySelector('h3'))).toBe('How do you look for a match in orders?');
    expect(answers(builder).slice(0, 3)).toEqual([
      'Match them in one pass Hash anti-join',
      'Compare pairs until the first match Nested loop anti-join',
      'Sort both sides and zip them Merge anti-join',
    ]);
  });

  it('lists on the review which rows each join into a subquery keeps', () => {
    expect(
      summary(
        play(
          exists,
          'customers',
          'Read every row',
          'Compare pairs until the first match',
          'Read every row',
        ),
      ),
    ).toEqual([
      'Read every row of customers Seq scan',
      'Keep rows with a match in orders: compare pairs until the first match Nested loop semi-join',
      'Read every row of orders Seq scan',
    ]);
    expect(
      summary(
        play(
          notExists,
          'regions',
          'Read every row',
          'Match them in one pass',
          'Read every row',
          'Look each one up by customer_id, then status, staying in the index, until the first match',
        ),
      ),
    ).toEqual([
      'Read every row of regions Seq scan',
      'Join customers: match them in one pass Hash join',
      'Read every row of customers Seq scan',
      'Keep rows with no match in orders: look each one up by customer_id, then status, staying in the index, until the first match Index nested loop anti-join, index-only, through orders_customer_id_status_idx',
    ]);
  });

  it('keeps one row for each join value when the plan starts from the EXISTS', () => {
    expect(
      summary(play(exists, 'orders', 'Read every row', 'Look each one up by customer_id')),
    ).toEqual([
      'Read every row of orders Seq scan',
      'Keep one row of orders for each customer_id Unique',
      'Join customers: look each one up by customer_id Index nested loop through customers_pkey',
    ]);
  });

  it('names each column the rows are made unique on', () => {
    // The example joins customers.customer_id to orders.customer_id.
    const twoColumns: Level = {
      ...exists,
      joins: [
        ...exists.joins,
        {
          left: { table: 'orders', column: 'day' },
          right: { table: 'customers', column: 'tier' },
        },
      ],
    };
    const builder = play(twoColumns, 'orders', 'Read every row', 'Match them in one pass');
    tap(builder, 'Read every row');
    expect(summary(builder)[1]).toBe('Keep one row of orders for each customer_id and day Unique');
  });
});

describe('renderPlanBuilder with a GROUP BY (ADR 0009)', () => {
  const grouped = JSON.parse(readFileSync('tests/fixtures/group-by-level.json', 'utf8')) as Level;
  // authors is stored in order of author_id, the join column.
  const joined = (keys: readonly GroupKey[], change: Partial<Level> = {}): Level => ({
    ...example,
    orderBy: null,
    groupBy: { keys, aggregates: [{ fn: 'count' }], ordered: true },
    ...change,
  });
  const authorId: GroupKey = { table: 'authors', column: 'author_id' };
  const HASH = 'Put each row in its group’s bucket, then sort the groups';
  const SORT = 'Sort the rows, then count each run';
  const IN_ORDER = 'Count each run, the rows already come in order';
  const answers = (builder: HTMLElement): string[] => screen(builder).slice(2);
  const play = (level: Level, ...what: string[]): HTMLElement => {
    const builder = renderPlanBuilder(level);
    for (const answer of what) tap(builder, answer);
    return builder;
  };

  it('asks how to group the rows, with the group, the Optimizer’s guess and both ways', () => {
    const onChange = vi.fn<(plan: Plan | null) => void>();
    const builder = renderPlanBuilder(grouped, onChange, new Map(), 75_000);
    tap(builder, 'Read every row');
    expect(screen(builder)).toEqual([
      'Question 2',
      'How do you group the rows?',
      `( ) ${SORT} Sort, then group aggregate`,
      `( ) ${HASH} Hash aggregate, then sort`,
    ]);
    expect(
      [...(builder.querySelector('.answers')?.parentElement?.children ?? [])].slice(0, 2).map(text),
    ).toEqual(['One group for each orders.customer_id.', 'The Optimizer guesses 75,000 groups']);
    expect(onChange).toHaveBeenLastCalledWith(null);
    tap(builder, HASH);
    expect(summary(builder)).toEqual([
      'Read every row of orders Seq scan',
      'Group the rows by orders.customer_id: put each row in its group’s bucket, then sort the groups Hash aggregate, then sort',
    ]);
    expect(onChange).toHaveBeenLastCalledWith({
      first: { table: 'orders', access: 'seq' },
      steps: [],
      aggregate: 'hash',
    });
  });

  it('leaves out a guess it does not have, and adds nothing to the other questions', () => {
    const builder = renderPlanBuilder(grouped, undefined, new Map(), null);
    expect(text(builder.querySelector('h3'))).toBe('How do you read orders?');
    expect(builder.querySelector('.answers')?.previousElementSibling).toBeNull();
    tap(builder, 'Read every row');
    expect(builder.querySelector('.guess')).toBeNull();
    const guessed = renderPlanBuilder(grouped, undefined, new Map(), 1);
    expect(guessed.querySelector('.guess')).toBeNull();
    tap(guessed, 'Read every row');
    expect(text(guessed.querySelector('.guess'))).toBe('The Optimizer guesses 1 group');
  });

  it('says when the rows already come in order of the group', () => {
    const builder = play(grouped, 'Stay in the index: jump by customer_id');
    expect(answers(builder)).toEqual([
      `( ) ${IN_ORDER} Group aggregate`,
      `( ) ${HASH} Hash aggregate, then sort`,
    ]);
    tap(builder, IN_ORDER);
    expect(summary(builder)[1]).toBe(
      'Group the rows by orders.customer_id: count each run, the rows already come in order Group aggregate',
    );
  });

  it('changes the words, and keeps the answer, when an earlier answer changes', () => {
    const onChange = vi.fn<(plan: Plan | null) => void>();
    const builder = renderPlanBuilder(grouped, onChange);
    tap(builder, 'Stay in the index: jump by customer_id');
    tap(builder, IN_ORDER);
    click(builder, '.link-button', 'Change your plan');
    expect(answers(builder)[0]).toBe(`(x) ${IN_ORDER} Group aggregate`);
    click(builder, '.back-button', 'Back');
    tap(builder, 'Read every row');
    // The same aggregate now needs a sort, and the player sees it before the review.
    expect(answers(builder)).toEqual([
      `(x) ${SORT} Sort, then group aggregate`,
      `( ) ${HASH} Hash aggregate, then sort`,
    ]);
    expect(onChange).toHaveBeenLastCalledWith(null);
    click(builder, '.run-button', 'Next');
    expect(summary(builder)[1]).toBe(
      'Group the rows by orders.customer_id: sort the rows, then count each run Sort, then group aggregate',
    );
    expect(onChange).toHaveBeenLastCalledWith({
      first: { table: 'orders', access: 'seq' },
      steps: [],
      aggregate: 'sorted',
    });
  });

  it('asks after the last join, and follows a change of the join and of the join order', () => {
    const builder = play(joined([authorId]), 'authors', 'Read every row', 'Look each one up');
    expect(screen(builder)[1]).toBe('How do you group the rows?');
    // An index nested loop keeps the stored order of authors.
    tap(builder, IN_ORDER);
    expect(summary(builder)).toEqual([
      'Read every row of authors Seq scan',
      'Join books: look each one up Index nested loop through books_author_id_idx',
      'Group the rows by authors.author_id: count each run, the rows already come in order Group aggregate',
    ]);
    const back = (times: number): void => {
      click(builder, '.link-button', 'Change your plan');
      for (let i = 0; i < times; i += 1) click(builder, '.back-button', 'Back');
    };
    // A hash join asks one more question and keeps no order.
    back(1);
    tap(builder, 'Match them in one pass');
    tap(builder, 'Read every row');
    expect(answers(builder)[0]).toBe(`(x) ${SORT} Sort, then group aggregate`);
    click(builder, '.run-button', 'Next');
    expect(summary(builder).at(-1)).toContain('sort the rows, then count each run');
    // The other join order: books is in no order of author_id.
    back(4);
    expect(screen(builder)[1]).toBe('Which table do you start with?');
    tap(builder, 'books');
    tap(builder, 'Read every row');
    tap(builder, 'Look each one up');
    expect(answers(builder)[0]).toBe(`(x) ${SORT} Sort, then group aggregate`);
    // A merge join returns the rows in order of the join column.
    click(builder, '.back-button', 'Back');
    tap(builder, 'Sort both sides and zip them');
    click(builder, '.run-button', 'Next');
    expect(answers(builder)[0]).toBe(`(x) ${IN_ORDER} Group aggregate`);
  });

  it('names two keys from two tables, and a key divided by a number', () => {
    const level = joined([
      { table: 'authors', column: 'country' },
      { table: 'books', column: 'book_id', divideBy: 1000 },
    ]);
    const builder = play(level, 'authors', 'Read every row', 'Look each one up');
    expect(text(builder.querySelector('.answers')?.previousElementSibling)).toBe(
      'One group for each authors.country and books.book_id / 1000.',
    );
    tap(builder, HASH);
    expect(summary(builder).at(-1)).toBe(
      'Group the rows by authors.country and books.book_id / 1000: put each row in its group’s bucket, then sort the groups Hash aggregate, then sort',
    );
  });

  it('disables the way that a lock forbids', () => {
    const onChange = vi.fn<(plan: Plan | null) => void>();
    const builder = renderPlanBuilder(
      { ...grouped, locks: [{ kind: 'aggregate', method: 'hash' }] },
      onChange,
    );
    tap(builder, 'Read every row');
    expect(answers(builder)).toEqual([
      `( ) locked ${SORT} Sort, then group aggregate Locked by this level`,
      `(x) ${HASH} Hash aggregate, then sort`,
    ]);
    click(builder, '.run-button', 'Next');
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ aggregate: 'hash' }));
  });
});
