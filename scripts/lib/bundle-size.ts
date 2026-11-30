// The bundle-size gate: what one page loads must stay small. A player loads
// the app's JavaScript and the one level they play, since each level file is
// its own chunk (src/levels.ts). So the app has a budget, and so does each
// level on its own; the levels together have none, and the game can grow to
// 50 levels and more. See "What CI checks" in CONTRIBUTING.md.

/** 25 kB of gzipped JavaScript for the app: every file that is not a level. */
export const APP_BUDGET_BYTES = 25_000;

/** 4 kB of gzipped JavaScript for each level's chunk. */
export const LEVEL_BUDGET_BYTES = 4_000;

export interface Asset {
  file: string;
  gzipBytes: number;
}

export interface Budgets {
  app: number;
  level: number;
}

export interface BundleReport {
  /** The app: every file that is not a level. */
  app: number;
  /** The largest level chunk, or null when there is none. */
  largestLevel: (Asset & { level: string }) | null;
  /** Every level chunk together. */
  levels: number;
  /** Empty when the build is within budget. */
  problems: string[];
  /** Markdown tables for the job summary. */
  markdown: string;
}

const kB = (bytes: number): string => `${(bytes / 1000).toFixed(2)} kB`;

/**
 * The level a file holds: `assets/needle-Dc7HhoaP.js` holds `needle` when it
 * is one of `levelIds`. Vite names a chunk after its source file, then an
 * 8-character hash. A file that matches no level is app code, so a change in
 * how Vite names chunks fails the app budget rather than slipping past it.
 */
export function levelOf(file: string, levelIds: ReadonlySet<string>): string | null {
  const match = /^assets\/(.+)-[\w-]{8}\.js$/.exec(file);
  const name = match?.[1];
  return name !== undefined && levelIds.has(name) ? name : null;
}

export function bundleReport(
  assets: readonly Asset[],
  levelIds: ReadonlySet<string>,
  budgets: Budgets = { app: APP_BUDGET_BYTES, level: LEVEL_BUDGET_BYTES },
): BundleReport {
  const sorted = [...assets].sort(
    (a, b) => b.gzipBytes - a.gzipBytes || a.file.localeCompare(b.file),
  );
  const levelChunks = sorted.flatMap((asset) => {
    const level = levelOf(asset.file, levelIds);
    return level === null ? [] : [{ ...asset, level }];
  });
  const sum = (items: readonly Asset[]): number =>
    items.reduce((total, { gzipBytes }) => total + gzipBytes, 0);
  const levels = sum(levelChunks);
  const app = sum(sorted) - levels;
  const largestLevel = levelChunks[0] ?? null;

  const problems: string[] = [];
  if (sorted.length === 0) {
    problems.push('No JavaScript found in dist/. Run `vite build` first.');
  }
  if (app > budgets.app) {
    problems.push(
      `The app's JavaScript is ${kB(app)} gzipped, over the ${kB(budgets.app)} budget by ${kB(app - budgets.app)}.`,
    );
  }
  for (const chunk of levelChunks.filter(({ gzipBytes }) => gzipBytes > budgets.level)) {
    problems.push(
      `The level ${chunk.level} is ${kB(chunk.gzipBytes)} gzipped (${chunk.file}), over the ${kB(budgets.level)} budget by ${kB(chunk.gzipBytes - budgets.level)}.`,
    );
  }

  const markdown = [
    '### Bundle size',
    '',
    '| Budget | Gzipped | Limit |',
    '|---|---:|---:|',
    `| The app (every file that is not a level) | ${kB(app)} | ${kB(budgets.app)} |`,
    `| The largest level${largestLevel === null ? '' : ` (${largestLevel.level})`} | ${kB(largestLevel?.gzipBytes ?? 0)} | ${kB(budgets.level)} |`,
    `| All levels together (${String(levelChunks.length)}) | ${kB(levels)} | None |`,
    '',
    '| File | Gzipped |',
    '|---|---:|',
    ...sorted.map((asset) => `| ${asset.file} | ${kB(asset.gzipBytes)} |`),
    '',
  ].join('\n');
  return { app, largestLevel, levels, problems, markdown };
}
