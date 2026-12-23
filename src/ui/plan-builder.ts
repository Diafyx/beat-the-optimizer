/**
 * The plan builder: one question per screen, answered with big buttons in
 * plain words, the database term underneath. Tapping an answer moves to the
 * next question; Back goes to the previous one. A question with a single
 * answer and nothing locked is answered without asking. When the plan is
 * complete, a review screen lists it.
 */
import {
  indexColumns,
  isSkipScan,
  planStream,
  type AggregateMethod,
  type GroupBy,
  type Index,
  type Level,
  type Plan,
  type Scan,
  type Step,
  type Subquery,
} from '../engine/index.ts';
import { el, type Child } from './dom.ts';
import { formatCount } from './format.ts';
import { groupCount, groupWords, keyNames } from './group-words.ts';
import { columnsInOrder, findIndex, scanName } from './index-words.ts';
import { candidates, choices, type Question } from './plan-choices.ts';
import { KEYWORDS, joinName, subqueryOf } from './subquery-words.ts';

const code = (text: string): HTMLElement => el('code', {}, text);

type ScanJoin = 'hash' | 'nestedLoop' | 'merge';

/** Each join method in plain words. */
const METHODS: Readonly<Record<ScanJoin, string>> = {
  hash: 'Match them in one pass',
  merge: 'Sort both sides and zip them',
  nestedLoop: 'Compare every pair',
};

/**
 * A join method in plain words. Into the table of a subquery, a nested loop
 * stops at the first match (ADR 0008, rule 3).
 */
const methodWords = (method: ScanJoin, subquery: Subquery | undefined): string =>
  method === 'nestedLoop' && subquery !== undefined
    ? 'Compare pairs until the first match'
    : METHODS[method];

/** After "look each one up": into the table of a subquery, it stops at the first match. */
const untilFirstMatch = (subquery: Subquery | undefined): string[] =>
  subquery === undefined ? [] : [', until the first match'];

function title(level: Level, { kind, table, step }: Question): Child[] {
  switch (kind) {
    case 'start':
      return ['Which table do you start with?'];
    case 'next':
      return [step === 1 ? 'Which table do you join to it?' : 'Which table do you join next?'];
    case 'access':
      return ['How do you read ', code(table), '?'];
    case 'method':
      return subqueryOf(level, table) === undefined
        ? ['How do you join ', code(table), '?']
        : ['How do you look for a match in ', code(table), '?'];
    case 'aggregate':
      return ['How do you group the rows?'];
  }
}

/** A line of an answer or of the plan: what it does, and what the database calls it. */
const line = (what: readonly Child[], term: readonly Child[]): Child[] => [
  el('span', { class: 'what' }, ...what),
  ' ',
  el('span', { class: 'term' }, ...term),
];

/**
 * How an index is read, as a line. The query decides it (ADR 0007, rule 1): the
 * scan jumps to the rows, or skips from one value of the first column to the
 * next, and it stays in the index if the index has every column needed. The
 * review names the `table`; in a question, the title already does.
 */
function indexReading(index: Index, table?: string): Child[] {
  const skips = isSkipScan(index);
  const indexOnly = index.covers === true;
  const of = table === undefined ? [] : [' of ', code(table)];
  const columns = indexColumns(index).map(code);
  const term = [`${scanName(skips, indexOnly)} on `, code(index.name)];
  if (indexOnly) {
    const how = skips
      ? ['skip through each ', ...columns.slice(0, 1), ' to find ', ...columns.slice(1)]
      : ['jump by ', ...columnsInOrder(index)];
    return line(['Stay in the index', ...of, ': ', ...how], term);
  }
  if (skips) {
    return line(
      ['Skip through each ', ...columns.slice(0, 1), ...of, ' to find ', ...columns.slice(1)],
      term,
    );
  }
  const jump = table === undefined ? ['Jump to rows'] : ['Jump into ', code(table)];
  return line([...jump, ' by ', ...columnsInOrder(index)], term);
}

/**
 * How an index nested loop uses its index, after "look each one up". Only a
 * level with two-column indexes says more, and there every index has `covers`.
 */
const lookup = (index: Index): Child[] =>
  index.covers === undefined
    ? []
    : [' by ', ...columnsInOrder(index), ...(index.covers ? [', staying in the index'] : [])];

const lookupTerm = (index: Index, subquery: Subquery | undefined): Child[] => [
  `${joinName('indexNestedLoop', subquery)}${index.covers === true ? ', index-only,' : ''} through `,
  code(index.name),
];

/** How a table is read, as a line. */
const reading = (level: Level, scan: Scan): Child[] =>
  scan.access === 'seq'
    ? line(['Read every row of ', code(scan.table)], ['Seq scan'])
    : indexReading(findIndex(level, scan.index), scan.table);

