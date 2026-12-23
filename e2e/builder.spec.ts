import { readdirSync } from 'node:fs';
import {
  EXISTS_LEVEL,
  GROUP_BY_LEVEL,
  LIMIT_LEVEL,
  NOT_EXISTS_LEVEL,
  STAR_LEVEL,
  STATISTICS_LEVEL,
  TWO_COLUMN_INDEX_LEVEL,
  expect,
  playToReview,
  serveLevel,
  test,
  withLongKeys,
  withLongStatistics,
} from './fixtures.ts';

const levels = readdirSync('levels')
  .filter((name) => name.endsWith('.json'))
  .map((name) => name.replace(/\.json$/, ''));

const summary = (page: import('@playwright/test').Page) =>
  page.locator('.summary').getByRole('listitem');

const title = (page: import('@playwright/test').Page) => page.locator('#builder-title');

test.describe('plan builder', () => {
  test('builds a plan one question at a time', async ({ page }) => {
    await page.goto('/?level=one-customer');
    await expect(title(page)).toHaveText('Which table do you start with?');
    const customers = page.getByRole('button', { name: /^customers/ });
    await expect(customers).toContainText('The Optimizer guesses 1 row match');
    await customers.click();
    await expect(title(page)).toHaveText('How do you read customers?');
    await page.getByRole('button', { name: /Index scan on customers_name_idx/ }).click();
    // orders is the only table left, so the next question is how to join it.
    await expect(title(page)).toHaveText('How do you join orders?');
    await page.getByRole('button', { name: /^Look each one up/ }).click();
    await expect(title(page)).toHaveText('Your plan');
    await expect(summary(page)).toHaveText([
      'Jump into customers by name Index scan on customers_name_idx',
      'Join orders: look each one up Index nested loop through orders_customer_id_idx',
    ]);
    await expect(page.getByRole('button', { name: /^Race/ })).toBeVisible();

    await page.getByRole('button', { name: 'Change your plan' }).click();
    await expect(title(page)).toHaveText('How do you join orders?');
    await expect(page.getByRole('button', { name: /^Race/ })).toBeHidden();
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(title(page)).toHaveText('How do you read customers?');
  });

  test('builds a plan with the keyboard only', async ({ page, browserName }) => {
    // Safari moves the focus to buttons with Option-Tab.
    const tab = browserName === 'webkit' ? 'Alt+Tab' : 'Tab';
    await page.goto('/?level=in-order');
    await page.getByRole('button', { name: /^orders/ }).focus();
    await page.keyboard.press('Enter');
    // Each new question takes the focus, so a screen reader reads it first.
    await expect(title(page)).toHaveText('How do you read orders?');
    await expect(title(page)).toBeFocused();
    await page.keyboard.press(tab);
    await page.keyboard.press(tab);
    await expect(page.getByRole('button', { name: /^Jump to rows by order_id/ })).toBeFocused();
    await page.keyboard.press('Space');
    await expect(title(page)).toHaveText('How do you join parcels?');
    for (let i = 0; i < 3; i += 1) await page.keyboard.press(tab);
    await expect(page.getByRole('button', { name: /^Sort both sides and zip them/ })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(title(page)).toHaveText('How do you read parcels?');
    await page.keyboard.press(tab);
    await page.keyboard.press('Enter');
    await expect(summary(page)).toHaveText([
      'Jump into orders by order_id Index scan on orders_pkey',
      'Join parcels: sort both sides and zip them Merge join',
      'Read every row of parcels Seq scan',
    ]);
  });

  test('plays a level with a LIMIT to the review at phone width', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    await serveLevel(page, LIMIT_LEVEL);
    await page.goto('/?level=needle');
    await expect(page.getByRole('heading', { level: 2 })).toHaveText('The first small orders');
    const wide = (): Promise<boolean> =>
      page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    await page.getByRole('heading', { name: 'The query' }).click();
    await expect(page.locator('pre.sql')).toContainText('LIMIT 5');
    await page.getByRole('heading', { name: 'Limit', exact: true }).click();
    await expect(page.getByText('The query returns the first 5 rows')).toBeVisible();
    expect(await wide()).toBe(false);
    await page.getByRole('button', { name: /^customers/ }).click();
    await page.getByRole('button', { name: /^Read every row/ }).click();
    await page.getByRole('button', { name: /^Look each one up/ }).click();
    await expect(title(page)).toHaveText('Your plan');
    await expect(page.locator('.builder .stops')).toHaveText(
      'It can stop early. It stops as soon as it has 5 rows.',
    );
    expect(await wide()).toBe(false);
  });

  test('plays a level with four tables to the review and races it, 320 px wide', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await serveLevel(page, STAR_LEVEL);
    await page.goto('/?level=needle');
    await expect(page.getByRole('heading', { level: 2 })).toHaveText('Books sold in Reykjavik');
    const wide = (): Promise<boolean> =>
      page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(await wide()).toBe(false);
    await page.getByRole('button', { name: /^sales/ }).click();
    await page.getByRole('button', { name: /^Read every row/ }).click();
    await expect(title(page)).toHaveText('Which table do you join to it?');
    await page.getByRole('button', { name: /^customers/ }).click();
    await page.getByRole('button', { name: /^Look each one up/ }).click();
    await expect(title(page)).toHaveText('Which table do you join next?');
    await page.getByRole('button', { name: /^stores/ }).click();
    await page.getByRole('button', { name: /^Look each one up/ }).click();
    await expect(title(page)).toHaveText('How do you join products?');
    await page.getByRole('button', { name: /^Look each one up/ }).click();
    await expect(title(page)).toHaveText('Your plan');
    await expect(summary(page)).toHaveCount(4);
    expect(await wide()).toBe(false);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.getByRole('button', { name: /^Race/ }).click();
    await expect(page.locator('.verdict')).toBeVisible();
    await page.getByText('Why?').click();
    await expect(page.getByRole('heading', { name: 'What the Optimizer did' })).toBeVisible();
    expect(await wide()).toBe(false);
  });

  test('plays a level with two-column indexes to the review and races it, 320 px wide', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await serveLevel(page, TWO_COLUMN_INDEX_LEVEL);
    await page.goto('/?level=needle');
    await expect(page.getByRole('heading', { level: 2 })).toHaveText('Refunds by tier');
    const wide = (): Promise<boolean> =>
      page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    await page.getByRole('heading', { name: 'The tables' }).click();
    await expect(page.getByText('orders_day_status_idx on day, then status')).toBeVisible();
    expect(await wide()).toBe(false);
    await page.getByRole('button', { name: /^orders/ }).click();
    await expect(title(page)).toHaveText('How do you read orders?');
    await expect(page.getByRole('button', { name: /Index-only skip scan on/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /Index-only scan on/ })).toBeVisible();
    expect(await wide()).toBe(false);
    await page.getByRole('button', { name: /^Skip through each day to find status/ }).click();
    expect(await wide()).toBe(false);
    await page.getByRole('button', { name: /^Look each one up by tier, then customer_id/ }).click();
    await expect(summary(page)).toHaveText([
      'Skip through each day of orders to find status Skip scan on orders_day_status_idx',
      'Join customers: look each one up by tier, then customer_id, staying in the index Index nested loop, index-only, through customers_tier_customer_id_idx',
    ]);
    expect(await wide()).toBe(false);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.getByRole('button', { name: /^Race/ }).click();
    await page.getByText('Why?').click();
    await expect(page.locator('.operators')).toContainText('Skip scan of orders');
    expect(await wide()).toBe(false);
  });

  test('plays a level with an EXISTS to the review and races it, 320 px wide', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await serveLevel(page, EXISTS_LEVEL);
    await page.goto('/?level=needle');
    await expect(page.getByRole('heading', { level: 2 })).toHaveText('Tier 2 with an order');
    const wide = (): Promise<boolean> =>
      page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    await page.getByRole('heading', { name: 'The query' }).click();
    await expect(page.locator('.sql')).toContainText('AND EXISTS (');
    await page.getByRole('heading', { name: 'Joins' }).click();
    await expect(page.getByText('each row of customers with a match is kept once.')).toBeVisible();
    expect(await wide()).toBe(false);
    await expect(page.getByRole('button', { name: /^orders/ })).toContainText('in the EXISTS');
    await page.getByRole('button', { name: /^customers/ }).click();
    await page.getByRole('button', { name: /^Read every row/ }).click();
    await expect(title(page)).toHaveText('How do you look for a match in orders?');
    expect(await wide()).toBe(false);
    await page.getByRole('button', { name: /^Compare pairs until the first match/ }).click();
    await page.getByRole('button', { name: /^Read every row/ }).click();
    await expect(summary(page)).toHaveText([
      'Read every row of customers Seq scan',
      'Keep rows with a match in orders: compare pairs until the first match Nested loop semi-join',
      'Read every row of orders Seq scan',
    ]);
    expect(await wide()).toBe(false);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.getByRole('button', { name: /^Race/ }).click();
    await page.getByText('Why?').click();
    await expect(page.locator('.operators')).toContainText('Nested loop semi-join with orders');
    expect(await wide()).toBe(false);
  });

  test('plays a level with a NOT EXISTS to the review and races it, 320 px wide', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await serveLevel(page, NOT_EXISTS_LEVEL);
    await page.goto('/?level=needle');
    await expect(page.getByRole('heading', { level: 2 })).toHaveText('Zone 1 without a return');
    const wide = (): Promise<boolean> =>
      page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    await page.getByRole('heading', { name: 'The tables' }).click();
    await expect(page.getByText('Read only in the NOT EXISTS.')).toBeVisible();
    expect(await wide()).toBe(false);
    await page.getByRole('button', { name: /^regions/ }).click();
    await page.getByRole('button', { name: /^Read every row/ }).click();
    await page.getByRole('button', { name: /^Match them in one pass/ }).click();
    await page.getByRole('button', { name: /^Read every row/ }).click();
    await expect(title(page)).toHaveText('How do you look for a match in orders?');
    await expect(page.getByRole('button', { name: /Hash anti-join$/ })).toBeVisible();
    expect(await wide()).toBe(false);
    await page
      .getByRole('button', { name: /^Look each one up by customer_id, then status/ })
      .click();
    await expect(summary(page).last()).toHaveText(
      'Keep rows with no match in orders: look each one up by customer_id, then status, staying in the index, until the first match Index nested loop anti-join, index-only, through orders_customer_id_status_idx',
    );
    expect(await wide()).toBe(false);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.getByRole('button', { name: /^Race/ }).click();
    await expect(page.locator('.verdict')).toContainText('Yours is the perfect plan.');
    await page.getByText('Why?').click();
    await expect(page.locator('.operators')).toContainText(
      'Index nested loop anti-join with orders, index-only',
    );
    expect(await wide()).toBe(false);
  });

  test('shows extended statistics and plays the level, 320 px wide', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await serveLevel(page, STATISTICS_LEVEL, 'needle', withLongStatistics);
    await page.goto('/?level=needle');
    await expect(page.getByRole('heading', { level: 2 })).toHaveText('Oslo, Sweden');
    const wide = (): Promise<boolean> =>
      page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    await page.getByRole('heading', { name: 'The tables' }).click();
    await expect(
      page.getByRole('heading', { name: 'Statistics on city and country together' }),
    ).toBeVisible();
    await expect(
      page.getByText('When city is known, country follows in 100% of rows.'),
    ).toBeVisible();
    const lists = page.getByRole('table', { name: /^Most common combinations/ });
    await expect(lists).toHaveCount(1);
    await expect(lists.getByRole('row').nth(1)).toHaveText("'Stockholm', 'SE'25%8.75%");
    expect(await wide()).toBe(false);
    // A list of more than ten starts closed.
    await page.getByText('The 12 most common combinations, which cover 96% of the rows').click();
    await expect(lists).toHaveCount(2);
    await expect(lists.last().getByRole('row').nth(2)).toHaveText('NULL, NULL, NULL8%0.000123%');
    expect(await wide()).toBe(false);
    // Nothing is cut off inside a card either.
    expect(
      await page
        .locator('.table, .stats, .stats table')
        .evaluateAll((all) => all.filter((box) => box.scrollWidth > box.clientWidth).length),
    ).toBe(0);
    await playToReview(page);
    expect(await wide()).toBe(false);
  });

  test('plays a level with a GROUP BY to the review and races it, 320 px wide', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await serveLevel(page, GROUP_BY_LEVEL);
    await page.goto('/?level=needle');
    await expect(page.getByRole('heading', { level: 2 })).toHaveText('Orders per customer');
    const wide = (): Promise<boolean> =>
      page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    await page.getByRole('button', { name: /^Read every row/ }).click();
    await expect(title(page)).toHaveText('How do you group the rows?');
    await expect(page.getByText('One group for each orders.customer_id.')).toBeVisible();
    await expect(page.getByText('The Optimizer guesses 80,000 groups')).toBeVisible();
    await expect(page.locator('.answer')).toHaveText([
      'Sort the rows, then count each run Sort, then group aggregate',
      'Put each row in its group’s bucket, then sort the groups Hash aggregate, then sort',
    ]);
    expect(await wide()).toBe(false);
    await page.getByRole('button', { name: /^Sort the rows, then count each run/ }).click();
    await expect(title(page)).toHaveText('Your plan');
    expect(await wide()).toBe(false);

    // Another way to read the table: its rows come in order, so the same answer needs no sort.
    await page.getByRole('button', { name: 'Change your plan' }).click();
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await page.getByRole('button', { name: /^Stay in the index: jump by customer_id/ }).click();
    const inOrder = page.getByRole('button', { name: /^Count each run/ });
    await expect(inOrder).toHaveText(
      'Count each run, the rows already come in order Group aggregate',
    );
    await expect(inOrder).toHaveAttribute('aria-pressed', 'true');
    await inOrder.click();
    await expect(summary(page)).toHaveText([
      'Stay in the index of orders: jump by customer_id Index-only scan on orders_customer_id_idx',
      'Group the rows by orders.customer_id: count each run, the rows already come in order Group aggregate',
    ]);
    expect(await wide()).toBe(false);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.getByRole('button', { name: /^Race/ }).click();
    await expect(page.locator('.verdict')).toHaveText(
      'You beat the Optimizer by 1.68×! Yours is the perfect plan.',
    );
    await page.getByText('Why?').click();
    await expect(page.getByText('It grouped the rows like this:')).toBeVisible();
    await expect(page.locator('.operators li span:first-child')).toHaveText([
      'Index-only scan of orders through orders_customer_id_idx',
      'Group aggregate into 80,000 groups',
    ]);
    expect(await wide()).toBe(false);
  });

  test('fits two long GROUP BY keys on a 320 px screen', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await serveLevel(page, GROUP_BY_LEVEL, 'needle', withLongKeys);
    await page.goto('/?level=needle');
    // Nothing is wider than the screen, or cut off inside a tile or the review.
    const cut = (): Promise<number> =>
      page
        .locator('html, .builder, .answer, .summary, .summary li, .operators li')
        .evaluateAll((all) => all.filter((box) => box.scrollWidth > box.clientWidth).length);
    await page.getByRole('button', { name: /^Read every row/ }).click();
    await expect(page.getByText(/^One group for each/)).toHaveText(
      'One group for each orders_of_the_last_twelve_months.shipping_address_country_id and orders_of_the_last_twelve_months.order_id / 100000.',
    );
    expect(await cut()).toBe(0);
    await page.getByRole('button', { name: /^Sort the rows, then count each run/ }).click();
    await expect(title(page)).toHaveText('Your plan');
    expect(await cut()).toBe(0);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.getByRole('button', { name: /^Race/ }).click();
    await page.getByText('Why?').click();
    await expect(page.locator('.operators')).toContainText('Sort for the GROUP BY on');
    expect(await cut()).toBe(0);
  });

  for (const id of levels) {
    test(`plays ${id} to the review without scrolling sideways`, async ({ page }) => {
      await page.goto(`/?level=${id}`);
      const wide = (): Promise<boolean> =>
        page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      expect(await wide()).toBe(false);
      await playToReview(page);
      expect(await wide()).toBe(false);
    });
  }
});
