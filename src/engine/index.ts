/**
 * The engine's public API. Code outside src/engine imports only this module
 * (eslint.config.js enforces it), so the engine's internals can change freely.
 */
export type {
  Aggregate,
  AggregateMethod,
  Cardinalities,
  Column,
  ColumnRef,
  ColumnStats,
  CombinationValue,
  ExplainNode,
  GroupBy,
  GroupKey,
  Index,
  JoinMethod,
  JoinPredicate,
  Level,
  Lock,
  Plan,
  Scalar,
  Scan,
  StatisticsKind,
  StatisticsObject,
  Step,
  Stop,
  StopMerge,
  StopStart,
  StopStep,
  Subquery,
  Table,
} from './level.ts';
export {
  groupSorts,
  planCost,
  planStream,
  type GroupSorts,
  type Operator,
  type PlanCost,
  type Stream,
  type StreamStart,
} from './cost.ts';
export { indexColumns, isSkipScan } from './indexes.ts';
export { neededStops, stopKey, type NeededStep, type NeededStop } from './stops.ts';
export { allowedByLocks, bestPlan, enumeratePlans, joinOrder, type BestPlan } from './plans.ts';
export { validateLevel, type LevelError } from './validate.ts';
