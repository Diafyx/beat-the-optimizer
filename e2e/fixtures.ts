import { test as base, expect, type BrowserContext, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import type { Level } from '../src/engine/index.ts';
import { KEY } from '../src/progress.ts';

/** The launch date at noon, when today's puzzle is the first level. */
export const LAUNCH_NOON = new Date('2026-11-23T12:00:00');

/** The analytics hosts. Requests to them never leave the test. */
export const ANALYTICS =
  /^https:\/\/([a-z0-9-]+\.goatcounter\.com|(static\.)?cloudflareinsights\.com)\//;

// The Content-Security-Policy that the build writes for Cloudflare. `vite
// preview` does not read _headers, so the tests add it to every page.
const contentSecurityPolicy = (): string | undefined =>
  /^ {2}Content-Security-Policy: (.+)$/m.exec(readFileSync('dist/_headers', 'utf8'))?.[1];

/**
 * Serves the site's pages to `target` with the Content-Security-Policy, and
 * logs each violation as a console error.
 */
export async function addContentSecurityPolicy(
  target: Page | BrowserContext,
  baseURL: string,
): Promise<void> {
  await target.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (event) => {
      console.error(`CSP: ${event.violatedDirective} blocked ${event.blockedURI}`);
    });
  });
  const csp = contentSecurityPolicy();
  expect(csp, 'dist/_headers has a Content-Security-Policy').toBeDefined();
  await target.route(
    (url) => url.origin === new URL(baseURL).origin,
    async (route) => {
      if (route.request().resourceType() !== 'document') {
        await route.fallback();
        return;
      }
      const response = await route.fetch();
      await route.fulfill({
        response,
        headers: { ...response.headers(), 'content-security-policy': String(csp) },
      });
    },
  );
}

