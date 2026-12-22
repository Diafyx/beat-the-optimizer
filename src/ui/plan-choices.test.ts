import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { allowedByLocks, enumeratePlans, type Level, type Lock } from '../engine/index.ts';
import { LEVEL_IDS } from '../levels.ts';
import { candidates, choices } from './plan-choices.ts';

type Candidate = ReturnType<typeof candidates>[number];

const read = (path: string): Level => JSON.parse(readFileSync(path, 'utf8')) as Level;
const example = read('tests/fixtures/example-level.json');
const grouped = read('tests/fixtures/group-by-level.json');
const levels = LEVEL_IDS.map((id) => read(`levels/${id}.json`));

/** What the walk below reads from `choices`: every answer, and the plan or else the open question. */
const walked = ({ questions, plan }: ReturnType<typeof choices>) => ({
  answers: questions.map(({ key, answer }) => [key, answer]),
  open: plan === null ? questions.at(-1) : null,
  plan,
});

/**
 * Every plan the builder lets the player finish, by trying every enabled
 * option. A level of four tables has up to 50,000 plans, and starting every
 * call from all of them is too slow, so each branch passes on only the
 * candidates whose answers so far are the chosen ones. The answers, the open
 * question and the plan depend only on those. (The options of earlier
 * questions also list the other answers, which the walk does not read.) With
 * `compare`, each call is also made with every candidate, and what the walk
 * reads must agree.
 */
function buildable(level: Level, compare = false): string[] {
  const all = candidates(level);
  const plans: string[] = [];
  const walk = (chosen: ReadonlyMap<string, string>, left: readonly Candidate[]): void => {
    const result = choices(level, chosen, left);
    if (compare) expect(walked(result)).toEqual(walked(choices(level, chosen, all)));
    const { questions, plan } = result;
    if (plan !== null) {
      plans.push(JSON.stringify(plan));
      return;
    }
    const open = questions.at(-1);
    const k = questions.length - 1;
    for (const option of open?.options.filter(({ enabled }) => enabled) ?? []) {
      walk(
        new Map([...chosen, [open?.key ?? '', option.value]]),
        left.filter((candidate) => candidate.answers[k]?.value === option.value),
      );
    }
  };
  walk(new Map(), all);
  return plans;
}

const allowed = (level: Level): string[] =>
  enumeratePlans(level)
    .filter((plan) => allowedByLocks(level, plan))
    .map((plan) => JSON.stringify(plan));

/** a – b – c – d: four tables in a chain, with an index on two join columns. */
const chain: Level = {
  ...example,
  tables: ['a', 'b', 'c', 'd'].map((name, i) => ({
    name,
    rows: 10,
    filter: null,
    storedOrder: null,
    columns: ['id', 'up'].map((column) => ({ name: column, type: 'integer', stats: null })),
    indexes: i % 2 === 1 ? [{ name: `${name}_up_idx`, column: 'up' }] : [],
  })),
  joins: ['b', 'c', 'd'].map((name, i) => ({
    left: { table: ['a', 'b', 'c'][i] ?? '', column: 'id' },
    right: { table: name, column: 'up' },
  })),
  orderBy: null,
  locks: [],
};

const locked: [string, Lock[]][] = [
  ['a join method', [{ kind: 'joinMethod', method: 'hash' }]],
  ['an access path', [{ kind: 'access', scan: { table: 'books', access: 'seq' } }]],
  ['a join order', [{ kind: 'joinOrder', tables: ['books', 'authors'] }]],
];

