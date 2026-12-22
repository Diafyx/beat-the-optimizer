/**
 * Writes a generated dataset as SQL for psql. `load.sql` creates the tables,
 * copies the rows in insert order, builds the indexes and then creates the
 * statistics objects; `analyzeSql` collects the statistics, and
 * `after-analyze.sql` holds the statements the spec runs after that.
 */
import { at, type TableData } from './generate.ts';
import type { Dataset, IndexSpec, Value } from './spec.ts';

const HEADER = '-- Generated from a level spec by scripts/generate-data.ts. Do not edit.\n';

/** Names match ^[a-z_][a-z0-9_]*$, so quoting needs no escaping; it allows reserved words. */
export const quote = (name: string): string => `"${name}"`;

/** A value as an SQL literal: a number as it is, a string quoted with quotes doubled. */
export const literal = (value: Value): string =>
  typeof value === 'number' ? String(value) : `'${value.replaceAll("'", "''")}'`;

/** A value in COPY's text format: backslash, tab, newline and carriage return escaped. */
export function copyValue(value: Value): string {
  return String(value)
    .replaceAll('\\', '\\\\')
    .replaceAll('\t', '\\t')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r');
}

const columnsOf = ({ column, second }: IndexSpec): string[] =>
  second === undefined ? [column] : [column, second];

/** Throws if a unique index has a repeated entry, which would fail the load. */
function checkUnique(spec: Dataset, tables: readonly TableData[]): void {
  spec.tables.forEach((table, t) => {
    const data = at(tables, t);
    for (const index of table.indexes.filter(({ unique }) => unique === true)) {
      const columns = columnsOf(index);
      const places = columns.map((column) => data.columns.indexOf(column));
      const entries = data.rows.map((row) => JSON.stringify(places.map((i) => row[i])));
      if (new Set(entries).size < data.rows.length) {
        const on = columns.length === 1 ? index.column : `(${columns.join(', ')})`;
        throw new Error(
          `The unique index ${index.name} is on ${table.name}.${on}, which has repeated values`,
        );
      }
    }
  });
}

function* loadLines(spec: Dataset, tables: readonly TableData[]): Generator<string> {
  yield HEADER;
  yield "SET client_encoding = 'UTF8';\n";
  for (const [t, table] of spec.tables.entries()) {
    const columns = table.columns.map(({ name }) => quote(name)).join(', ');
    yield `\nCREATE TABLE ${quote(table.name)} (\n`;
    yield table.columns
      .map(({ name, type }) => `  ${quote(name)} ${type} NOT NULL`)
      .join(',\n')
      .concat('\n);\n');
    yield `COPY ${quote(table.name)} (${columns}) FROM stdin;\n`;
    for (const row of at(tables, t).rows) {
      yield `${row.map(copyValue).join('\t')}\n`;
    }
    yield '\\.\n';
    for (const index of table.indexes) {
      const unique = index.unique === true ? 'UNIQUE ' : '';
      yield `CREATE ${unique}INDEX ${quote(index.name)} ON ${quote(table.name)} (${columnsOf(index).map(quote).join(', ')});\n`;
    }
    // ANALYZE builds what each one collects (ADR 0010).
    for (const { name, columns: on, kinds, target } of table.statistics ?? []) {
      yield `CREATE STATISTICS ${quote(name)} (${kinds.join(', ')}) ON ${on.map(quote).join(', ')} FROM ${quote(table.name)};\n`;
      if (target !== undefined) {
        yield `ALTER STATISTICS ${quote(name)} SET STATISTICS ${String(target)};\n`;
      }
    }
  }
}

/**
 * The lines of `load.sql` for `tables`, the output of `generate(spec)`. Checks
 * unique indexes first, so a bad spec fails before anything is written.
 */
export function loadSql(spec: Dataset, tables: readonly TableData[]): Iterable<string> {
  checkUnique(spec, tables);
  return loadLines(spec, tables);
}

/**
 * Collects every table's statistics. With `vacuum`, for a level that scores
 * index-only scans, it also marks every page as visible to everyone, which is
 * what lets such a scan skip the table (ADR 0007, rule 5). The other levels
 * keep the plans and statistics they were authored with. `VACUUM` cannot run
 * in a transaction, so run this as a single statement.
 */
export const analyzeSql = (spec: Dataset, vacuum: boolean): string =>
  `${vacuum ? 'VACUUM ANALYZE' : 'ANALYZE'} ${spec.tables.map(({ name }) => quote(name)).join(', ')}`;

/** `after-analyze.sql`: each statement of the spec, ending in one semicolon. */
export function afterAnalyzeSql(spec: Dataset): string {
  return (
    HEADER +
    spec.afterAnalyze.map((statement) => `${statement.trim().replace(/;+$/, '')};\n`).join('')
  );
}
