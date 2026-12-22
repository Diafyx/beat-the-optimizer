import { LIMIT_LEVEL, expect, serveLevel, test } from './fixtures.ts';

test.describe('running a plan', () => {
  test('races the two plans, then shows the result and why', async ({ page }) => {
    await page.goto('/?level=haystack');
    const run = page.getByRole('button', { name: /^Race/ });
    // The run bar shows once the plan is complete.
    await expect(run).toBeHidden();
    await page.getByRole('button', { name: /Index scan on orders_status_idx/ }).click();
    await run.click();
    await expect(page.locator('.lights')).toBeVisible();
    await expect(page.getByText('The Optimizer wins.')).toBeVisible();
    const costs = page.getByRole('table', { name: 'Points: the rows each plan touches' });
    await expect(costs.getByRole('row')).toHaveText([
      'You280,0002.8× best',
      'The Optimizer100,0001× best',
      'Perfect plan100,0001× best',
    ]);
    // Why? folds away until the player opens it.
    const why = page.getByRole('heading', { name: 'What the Optimizer did' });
    await expect(why).toBeHidden();
    await page.getByText('Why?').click();
    await expect(why).toBeVisible();
    await expect(page.getByText('3 of 4 runs left.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Race again' })).toBeEnabled();
  });

  test('shows the result at once with reduced motion', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/?level=last-nights-migration');
    await page.getByRole('button', { name: /Seq scan/ }).click();
    await page.getByRole('button', { name: /^Race/ }).click();
    // No animation: the result is there without waiting for timers.
    await expect(
      page.getByText('You beat the Optimizer by 2.41×! Yours is the perfect plan.'),
    ).toBeVisible({
      timeout: 200,
    });
    // The Optimizer guessed 149 rows from orders; there were 60,333.
    await expect(page.locator('.result .flag')).toHaveText(
      'Yellow flag. The Optimizer expected 149 rows from orders. It got 60,333: 405× more.',
    );
  });

  test('fits the result of the costliest plan in the game on a 320 px screen', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/?level=a-small-country');
    await page.getByRole('button', { name: /^orders/ }).click();
    await page.getByRole('button', { name: /^Jump to rows by customer_id/ }).click();
    await page.getByRole('button', { name: /^customers/ }).click();
    await page.getByRole('button', { name: /^Compare every pair/ }).click();
    await page.getByRole('button', { name: /^Jump to rows by country_id/ }).click();
    await page.getByRole('button', { name: /^parcels/ }).click();
    await page.getByRole('button', { name: /^Compare every pair/ }).click();
    await page.getByRole('button', { name: /^Jump to rows by order_id/ }).click();
    await page.getByRole('button', { name: /^Sort both sides and zip them/ }).click();
    await page.getByRole('button', { name: /^Read every row/ }).click();
    await page.getByRole('button', { name: /^Race/ }).click();
    const costs = page.getByRole('table', { name: 'Points: the rows each plan touches' });
    await expect(costs.getByRole('row')).toHaveText([
      'You1,050,031,202,12635,374,834.15× best',
      'The Optimizer2,015,18567.89× best',
      'Perfect plan29,6831× best',
    ]);
    // The race and the points table fit without scrolling sideways.
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
    ).toBe(false);
    // On a narrow screen, the multiple of the best goes under the points.
    const [points, multiple] = await costs
      .getByRole('row')
      .first()
      .getByRole('cell')
      .evaluateAll((cells) => cells.map((cell) => cell.getBoundingClientRect()));
    expect(multiple?.top).toBeGreaterThanOrEqual(points?.bottom ?? Infinity);
  });

  test('allows four runs', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/?level=needle');
    await page.getByRole('button', { name: /Seq scan/ }).click();
    const run = page.getByRole('button', { name: /^Race/ });
    for (let i = 0; i < 4; i += 1) await run.click();
    await expect(run).toBeDisabled();
    await expect(page.getByText('No runs left for this puzzle.')).toBeVisible();
    // The Optimizer's estimates were right here, so there is no yellow flag.
    await expect(page.locator('.result .flag')).toHaveCount(0);
  });

  test('shows where each plan stopped at the LIMIT', async ({ page }) => {
    await serveLevel(page, LIMIT_LEVEL);
    await page.goto('/?level=needle');
    await page.getByRole('button', { name: /^customers/ }).click();
    await page.getByRole('button', { name: /^Read every row/ }).click();
    await page.getByRole('button', { name: /^Look each one up/ }).click();
    await page.getByRole('button', { name: /^Race/ }).click();
    await expect(
      page.getByText('You beat the Optimizer by 2.82×! Yours is the perfect plan.'),
    ).toBeVisible();
    // The lanes show the race only; the result says the same in words.
    await expect(page.locator('.lane .stop')).toHaveText([
      'Stopped at 5 rows',
      'Stopped at 5 rows',
    ]);
    await expect(page.locator('.result .stops')).toHaveText(
      'Both plans stopped as soon as they had 5 rows.',
    );
    await page.getByText('Why?').click();
    await expect(page.locator('.operators li span:first-child')).toHaveText([
      'Seq scan of customers, stopped after 5 rows',
      'Index nested loop with orders, stopped after 5 rows',
      'Join output, 5 rows',
    ]);
    // A step that wraps keeps its points on its own row, not in the next one.
    await page.setViewportSize({ width: 360, height: 740 });
    const overflow = await page
      .locator('.operators li')
      .evaluateAll((items) =>
        items.map(
          (li) =>
            (li.lastElementChild?.getBoundingClientRect().bottom ?? 0) -
            li.getBoundingClientRect().bottom,
        ),
      );
    expect(overflow.every((by) => by <= 0)).toBe(true);
  });
});
