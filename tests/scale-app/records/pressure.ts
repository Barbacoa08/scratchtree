import { expect, type Page } from '@playwright/test';
import { button } from '../integrated/mock-account.ts';

// Measure foreground stalls independently of elapsed time to cloud confirmation.
// The same page, data, and provider can exercise either implementation.
export async function pressure(
  page: Page,
  count: number,
  commit: () => number,
) {
  const editor = page.getByRole('textbox', { name: 'New note Markdown' });
  async function submit(text: string) {
    const before = commit();
    await editor.fill(text);
    await button(page, 'Save note').click();
    await expect.poll(commit, { timeout: 45000 }).toBe(before + 1);
    await expect(page.locator('body')).toContainText('Up to date', {
      timeout: 45000,
    });
  }
  for (let i = 0; i < count; i++)
    await submit('Large ' + i + '\n' + 'x'.repeat(900000));
  const measurements = [];
  for (let i = 0; i < 4; i++) {
    await page.evaluate(() => {
      const ticks = [performance.now()];
      const timer = setInterval(() => ticks.push(performance.now()), 10);
      Object.assign(window, {
        finishPressure: () => {
          clearInterval(timer);
          return [...ticks, performance.now()];
        },
      });
    });
    await submit('Small save ' + i);
    const ticks = await page.evaluate(() =>
      (window as unknown as { finishPressure(): number[] }).finishPressure(),
    );
    const gaps = ticks.slice(1).map((t, j) => t - ticks[j]);
    measurements.push({
      ms: Math.round(ticks[ticks.length - 1] - ticks[0]),
      largestGapMs: Math.round(Math.max(...gaps)),
      over50ms: gaps.filter((g) => g > 50).length,
    });
  }
  console.log(JSON.stringify({ count, measurements }));
}
