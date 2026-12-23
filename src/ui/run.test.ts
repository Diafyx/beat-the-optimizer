// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { planCost, type Level, type Plan } from '../engine/index.ts';
import { LEVEL_IDS } from '../levels.ts';
import { formatRatio } from './format.ts';
import { describeMiss, worstMiss } from './reveal.ts';
import { MAX_RUNS, renderRun, stopNote, timesBest } from './run.ts';

const readFile = (file: string): Level => JSON.parse(readFileSync(file, 'utf8')) as Level;
const read = (id: string): Level => readFile(`levels/${id}.json`);
const text = (node: Element | null | undefined): string =>
  (node?.textContent ?? '').replace(/\s+/g, ' ').trim();

const instant = { reducedMotion: () => true };

/** The result table as [plan, cost, times best] rows. */
const costs = (element: HTMLElement): string[][] =>
  [...element.querySelectorAll('.costs tr')].map((row) => [...row.children].map(text));

function runPlan(level: Level, plan: Plan, options = instant): HTMLElement {
  const run = renderRun(level, options);
  run.setPlan(plan);
  run.element.querySelector('button')?.click();
  return run.element;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('timesBest', () => {
  it('writes a cost as a multiple of the best', () => {
    expect(timesBest(241_332, 100_000)).toBe('2.41× best');
    expect(timesBest(6600, 6600)).toBe('1× best');
    expect(timesBest(0, 0)).toBe('0× best');
  });
});

describe('renderRun', () => {
  it('is hidden and cannot run until the plan is finished', () => {
    const run = renderRun(read('needle'), instant);
    const button = run.element.querySelector('button');
    const controls = run.element.querySelector<HTMLElement>('.run-controls');
    expect(button?.disabled).toBe(true);
    expect(run.element.hidden).toBe(true);
    expect(controls?.hidden).toBe(true);
    run.setPlan(read('needle').costs.bestPlan);
    expect(button?.disabled).toBe(false);
    expect(run.element.hidden).toBe(false);
    expect(controls?.hidden).toBe(false);
    expect(text(run.element.querySelector('.run-controls p'))).toBe('4 of 4 runs left.');
    run.setPlan(null);
    expect(button?.disabled).toBe(true);
    expect(run.element.hidden).toBe(true);
  });

  it('keeps the last result on show while the plan changes', () => {
    const level = read('needle');
    const run = renderRun(level, instant);
    run.setPlan(level.costs.bestPlan);
    run.element.querySelector('button')?.click();
    run.setPlan(null);
    expect(run.element.hidden).toBe(false);
    expect(run.element.querySelector<HTMLElement>('.run-controls')?.hidden).toBe(true);
    expect(run.element.querySelector('.verdict')).not.toBeNull();
  });

  // The acceptance test of #23: the result is the engine's, for every level,
  // and for the authored example with four tables (#144).
  it.each([
    ...LEVEL_IDS.map((id) => [id, `levels/${id}.json`]),
    ['the four-table example', 'authoring/fixtures/star-level.json'],
    ['the two-column index example', 'authoring/fixtures/two-column-index-level.json'],
    ['the EXISTS example', 'tests/fixtures/exists-level.json'],
    ['the GROUP BY example', 'tests/fixtures/group-by-level.json'],
    ['the authored EXISTS example', 'authoring/fixtures/exists-level.json'],
    ['the authored NOT EXISTS example', 'authoring/fixtures/not-exists-level.json'],
  ])('in %s shows the engine’s costs for PostgreSQL’s plan and the best plan', (_, file) => {
    const level = readFile(file);
    const { best, optimizer, bestPlan } = level.costs;
    expect(planCost(level, level.optimizer.plan).total).toBe(optimizer);
    expect(planCost(level, bestPlan).total).toBe(best);
    const rows = (yours: number): string[][] => [
      ['You', yours.toLocaleString('en-US'), timesBest(yours, best)],
      ['The Optimizer', optimizer.toLocaleString('en-US'), timesBest(optimizer, best)],
      ['Perfect plan', best.toLocaleString('en-US'), '1× best'],
    ];
    const miss = worstMiss(level);

    const asOptimizer = runPlan(level, level.optimizer.plan);
    expect(costs(asOptimizer)).toEqual(rows(optimizer));
    expect(text(asOptimizer.querySelector('.verdict'))).toBe(
      optimizer === best ? 'A tie. Yours is the perfect plan.' : 'A tie.',
    );
    // The yellow flag, only where the Optimizer's estimate was off by 3× or more.
    expect(text(asOptimizer.querySelector('.flag'))).toBe(
      miss === null ? '' : `Yellow flag. ${describeMiss(miss)}`,
    );

    const asBest = runPlan(level, bestPlan);
    expect(costs(asBest)).toEqual(rows(best));
    expect(text(asBest.querySelector('.verdict'))).toBe(
      best < optimizer
        ? `You beat the Optimizer by ${formatRatio(optimizer / best)}! Yours is the perfect plan.`
        : 'A tie. Yours is the perfect plan.',
    );
    expect([...asBest.querySelectorAll('.explanation p')].map(text)).toEqual(level.explanation);
  });

  it('says by how much a win beat the Optimizer, and nothing more for a tie or a loss (#134)', () => {
    const needle = read('needle');
    // Reading every order costs 100,000; the Optimizer's cost changes the verdict.
    const seq: Plan = { first: { table: 'orders', access: 'seq' }, steps: [] };
    const against = (optimizer: number): string =>
      text(
        runPlan({ ...needle, costs: { ...needle.costs, optimizer } }, seq).querySelector(
          '.verdict',
        ),
      );
    // 1,000 against 37,000, and against 1,200, a hundred times over.
    expect(against(3_700_000)).toBe('You beat the Optimizer by 37×!');
    expect(against(120_000)).toBe('You beat the Optimizer by 1.2×!');
    expect(against(13_411_000)).toBe('You beat the Optimizer by 134.11×!');
    // A win too narrow to show in two decimals.
    expect(against(100_001)).toBe('You beat the Optimizer by a hair!');
    expect(against(100_000)).toBe('A tie.');
    expect(against(50_000)).toBe('The Optimizer wins.');
  });

  it('lists every operator with its cost, adding up to the total', () => {
    const level = read('in-order');
    const plan: Plan = {
      first: { table: 'parcels', access: 'index', index: 'parcels_pkey' },
      steps: [{ join: 'merge', scan: { table: 'orders', access: 'index', index: 'orders_pkey' } }],
    };
    const element = runPlan(level, plan);
    const { operators, total } = planCost(level, plan);
    const cell = (n: number): string[] =>
      [...element.querySelectorAll(`.operators li span:nth-child(${String(n)})`)].map(text);
    expect(cell(1)).toEqual([
      'Index scan of parcels through parcels_pkey',
      'Index scan of orders through orders_pkey, in stored order',
      'Sort for the merge join on parcels.order_id',
      'Merge join with orders',
      'Join output, 150,000 rows',
    ]);
    expect(cell(2)).toEqual(operators.map(({ cost }) => cost.toLocaleString('en-US')));
    expect(text(element.querySelector('.lane.you .count'))).toBe(total.toLocaleString('en-US'));
    expect(text(element.querySelector('.verdict'))).toBe('The Optimizer wins.');
    expect(element.querySelector('.verdict')?.classList.contains('lose')).toBe(true);
    expect(text(element.querySelector('.why summary'))).toBe('Why?');
  });

  it('names seq scans, hash joins, nested loops and sorts for the ORDER BY', () => {
    const level = read('in-order');
    const items = (plan: Plan): string[] =>
      [...runPlan(level, plan).querySelectorAll('.operators li span:first-child')].map(text);
    const seq = { table: 'orders', access: 'seq' } as const;
    const parcels = { table: 'parcels', access: 'seq' } as const;
    expect(items({ first: seq, steps: [{ join: 'hash', scan: parcels }] })).toEqual([
      'Seq scan of orders',
      'Seq scan of parcels',
      'Hash join with parcels',
      'Join output, 150,000 rows',
      'Sort for the ORDER BY on orders.order_id',
    ]);
    expect(items({ first: seq, steps: [{ join: 'nestedLoop', scan: parcels }] })[2]).toBe(
      'Nested loop with parcels',
    );
    expect(
      items({
        first: seq,
        steps: [{ join: 'indexNestedLoop', table: 'parcels', index: 'parcels_order_id_idx' }],
      })[1],
    ).toBe('Index nested loop with parcels');
  });

  it('names skip scans and index-only scans (ADR 0007)', () => {
    const level = readFile('authoring/fixtures/two-column-index-level.json');
    const items = (index: string, through: string): string[] =>
      [
        ...runPlan(level, {
          first: { table: 'orders', access: 'index', index },
          steps: [{ join: 'indexNestedLoop', table: 'customers', index: through }],
        }).querySelectorAll('.operators li span:first-child'),
      ]
        .map(text)
        .slice(0, 2);
    expect(items('orders_day_status_idx', 'customers_pkey')).toEqual([
      'Skip scan of orders through orders_day_status_idx',
      'Index nested loop with customers',
    ]);
    expect(items('orders_customer_id_status_idx', 'customers_tier_customer_id_idx')).toEqual([
      'Index-only skip scan of orders through orders_customer_id_status_idx',
      'Index nested loop with customers, index-only',
    ]);
    expect(items('orders_status_customer_id_idx', 'customers_pkey')[0]).toBe(
      'Index-only scan of orders through orders_status_customer_id_idx',
    );
  });

  it('names the aggregate and the sorts of a GROUP BY (ADR 0009)', () => {
    const level = readFile('tests/fixtures/group-by-level.json');
    const items = (plan: Plan): string[] =>
      [...runPlan(level, plan).querySelectorAll('.operators li span:first-child')].map(text);
    const seq = { first: { table: 'orders', access: 'seq' }, steps: [] } as const;
    expect(items({ ...seq, aggregate: 'sorted' })).toEqual([
      'Seq scan of orders',
      'Sort for the GROUP BY on orders.customer_id',
      'Group aggregate into 80,000 groups',
    ]);
    expect(items({ ...seq, aggregate: 'hash' })).toEqual([
      'Seq scan of orders',
      'Hash aggregate into 80,000 groups',
      'Sort the groups for the ORDER BY on orders.customer_id',
    ]);
    const banded: Level = {
      ...level,
      groupBy: {
        keys: [
          { table: 'orders', column: 'customer_id', divideBy: 100 },
          { table: 'orders', column: 'order_id' },
        ],
        aggregates: [{ fn: 'count' }],
        ordered: false,
      },
      cardinalities: { ...level.cardinalities, groups: 1 },
    };
    expect(
      [
        ...runPlan(banded, { ...seq, aggregate: 'sorted' }).querySelectorAll(
          '.operators li span:first-child',
        ),
      ].map(text),
    ).toEqual([
      'Seq scan of orders',
      'Sort for the GROUP BY on orders.customer_id / 100, orders.order_id',
      'Group aggregate into 1 group',
    ]);
  });

  it('says how the Optimizer grouped the rows, only with a GROUP BY (ADR 0009)', () => {
    const above = (level: Level): string[] => {
      const why = runPlan(level, level.costs.bestPlan).querySelector('.why');
      const parts = [...(why?.children ?? [])];
      const explanation = parts.findIndex((part) => part.classList.contains('explanation'));
      return parts.slice(0, explanation).map(text);
    };
    expect(above(readFile('tests/fixtures/group-by-level.json'))).toEqual([
      'Why?',
      'What the Optimizer did',
      'It grouped the rows like this: put each row in its group’s bucket, then sort the groups (hash aggregate, then sort).',
    ]);
    expect(above(read('needle'))).toEqual(['Why?', 'What the Optimizer did']);
  });

  it('names the step that makes the rows of an EXISTS unique (ADR 0008)', () => {
    const level = readFile('tests/fixtures/exists-level.json');
    const items = [
      ...runPlan(level, level.costs.bestPlan).querySelectorAll('.operators li span:first-child'),
    ].map(text);
    expect(items.slice(0, 3)).toEqual([
      'Index scan of orders through orders_status_idx',
      'Make the rows of orders unique',
      'Index nested loop with customers',
    ]);
  });

  it.each([
    ['exists', 'best', 'Index nested loop semi-join with orders, index-only'],
    ['exists', 'optimizer', 'Hash semi-join with orders'],
    ['not-exists', 'best', 'Index nested loop anti-join with orders, index-only'],
    ['not-exists', 'optimizer', 'Hash anti-join with orders'],
  ])('names a join into the table of the %s example in the %s plan', (name, which, join) => {
    const level = readFile(`authoring/fixtures/${name}-level.json`);
    const plan = which === 'best' ? level.costs.bestPlan : level.optimizer.plan;
    const items = [...runPlan(level, plan).querySelectorAll('.operators li span:first-child')].map(
      text,
    );
    expect(items).toContain(join);
    // A join into a table outside the subquery keeps its name.
    expect(items.filter((item) => / with (customers|regions)/.test(item))).not.toContainEqual(
      expect.stringMatching(/semi|anti/),
    );
  });

  it(`allows ${String(MAX_RUNS)} runs`, () => {
    const level = read('needle');
    const run = renderRun(level, instant);
    run.setPlan(level.costs.bestPlan);
    const button = run.element.querySelector('button');
    expect(text(button)).toBe('Race the Optimizer');
    for (let i = 0; i < MAX_RUNS; i += 1) button?.click();
    expect(text(button)).toBe('Race again');
    expect(button?.disabled).toBe(true);
    expect(text(run.element.querySelector('.run-controls p'))).toBe(
      'No runs left for this puzzle.',
    );
    run.setPlan(level.optimizer.plan);
    expect(button?.disabled).toBe(true);
  });

  it('races: the start lights, then both lanes fill, the cheaper first', async () => {
    const level = read('last-nights-migration');
    const waits: number[] = [];
    let resume = (): void => undefined;
    const wait = (ms: number): Promise<void> => {
      waits.push(ms);
      return new Promise((resolve) => {
        resume = resolve;
      });
    };
    const step = async (): Promise<void> => {
      resume();
      await Promise.resolve();
      await Promise.resolve();
    };
    const run = renderRun(level, { reducedMotion: () => false, wait });
    run.setPlan(level.costs.bestPlan);
    const button = run.element.querySelector('button');
    button?.click();
    const race = run.element.querySelector<HTMLElement>('.race');
    const lane = (kind: string, part: string): string =>
      text(run.element.querySelector(`.lane.${kind} ${part}`));
    expect(button?.disabled).toBe(true);
    expect(race?.hidden).toBe(false);
    expect(race?.getAttribute('aria-hidden')).toBe('true');
    expect(run.element.querySelectorAll('.lights .on')).toHaveLength(1);
    for (let i = 0; i < 5; i += 1) await step();
    expect(run.element.querySelectorAll('.lights .on')).toHaveLength(0);
    // Frame 10 of 24: the best plan (100,000) has finished, the Optimizer's (241,332) has not.
    for (let i = 0; i < 9; i += 1) await step();
    expect([lane('you', '.count'), lane('you', '.place')]).toEqual(['100,000', 'P1']);
    expect([lane('optimizer', '.count'), lane('optimizer', '.place')]).toEqual(['100,555', '']);
    expect(run.element.querySelector<HTMLElement>('.lane.optimizer .strip span')?.style.width).toBe(
      `${String((100 * (241_332 * 10)) / 24 / 241_332)}%`,
    );
    expect(run.element.querySelector('.result')?.children).toHaveLength(0);
    for (let i = 0; i < 15; i += 1) await step();
    expect(waits).toEqual([...Array<number>(5).fill(300), ...Array<number>(24).fill(100)]);
    expect([lane('optimizer', '.count'), lane('optimizer', '.place')]).toEqual(['241,332', 'P2']);
    expect(text(run.element.querySelector('.verdict'))).toBe(
      'You beat the Optimizer by 2.41×! Yours is the perfect plan.',
    );
    expect(button?.disabled).toBe(false);
    // A win waves the chequered flag once.
    const sweep = run.element.querySelector('.sweep');
    expect(sweep?.classList.contains('go')).toBe(true);
    sweep?.dispatchEvent(new Event('animationend'));
    expect(sweep?.classList.contains('go')).toBe(false);
  });

  it('skips the lights and the race with reduced motion, and only waves the flag for a win', async () => {
    const level = read('last-nights-migration');
    const element = runPlan(level, level.costs.bestPlan);
    expect(text(element.querySelector('.lane.you .place'))).toBe('P1');
    expect(element.querySelector('.sweep')?.classList.contains('go')).toBe(false);

    const tie = renderRun(level, { reducedMotion: () => false, wait: () => Promise.resolve() });
    tie.setPlan(level.optimizer.plan);
    tie.element.querySelector('button')?.click();
    await vi.waitFor(() => {
      expect(text(tie.element.querySelector('.verdict'))).toBe('A tie.');
    });
    expect(tie.element.querySelector('.sweep')?.classList.contains('go')).toBe(false);
  });

  it('animates with timers unless the player prefers reduced motion', async () => {
    vi.useFakeTimers();
    const level = read('needle');
    const run = renderRun(level);
    run.setPlan(level.costs.bestPlan);
    run.element.querySelector('button')?.click();
    expect(run.element.querySelector('.result')?.children).toHaveLength(0);
    await vi.runAllTimersAsync();
    expect(run.element.querySelector('.result .verdict')).not.toBeNull();
  });
});

describe('renderRun with a LIMIT (ADR 0006)', () => {
  // PostgreSQL's plan reads orders through its customer_id index (513); the
  // best plan reads customers in order and looks their orders up (182).
  const limited = JSON.parse(readFileSync('authoring/fixtures/limit-level.json', 'utf8')) as Level;
  const customers = { table: 'customers', access: 'seq' } as const;
  const lookup: Plan = {
    first: customers,
    steps: [{ join: 'indexNestedLoop', table: 'orders', index: 'orders_customer_id_idx' }],
  };
  const hash: Plan = {
    first: customers,
    steps: [{ join: 'hash', scan: { table: 'orders', access: 'seq' } }],
  };
  const items = (element: HTMLElement): string[] =>
    [...element.querySelectorAll('.operators li span:first-child')].map(text);

  it('says where each plan stopped, in the lanes and in the result', () => {
    const element = runPlan(limited, lookup);
    expect(costs(element)).toEqual([
      ['You', '182', '1× best'],
      ['The Optimizer', '513', '2.82× best'],
      ['Perfect plan', '182', '1× best'],
    ]);
    expect(text(element.querySelector('.result .stops'))).toBe(
      'Both plans stopped as soon as they had 5 rows.',
    );
    for (const kind of ['you', 'optimizer']) {
      const lane = element.querySelector(`.lane.${kind}`);
      expect(text(lane?.querySelector('.stop'))).toBe('Stopped at 5 rows');
      expect(lane?.classList.contains('stopped')).toBe(true);
    }
    expect(items(element)).toEqual([
      'Seq scan of customers, stopped after 5 rows',
      'Index nested loop with orders, stopped after 5 rows',
      'Join output, 5 rows',
    ]);
  });

  it('shows a plan that sorts for the ORDER BY reading everything, and keeping the first rows', () => {
    const element = runPlan(limited, hash);
    expect(text(element.querySelector('.result .stops'))).toBe(
      'The Optimizer’s plan stopped as soon as it had 5 rows. Yours did not stop early.',
    );
    const lane = element.querySelector('.lane.you');
    expect(text(lane?.querySelector('.stop'))).toBe('');
    expect(lane?.classList.contains('stopped')).toBe(false);
    expect(items(element)).toEqual([
      'Seq scan of customers',
      'Seq scan of orders',
      'Hash join with orders',
      'Join output, 41 rows',
      'Sort for the ORDER BY on customers.customer_id, keeping the first 5 rows',
    ]);
  });

  it('marks a merge join’s inner scan that stopped at the stop’s join value', () => {
    const merge: Plan = {
      first: customers,
      steps: [
        {
          join: 'merge',
          scan: { table: 'orders', access: 'index', index: 'orders_customer_id_idx' },
        },
      ],
    };
    expect(items(runPlan(limited, merge))).toEqual([
      'Seq scan of customers, stopped after 5 rows',
      'Index scan of orders through orders_customer_id_idx, stopped after 16 rows',
      'Merge join with orders, stopped after 5 rows',
      'Join output, 5 rows',
    ]);
  });

  it('shows where a lane stopped only once it finishes', async () => {
    let resume = (): void => undefined;
    const wait = (): Promise<void> =>
      new Promise((resolve) => {
        resume = resolve;
      });
    const step = async (): Promise<void> => {
      resume();
      await Promise.resolve();
      await Promise.resolve();
    };
    const run = renderRun(limited, { reducedMotion: () => false, wait });
    run.setPlan(lookup);
    run.element.querySelector('button')?.click();
    const stop = (kind: string): string => text(run.element.querySelector(`.lane.${kind} .stop`));
    expect([stop('you'), stop('optimizer')]).toEqual(['', '']);
    // The lights, then frame 9 of 24: 182 has finished, 513 has not.
    for (let i = 0; i < 5 + 8; i += 1) await step();
    expect([stop('you'), stop('optimizer')]).toEqual(['Stopped at 5 rows', '']);
    for (let i = 0; i < 16; i += 1) await step();
    expect([stop('you'), stop('optimizer')]).toEqual(['Stopped at 5 rows', 'Stopped at 5 rows']);
  });

  it('adds nothing to a race without a LIMIT', () => {
    const element = runPlan(read('needle'), read('needle').costs.bestPlan);
    expect(element.querySelectorAll('.stop, .stops, .stopped')).toHaveLength(0);
  });
});

describe('stopNote', () => {
  it('says which plans stopped at the LIMIT', () => {
    expect(stopNote(1, true, false)).toBe(
      'Your plan stopped as soon as it had 1 row. The Optimizer’s did not stop early.',
    );
    expect(stopNote(10, false, false)).toBe('Neither plan stopped early.');
  });
});
