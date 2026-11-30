import { describe, expect, it } from 'vitest';
import {
  APP_BUDGET_BYTES,
  LEVEL_BUDGET_BYTES,
  bundleReport,
  levelOf,
} from '../../scripts/lib/bundle-size.ts';

const levels = new Set(['needle', 'in-cents', 'in-order']);

describe('levelOf', () => {
  it.each<[string, string | null]>([
    ['assets/needle-Dc7HhoaP.js', 'needle'],
    // Vite's hash can hold a dash or an underscore.
    ['assets/in-cents-B-KMKFTT.js', 'in-cents'],
    ['assets/in-order-_0OESxTO.js', 'in-order'],
    // App code, and names that are not exactly a level and a hash.
    ['assets/index-gxMHER5u.js', null],
    ['assets/needle.js', null],
    ['assets/needle-Dc7Hho.js', null],
    ['needle-Dc7HhoaP.js', null],
    ['assets/in-Dc7HhoaP.js', null],
  ])('%s holds %s', (file, level) => {
    expect(levelOf(file, levels)).toBe(level);
  });
});

describe('bundleReport', () => {
  it('passes a build within budget, with the budgets and then every file largest first', () => {
    const report = bundleReport(
      [
        { file: 'assets/needle-Dc7HhoaP.js', gzipBytes: 1_000 },
        { file: 'assets/index-gxMHER5u.js', gzipBytes: 13_310 },
        { file: 'assets/in-cents-B-KMKFTT.js', gzipBytes: 1_500 },
        { file: 'assets/other-AAAAAAAA.js', gzipBytes: 1_000 },
      ],
      levels,
    );
    expect([APP_BUDGET_BYTES, LEVEL_BUDGET_BYTES]).toEqual([25_000, 4_000]);
    expect(report.app).toBe(14_310);
    expect(report.levels).toBe(2_500);
    expect(report.largestLevel).toEqual({
      file: 'assets/in-cents-B-KMKFTT.js',
      gzipBytes: 1_500,
      level: 'in-cents',
    });
    expect(report.problems).toEqual([]);
    expect(report.markdown).toBe(
      [
        '### Bundle size',
        '',
        '| Budget | Gzipped | Limit |',
        '|---|---:|---:|',
        '| The app (every file that is not a level) | 14.31 kB | 25.00 kB |',
        '| The largest level (in-cents) | 1.50 kB | 4.00 kB |',
        '| All levels together (2) | 2.50 kB | None |',
        '',
        '| File | Gzipped |',
        '|---|---:|',
        '| assets/index-gxMHER5u.js | 13.31 kB |',
        '| assets/in-cents-B-KMKFTT.js | 1.50 kB |',
        '| assets/needle-Dc7HhoaP.js | 1.00 kB |',
        '| assets/other-AAAAAAAA.js | 1.00 kB |',
        '',
      ].join('\n'),
    );
  });

  it('passes 50 levels of the largest size today, however much they add up to', () => {
    const ids = Array.from({ length: 50 }, (_, i) => `level-${String(i)}`);
    const report = bundleReport(
      [
        { file: 'assets/index-gxMHER5u.js', gzipBytes: 13_310 },
        ...ids.map((id) => ({ file: `assets/${id}-Dc7HhoaP.js`, gzipBytes: 1_860 })),
      ],
      new Set(ids),
    );
    expect(report.levels).toBe(93_000);
    expect(report.problems).toEqual([]);
  });

  it('passes the app exactly at its budget and fails it one byte over', () => {
    const app = (gzipBytes: number): string[] =>
      bundleReport([{ file: 'assets/index-gxMHER5u.js', gzipBytes }], levels).problems;
    expect(app(25_000)).toEqual([]);
    expect(app(25_001)).toEqual([
      "The app's JavaScript is 25.00 kB gzipped, over the 25.00 kB budget by 0.00 kB.",
    ]);
  });

  it('fails each level over its budget, naming it', () => {
    const report = bundleReport(
      [
        { file: 'assets/index-gxMHER5u.js', gzipBytes: 13_310 },
        { file: 'assets/needle-Dc7HhoaP.js', gzipBytes: 4_000 },
        { file: 'assets/in-cents-B-KMKFTT.js', gzipBytes: 4_500 },
        { file: 'assets/in-order-_0OESxTO.js', gzipBytes: 4_001 },
      ],
      levels,
    );
    expect(report.problems).toEqual([
      'The level in-cents is 4.50 kB gzipped (assets/in-cents-B-KMKFTT.js), over the 4.00 kB budget by 0.50 kB.',
      'The level in-order is 4.00 kB gzipped (assets/in-order-_0OESxTO.js), over the 4.00 kB budget by 0.00 kB.',
    ]);
  });

  it('counts a level that is not named like a chunk as app code', () => {
    // A change in how Vite names chunks fails the app budget, not nothing.
    const report = bundleReport(
      [
        { file: 'assets/index-gxMHER5u.js', gzipBytes: 13_310 },
        { file: 'assets/needle.js', gzipBytes: 12_000 },
      ],
      levels,
    );
    expect(report.largestLevel).toBeNull();
    expect(report.markdown).toContain('| The largest level | 0.00 kB | 4.00 kB |');
    expect(report.problems).toEqual([
      "The app's JavaScript is 25.31 kB gzipped, over the 25.00 kB budget by 0.31 kB.",
    ]);
  });

  it('takes custom budgets', () => {
    const report = bundleReport(
      [
        { file: 'assets/index-gxMHER5u.js', gzipBytes: 1_500 },
        { file: 'assets/needle-Dc7HhoaP.js', gzipBytes: 600 },
      ],
      levels,
      { app: 1_000, level: 500 },
    );
    expect(report.problems).toEqual([
      "The app's JavaScript is 1.50 kB gzipped, over the 1.00 kB budget by 0.50 kB.",
      'The level needle is 0.60 kB gzipped (assets/needle-Dc7HhoaP.js), over the 0.50 kB budget by 0.10 kB.',
    ]);
  });

  it('fails when the build has no JavaScript', () => {
    expect(bundleReport([], levels).problems).toEqual([
      'No JavaScript found in dist/. Run `vite build` first.',
    ]);
  });
});
