import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { GroupKey, Level } from '../src/engine/level.ts';
import { checkHashFits, mapExplain } from './explain.ts';

type Node = Record<string, unknown>;

/** An EXPLAIN (FORMAT JSON) node with made-up estimates. */
const node = (type: string, fields: Node = {}, ...plans: Node[]): Node => ({
  'Node Type': type,
  'Plan Rows': 10,
  'Total Cost': 1.5,
  ...fields,
  ...(plans.length > 0 ? { Plans: plans } : {}),
});
const seq = (table: string, alias = table) =>
  node('Seq Scan', { 'Relation Name': table, Alias: alias });
const index = (type: string, table: string, name: string, cond?: string) =>
  node(type, {
    'Relation Name': table,
    Alias: table,
    'Index Name': name,
    ...(cond === undefined ? {} : { 'Index Cond': cond }),
  });
const output = (plan: unknown) => [{ Plan: plan }];
/** A real-shaped EXPLAIN (FORMAT JSON) output from authoring/fixtures/explain/. */
const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`fixtures/explain/${name}.json`, import.meta.url), 'utf8'));
const plan = (root: Node, covering: string[] = []) =>
  mapExplain(output(root), false, new Set(covering)).plan;

describe('mapExplain', () => {
  it("maps the example level's EXPLAIN output to its plan and summary", () => {
    const level = JSON.parse(
      readFileSync(new URL('../tests/fixtures/example-level.json', import.meta.url), 'utf8'),
    ) as Level;
    const explain: unknown = JSON.parse(
      readFileSync(new URL('fixtures/explain/index-nested-loop.json', import.meta.url), 'utf8'),
    );
    expect(mapExplain(explain)).toEqual({
      plan: level.optimizer.plan,
      explain: level.optimizer.explain,
      bitmaps: [],
    });
  });

  it("maps a left-deep plan of four tables to the four-table example's plan and summary", () => {
    const star = JSON.parse(
      readFileSync(new URL('../tests/fixtures/star-level.json', import.meta.url), 'utf8'),
    ) as Level;
    expect(mapExplain(fixture('four-tables'))).toEqual({
      plan: star.optimizer.plan,
      explain: star.optimizer.explain,
      bitmaps: [],
    });
  });

  it('fails on a bushy plan of four tables, which joins two joins, naming it', () => {
    // (orders ⋈ customers) ⋈ (order_lines ⋈ products)
    expect(() => mapExplain(fixture('bushy'))).toThrow(
      new Error(
        'PostgreSQL chose a bushy plan: both inputs of Hash Join are joins, and the game\'s plans join one table at a time; see "Authoring" in docs/level-spec.md',
      ),
    );
  });

  it('maps three tables joined by hash, with the joined side first, and drops sorts', () => {
    const root = node(
      'Sort',
      {},
      node(
        'Hash Join',
        {},
        seq('items'),
        node(
          'Hash',
          {},
          node(
            'Hash Join',
            {},
            seq('orders'),
            node(
              'Hash',
              {},
              node(
                'Bitmap Heap Scan',
                { 'Relation Name': 'customers', Alias: 'c' },
                node('Bitmap Index Scan', { 'Index Name': 'customers_city_idx' }),
              ),
            ),
          ),
        ),
      ),
    );
    expect(plan(root)).toEqual({
      first: { table: 'orders', access: 'seq' },
      steps: [
        {
          join: 'hash',
          scan: { table: 'customers', access: 'index', index: 'customers_city_idx' },
        },
        { join: 'hash', scan: { table: 'items', access: 'seq' } },
      ],
    });
  });

  it('maps a merge join and an index nested loop through Memoize to an index scan', () => {
    const root = node(
      'Merge Join',
      {},
      index('Index Scan', 'customers', 'customers_pkey'),
      node(
        'Sort',
        {},
        node(
          'Nested Loop',
          {},
          seq('orders', 'o'),
          node(
            'Memoize',
            {},
            index('Index Scan', 'items', 'items_order_id_idx', '(order_id = o.order_id)'),
          ),
        ),
      ),
    );
    expect(plan(root)).toEqual({
      first: { table: 'orders', access: 'seq' },
      steps: [
        { join: 'indexNestedLoop', table: 'items', index: 'items_order_id_idx' },
        { join: 'merge', scan: { table: 'customers', access: 'index', index: 'customers_pkey' } },
      ],
    });
  });

  it('keeps the outer input first when both inputs of a hash join are tables', () => {
    expect(plan(node('Hash Join', {}, seq('a'), node('Hash', {}, seq('b'))))).toEqual({
      first: { table: 'a', access: 'seq' },
      steps: [{ join: 'hash', scan: { table: 'b', access: 'seq' } }],
    });
  });

  it.each([
    ['a materialised seq scan', node('Materialize', {}, seq('b'))],
    ['an index scan with no index condition', index('Index Scan', 'b', 'b_idx')],
    [
      'an index scan on its own filter, with the alias only in a string',
      index('Index Scan', 'b', 'b_idx', "(name = 'x a.y''a.z')"),
    ],
    ['an index scan naming a longer alias', index('Index Scan', 'b', 'b_idx', '(x = xa.x)')],
  ])('maps a nested loop over %s to a plain nested loop', (_, inner) => {
    const [step] = plan(node('Nested Loop', {}, seq('a'), inner)).steps;
    expect(step?.join).toBe('nestedLoop');
  });

  it('summarises every node, folded ones included', () => {
    const { explain } = mapExplain(
      output(node('Hash Join', {}, seq('a'), node('Hash', { 'Total Cost': 3 }, seq('b')))),
    );
    expect(explain.children[1]).toEqual({
      nodeType: 'Hash',
      relation: null,
      index: null,
      estimatedRows: 10,
      estimatedCost: 3,
      children: [
        {
          nodeType: 'Seq Scan',
          relation: 'b',
          index: null,
          estimatedRows: 10,
          estimatedCost: 1.5,
          children: [],
        },
      ],
    });
  });

  it.each([
    ['an unknown node', node('Aggregate', {}, seq('a')), 'Unknown EXPLAIN node type Aggregate'],
    [
      'a parallel plan',
      node('Gather', {}, seq('a')),
      'Gather runs workers in parallel, which the plan space does not have',
    ],
    [
      'a parallel merge',
      node('Gather Merge', {}, seq('a')),
      'Gather Merge runs workers in parallel, which the plan space does not have',
    ],
    [
      'a BitmapAnd',
      node('Bitmap Heap Scan', { 'Relation Name': 'a', Alias: 'a' }, node('BitmapAnd')),
      'BitmapAnd combines several indexes, which the plan space does not have',
    ],
    [
      'a BitmapOr',
      node('Bitmap Heap Scan', { 'Relation Name': 'a', Alias: 'a' }, node('BitmapOr')),
      'BitmapOr combines several indexes, which the plan space does not have',
    ],
    [
      'a nested loop over a join',
      node('Nested Loop', {}, seq('a'), node('Hash Join', {}, seq('b'), seq('c'))),
      'The inner input of Nested Loop is a join, so the plan is not left-deep; see "Authoring" in docs/level-spec.md',
    ],
    [
      'a bushy join',
      node(
        'Hash Join',
        {},
        node('Hash Join', {}, seq('a'), seq('b')),
        node('Merge Join', {}, seq('c'), seq('d')),
      ),
      'PostgreSQL chose a bushy plan: both inputs of Hash Join are joins, and the game\'s plans join one table at a time; see "Authoring" in docs/level-spec.md',
    ],
    [
      'a bushy nested loop',
      node(
        'Nested Loop',
        {},
        node('Hash Join', {}, seq('a'), seq('b')),
        node('Nested Loop', {}, seq('c'), seq('d')),
      ),
      'PostgreSQL chose a bushy plan: both inputs of Nested Loop are joins, and the game\'s plans join one table at a time; see "Authoring" in docs/level-spec.md',
    ],
    [
      'a join with one input',
      node('Merge Join', {}, seq('a')),
      'Merge Join has 1 inputs, expected 2',
    ],
    ['a Hash with no input', node('Hash'), 'Hash has 0 inputs, expected 1'],
    ['a scan with no table', node('Seq Scan'), 'Seq Scan has no "Relation Name"'],
    [
      'an index scan with no index',
      node('Index Scan', { 'Relation Name': 'a', Alias: 'a' }),
      'Index Scan has no "Index Name"',
    ],
    [
      'a node with no type',
      { 'Plan Rows': 1, 'Total Cost': 1 },
      'An EXPLAIN node has no "Node Type"',
    ],
    [
      'a field of the wrong type',
      node('Seq Scan', { Alias: 3 }),
      'The EXPLAIN field "Alias" is not a string',
    ],
    [
      'a missing estimate',
      { 'Node Type': 'Seq Scan', 'Total Cost': 1 },
      'The EXPLAIN field "Plan Rows" is not a number',
    ],
    [
      'inputs that are not a list',
      node('Hash', { Plans: {} }),
      'The EXPLAIN field "Plans" is not an array',
    ],
    [
      'an input that is not an object',
      node('Hash', { Plans: [null] }),
      'An EXPLAIN node is not an object',
    ],
  ])('fails on %s', (_, root, message) => {
    expect(() => mapExplain(output(root))).toThrow(new Error(message));
  });

  it.each([
    ['not a list', { Plan: seq('a') }],
    ['two plans', [{ Plan: seq('a') }, { Plan: seq('b') }]],
    ['a list of something else', ['Seq Scan']],
  ])('fails on output that is %s', (_, value) => {
    expect(() => mapExplain(value)).toThrow('EXPLAIN output must be one plan, in FORMAT JSON');
  });
});

