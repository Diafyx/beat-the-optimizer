import { basename } from 'node:path';

/** One spec and the level file that authoring writes from it. */
export interface Target {
  readonly spec: string;
  readonly level: string;
}

/**
 * The example spec is authored too, so a change to the pipeline runs it
 * against PostgreSQL even before there are levels.
 */
export const EXAMPLE: Target = {
  spec: 'authoring/fixtures/example-spec.yaml',
  level: 'authoring/fixtures/example-level.json',
};

/** The example with a LIMIT, whose stops a test also measures on its rows. */
export const LIMIT_EXAMPLE: Target = {
  spec: 'authoring/fixtures/limit-spec.yaml',
  level: 'authoring/fixtures/limit-level.json',
};

/** The example with four tables, a star, so four-table plans and counts run on PostgreSQL. */
export const STAR_EXAMPLE: Target = {
  spec: 'authoring/fixtures/star-spec.yaml',
  level: 'authoring/fixtures/star-level.json',
};

/** The example with indexes on two columns, whose counts a test also measures on its rows. */
export const TWO_COLUMN_INDEX_EXAMPLE: Target = {
  spec: 'authoring/fixtures/two-column-index-spec.yaml',
  level: 'authoring/fixtures/two-column-index-level.json',
};

/** The examples with a subquery, whose counts a test also measures on their rows. */
export const EXISTS_EXAMPLE: Target = {
  spec: 'authoring/fixtures/exists-spec.yaml',
  level: 'authoring/fixtures/exists-level.json',
};
export const NOT_EXISTS_EXAMPLE: Target = {
  spec: 'authoring/fixtures/not-exists-spec.yaml',
  level: 'authoring/fixtures/not-exists-level.json',
};

/** The example with statistics objects, which a test also works out from its rows. */
export const STATISTICS_EXAMPLE: Target = {
  spec: 'authoring/fixtures/statistics-spec.yaml',
  level: 'authoring/fixtures/statistics-level.json',
};

/** The example with a GROUP BY, whose groups a test also counts on its rows. */
export const GROUP_BY_EXAMPLE: Target = {
  spec: 'authoring/fixtures/group-by-spec.yaml',
  level: 'authoring/fixtures/group-by-level.json',
};

/** Every example, in the order they are authored. */
export const EXAMPLES: readonly Target[] = [
  EXAMPLE,
  LIMIT_EXAMPLE,
  STAR_EXAMPLE,
  TWO_COLUMN_INDEX_EXAMPLE,
  EXISTS_EXAMPLE,
  NOT_EXISTS_EXAMPLE,
  STATISTICS_EXAMPLE,
  GROUP_BY_EXAMPLE,
];

/**
 * What `npm run author-level` writes: the examples, then `levels/<name>.json`
 * for each `levels/specs/<name>.yaml`. Throws if it was given arguments, or
 * if a level file in `levels/` has no spec, since the drift check could not
 * regenerate it.
 */
export function authoringTargets(
  args: readonly string[],
  specs: readonly string[],
  levels: readonly string[],
): Target[] {
  if (args.length > 0) throw new Error('Usage: npm run author-level (it takes no arguments)');
  const targets = [...specs]
    .sort()
    .map((spec) => ({ spec, level: `levels/${basename(spec, '.yaml')}.json` }));
  const written = new Set(targets.map(({ level }) => level));
  const orphans = levels.filter((level) => !written.has(level));
  if (orphans.length > 0) {
    throw new Error(`These level files have no spec in levels/specs/: ${orphans.join(', ')}`);
  }
  return [...EXAMPLES, ...targets];
}

/** `attempt()`, retried after `wait()` until it returns or has thrown `times` times. */
export function retry<T>(attempt: () => T, wait: () => void, times: number): T {
  for (let tries = 1; ; tries += 1) {
    try {
      return attempt();
    } catch (error) {
      if (tries >= times) throw error;
      wait();
    }
  }
}