// Every browser test fails if the page logs a console error, throws or breaks
// the Content-Security-Policy, the browser-side counterpart of
// tests/setup/fail-on-console.ts.
//
// Unless a test sets `firstVisit`, the player has seen the tutorial, so its
// dialog does not cover the page.
//
// `analytics` lists the analytics requests the page made, in order.
export const test = base.extend<{
  pageErrors: string[];
  firstVisit: boolean;
  analytics: URL[];
}>({
  firstVisit: [false, { option: true }],
  page: async ({ page, firstVisit, baseURL }, use) => {
    if (!firstVisit) {
      await page.addInitScript((key) => {
        if (localStorage.getItem(key) === null) {
          localStorage.setItem(
            key,
            JSON.stringify({ tutorialSeen: true, puzzles: {}, streak: { last: 0, days: 0 } }),
          );
        }
      }, KEY);
    }
    await addContentSecurityPolicy(page, String(baseURL));
    await use(page);
  },
  analytics: [
    async ({ page }, use) => {
      const requests: URL[] = [];
      await page.route(ANALYTICS, async (route) => {
        const url = new URL(route.request().url());
        requests.push(url);
        await (url.hostname === 'static.cloudflareinsights.com'
          ? route.fulfill({ contentType: 'text/javascript', body: '' })
          : route.fulfill({ status: 204 }));
      });
      await use(requests);
    },
    { auto: true },
  ],
  pageErrors: [
    async ({ page }, use) => {
      const errors: string[] = [];
      page.on('console', (message) => {
        if (message.type() === 'error') errors.push(`console.error: ${message.text()}`);
      });
      page.on('pageerror', (error) => errors.push(`uncaught: ${error.message}`));
      await use(errors);
      expect(errors, 'the page logged errors').toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };

/** Answers every question with its first open answer, up to the review. */
export async function playToReview(page: Page): Promise<void> {
  const title = page.locator('#builder-title');
  for (let i = 0; i < 12 && (await title.textContent()) !== 'Your plan'; i += 1) {
    await page.locator('.answer:not([disabled])').first().click();
  }
  await expect(title).toHaveText('Your plan');
}

/** The authored example level with a LIMIT. It is not one of the game's levels. */
export const LIMIT_LEVEL = 'authoring/fixtures/limit-level.json';

/** The authored example with four tables, a star. It is not one of the game's levels. */
export const STAR_LEVEL = 'authoring/fixtures/star-level.json';

/** The authored example with two-column indexes. It is not one of the game's levels. */
export const TWO_COLUMN_INDEX_LEVEL = 'authoring/fixtures/two-column-index-level.json';

/** The authored example with an EXISTS. It is not one of the game's levels. */
export const EXISTS_LEVEL = 'authoring/fixtures/exists-level.json';

/** The authored example with a NOT EXISTS. It is not one of the game's levels. */
export const NOT_EXISTS_LEVEL = 'authoring/fixtures/not-exists-level.json';

/** The hand-written example with extended statistics. It is not one of the game's levels. */
export const STATISTICS_LEVEL = 'tests/fixtures/statistics-level.json';

/** The hand-written example with a GROUP BY. It is not one of the game's levels. */
export const GROUP_BY_LEVEL = 'tests/fixtures/group-by-level.json';

/**
 * GROUP_BY_LEVEL with two keys that are hard to fit on a narrow screen: long
 * names with no space to wrap at, and one divided by a number.
 */
export function withLongKeys(level: Level): Level {
  const table = 'orders_of_the_last_twelve_months';
  const long = JSON.parse(
    JSON.stringify(level)
      .replaceAll('orders', table)
      .replaceAll('customer_id', 'shipping_address_country_id'),
  ) as Level;
  if (long.groupBy === undefined) throw new Error('The level has no GROUP BY');
  return {
    ...long,
    groupBy: {
      ...long.groupBy,
      keys: [...long.groupBy.keys, { table, column: 'order_id', divideBy: 100_000 }],
    },
  };
}

/**
 * A second statistics object for the first table of STATISTICS_LEVEL that is
 * hard to fit on a narrow screen: three columns, a long name, long values with
 * no space to wrap at, NULL, and a list long enough to start closed.
 */
export function withLongStatistics(level: Level): Level {
  const names = [
    ['Llanfairpwllgwyngyllgogerychwyrndrobwllllantysiliogogogoch', 'United Kingdom', 'GBP'],
    [null, null, null],
    ...Array.from({ length: 10 }, (_, i) => [`City ${String(i)}`, 'NO', 'NOK']),
  ];
  const [first, ...rest] = level.tables;
  if (first === undefined) throw new Error('The level has no table');
  return {
    ...level,
    tables: [
      {
        ...first,
        statistics: [
          ...(first.statistics ?? []),
          {
            name: 'orders_shipping_city_country_and_currency_statistics',
            columns: ['city', 'country', 'currency'],
            kinds: ['dependencies', 'mcv'],
            target: null,
            dependencies: [
              { from: ['city'], to: 'country', degree: 0.8466 },
              { from: ['city', 'currency'], to: 'country', degree: 1 },
            ],
            mostCommon: names.map((values) => ({
              values,
              frequency: 0.08,
              baseFrequency: 0.00000123,
            })),
          },
        ],
      },
      ...rest,
    ],
  };
}

/**
 * Serves the level file `file` in place of the level `id`, so a test can play
 * a level that is not in the game. The build has each level in a chunk of its
 * own, named after it (src/levels.ts). `change` edits the level first.
 */
export async function serveLevel(
  page: Page,
  file: string,
  id = 'needle',
  change: (level: Level) => Level = (level) => level,
): Promise<void> {
  const level = JSON.stringify(change(JSON.parse(readFileSync(file, 'utf8')) as Level));
  await page.route(new RegExp(`/assets/${id}-[\\w-]+\\.js$`), (route) =>
    route.fulfill({ contentType: 'text/javascript', body: `export default ${level};` }),
  );
}
