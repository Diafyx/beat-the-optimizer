/**
 * Maps PostgreSQL's `EXPLAIN (FORMAT JSON)` output into the game's plan space
 * (docs/level-format.md, Plans), and summarises it for `optimizer.explain`.
 * Anything the plan space cannot express fails with a message naming it.
 */
import type { ExplainNode, Plan, Scan, Step } from '../src/engine/level.ts';
import { at } from './generate.ts';

/** One node of EXPLAIN (FORMAT JSON) output, with the fields the mapper reads. */
interface PgNode {
  readonly type: string;
  readonly relation: string | null;
  readonly alias: string | null;
  readonly index: string | null;
  readonly indexCond: string | null;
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
}

/** What the mapper knows about the level. */
interface Reading {
  /** Whether the query has a LIMIT. */
  readonly limited: boolean;
  /** The indexes the level says cover the query. */
  readonly covering: ReadonlySet<string>;
}

export type Json = Readonly<Record<string, unknown>>;

export const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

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

function readNode(raw: unknown): PgNode {
  if (!isObject(raw)) throw new Error('An EXPLAIN node is not an object');
  const plans = raw['Plans'] ?? [];
  if (!Array.isArray(plans)) throw new Error('The EXPLAIN field "Plans" is not an array');
  return {
    type: required(text(raw, 'Node Type'), 'An EXPLAIN node', 'Node Type'),
    relation: text(raw, 'Relation Name'),
    alias: text(raw, 'Alias'),
    index: text(raw, 'Index Name'),
    indexCond: text(raw, 'Index Cond'),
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

/** Where docs/level-spec.md says what to do about a plan the game cannot show. */
const SEE = 'see "Authoring" in docs/level-spec.md';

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

function unsupported(node: PgNode): never {
  switch (node.type) {
    case 'BitmapAnd':
    case 'BitmapOr':
      throw new Error(`${node.type} combines several indexes, which the plan space does not have`);
    case 'Gather':
    case 'Gather Merge':
      throw new Error(`${node.type} runs workers in parallel, which the plan space does not have`);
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

function scan(node: PgNode, { covering }: Reading): Part {
  const table = required(node.relation, node.type, 'Relation Name');
  const aliases = [required(node.alias, node.type, 'Alias')];
  if (node.type === 'Seq Scan') {
    return { first: { table, access: 'seq' }, cond: null, steps: [], aliases, bitmaps: [] };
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
    case 'Limit':
      throw new Error('A Limit is in the plan space only at the top of the plan');
    case 'Hash Join':
    case 'Merge Join': {
      const [outer, inner] = pair(node, reading);
      if (reading.limited && inner.steps.length > 0) {
        throw new Error(
          `The inner input of ${node.type} is a join, but with a LIMIT the outer input must be the join, since it is the one that streams`,
        );
      }
      // Without a LIMIT both are symmetric in the cost model, so the joined
      // side is the left. pair() has checked that one side is a single table.
      const [left, right] = inner.steps.length === 0 ? [outer, inner] : [inner, outer];
      return append(left, right, {
        join: node.type === 'Hash Join' ? 'hash' : 'merge',
        scan: right.first,
      });
    }
    case 'Nested Loop': {
      const [outer, inner] = pair(node, reading);
      if (inner.steps.length > 0) {
        throw new Error(
          `The inner input of Nested Loop is a join, so the plan is not left-deep; ${SEE}`,
        );
      }
      const { first } = inner;
      return append(
        outer,
        inner,
        first.access === 'index' && references(inner.cond, outer.aliases)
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

/**
 * PostgreSQL's plan from `output`, the parsed output of
 * `EXPLAIN (FORMAT JSON)`, as a plan in the plan space and an EXPLAIN summary.
 * A query with a LIMIT (`limited`) has a Limit node at the top of its plan.
 * `covering` names the indexes that cover the query, in a level with an index
 * on two columns. `bitmaps` names the tables read by a Bitmap Heap Scan.
 */
export function mapExplain(
  output: unknown,
  limited = false,
  covering: ReadonlySet<string> = new Set(),
): { plan: Plan; explain: ExplainNode; bitmaps: readonly string[] } {
  const root: unknown = Array.isArray(output) && output.length === 1 ? output[0] : undefined;
  if (!isObject(root)) throw new Error('EXPLAIN output must be one plan, in FORMAT JSON');
  const node = readNode(root['Plan']);
  if (limited && node.type !== 'Limit') {
    throw new Error(`The query has a LIMIT, but PostgreSQL's plan starts with ${node.type}`);
  }
  const { first, steps, bitmaps } = part(limited ? single(node) : node, {
    limited,
    covering,
  });
  return { plan: { first, steps }, explain: summary(node), bitmaps };
}
