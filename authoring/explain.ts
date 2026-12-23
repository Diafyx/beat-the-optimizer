/**
 * Maps PostgreSQL's `EXPLAIN (FORMAT JSON)` output into the game's plan space
 * (docs/level-format.md, Plans), and summarises it for `optimizer.explain`.
 * Anything the plan space cannot express fails with a message naming it.
 */
import type {
  AggregateMethod,
  ExplainNode,
  GroupKey,
  Plan,
  Scan,
  Step,
  Subquery,
} from '../src/engine/level.ts';
import { divided } from './counts.ts';
import { at } from './generate.ts';

/** One node of EXPLAIN (FORMAT JSON) output, with the fields the mapper reads. */
interface PgNode {
  readonly type: string;
  readonly relation: string | null;
  readonly alias: string | null;
  readonly index: string | null;
  readonly indexCond: string | null;
  readonly joinType: string;
  /** How an Aggregate groups its rows, and by what. */
  readonly strategy: string | null;
  readonly groupKey: readonly string[];
  /** The batches a hash aggregate needed, if the query ran: 1 if it fit in memory. */
  readonly batches: number | null;
  readonly rows: number;
  readonly cost: number;
  readonly children: readonly PgNode[];
}

/** A left-deep plan so far, with the aliases of its tables. */
interface Part {
  readonly first: Scan;
  /** The first scan's index condition, which shows whether it is parameterised. */
  readonly cond: string | null;
  readonly steps: readonly Step[];
  readonly aliases: readonly string[];
  /** The tables read by a Bitmap Heap Scan, which returns rows in storage order. */
  readonly bitmaps: readonly string[];
  /** Whether the first scan's rows were made unique (ADR 0008, rule 5). */
  readonly unique: boolean;
}

/** What the mapper knows about the level. */
interface Reading {
  /** Whether the query has a LIMIT. */
  readonly limited: boolean;
  /** The indexes the level says cover the query. */
  readonly covering: ReadonlySet<string>;
  /** The tables that a subquery reads, with its kind. */
  readonly subqueries: ReadonlyMap<string, Subquery>;
  /** Whether the query has a GROUP BY, whose aggregate is only at the top of the plan. */
  readonly grouped: boolean;
}

export type Json = Readonly<Record<string, unknown>>;

export const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Where docs/level-spec.md says what to do about a plan the game cannot show. */
const SEE = 'see "Authoring" in docs/level-spec.md';

function text(node: Json, key: string): string | null {
  const value = node[key];
  if (value !== undefined && typeof value !== 'string') {
    throw new Error(`The EXPLAIN field "${key}" is not a string`);
  }
  return value ?? null;
}

function number(node: Json, key: string): number {
  const value = node[key];
  if (typeof value !== 'number') throw new Error(`The EXPLAIN field "${key}" is not a number`);
  return value;
}

function strings(node: Json, key: string): readonly string[] {
  const value: unknown = node[key] ?? [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new Error(`The EXPLAIN field "${key}" is not a list of strings`);
  }
  return value;
}

function readNode(raw: unknown): PgNode {
  if (!isObject(raw)) throw new Error('An EXPLAIN node is not an object');
  const plans = raw['Plans'] ?? [];
  if (!Array.isArray(plans)) throw new Error('The EXPLAIN field "Plans" is not an array');
  if (text(raw, 'Parent Relationship') === 'SubPlan') {
    throw new Error(
      `PostgreSQL runs a subquery as a filter, a SubPlan, instead of joining its table; ${SEE}`,
    );
  }
  return {
    type: required(text(raw, 'Node Type'), 'An EXPLAIN node', 'Node Type'),
    relation: text(raw, 'Relation Name'),
    alias: text(raw, 'Alias'),
    index: text(raw, 'Index Name'),
    indexCond: text(raw, 'Index Cond'),
    joinType: text(raw, 'Join Type') ?? 'Inner',
    strategy: text(raw, 'Strategy'),
    groupKey: strings(raw, 'Group Key'),
    batches: 'HashAgg Batches' in raw ? number(raw, 'HashAgg Batches') : null,
    rows: number(raw, 'Plan Rows'),
    cost: number(raw, 'Total Cost'),
    children: plans.map(readNode),
  };
}