describe('mapExplain with indexes on two columns (ADR 0007, rule 10)', () => {
  const bitmap = (table: string, name: string) =>
    node(
      'Bitmap Heap Scan',
      { 'Relation Name': table, Alias: table },
      node('Bitmap Index Scan', { 'Index Name': name }),
    );

  it('maps a skip scan and an index-only lookup to the same choices as other index scans', () => {
    const { plan: mapped, explain: summary } = mapExplain(
      fixture('skip-scan'),
      false,
      new Set(['customers_customer_id_tier_idx']),
    );
    expect(mapped).toEqual({
      first: { table: 'orders', access: 'index', index: 'orders_day_status_idx' },
      steps: [
        {
          join: 'indexNestedLoop',
          table: 'customers',
          index: 'customers_customer_id_tier_idx',
        },
      ],
    });
    expect(summary.children.map(({ nodeType }) => nodeType)).toEqual([
      'Index Scan',
      'Index Only Scan',
    ]);
  });

  it('maps an index-only scan of an index that covers the query, and a bitmap of one that does not', () => {
    const scanOf = (name: string) => ({ table: 'a', access: 'index', index: name });
    expect(plan(index('Index Only Scan', 'a', 'a_x_y_idx'), ['a_x_y_idx']).first).toEqual(
      scanOf('a_x_y_idx'),
    );
    expect(plan(bitmap('a', 'a_z_idx'), ['a_x_y_idx']).first).toEqual(scanOf('a_z_idx'));
  });

  const covers = 'index-only, since the index covers the query';
  const visits = 'a scan that visits the table for every match';
  it.each<[string, Node, string[], string]>([
    [
      'an index-only scan of an index that does not cover the query',
      index('Index Only Scan', 'a', 'a_x_idx'),
      ['a_y_idx'],
      `an Index Only Scan, but the level scores it as ${visits}`,
    ],
    [
      'an index-only scan in a level with one-column indexes only',
      index('Index Only Scan', 'a', 'a_x_idx'),
      [],
      `an Index Only Scan, but the level scores it as ${visits}`,
    ],
    [
      'an index scan of an index that covers the query',
      index('Index Scan', 'a', 'a_x_idx'),
      ['a_x_idx'],
      `an Index Scan, but the level scores it as ${covers}`,
    ],
    [
      'a bitmap scan of an index that covers the query',
      bitmap('a', 'a_x_idx'),
      ['a_x_idx'],
      `a Bitmap Heap Scan, but the level scores it as ${covers}`,
    ],
  ])('fails on %s', (_, root, covering, message) => {
    expect(() => plan(root, covering)).toThrow(
      new Error(
        `PostgreSQL reads a through a_x_idx with ${message}; see "Authoring" in docs/level-spec.md`,
      ),
    );
  });
});