describe('choices', () => {
  it.each(levels.map((level) => [level.id, level] as const))(
    'in %s builds every plan in the plan space, each once',
    (_, level) => {
      const built = buildable(level);
      expect(built.sort()).toEqual(allowed(level).sort());
      expect(new Set(built).size).toBe(built.length);
    },
  );

  it('builds every plan of a four-table chain, each once', () => {
    const built = buildable(chain, true);
    expect(built.length).toBeGreaterThan(100);
    expect(built.sort()).toEqual(allowed(chain).sort());
    expect(new Set(built).size).toBe(built.length);
  });

  it('builds exactly the plans that a join order lock of four tables allows', () => {
    const level: Level = { ...chain, locks: [{ kind: 'joinOrder', tables: ['b', 'a', 'c', 'd'] }] };
    const built = buildable(level, true);
    expect(built.length).toBeGreaterThan(0);
    expect(built.length).toBeLessThan(enumeratePlans(level).length);
    expect(built.sort()).toEqual(allowed(level).sort());
  });

  it.each(locked)('builds exactly the plans that %s allows', (_, locks) => {
    const level = { ...example, locks };
    const built = buildable(level, true);
    expect(built.length).toBeLessThan(enumeratePlans(level).length);
    expect(built.sort()).toEqual(allowed(level).sort());
  });

  /** Two tables, with a GROUP BY on a key of each. */
  const joinedGroups: Level = {
    ...example,
    orderBy: null,
    groupBy: {
      keys: [
        { table: 'authors', column: 'country' },
        { table: 'books', column: 'author_id' },
      ],
      aggregates: [{ fn: 'count' }],
      ordered: true,
    },
  };

  it.each<[string, Level]>([
    ['of one table', grouped],
    ['of two tables', joinedGroups],
    [
      'locked to a hash aggregate',
      { ...joinedGroups, locks: [{ kind: 'aggregate', method: 'hash' }] },
    ],
    [
      'with a locked join and a locked aggregate',
      {
        ...joinedGroups,
        locks: [
          { kind: 'joinMethod', method: 'merge' },
          { kind: 'aggregate', method: 'sorted' },
        ],
      },
    ],
  ])('builds every plan of a GROUP BY %s, each once, and no other', (_, level) => {
    const built = buildable(level, true);
    expect(built.length).toBeGreaterThan(0);
    expect(built.sort()).toEqual(allowed(level).sort());
    expect(new Set(built).size).toBe(built.length);
  });

  it('asks last how to group the rows, with the plan so far', () => {
    const chosen = new Map([
      ['start', 'authors'],
      ['access:authors', 'seq'],
      ['method:books', 'indexNestedLoop:books_author_id_idx'],
    ]);
    const { questions, plan } = choices(joinedGroups, chosen);
    expect(plan).toBeNull();
    const last = questions.at(-1);
    expect(last).toMatchObject({
      kind: 'aggregate',
      key: 'aggregate',
      table: '',
      step: 1,
      options: [
        { value: 'sorted', enabled: true },
        { value: 'hash', enabled: true },
      ],
      answer: null,
    });
    const joins = {
      first: { table: 'authors', access: 'seq' },
      steps: [{ join: 'indexNestedLoop', table: 'books', index: 'books_author_id_idx' }],
    };
    expect(last?.soFar).toMatchObject(joins);
    expect(choices(joinedGroups, new Map([...chosen, ['aggregate', 'hash']])).plan).toEqual({
      ...joins,
      aggregate: 'hash',
    });
  });

  it('starts by asking for the first table, then how it is read', () => {
    const { questions, plan } = choices(example, new Map());
    expect(plan).toBeNull();
    expect(questions).toHaveLength(1);
    expect(questions[0]).toMatchObject({ kind: 'start', key: 'start', answer: null });
    expect(questions[0]?.options).toEqual([
      { value: 'authors', enabled: true },
      { value: 'books', enabled: true },
    ]);
    const next = choices(example, new Map([['start', 'books']])).questions[1];
    expect(next).toMatchObject({ kind: 'access', key: 'access:books', table: 'books', step: 0 });
    expect(next?.options.map(({ value }) => value)).toEqual([
      'seq',
      'index:books_pkey',
      'index:books_author_id_idx',
    ]);
  });

  it('answers a question with one enabled option by itself', () => {
    // authors is the only table left to join to books.
    const { questions } = choices(
      example,
      new Map([
        ['start', 'books'],
        ['access:books', 'seq'],
      ]),
    );
    expect(questions[2]).toMatchObject({
      kind: 'next',
      key: 'next:1',
      table: 'authors',
      step: 1,
      options: [{ value: 'authors', enabled: true }],
      answer: 'authors',
    });
    expect(questions[3]).toMatchObject({ kind: 'method', table: 'authors', answer: null });
    expect(questions[3]?.options.map(({ value }) => value)).toEqual([
      'hash',
      'nestedLoop',
      'merge',
      'indexNestedLoop:authors_pkey',
    ]);
  });

  it('shows locked options disabled and never picks them', () => {
    const level = { ...example, locks: [{ kind: 'joinMethod', method: 'merge' } as const] };
    const chosen = new Map([
      ['start', 'authors'],
      ['access:authors', 'seq'],
      ['method:books', 'hash'],
    ]);
    const { questions } = choices(level, chosen);
    const method = questions.find(({ kind }) => kind === 'method');
    expect(method?.options).toEqual([
      { value: 'hash', enabled: false },
      { value: 'nestedLoop', enabled: false },
      { value: 'merge', enabled: true },
      { value: 'indexNestedLoop:books_author_id_idx', enabled: false },
    ]);
    expect(method?.answer).toBe('merge');
  });

  it('keeps later answers that still fit when an earlier one changes', () => {
    const chosen = new Map([
      ['start', 'authors'],
      ['access:authors', 'seq'],
      ['method:books', 'hash'],
      ['access:books', 'seq'],
    ]);
    const before = choices(example, chosen).plan;
    const after = choices(example, new Map([...chosen, ['access:authors', 'index:authors_pkey']]));
    expect(before?.first).toEqual({ table: 'authors', access: 'seq' });
    expect(after.plan).toEqual({
      first: { table: 'authors', access: 'index', index: 'authors_pkey' },
      steps: [{ join: 'hash', scan: { table: 'books', access: 'seq' } }],
    });
  });

  it('asks no access question for the inner table of an index nested loop', () => {
    const { questions, plan } = choices(
      example,
      new Map([
        ['start', 'authors'],
        ['access:authors', 'seq'],
        ['method:books', 'indexNestedLoop:books_author_id_idx'],
        ['access:books', 'seq'],
      ]),
    );
    expect(questions.map(({ key }) => key)).toEqual([
      'start',
      'access:authors',
      'next:1',
      'method:books',
    ]);
    expect(plan?.steps).toEqual([
      { join: 'indexNestedLoop', table: 'books', index: 'books_author_id_idx' },
    ]);
  });

  it('ignores an answer that is not an option', () => {
    const { questions, plan } = choices(example, new Map([['start', 'publishers']]));
    expect(questions).toHaveLength(1);
    expect(questions[0]?.answer).toBeNull();
    expect(plan).toBeNull();
  });
});