function required(value: string | null, what: string, field: string): string {
  if (value === null) throw new Error(`${what} has no "${field}"`);
  return value;
}

function inputs(node: PgNode, count: number): readonly PgNode[] {
  if (node.children.length !== count) {
    throw new Error(
      `${node.type} has ${String(node.children.length)} inputs, expected ${String(count)}`,
    );
  }
  return node.children;
}

const single = (node: PgNode): PgNode => at(inputs(node, 1), 0);

/**
 * The outer and inner inputs of a join, as plans so far. Fails if both are
 * joins: PostgreSQL searches bushy plans, and the game's are left-deep.
 */
function pair(node: PgNode, reading: Reading): [Part, Part] {
  const children = inputs(node, 2);
  const outer = part(at(children, 0), reading);
  const inner = part(at(children, 1), reading);
  if (outer.steps.length > 0 && inner.steps.length > 0) {
    throw new Error(
      `PostgreSQL chose a bushy plan: both inputs of ${node.type} are joins, and the game's plans join one table at a time; ${SEE}`,
    );
  }
  return [outer, inner];
}

/** The join types of a subquery's join. In a right one, its table is the outer input. */
const SUBQUERY_JOINS: ReadonlyMap<string, { readonly kind: Subquery; readonly right: boolean }> =
  new Map([
    ['Semi', { kind: 'exists', right: false }],
    ['Right Semi', { kind: 'exists', right: true }],
    ['Anti', { kind: 'notExists', right: false }],
    ['Right Anti', { kind: 'notExists', right: true }],
  ]);

/**
 * The tables joined so far and the one that `node` joins to them (ADR 0008,
 * rule 9). A semi-join or an anti-join joins the subquery's table. An inner
 * join can also start from it, once its rows are unique.
 */
function sides(node: PgNode, [outer, inner]: [Part, Part], { subqueries }: Reading): [Part, Part] {
  const subquery = SUBQUERY_JOINS.get(node.joinType);
  if (subquery !== undefined) {
    const [left, right] = subquery.right ? [inner, outer] : [outer, inner];
    if (right.steps.length > 0 || subqueries.get(right.first.table) !== subquery.kind) {
      throw new Error(
        `The ${node.joinType} ${node.type} does not join the table of ${subquery.kind === 'exists' ? 'an EXISTS' : 'a NOT EXISTS'} on its own`,
      );
    }
    return [left, right];
  }
  if (node.joinType !== 'Inner') {
    throw new Error(`${node.type} is a ${node.joinType} join, which the plan space does not have`);
  }
  // A hash or merge join is symmetric in the cost model, so the joined side is
  // the left, and of two tables the one whose rows were made unique.
  // pair() has checked that one side is a single table.
  const symmetric = node.type !== 'Nested Loop';
  const swap = symmetric && (inner.steps.length > 0 || (inner.unique && outer.steps.length === 0));
  const [left, right] = swap ? [inner, outer] : [outer, inner];
  if (right.unique) {
    throw new Error(
      `PostgreSQL makes the rows of ${right.first.table} unique and joins them to other tables with ${node.type}, but a plan can make rows unique only where it starts; ${SEE}`,
    );
  }
  for (const { first, steps, unique } of [left, right]) {
    if (steps.length === 0 && !unique && subqueries.has(first.table)) {
      throw new Error(
        `PostgreSQL joins ${first.table}, which a subquery reads, with an ordinary ${node.type}: a unique index shows that its rows cannot repeat a value; ${SEE}`,
      );
    }
  }
  return [left, right];
}

