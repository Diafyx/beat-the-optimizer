// The LIMIT example (fixtures/limit-spec.yaml) measured twice: by PostgreSQL in
// the authoring run, whose counts are in fixtures/limit-level.json, and here,
// on the same generated rows, by ADR 0006's definitions. The two must agree.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Level } from '../src/engine/level.ts';
import { validateLevel } from '../src/engine/validate.ts';
import { datasetOf, levelFrom } from '../tests/engine/dataset.ts';
import { parseSpec } from './spec.ts';

const spec = parseSpec(readFileSync(new URL('fixtures/limit-spec.yaml', import.meta.url), 'utf8'));
const authored = JSON.parse(
  readFileSync(new URL('fixtures/limit-level.json', import.meta.url), 'utf8'),
) as Level;

describe('the LIMIT example', () => {
  const measured = levelFrom(datasetOf(spec));

  it('has the counts PostgreSQL measured, every stop included', () => {
    expect(authored.cardinalities).toEqual(measured.cardinalities);
  });

  it('is a valid format 2 level whose plan stops early', () => {
    expect(validateLevel(authored)).toEqual([]);
    expect(authored).toMatchObject({ format: 2, limit: 5 });
    expect(authored.costs.optimizer).toBeGreaterThan(authored.costs.best);
  });
});
