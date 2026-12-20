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
  type Index,
  type Level,
  type Plan,
  type Scan,
  type Step,
} from '../engine/index.ts';
import { el, type Child } from './dom.ts';
import { formatCount } from './format.ts';
import { columnsInOrder, findIndex, scanName } from './index-words.ts';
import { candidates, choices, type Question } from './plan-choices.ts';

const code = (text: string): HTMLElement => el('code', {}, text);

type ScanJoin = 'hash' | 'nestedLoop' | 'merge';

/** Each join method in plain words, then its database name. */
const METHODS: Readonly<Record<ScanJoin, readonly [string, string]>> = {
  hash: ['Match them in one pass', 'Hash join'],
  merge: ['Sort both sides and zip them', 'Merge join'],
  nestedLoop: ['Compare every pair', 'Nested loop'],
};

function title({ kind, table, step }: Question): Child[] {
  switch (kind) {
    case 'start':
      return ['Which table do you start with?'];
    case 'next':
      return [step === 1 ? 'Which table do you join to it?' : 'Which table do you join next?'];
    case 'access':
      return ['How do you read ', code(table), '?'];
    case 'method':
      return ['How do you join ', code(table), '?'];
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

const lookupTerm = (index: Index): Child[] => [
  `Index nested loop${index.covers === true ? ', index-only,' : ''} through `,
  code(index.name),
];

/** How a table is read, as a line. */
const reading = (level: Level, scan: Scan): Child[] =>
  scan.access === 'seq'
    ? line(['Read every row of ', code(scan.table)], ['Seq scan'])
    : indexReading(findIndex(level, scan.index), scan.table);

const rows = (n: number): string => `${formatCount(n)} ${n === 1 ? 'row' : 'rows'}`;

function answer(
  level: Level,
  guesses: ReadonlyMap<string, number>,
  { kind }: Question,
  value: string,
): Child[] {
  if (kind === 'start' || kind === 'next') {
    const guess = guesses.get(value);
    return [
      el('span', { class: 'what' }, code(value)),
      ' ',
      el(
        'span',
        { class: 'term' },
        rows(level.tables.find(({ name }) => name === value)?.rows ?? 0),
      ),
      ...(guess === undefined
        ? []
        : [' ', el('span', { class: 'guess' }, `The Optimizer guesses ${rows(guess)} match`)]),
    ];
  }
  const [prefix, index = ''] = value.split(':');
  if (prefix === 'seq') return line(['Read every row'], ['Seq scan']);
  if (prefix === 'index') return indexReading(findIndex(level, index));
  if (prefix === 'indexNestedLoop') {
    const through = findIndex(level, index);
    return line(['Look each one up', ...lookup(through)], lookupTerm(through));
  }
  const [what, term] = METHODS[value as ScanJoin];
  return line([what], [term]);
}

/** A join step of the plan, as one or two lines. */
const joining = (level: Level, step: Step): HTMLElement[] => {
  if (step.join === 'indexNestedLoop') {
    const through = findIndex(level, step.index);
    return [
      el(
        'li',
        {},
        ...line(
          ['Join ', code(step.table), ': look each one up', ...lookup(through)],
          lookupTerm(through),
        ),
      ),
    ];
  }
  const [what, term] = METHODS[step.join];
  return [
    el('li', {}, ...line(['Join ', code(step.scan.table), `: ${what.toLowerCase()}`], [term])),
    el('li', {}, ...reading(level, step.scan)),
  ];
};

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
 * Optimizer's row estimates, by table.
 */
export function renderPlanBuilder(
  level: Level,
  onChange: (plan: Plan | null) => void = () => undefined,
  guesses: ReadonlyMap<string, number> = new Map(),
): HTMLElement {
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
      heading.replaceChildren(...title(question));
      body.replaceChildren(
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
          ...plan.steps.flatMap((s) => joining(level, s)),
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