describe('mapExplain with a LIMIT (ADR 0006, rule 9)', () => {
  const limited = (root: Node) => mapExplain(output(root), true);
  const join = (type: string, outer: Node, inner: Node) => node(type, {}, outer, inner);

  it('maps the plan under a Limit at the top, and keeps the Limit in the summary', () => {
    const explain: unknown = JSON.parse(
      readFileSync(new URL('fixtures/explain/limit.json', import.meta.url), 'utf8'),
    );
    const { plan: mapped, explain: summary, bitmaps } = mapExplain(explain, true);
    expect(mapped).toEqual({
      first: { table: 'customers', access: 'seq' },
      steps: [{ join: 'indexNestedLoop', table: 'orders', index: 'orders_customer_id_idx' }],
    });
    expect(summary).toMatchObject({ nodeType: 'Limit', estimatedRows: 5, relation: null });
    expect(summary.children[0]?.nodeType).toBe('Nested Loop');
    expect(bitmaps).toEqual([]);
  });

  it('keeps the outer input of a hash join first, even when it is a scan', () => {
    const three = join(
      'Hash Join',
      join('Hash Join', seq('a'), node('Hash', {}, seq('b'))),
      node('Hash', {}, seq('c')),
    );
    expect(limited(node('Limit', {}, three)).plan.steps).toEqual([
      { join: 'hash', scan: { table: 'b', access: 'seq' } },
      { join: 'hash', scan: { table: 'c', access: 'seq' } },
    ]);
    expect(limited(node('Limit', {}, join('Merge Join', seq('a'), seq('b')))).plan).toEqual({
      first: { table: 'a', access: 'seq' },
      steps: [{ join: 'merge', scan: { table: 'b', access: 'seq' } }],
    });
  });

  it('names the tables read by a Bitmap Heap Scan', () => {
    const bitmap = node(
      'Bitmap Heap Scan',
      { 'Relation Name': 'a', Alias: 'a' },
      index('Bitmap Index Scan', 'a', 'a_id_idx'),
    );
    expect(
      limited(node('Limit', {}, join('Hash Join', bitmap, node('Hash', {}, seq('b'))))).bitmaps,
    ).toEqual(['a']);
  });

  it.each<[string, Node, boolean, string]>([
    [
      'a query with a LIMIT whose plan has no Limit',
      seq('a'),
      true,
      "The query has a LIMIT, but PostgreSQL's plan starts with Seq Scan",
    ],
    [
      'a Limit in a query without one',
      node('Limit', {}, seq('a')),
      false,
      'A Limit is in the plan space only at the top of the plan',
    ],
    [
      'a Limit below the top',
      node('Limit', {}, join('Hash Join', node('Limit', {}, seq('a')), node('Hash', {}, seq('b')))),
      true,
      'A Limit is in the plan space only at the top of the plan',
    ],
    [
      'a hash join whose inner input is a join',
      node(
        'Limit',
        {},
        join(
          'Hash Join',
          seq('c'),
          node('Hash', {}, join('Hash Join', seq('a'), node('Hash', {}, seq('b')))),
        ),
      ),
      true,
      'The inner input of Hash Join is a join, but with a LIMIT the outer input must be the join, since it is the one that streams',
    ],
    [
      'a bushy plan',
      node(
        'Limit',
        {},
        join(
          'Hash Join',
          join('Hash Join', seq('a'), node('Hash', {}, seq('b'))),
          node('Hash', {}, join('Hash Join', seq('c'), node('Hash', {}, seq('d')))),
        ),
      ),
      true,
      'PostgreSQL chose a bushy plan: both inputs of Hash Join are joins, and the game\'s plans join one table at a time; see "Authoring" in docs/level-spec.md',
    ],
  ])('fails on %s', (_, root, withLimit, message) => {
    expect(() => mapExplain(output(root), withLimit)).toThrow(new Error(message));
  });
});