function unsupported(node: PgNode): never {
  switch (node.type) {
    case 'BitmapAnd':
    case 'BitmapOr':
      throw new Error(`${node.type} combines several indexes, which the plan space does not have`);
    case 'Gather':
    case 'Gather Merge':
      throw new Error(`${node.type} runs workers in parallel, which the plan space does not have`);
    case 'Group':
      throw new Error(
        `PostgreSQL groups rows with a Group node, which computes no aggregate and which the plan space does not have; ${SEE}`,
      );
    default:
      throw new Error(`Unknown EXPLAIN node type ${node.type}`);
  }
}

/** The Bitmap Index Scan under a Bitmap Heap Scan. */
function bitmapIndex(node: PgNode): PgNode {
  const child = single(node);
  return child.type === 'Bitmap Index Scan' ? child : unsupported(child);
}

/**
 * Fails if PostgreSQL reads the table differently from how the level scores
 * the index (ADR 0007, rule 10): index-only exactly when it covers the query.
 * A Bitmap Heap Scan always visits the table.
 */
function checkReading(
  node: PgNode,
  table: string,
  index: string,
  covering: ReadonlySet<string>,
): void {
  const covers = covering.has(index);
  if ((node.type === 'Index Only Scan') !== covers) {
    throw new Error(
      `PostgreSQL reads ${table} through ${index} with ${node.type === 'Bitmap Heap Scan' ? 'a' : 'an'} ${node.type}, but the level scores it as ${covers ? 'index-only, since the index covers the query' : 'a scan that visits the table for every match'}; ${SEE}`,
    );
  }
}

/** The scan of an EXISTS's table, under the node that makes its rows unique. */
function madeUnique(node: PgNode, reading: Reading): Part {
  if (reading.grouped) {
    throw new Error(
      `PostgreSQL groups rows with ${node.type} below the top of the plan, but a plan groups them once, after every join; ${SEE}`,
    );
  }
  if (reading.subqueries.size === 0) return unsupported(node);
  const input = part(single(node), reading);
  if (input.steps.length > 0 || reading.subqueries.get(input.first.table) !== 'exists') {
    throw new Error(
      `${node.type} makes rows unique that are not those of an EXISTS's table, which the plan space does not have`,
    );
  }
  return { ...input, unique: true };
}

function scan(node: PgNode, { covering }: Reading): Part {
  const table = required(node.relation, node.type, 'Relation Name');
  const aliases = [required(node.alias, node.type, 'Alias')];
  if (node.type === 'Seq Scan') {
    return {
      first: { table, access: 'seq' },
      cond: null,
      steps: [],
      aliases,
      bitmaps: [],
      unique: false,
    };
  }
  const bitmap = node.type === 'Bitmap Heap Scan';
  const indexNode = bitmap ? bitmapIndex(node) : node;
  const index = required(indexNode.index, indexNode.type, 'Index Name');
  checkReading(node, table, index, covering);
  return {
    first: { table, access: 'index', index },
    cond: indexNode.indexCond,
    steps: [],
    aliases,
    bitmaps: bitmap ? [table] : [],
    unique: false,
  };
}

/** Whether `cond` names a column of one of `aliases`, outside string literals. */
function references(cond: string | null, aliases: readonly string[]): boolean {
  const code = (cond ?? '').replace(/'(?:[^']|'')*'/g, "''");
  return aliases.some((alias) => new RegExp(`(^|[^\\w."])${alias}\\.`).test(code));
}

const append = (left: Part, right: Part, step: Step): Part => ({
  ...left,
  steps: [...left.steps, step],
  aliases: [...left.aliases, ...right.aliases],
  bitmaps: [...left.bitmaps, ...right.bitmaps],
});

/**
 * The plan so far under `node`. With a LIMIT, which input of a
 * join streams decides its cost (ADR 0006, rule 9), so the inputs never swap.
 */
