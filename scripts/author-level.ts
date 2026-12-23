// Authors every level: for each spec (scripts/lib/authoring.ts), loads its data
// into PostgreSQL, measures it and writes the level file, formatted by
// Prettier. It runs psql with the usual PG* environment variables, as a
// superuser (the settings use ALTER SYSTEM), and keeps the tables in the
// schema "authoring", which it drops and recreates. It needs a database, so it
// runs only in CI (.github/workflows/authoring.yml). The steps are in
// docs/level-spec.md.
import { execFileSync } from 'node:child_process';
import {
  createWriteStream,
  globSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { format, resolveConfig } from 'prettier';
import {
  VISIBILITY_EXTENSION,
  checkMarked,
  measure,
  measureStops,
  unmarkedPagesSql,
} from '../authoring/counts.ts';
import { checkHashFits } from '../authoring/explain.ts';
import { generate } from '../authoring/generate.ts';
import { statsColumns, writeLevel } from '../authoring/level.ts';
import { hashAggregateSql, levelSql, query, scoring } from '../authoring/query.ts';
import { applySettingsSql, checkSettings, showSettingsSql } from '../authoring/settings.ts';
import { hasStatistics, parseSpec, scoresIndexOnly } from '../authoring/spec.ts';
import { afterAnalyzeSql, analyzeSql, loadSql } from '../authoring/sql.ts';
import { EXTENDED_STATS_SQL, statsSql } from '../authoring/stats.ts';
import { authoringTargets, retry } from './lib/authoring.ts';

const targets = authoringTargets(
  process.argv.slice(2),
  globSync('levels/specs/*.yaml'),
  globSync('levels/*.json'),
);

const SCHEMA = 'authoring';
const env = { ...process.env, PGOPTIONS: `-c search_path=${SCHEMA}` };

/** Runs psql and returns what it prints: values only, unaligned. */
const psql = (args: readonly string[], input?: string): string =>
  execFileSync('psql', ['-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', ...args], {
    encoding: 'utf8',
    env,
    maxBuffer: 1 << 28,
    ...(input === undefined ? {} : { input }),
  }).trim();
const run = (sql: string): string => psql(['-c', sql]);
const json = (sql: string): unknown => JSON.parse(run(sql));

// ALTER SYSTEM cannot run in a transaction, so the script goes through -f,
// which sends one statement at a time. The reload reaches new connections
// asynchronously, so SHOW is retried until it has the settings.
psql(['-f', '-'], applySettingsSql());
const settings = retry(
  () => {
    const shown = json(showSettingsSql());
    checkSettings(shown);
    return shown;
  },
  () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200),
  10,
);
const version = run('SHOW server_version_num');

const dir = mkdtempSync(join(tmpdir(), 'author-level-'));
try {
  for (const target of targets) {
    const spec = parseSpec(readFileSync(target.spec, 'utf8'));
    run(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    run(`CREATE SCHEMA ${SCHEMA}`);

    const tables = generate(spec);
    await pipeline(Readable.from(loadSql(spec, tables)), createWriteStream(join(dir, 'load.sql')));
    writeFileSync(join(dir, 'after-analyze.sql'), afterAnalyzeSql(spec));
    psql(['-f', join(dir, 'load.sql')]);
    const vacuums = scoresIndexOnly(spec);
    if (vacuums) {
      run(VISIBILITY_EXTENSION);
      // VACUUM doesn't mark a page that a checkpoint is writing, so this waits
      // for a running one and writes the new tables before VACUUM starts.
      run('CHECKPOINT');
    }
    run(analyzeSql(spec, vacuums));
    if (vacuums) checkMarked(json(unmarkedPagesSql(spec)));
    psql(['-f', join(dir, 'after-analyze.sql')]);

    const columns = statsColumns(spec);
    const explain = json(`EXPLAIN (FORMAT JSON) ${levelSql(spec)}`);
    const count = (sql: string): number => Number(run(sql));
    const counted = measure(query(spec), count);
    // With a LIMIT, the counts up to each stop (ADR 0006, rule 8).
    const cardinalities =
      spec.level.limit === undefined
        ? counted
        : {
            ...counted,
            stops: measureStops(scoring(spec, counted), query(spec), { count, json }),
          };
    const level = writeLevel(spec, {
      version,
      settings,
      stats: columns.length === 0 ? null : json(statsSql(columns)),
      extendedStats: hasStatistics(spec) ? json(EXTENDED_STATS_SQL) : null,
      explain,
      cardinalities,
    });
    if (level.costs.bestPlan.aggregate === 'hash') {
      // A level never rewards a hash table larger than memory (ADR 0009, rule
      // 6). The settings that force a hash aggregate end with this session.
      const statements = hashAggregateSql(spec).flatMap((sql) => ['-c', sql]);
      checkHashFits(JSON.parse(psql(statements)));
    }
    const options = { ...(await resolveConfig(target.level)), filepath: target.level };
    writeFileSync(target.level, await format(JSON.stringify(level), options));
    console.log(
      `author-level: wrote ${target.level} (best ${String(level.costs.best)}, PostgreSQL ${String(level.costs.optimizer)}).`,
    );
    if (level.format !== 1) {
      // What PostgreSQL's plan really read, to compare with the level's
      // counts: the rows before the limit stopped it, or an index's searches
      // and an index-only scan's visits to the table.
      console.log(run(`EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF) ${levelSql(spec)}`));
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