describe('mapExplain with subqueries (ADR 0008, rule 9)', () => {
  /** Maps `root` for a query with an EXISTS on orders and a NOT EXISTS on returns. */
  const mapped = (root: unknown, covering: string[] = []) =>
    mapExplain(
      root,
      false,
      new Set(covering),
      new Map([
        ['orders', 'exists'],
        ['returns', 'notExists'],
      ]),
    ).plan;
  const join = (type: string, joinType: string, outer: Node, inner: Node): Node =>
    node(type, { 'Join Type': joinType }, outer, inner);
  const hashed = (strategy: Node, input: Node) => node('Aggregate', strategy, input);
  const unique = (table: string) => hashed({ Strategy: 'Hashed' }, seq(table));
  const bitmap = (table: string, name: string, cond?: string) =>
    node(
      'Bitmap Heap Scan',
      { 'Relation Name': table, Alias: table },
      node('Bitmap Index Scan', {
        'Index Name': name,
        ...(cond === undefined ? {} : { 'Index Cond': cond }),
      }),
    );
  const scanOf = (table: string) => ({ table, access: 'seq' });
  const refunded = { table: 'orders', access: 'index', index: 'orders_status_idx' };

  it('maps a right semi-join to the semi-join, which joins the table of the EXISTS', () => {
    expect(mapped(fixture('right-semi-join'))).toEqual({
      first: scanOf('customers'),
      steps: [{ join: 'hash', scan: refunded }],
    });
  });

  it('starts from the table of an EXISTS whose rows were made unique', () => {
    expect(mapped(fixture('unique-rows'))).toEqual({
      first: refunded,
      steps: [{ join: 'indexNestedLoop', table: 'customers', index: 'customers_pkey' }],
    });
  });

  it('maps an anti-join that looks each row up in an index alone', () => {
    const root = fixture('anti-join');
    const anti = mapExplain(
      root,
      false,
      new Set(['orders_customer_id_idx']),
      new Map([['orders', 'notExists']]),
    );
    expect(anti.plan).toEqual({
      first: scanOf('customers'),
      steps: [{ join: 'indexNestedLoop', table: 'orders', index: 'orders_customer_id_idx' }],
    });
    expect(anti.explain.children.map(({ nodeType }) => nodeType)).toEqual([
      'Seq Scan',
      'Index Only Scan',
    ]);
  });

  const customers = seq('customers');
  it.each<[string, Node, string, string]>([
    ['Hash Semi Join', join('Hash Join', 'Semi', customers, seq('orders')), 'hash', 'orders'],
    ['Merge Semi Join', join('Merge Join', 'Semi', customers, seq('orders')), 'merge', 'orders'],
    [
      'Nested Loop Semi Join',
      join('Nested Loop', 'Semi', customers, node('Materialize', {}, seq('orders'))),
      'nestedLoop',
      'orders',
    ],
    ['Hash Anti Join', join('Hash Join', 'Anti', customers, seq('returns')), 'hash', 'returns'],
    [
      'Hash Right Anti Join',
      join('Hash Join', 'Right Anti', seq('returns'), node('Hash', {}, customers)),
      'hash',
      'returns',
    ],
    [
      'Merge Right Anti Join',
      join('Merge Join', 'Right Anti', seq('returns'), customers),
      'merge',
      'returns',
    ],
    [
      'Nested Loop Anti Join',
      join('Nested Loop', 'Anti', customers, seq('returns')),
      'nestedLoop',
      'returns',
    ],
  ])('maps a %s to the same method', (_, root, method, table) => {
    expect(mapped(output(root))).toEqual({
      first: scanOf('customers'),
      steps: [{ join: method, scan: scanOf(table) }],
    });
  });

  it('starts from unique rows on either side of a hash or merge join of two tables', () => {
    const sorted = node('Unique', {}, node('Sort', {}, seq('orders')));
    for (const [type, method] of [
      ['Hash Join', 'hash'],
      ['Merge Join', 'merge'],
    ] as const) {
      for (const [outer, inner] of [
        [sorted, customers],
        [customers, sorted],
      ] as const) {
        expect(mapped(output(join(type, 'Inner', outer, inner)))).toEqual({
          first: scanOf('orders'),
          steps: [{ join: method, scan: scanOf('customers') }],
        });
      }
    }
  });

  it('joins more tables after a start from the subquery, another subquery included', () => {
    const start = join('Hash Join', 'Inner', unique('orders'), customers);
    const regions = join('Hash Join', 'Inner', seq('regions'), start);
    expect(mapped(output(join('Hash Join', 'Right Anti', seq('returns'), regions)))).toEqual({
      first: scanOf('orders'),
      steps: ['customers', 'regions', 'returns'].map((table) => ({
        join: 'hash',
        scan: scanOf(table),
      })),
    });
  });

  const see = 'see "Authoring" in docs/level-spec.md';
  const twoTables = join('Hash Join', 'Inner', customers, seq('regions'));
  const notAtStart = (type: string) =>
    `PostgreSQL makes the rows of orders unique and joins them to other tables with ${type}, but a plan can make rows unique only where it starts; ${see}`;
  const ordinary = (type: string) =>
    `PostgreSQL joins orders, which a subquery reads, with an ordinary ${type}: a unique index shows that its rows cannot repeat a value; ${see}`;
  it.each<[string, Node, string]>([
    [
      'unique rows inside a nested loop',
      join('Nested Loop', 'Inner', customers, unique('orders')),
      notAtStart('Nested Loop'),
    ],
    [
      'unique rows joined to a join',
      join('Hash Join', 'Inner', twoTables, unique('orders')),
      notAtStart('Hash Join'),
    ],
    [
      'a join joined to unique rows',
      join('Hash Join', 'Inner', unique('orders'), twoTables),
      notAtStart('Hash Join'),
    ],
    [
      'an ordinary join that ends with the table of the EXISTS',
      join('Hash Join', 'Inner', customers, seq('orders')),
      ordinary('Hash Join'),
    ],
    [
      'an ordinary join that starts with the table of the EXISTS',
      join('Nested Loop', 'Inner', seq('orders'), customers),
      ordinary('Nested Loop'),
    ],
    [
      'a bitmap scan that looks for a first match',
      join(
        'Nested Loop',
        'Semi',
        customers,
        bitmap('orders', 'orders_customer_id_idx', '(customer_id = customers.customer_id)'),
      ),
      `PostgreSQL looks for the first match in orders with a Bitmap Heap Scan, which collects every match before it returns one; ${see}`,
    ],
    [
      'a subquery that stays a filter',
      node(
        'Seq Scan',
        { 'Relation Name': 'customers', Alias: 'customers' },
        { ...seq('orders'), 'Parent Relationship': 'SubPlan', 'Subplan Name': 'SubPlan 1' },
      ),
      `PostgreSQL runs a subquery as a filter, a SubPlan, instead of joining its table; ${see}`,
    ],
    [
      'a semi-join to a table that no EXISTS reads',
      join('Hash Join', 'Semi', customers, seq('returns')),
      'The Semi Hash Join does not join the table of an EXISTS on its own',
    ],
    [
      'an anti-join to a join',
      join('Hash Join', 'Anti', customers, join('Hash Join', 'Inner', customers, seq('regions'))),
      'The Anti Hash Join does not join the table of a NOT EXISTS on its own',
    ],
    [
      'an outer join',
      join('Hash Join', 'Left', customers, seq('regions')),
      'Hash Join is a Left join, which the plan space does not have',
    ],
    [
      'unique rows of a table in no subquery',
      join('Hash Join', 'Inner', unique('customers'), seq('regions')),
      "Aggregate makes rows unique that are not those of an EXISTS's table, which the plan space does not have",
    ],
    [
      'unique rows of a join',
      node('Unique', {}, join('Hash Join', 'Semi', customers, seq('orders'))),
      "Unique makes rows unique that are not those of an EXISTS's table, which the plan space does not have",
    ],
  ])('fails on %s', (_, root, message) => {
    expect(() => mapped(output(root))).toThrow(new Error(message));
  });

  it('maps a bitmap scan of the subquery that a hash join reads in full', () => {
    const root = join('Hash Join', 'Semi', customers, bitmap('orders', 'orders_status_idx'));
    expect(mapped(output(root)).steps).toEqual([{ join: 'hash', scan: refunded }]);
  });
});