function part(node: PgNode, reading: Reading): Part {
  switch (node.type) {
    case 'Seq Scan':
    case 'Index Scan':
    case 'Index Only Scan':
    case 'Bitmap Heap Scan':
      return scan(node, reading);
    // Hash, Materialize and Memoize belong to their join; sorts are added by
    // the cost model where they are needed.
    case 'Hash':
    case 'Materialize':
    case 'Memoize':
    case 'Sort':
    case 'Incremental Sort':
      return part(single(node), reading);
    // HashAggregate, or Unique over a Sort.
    case 'Aggregate':
    case 'Unique':
      return madeUnique(node, reading);
    case 'Limit':
      throw new Error('A Limit is in the plan space only at the top of the plan');
    case 'Hash Join':
    case 'Merge Join': {
      const inputs = pair(node, reading);
      if (reading.limited && inputs[1].steps.length > 0) {
        throw new Error(
          `The inner input of ${node.type} is a join, but with a LIMIT the outer input must be the join, since it is the one that streams`,
        );
      }
      const [left, right] = sides(node, inputs, reading);
      return append(left, right, {
        join: node.type === 'Hash Join' ? 'hash' : 'merge',
        scan: right.first,
      });
    }
    case 'Nested Loop': {
      const inputs = pair(node, reading);
      if (inputs[1].steps.length > 0) {
        throw new Error(
          `The inner input of Nested Loop is a join, so the plan is not left-deep; ${SEE}`,
        );
      }
      const [left, right] = sides(node, inputs, reading);
      const { first } = right;
      if (SUBQUERY_JOINS.has(node.joinType) && right.bitmaps.length > 0) {
        throw new Error(
          `PostgreSQL looks for the first match in ${first.table} with a Bitmap Heap Scan, which collects every match before it returns one; ${SEE}`,
        );
      }
      return append(
        left,
        right,
        first.access === 'index' && references(right.cond, left.aliases)
          ? { join: 'indexNestedLoop', table: first.table, index: first.index }
          : { join: 'nestedLoop', scan: first },
      );
    }
    default:
      return unsupported(node);
  }
}

const summary = (node: PgNode): ExplainNode => ({
  nodeType: node.type,
  relation: node.relation,
  index: node.index,
  estimatedRows: node.rows,
  estimatedCost: node.cost,
  children: node.children.map(summary),
});

/** The top node of the plan in `output`, which EXPLAIN (FORMAT JSON) returned. */
function topNode(output: unknown): PgNode {
  const root: unknown = Array.isArray(output) && output.length === 1 ? output[0] : undefined;
  if (!isObject(root)) throw new Error('EXPLAIN output must be one plan, in FORMAT JSON');
  return readNode(root['Plan']);
}

/**
 * The aggregate of a query with a GROUP BY: the `top` of its plan, or under one
 * Sort there, which the cost model adds for the ORDER BY (ADR 0009, rule 11).
 */
function topAggregate(top: PgNode): PgNode {
  const node = top.type === 'Sort' ? single(top) : top;
  if (node.type === 'Group') return unsupported(node);
  if (node.type !== 'Aggregate') {
    throw new Error(
      `The query has a GROUP BY, but PostgreSQL's plan has ${node.type} where its aggregate should be, at the top or under one Sort; ${SEE}`,
    );
  }
  return node;
}

/** How each strategy of an Aggregate groups its rows. The others, Plain and Mixed, are not in the plan space. */
const STRATEGIES: ReadonlyMap<string | null, AggregateMethod> = new Map([
  ['Hashed', 'hash'],
  ['Sorted', 'sorted'],
]);

/**
 * A key as EXPLAIN prints it, without its parentheses, its quotes and the type
 * of a constant, none of which can be part of a name or a number:
 * `((orders.amount / 100))` under a Sort, and `'3000000000'::bigint` for a
 * number too large for an integer.
 */
