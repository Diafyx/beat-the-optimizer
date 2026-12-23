/**
 * The view of a level before it is played: what docs/level-format.md lets the
 * player see. It never reads `cardinalities`, `optimizer`, `costs` or
 * `explanation`, which give away the answer.
 */
import type {
  Column,
  ColumnStats,
  JoinMethod,
  JoinPredicate,
  Level,
  Lock,
  StatisticsObject,
  Table,
} from '../engine/index.ts';
import { el, type Child } from './dom.ts';
import {
  formatCorrelation,
  formatCount,
  formatDegree,
  formatShare,
  formatValue,
} from './format.ts';
import { columnsInOrder } from './index-words.ts';
import { KEYWORDS, subqueryOf } from './subquery-words.ts';

const METHODS: Readonly<Record<JoinMethod, string>> = {
  hash: 'a hash join',
  nestedLoop: 'a nested loop',
  merge: 'a merge join',
  indexNestedLoop: 'an index nested loop',
};

/** A list of combinations longer than this starts closed. */
const LONG_LIST = 10;

const code = (text: string): HTMLElement => el('code', {}, text);

/** Items in code type, with `last` before the last one, such as `city, country and currency`. */
const codes = (items: readonly string[], last = ', '): Child[] =>
  items.flatMap((item, i) => [
    ...(i === 0 ? [] : [i === items.length - 1 ? last : ', ']),
    code(item),
  ]);

function section(title: string, ...children: readonly Node[]): HTMLElement {
  return el('section', { class: 'part' }, el('h3', {}, title), ...children);
}

/** A section that folds away, so the question is on the first screen of a phone. */
function fold(title: string, ...children: readonly Node[]): HTMLElement {
  return el('details', { class: 'part' }, el('summary', {}, el('h3', {}, title)), ...children);
}

function list(items: readonly (readonly (Node | string)[])[]): HTMLElement {
  return el('ul', {}, ...items.map((item) => el('li', {}, ...item)));
}

/** What each value or combination is, with its shares of the rows. */
function shares(
  caption: readonly Child[],
  heads: readonly (readonly Child[])[],
  rows: readonly (readonly Child[])[][],
): HTMLElement {
  return el(
    'table',
    {},
    el('caption', {}, ...caption),
    el('thead', {}, el('tr', {}, ...heads.map((head) => el('th', { scope: 'col' }, ...head)))),
    el(
      'tbody',
      {},
      ...rows.map((cells) => el('tr', {}, ...cells.map((cell) => el('td', {}, ...cell)))),
    ),
  );
}

const facts = (all: readonly (readonly [string, Child])[]): HTMLElement =>
  el('dl', {}, ...all.flatMap(([term, value]) => [el('dt', {}, term), el('dd', {}, value)]));

/** A one-line summary of a table: its rows and how they are stored. */
function storage({ rows, storedOrder }: Table): HTMLElement {
  return el(
    'p',
    {},
    `${formatCount(rows)} rows, `,
    ...(storedOrder === null
      ? ['in no particular order.']
      : ['stored in order of ', code(storedOrder), '.']),
  );
}

function stats(
  column: string,
  { nullFraction, distinct, mostCommon, histogram, correlation }: ColumnStats,
): HTMLElement {
  const first = histogram[0];
  const last = histogram.at(-1);
  return el(
    'div',
    { class: 'stats' },
    el('h5', {}, 'Statistics on ', code(column)),
    facts([
      ['Distinct values', formatCount(distinct)],
      ['Nulls', formatShare(nullFraction)],
      ...(correlation === null
        ? []
        : [['Correlation with the stored order', formatCorrelation(correlation)] as const]),
    ]),
    ...(mostCommon.length === 0
      ? []
      : [
          shares(
            ['Most common values'],
            [['Value'], ['Share of rows']],
            mostCommon.map(({ value, frequency }) => [
              [code(formatValue(value))],
              [formatShare(frequency)],
            ]),
          ),
        ]),
    ...(first === undefined || last === undefined
      ? []
      : [
          el(
            'p',
            {},
            `The other values are split into ${formatCount(histogram.length - 1)} ranges with the same number of rows, from `,
            code(formatValue(first)),
            ' to ',
            code(formatValue(last)),
            '.',
          ),
        ]),
  );
}

/** The most common combinations; a long list folds away under its size. */
function combinations(
  columns: readonly string[],
  mostCommon: NonNullable<StatisticsObject['mostCommon']>,
): HTMLElement {
  const shown = shares(
    [
      'Most common combinations (mcv)',
      el(
        'p',
        {},
        'The base share is what PostgreSQL would assume without this list: the share of each value on its own, multiplied together.',
      ),
    ],
    [codes(columns), ['Share of rows'], ['Base share']],
    mostCommon.map(({ values, frequency, baseFrequency }) => [
      codes(values.map(formatValue)),
      [formatShare(frequency)],
      [formatShare(baseFrequency)],
    ]),
  );
  if (mostCommon.length <= LONG_LIST) return shown;
  const covered = mostCommon.reduce((sum, { frequency }) => sum + frequency, 0);
  return el(
    'details',
    { class: 'part' },
    el(
      'summary',
      {},
      `The ${formatCount(mostCommon.length)} most common combinations, which cover ${formatShare(covered)} of the rows`,
    ),
    shown,
  );
}