const rows = (n: number): string => `${formatCount(n)} ${n === 1 ? 'row' : 'rows'}`;

/** A table's rows, and the subquery that reads it, such as `300 rows, in the EXISTS`. */
function tableSize(level: Level, name: string): string {
  const subquery = subqueryOf(level, name);
  const size = rows(level.tables.find((table) => table.name === name)?.rows ?? 0);
  return subquery === undefined ? size : `${size}, in the ${KEYWORDS[subquery]}`;
}

/** How a plan groups its rows, as a line. The review begins it with a `lead`. */
const grouping = (level: Level, plan: Plan, lead: readonly Child[] = []): Child[] =>
  groupWords(level, plan).flatMap(({ what, term }) =>
    line(lead.length === 0 ? [what] : [...lead, what.toLowerCase()], [term]),
  );

/** Over the ways to group the rows: what a group is, and the Optimizer's guess of how many. */
const groupIntro = ({ keys }: GroupBy, guess: number | null): HTMLElement[] => [
  el('p', {}, 'One group for each ', ...keyNames(keys, ' and '), '.'),
  ...(guess === null
    ? []
    : [el('p', { class: 'guess' }, `The Optimizer guesses ${groupCount(guess)}`)]),
];

function answer(
  level: Level,
  guesses: ReadonlyMap<string, number>,
  { kind, table, soFar }: Question,
  value: string,
): Child[] {
  if (kind === 'aggregate') {
    return grouping(level, { ...soFar, aggregate: value as AggregateMethod });
  }
  if (kind === 'start' || kind === 'next') {
    const guess = guesses.get(value);
    return [
      el('span', { class: 'what' }, code(value)),
      ' ',
      el('span', { class: 'term' }, tableSize(level, value)),
      ...(guess === undefined
        ? []
        : [' ', el('span', { class: 'guess' }, `The Optimizer guesses ${rows(guess)} match`)]),
    ];
  }
  const [prefix, index = ''] = value.split(':');
  if (prefix === 'seq') return line(['Read every row'], ['Seq scan']);
  if (prefix === 'index') return indexReading(findIndex(level, index));
  const subquery = subqueryOf(level, table);
  if (prefix === 'indexNestedLoop') {
    const through = findIndex(level, index);
    return line(
      ['Look each one up', ...lookup(through), ...untilFirstMatch(subquery)],
      lookupTerm(through, subquery),
    );
  }
  const method = value as ScanJoin;
  return line([methodWords(method, subquery)], [joinName(method, subquery)]);
}

/** How a join step begins in the review: which table, and for a subquery, which rows it keeps. */
function joinLead(table: string, subquery: Subquery | undefined): Child[] {
  switch (subquery) {
    case undefined:
      return ['Join ', code(table)];
    case 'exists':
      return ['Keep rows with a match in ', code(table)];
    case 'notExists':
      return ['Keep rows with no match in ', code(table)];
  }
}

/** A join step of the plan, as one or two lines. */
const joining = (level: Level, step: Step): HTMLElement[] => {
  if (step.join === 'indexNestedLoop') {
    const through = findIndex(level, step.index);
    const subquery = subqueryOf(level, step.table);
    return [
      el(
        'li',
        {},
        ...line(
          [
            ...joinLead(step.table, subquery),
            ': look each one up',
            ...lookup(through),
            ...untilFirstMatch(subquery),
          ],
          lookupTerm(through, subquery),
        ),
      ),
    ];
  }
  const subquery = subqueryOf(level, step.scan.table);
  const what = methodWords(step.join, subquery).toLowerCase();
  return [
    el(
      'li',
      {},
      ...line(
        [...joinLead(step.scan.table, subquery), `: ${what}`],
        [joinName(step.join, subquery)],
      ),
    ),
    el('li', {}, ...reading(level, step.scan)),
  ];
};

/**
 * A plan that starts from the table of an EXISTS first keeps one of its rows
 * for each value of its join columns (ADR 0008, rule 5).
 */
function unique(level: Level, table: string): HTMLElement[] {
  if (subqueryOf(level, table) !== 'exists') return [];
  const columns = [
    ...new Set(
      level.joins
        .flatMap(({ left, right }) => [left, right])
        .filter((ref) => ref.table === table)
        .map(({ column }) => column),
    ),
  ];
  return [
    el(
      'li',
      {},
      ...line(
        [
          'Keep one row of ',
          code(table),
          ' for each ',
          ...columns.flatMap((column, i) => [...(i === 0 ? [] : [' and ']), code(column)]),
        ],
        ['Unique'],
      ),
    ),
  ];
}