const plain = (key: string): string => key.replace(/::bigint|[()"']/g, '');

/** Fails unless `node` groups by exactly `keys`. PostgreSQL can change their order, to use an index's. */
function checkKeys({ groupKey }: PgNode, keys: readonly GroupKey[]): void {
  const found = groupKey.map(plain);
  // A query on one table has no table names in its plan.
  const same = keys.every(({ table, column, divideBy }) => {
    const key = divided(column, divideBy);
    return found.includes(key) || found.includes(`${table}.${key}`);
  });
  if (found.length !== keys.length || !same) {
    const wanted = keys.map(({ table, column, divideBy }) =>
      divided(`${table}.${column}`, divideBy),
    );
    throw new Error(
      `PostgreSQL groups by ${groupKey.join(', ')}, but the keys of the GROUP BY are ${wanted.join(', ')}; ${SEE}`,
    );
  }
}

/** How the aggregate `node` groups its rows, and the plan of its rows (ADR 0009, rule 11). */
function grouping(
  node: PgNode,
  keys: readonly GroupKey[],
): { readonly aggregate: AggregateMethod; readonly input: PgNode } {
  const aggregate = STRATEGIES.get(node.strategy);
  if (aggregate === undefined) {
    throw new Error(
      `PostgreSQL groups rows with the strategy ${String(node.strategy)}, but a plan has only Hashed and Sorted; ${SEE}`,
    );
  }
  checkKeys(node, keys);
  const input = single(node);
  if (input.type === 'Incremental Sort') {
    throw new Error(
      `PostgreSQL sorts the rows of the GROUP BY with an Incremental Sort, one run of the first key at a time, but the cost model charges a full sort; ${SEE}`,
    );
  }
  // part() drops a Sort under the aggregate, as the cost model adds it.
  return { aggregate, input };
}

/**
 * Fails if the hash table of the level's query doesn't fit in memory, which the
 * cost model never charges for (ADR 0009, rule 6). `output` is the parsed result
 * of `hashAggregateSql(spec)`, run because the level's best plan hashes.
 */
export function checkHashFits(output: unknown): void {
  const { strategy, batches } = topAggregate(topNode(output));
  if (strategy !== 'Hashed' || batches === null) {
    throw new Error(
      'The check that a hash aggregate fits in memory needs a plan that ran one, with its "HashAgg Batches"',
    );
  }
  if (batches > 1) {
    throw new Error(
      `The best plan uses a hash aggregate, but its hash table is larger than memory: PostgreSQL needs ${String(batches)} batches, and the cost model never charges for more than one; ${SEE}`,
    );
  }
}

/**
 * PostgreSQL's plan from `output`, the parsed output of
 * `EXPLAIN (FORMAT JSON)`, as a plan in the plan space and an EXPLAIN summary.
 * A query with a LIMIT (`limited`) has a Limit node at the top of its plan.
 * `covering` names the indexes that cover the query, in a level that scores
 * index-only scans, `subqueries` the tables that a subquery reads, and `keys`
 * the keys of its GROUP BY, if it has one.
 * `bitmaps` names the tables read by a Bitmap Heap Scan.
 */
export function mapExplain(
  output: unknown,
  limited = false,
  covering: ReadonlySet<string> = new Set(),
  subqueries: ReadonlyMap<string, Subquery> = new Map(),
  keys?: readonly GroupKey[],
): { plan: Plan; explain: ExplainNode; bitmaps: readonly string[] } {
  const node = topNode(output);
  if (limited && node.type !== 'Limit') {
    throw new Error(`The query has a LIMIT, but PostgreSQL's plan starts with ${node.type}`);
  }
  const group = keys === undefined ? null : grouping(topAggregate(node), keys);
  const { first, steps, bitmaps } = part(group?.input ?? (limited ? single(node) : node), {
    limited,
    covering,
    subqueries,
    grouped: group !== null,
  });
  const aggregate = group === null ? {} : { aggregate: group.aggregate };
  return { plan: { first, steps, ...aggregate }, explain: summary(node), bitmaps };
}