describe('mapExplain with a GROUP BY (ADR 0009, rule 11)', () => {
  // Every EXPLAIN fixture here is written by hand from the names and the order
  // of the fields in PostgreSQL 18's explain.c, with made-up numbers. No
  // PostgreSQL printed them.
  const region: GroupKey = { table: 'stores', column: 'region' };
  const band: GroupKey = { table: 'sales', column: 'amount_cents', divideBy: 1000 };
  const store: GroupKey = { table: 'sales', column: 'store_id' };
  const regionId: GroupKey = { table: 'sales', column: 'region_id' };
  const grouped = (root: unknown, keys: readonly GroupKey[], covering: string[] = []) =>
    mapExplain(root, false, new Set(covering), new Map(), keys);
  const hashed = (key: string[], input: Node = seq('sales')) =>
    node('Aggregate', { Strategy: 'Hashed', 'Group Key': key }, input);
  const join = {
    first: { table: 'sales', access: 'seq' },
    steps: [{ join: 'hash', scan: { table: 'stores', access: 'seq' } }],
  };

  it('maps a GroupAggregate to a sorted aggregate, and drops the Sort under it', () => {
    const { plan: mapped, explain } = grouped(fixture('sorted-aggregate'), [region, band]);
    expect(mapped).toEqual({ ...join, aggregate: 'sorted' });
    expect(explain).toMatchObject({ nodeType: 'Aggregate', estimatedRows: 2300 });
    expect(explain.children.map(({ nodeType }) => nodeType)).toEqual(['Sort']);
  });

  it('maps a HashAggregate to a hash aggregate, and drops the Sort over it', () => {
    const { plan: mapped, explain } = grouped(fixture('hash-aggregate'), [region, band]);
    expect(mapped).toEqual({ ...join, aggregate: 'hash' });
    expect(explain.nodeType).toBe('Sort');
  });

  it("accepts the keys in an index's order, with no table names in a query on one table", () => {
    const index = 'sales_region_store_idx';
    expect(grouped(fixture('index-order-aggregate'), [store, regionId], [index]).plan).toEqual({
      first: { table: 'sales', access: 'index', index },
      steps: [],
      aggregate: 'sorted',
    });
  });

  it.each<[string, string, GroupKey]>([
    ['a name in quotes', 'sales."time"', { table: 'sales', column: 'time' }],
    [
      'a number too large for an integer',
      "(amount_cents / '3000000000'::bigint)",
      { ...band, divideBy: 3_000_000_000 },
    ],
  ])('reads a key with %s', (_, printed, key) => {
    expect(grouped(output(hashed([printed])), [key]).plan.aggregate).toBe('hash');
  });

  const see = 'see "Authoring" in docs/level-spec.md';
  const groupsBy = (found: string, wanted: string) =>
    `PostgreSQL groups by ${found}, but the keys of the GROUP BY are ${wanted}; ${see}`;
  it.each<[string, unknown, GroupKey[], string]>([
    [
      'an Aggregate below a join',
      fixture('aggregate-below-join'),
      [region],
      `PostgreSQL groups rows with Aggregate below the top of the plan, but a plan groups them once, after every join; ${see}`,
    ],
    [
      'an Aggregate under two Sorts',
      output(node('Sort', {}, node('Sort', {}, hashed(['store_id'])))),
      [store],
      `The query has a GROUP BY, but PostgreSQL's plan has Sort where its aggregate should be, at the top or under one Sort; ${see}`,
    ],
    [
      'a plan with no Aggregate',
      output(seq('sales')),
      [store],
      `The query has a GROUP BY, but PostgreSQL's plan has Seq Scan where its aggregate should be, at the top or under one Sort; ${see}`,
    ],
    [
      'the strategy Plain',
      fixture('plain-aggregate'),
      [store],
      `PostgreSQL groups rows with the strategy Plain, but a plan has only Hashed and Sorted; ${see}`,
    ],
    [
      'the strategy Mixed',
      fixture('mixed-aggregate'),
      [store],
      `PostgreSQL groups rows with the strategy Mixed, but a plan has only Hashed and Sorted; ${see}`,
    ],
    [
      'a Group node',
      fixture('group-node'),
      [store],
      `PostgreSQL groups rows with a Group node, which computes no aggregate and which the plan space does not have; ${see}`,
    ],
    [
      'an Incremental Sort under the aggregate',
      fixture('incremental-sort'),
      [regionId, store],
      `PostgreSQL sorts the rows of the GROUP BY with an Incremental Sort, one run of the first key at a time, but the cost model charges a full sort; ${see}`,
    ],
    [
      'a key that PostgreSQL dropped',
      fixture('dropped-key'),
      [{ table: 'stores', column: 'store_id' }, region],
      groupsBy('store_id', 'stores.store_id, stores.region'),
    ],
    [
      'another key',
      output(hashed(['sales.store_id', '(sales.amount_cents / 100)'])),
      [store, band],
      groupsBy(
        'sales.store_id, (sales.amount_cents / 100)',
        'sales.store_id, sales.amount_cents / 1000',
      ),
    ],
    [
      'the same column of another table',
      output(hashed(['stores.store_id'])),
      [store],
      groupsBy('stores.store_id', 'sales.store_id'),
    ],
    [
      'a Group Key that is not a list',
      output(node('Aggregate', { 'Group Key': 'store_id' }, seq('sales'))),
      [store],
      'The EXPLAIN field "Group Key" is not a list of strings',
    ],
    [
      'a Group Key that is not text',
      output(node('Aggregate', { 'Group Key': [1] }, seq('sales'))),
      [store],
      'The EXPLAIN field "Group Key" is not a list of strings',
    ],
  ])('fails on %s', (_, root, keys, message) => {
    expect(() => grouped(root, keys)).toThrow(new Error(message));
  });
});

describe('checkHashFits (ADR 0009, rule 6)', () => {
  // hash-fits.json and hash-spills.json are written by hand too, in the shape
  // of EXPLAIN (ANALYZE, FORMAT JSON).
  const check = (root: unknown) => () => {
    checkHashFits(root);
  };

  it('accepts a hash aggregate with one batch', () => {
    expect(check(fixture('hash-fits'))).not.toThrow();
  });

  it('fails on a hash aggregate with more batches, which wrote rows to disk', () => {
    expect(check(fixture('hash-spills'))).toThrow(
      new Error(
        'The best plan uses a hash aggregate, but its hash table is larger than memory: PostgreSQL needs 9 batches, and the cost model never charges for more than one; see "Authoring" in docs/level-spec.md',
      ),
    );
  });

  it.each([
    ['a sorted aggregate', fixture('sorted-aggregate')],
    ['a hash aggregate that did not run', fixture('hash-aggregate')],
  ])('fails on %s, which shows no batches', (_, root) => {
    expect(check(root)).toThrow(
      new Error(
        'The check that a hash aggregate fits in memory needs a plan that ran one, with its "HashAgg Batches"',
      ),
    );
  });
});