/** What PostgreSQL knows about two or three columns together (ADR 0010, rule 4). */
function together({
  name,
  columns,
  kinds,
  target,
  dependencies,
  mostCommon,
}: StatisticsObject): HTMLElement {
  return el(
    'div',
    { class: 'stats' },
    el('h5', {}, 'Statistics on ', ...codes(columns, ' and '), ' together'),
    facts([
      ['Extended statistics', code(name)],
      ['Kinds', kinds.join(', ')],
      ...(target === null ? [] : [['Statistics target', formatCount(target)] as const]),
    ]),
    ...(target === null || mostCommon === null
      ? []
      : [el('p', {}, 'The target is the most combinations the list below can hold.')]),
    ...(dependencies === null
      ? []
      : [
          el('p', { class: 'label' }, 'How far columns decide each other (dependencies)'),
          dependencies.length === 0
            ? el('p', {}, 'None.')
            : list(
                dependencies.map(({ from, to, degree }) => [
                  'When ',
                  ...codes(from, ' and '),
                  from.length === 1 ? ' is known, ' : ' are known, ',
                  code(to),
                  ` follows in ${formatShare(degree)} of rows.`,
                  el('div', { class: 'term' }, `Degree ${formatDegree(degree)}`),
                ]),
              ),
        ]),
    ...(mostCommon === null ? [] : [combinations(columns, mostCommon)]),
  );
}

function table(t: Table): HTMLElement {
  const withStats = t.columns.filter(
    (column): column is Column & { stats: ColumnStats } => column.stats !== null,
  );
  return el(
    'section',
    { class: 'table', 'aria-labelledby': `table-${t.name}` },
    el('h4', { id: `table-${t.name}` }, code(t.name)),
    storage(t),
    ...(t.subquery === undefined
      ? []
      : [el('p', {}, 'Read only in the ', code(KEYWORDS[t.subquery]), '.')]),
    ...(t.filter === null ? [] : [el('p', {}, 'Filter: ', code(t.filter))]),
    el('p', { class: 'label' }, 'Columns'),
    list(t.columns.map(({ name, type }) => [code(name), ` ${type}`])),
    el('p', { class: 'label' }, 'Indexes'),
    t.indexes.length === 0
      ? el('p', {}, 'None.')
      : list(t.indexes.map((index) => [code(index.name), ' on ', ...columnsInOrder(index)])),
    ...withStats.map((column) => stats(column.name, column.stats)),
    ...(t.statistics ?? []).map(together),
  );
}

function lock(item: Lock): (Node | string)[] {
  switch (item.kind) {
    case 'joinOrder':
      return [
        'The tables are joined in this order: ',
        ...item.tables.flatMap((name, i) => [...(i === 0 ? [] : [', then ']), code(name)]),
        '.',
      ];
    case 'joinMethod':
      return [`Every join is ${METHODS[item.method]}.`];
    case 'access':
      return item.scan.access === 'seq'
        ? [code(item.scan.table), ' is read with a seq scan.']
        : [code(item.scan.table), ' is read through ', code(item.scan.index), '.'];
    case 'aggregate':
      return [
        `The rows are grouped with a ${item.method === 'hash' ? 'hash aggregate' : 'group aggregate'}.`,
      ];
  }
}

/** What the query's LIMIT means for a plan, in plain words (ADR 0006). */
function limit(rows: number, orderBy: Level['orderBy']): HTMLElement[] {
  const count = formatCount(rows);
  return [
    el(
      'p',
      {},
      ...(orderBy === null
        ? [
            `The query returns any ${count} ${rows === 1 ? 'row' : 'rows'}. A plan stops as soon as it has ${count}.`,
          ]
        : [
            `The query returns ${rows === 1 ? 'the first row' : `the first ${count} rows`} in order of `,
            code(`${orderBy.table}.${orderBy.column}`),
            `. A plan whose rows come out in that order stops as soon as it has ${count}.`,
          ]),
    ),
    el(
      'p',
      {},
      'A sort, the hashed side of a hash join and the inner side of a nested loop still read all of their input first.',
    ),
  ];
}

const ref = ({ table: name, column }: { table: string; column: string }): string =>
  `${name}.${column}`;

/**
 * A join of the query. A join into the table of a subquery also says which
 * rows of the other table it keeps (ADR 0008, rule 2).
 */
function join(level: Level, { left, right }: JoinPredicate): (Node | string)[] {
  const predicate = code(`${ref(left)} = ${ref(right)}`);
  // A subquery's table is joined to a table outside it (ADR 0008, rule 1).
  const inLeft = subqueryOf(level, left.table);
  const subquery = inLeft ?? subqueryOf(level, right.table);
  if (subquery === undefined) return [predicate];
  const outer = inLeft === undefined ? left.table : right.table;
  return [
    predicate,
    ', in the ',
    code(KEYWORDS[subquery]),
    ': each row of ',
    code(outer),
    subquery === 'exists' ? ' with a match is kept once.' : ' with no match is kept.',
  ];
}

/** The level's story, query, tables, joins, limit and locks. */
export function renderLevel(level: Level): HTMLElement {
  return el(
    'article',
    { class: 'level', 'aria-labelledby': 'level-title' },
    el('h2', { id: 'level-title' }, level.title),
    ...level.story.map((paragraph) => el('p', { class: 'story' }, paragraph)),
    fold('The query', el('pre', { class: 'sql' }, code(level.sql))),
    fold(level.tables.length === 1 ? 'The table' : 'The tables', ...level.tables.map(table)),
    ...(level.joins.length === 0
      ? []
      : [fold('Joins', list(level.joins.map((predicate) => join(level, predicate))))]),
    ...(level.orderBy === null
      ? []
      : [
          fold(
            'Order',
            el('p', {}, 'The result is sorted by ', code(ref(level.orderBy)), ', ascending.'),
          ),
        ]),
    ...(level.limit === undefined ? [] : [fold('Limit', ...limit(level.limit, level.orderBy))]),
    ...(level.locks.length === 0
      ? []
      : [section('Fixed for this level', list(level.locks.map(lock)))]),
  );
}