/**
 * Whether the plan can stop at the query's LIMIT, from the shape of the plan
 * alone (ADR 0006, rules 2 and 3), so it gives nothing away.
 */
function stopping(level: Level, plan: Plan, limit: number): HTMLElement {
  const stream = planStream(level, plan);
  const has = `${formatCount(limit)} ${limit === 1 ? 'row' : 'rows'}`;
  const say = (lead: string, ...rest: Child[]): HTMLElement =>
    el('p', { class: 'stops' }, el('b', {}, lead), ' ', ...rest);
  if (stream === null) {
    return say(
      'It reads everything.',
      `It sorts every row for the ORDER BY before it returns the first, so it cannot stop at ${has}.`,
    );
  }
  if (stream.start.kind === 'sort') {
    return say(
      'It can stop early.',
      'It reads in full up to the sort for the merge join with ',
      code(stream.start.before),
      `. From there, it stops as soon as it has ${has}.`,
    );
  }
  return say('It can stop early.', `It stops as soon as it has ${has}.`);
}

/**
 * The builder for `level`. `onChange` gets the plan when the review screen
 * shows it, and null when the player leaves it. `guesses` are the
 * Optimizer's row estimates, by table, and `groupGuess` is its estimate of the
 * groups of a GROUP BY.
 */
export function renderPlanBuilder(
  level: Level,
  onChange: (plan: Plan | null) => void = () => undefined,
  guesses: ReadonlyMap<string, number> = new Map(),
  groupGuess: number | null = null,
): HTMLElement {
  const { groupBy } = level;
  const all = candidates(level);
  const chosen = new Map<string, string>();
  // Which asked question is on the screen; past the last one, the review.
  let position = 0;
  const step = el('p', { class: 'step' });
  const heading = el('h3', { id: 'builder-title', tabindex: '-1' });
  const body = el('div');
  const back = el('button', { type: 'button', class: 'back-button' }, 'Back');
  const next = el('button', { type: 'button', class: 'run-button' }, 'Next');
  const controls = el('div', { class: 'run-controls' }, back, next);

  const render = (focus: boolean): void => {
    const state = choices(level, chosen, all);
    const asked = state.questions.filter(({ options }) => options.length > 1);
    const question = asked[position];
    back.hidden = position === 0;
    controls.hidden = question === undefined;
    if (question !== undefined) {
      step.textContent = `Question ${String(position + 1)}`;
      heading.replaceChildren(...title(level, question));
      body.replaceChildren(
        ...(question.kind === 'aggregate' && groupBy !== undefined
          ? groupIntro(groupBy, groupGuess)
          : []),
        el(
          'div',
          { class: 'answers', role: 'group', 'aria-labelledby': 'builder-title' },
          ...question.options.map(({ value, enabled }) => {
            const button = el(
              'button',
              {
                type: 'button',
                class: 'answer',
                'aria-pressed': String(value === question.answer),
              },
              ...answer(level, guesses, question, value),
              ...(enabled ? [] : [' ', el('span', { class: 'locked' }, 'Locked by this level')]),
            );
            button.disabled = !enabled;
            button.addEventListener('click', () => {
              chosen.set(question.key, value);
              position += 1;
              render(true);
            });
            return button;
          }),
        ),
      );
      next.disabled = question.answer === null;
      onChange(null);
    } else if (state.plan !== null) {
      // Every question is answered, so the plan is complete.
      const { plan } = state;
      const change = el('button', { type: 'button', class: 'link-button' }, 'Change your plan');
      change.hidden = asked.length === 0;
      change.addEventListener('click', () => {
        position -= 1;
        render(true);
      });
      step.textContent = 'On the grid';
      heading.replaceChildren('Your plan');
      body.replaceChildren(
        el(
          'ol',
          { class: 'summary' },
          el('li', {}, ...reading(level, plan.first)),
          ...unique(level, plan.first.table),
          ...plan.steps.flatMap((s) => joining(level, s)),
          ...(groupBy === undefined
            ? []
            : [
                el(
                  'li',
                  {},
                  ...grouping(level, plan, [
                    'Group the rows by ',
                    ...keyNames(groupBy.keys, ' and '),
                    ': ',
                  ]),
                ),
              ]),
        ),
        ...(level.limit === undefined ? [] : [stopping(level, plan, level.limit)]),
        change,
      );
      onChange(plan);
    }
    // A new screen: move the focus to its title, so it is read out first.
    if (focus) heading.focus();
  };

  back.addEventListener('click', () => {
    position -= 1;
    render(true);
  });
  next.addEventListener('click', () => {
    position += 1;
    render(true);
  });
  render(false);
  return el(
    'section',
    { class: 'part builder', 'aria-labelledby': 'builder-title' },
    step,
    heading,
    body,
    controls,
  );
}
