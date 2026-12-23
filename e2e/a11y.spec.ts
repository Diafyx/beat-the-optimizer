import AxeBuilder from '@axe-core/playwright';
import { readdirSync } from 'node:fs';
import type { Page, TestInfo } from '@playwright/test';
import {
  EXISTS_LEVEL,
  GROUP_BY_LEVEL,
  LAUNCH_NOON,
  LIMIT_LEVEL,
  NOT_EXISTS_LEVEL,
  STAR_LEVEL,
  STATISTICS_LEVEL,
  TWO_COLUMN_INDEX_LEVEL,
  expect,
  playToReview,
  serveLevel,
  test,
  withLongStatistics,
} from './fixtures.ts';

// The accessibility gate: no serious or critical axe violations against
// WCAG 2.2 A and AA. Minor and moderate ones are attached to the report.
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

const levels = readdirSync('levels')
  .filter((name) => name.endsWith('.json'))
  .map((name) => name.replace(/\.json$/, ''));

async function blockingViolations(page: Page, testInfo: TestInfo, name: string): Promise<string[]> {
  const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  await testInfo.attach(`axe-violations-${name}.json`, {
    body: JSON.stringify(violations, null, 2),
    contentType: 'application/json',
  });
  return violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => `${String(v.impact)}: ${v.id} (${v.help}) on ${String(v.nodes.length)} element(s)`);
}

/** Checks a level's screens: the level with every fold open, the review and the result. */
async function checkLevel(
  page: Page,
  testInfo: TestInfo,
  id: string,
  name: string,
  colorScheme: 'light' | 'dark',
): Promise<void> {
  await page.emulateMedia({ colorScheme });
  await page.goto(`/?level=${id}`);
  await expect(page.getByRole('heading', { level: 2 })).toBeVisible();
  // Open what folds away, so axe checks it too.
  await page.locator('details').evaluateAll((all) => {
    for (const details of all) (details as HTMLDetailsElement).open = true;
  });
  expect(await blockingViolations(page, testInfo, `${name}-${colorScheme}`)).toEqual([]);
  await playToReview(page);
  expect(await blockingViolations(page, testInfo, `${name}-${colorScheme}-review`)).toEqual([]);
  // The result, with Why? open.
  await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
  await page.getByRole('button', { name: /^Race/ }).click();
  await page.getByText('Why?').click();
  await expect(page.getByRole('heading', { name: 'What the Optimizer did' })).toBeVisible();
  expect(await blockingViolations(page, testInfo, `${name}-${colorScheme}-result`)).toEqual([]);
}

test.describe('accessibility @a11y', () => {
  for (const colorScheme of ['light', 'dark'] as const) {
    for (const id of levels) {
      test(`${id} in the ${colorScheme} theme has no serious or critical violations`, async ({
        page,
      }, testInfo) => {
        await checkLevel(page, testInfo, id, id, colorScheme);
      });
    }

    test(`a level with a LIMIT at phone width in the ${colorScheme} theme has no serious or critical violations`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width: 360, height: 740 });
      await serveLevel(page, LIMIT_LEVEL);
      await checkLevel(page, testInfo, 'needle', 'limit', colorScheme);
      await expect(page.locator('.result .stops')).toBeVisible();
    });

    test(`a level with four tables at 320 px in the ${colorScheme} theme has no serious or critical violations`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width: 320, height: 640 });
      await serveLevel(page, STAR_LEVEL);
      await checkLevel(page, testInfo, 'needle', 'star', colorScheme);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
      ).toBe(false);
    });

    for (const [name, file] of [
      ['exists', EXISTS_LEVEL],
      ['not-exists', NOT_EXISTS_LEVEL],
    ] as const) {
      test(`the ${name} example at 320 px in the ${colorScheme} theme has no serious or critical violations`, async ({
        page,
      }, testInfo) => {
        await page.setViewportSize({ width: 320, height: 640 });
        await serveLevel(page, file);
        await checkLevel(page, testInfo, 'needle', name, colorScheme);
        // The question how to look for a match, which the review has passed.
        await page.getByRole('button', { name: 'Change your plan' }).click();
        await page.getByRole('button', { name: 'Back' }).click();
        await expect(page.locator('#builder-title')).toHaveText(
          'How do you look for a match in orders?',
        );
        expect(await blockingViolations(page, testInfo, `${name}-${colorScheme}-method`)).toEqual(
          [],
        );
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
        ).toBe(false);
      });
    }

    test(`a level with a GROUP BY at 320 px in the ${colorScheme} theme has no serious or critical violations`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width: 320, height: 640 });
      await serveLevel(page, GROUP_BY_LEVEL);
      await checkLevel(page, testInfo, 'needle', 'group-by', colorScheme);
      // The question how to group the rows, which the review has passed.
      await page.getByRole('button', { name: 'Change your plan' }).click();
      await expect(page.locator('#builder-title')).toHaveText('How do you group the rows?');
      expect(await blockingViolations(page, testInfo, `group-by-${colorScheme}-question`)).toEqual(
        [],
      );
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
      ).toBe(false);
    });

    test(`a level with extended statistics at 320 px in the ${colorScheme} theme has no serious or critical violations`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width: 320, height: 640 });
      await serveLevel(page, STATISTICS_LEVEL, 'needle', withLongStatistics);
      await checkLevel(page, testInfo, 'needle', 'statistics', colorScheme);
    });

    test(`a level with two-column indexes at phone width in the ${colorScheme} theme has no serious or critical violations`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width: 360, height: 740 });
      await serveLevel(page, TWO_COLUMN_INDEX_LEVEL);
      await checkLevel(page, testInfo, 'needle', 'two-column-index', colorScheme);
      // The question with every way to read an index, which the review has passed.
      await page.goto('/?level=needle');
      await page.getByRole('button', { name: /^orders/ }).click();
      await expect(page.getByRole('button', { name: /Index-only skip scan on/ })).toBeVisible();
      expect(
        await blockingViolations(page, testInfo, `two-column-index-${colorScheme}-access`),
      ).toEqual([]);
    });
  }

  test.describe('first visit', () => {
    test.use({ firstVisit: true });

    test('every screen of How it works has no serious or critical violations', async ({
      page,
    }, testInfo) => {
      await page.goto('/');
      const dialog = page.getByRole('dialog', { name: 'How it works' });
      for (const screen of [1, 2, 3]) {
        await expect(dialog.getByText(`${String(screen)} of 3`)).toBeVisible();
        expect(await blockingViolations(page, testInfo, `how-it-works-${String(screen)}`)).toEqual(
          [],
        );
        if (screen < 3) await dialog.getByRole('button', { name: 'Next' }).click();
      }
    });
  });

  for (const colorScheme of ['light', 'dark'] as const) {
    test(`the rerun note in the ${colorScheme} theme has no serious or critical violations`, async ({
      page,
    }, testInfo) => {
      await page.emulateMedia({ colorScheme });
      // Puzzle #51, the first rerun, after the 50 puzzles of the first round.
      await page.clock.setFixedTime(new Date(LAUNCH_NOON.getTime() + 50 * 86_400_000));
      await page.goto('/');
      await expect(page.getByText('A rerun of puzzle #36.')).toBeVisible();
      expect(await blockingViolations(page, testInfo, `rerun-${colorScheme}`)).toEqual([]);
    });
  }

  test('the unknown-level message has no serious or critical violations', async ({
    page,
  }, testInfo) => {
    await page.goto('/?level=nope');
    await expect(page.getByRole('alert')).toBeVisible();
    expect(await blockingViolations(page, testInfo, 'unknown')).toEqual([]);
  });

  for (const name of ['about', 'privacy']) {
    for (const colorScheme of ['light', 'dark'] as const) {
      test(`the ${name} page in the ${colorScheme} theme has no serious or critical violations`, async ({
        page,
      }, testInfo) => {
        await page.emulateMedia({ colorScheme });
        await page.goto(`/${name}`);
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
        expect(await blockingViolations(page, testInfo, `${name}-${colorScheme}`)).toEqual([]);
      });
    }
  }
});
