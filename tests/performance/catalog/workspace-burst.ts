import { deepStrictEqual, strictEqual } from 'node:assert';
import type { Page } from '@playwright/test';

/** Additional correctness pass. The burst uses the mounted controller in
 * one event turn and is separate from the keyboard and paint measurements. */
export async function verifyBurst(
  page: Page,
  baseline: { items: number; pending: number; width: number },
) {
  const inputs = ['first 雪', '**second**', 'third 📓'];
  const draft = 'unsubmitted text after three submissions';
  await page.evaluate(() => window.full.open());
  await page.getByRole('button', { name: /^Open tree Notebook 00/ }).click();
  await page.waitForFunction(() =>
    document.activeElement?.matches('.note-stream'),
  );
  const ids = await page.evaluate(
    async ({ inputs, draft }) => {
      const pressure = await window.full.pressure();
      pressure.simulateFullDisk();
      return pressure.submitNow(inputs, draft);
    },
    { inputs, draft },
  );
  strictEqual(new Set(ids).size, 3);
  const inspect = () =>
    page.evaluate(
      async (ids) => (await window.full.pressure()).inspectPressure(ids),
      ids,
    );
  await page.waitForFunction(() => !!window.full.state().captureFailure);
  // Wait past the ordinary 300 ms debounce. A later checkpoint must
  // not invalidate a protected queue before the person can click Retry.
  await page.waitForFunction(
    async ({ ids, draft }) => {
      const result = await (await window.full.pressure()).inspectPressure(ids);
      return result.draft === draft;
    },
    { ids, draft },
    { polling: 100 },
  );
  const failed = await inspect();
  strictEqual(failed.items, baseline.items);
  strictEqual(failed.pending, baseline.pending);
  strictEqual(failed.receipts, baseline.pending);
  strictEqual(failed.order, baseline.width);
  strictEqual(failed.holds, 3);
  deepStrictEqual(
    failed.entries.map((e) => e.held),
    inputs,
  );
  for (const entry of failed.entries) {
    strictEqual(entry.copies, 0);
    strictEqual(entry.markdown, undefined);
    strictEqual(entry.parentId, undefined);
    strictEqual(entry.logged, false);
  }
  await page.getByRole('button', { name: 'Retry save', exact: true }).click();
  await page.waitForFunction(() => !window.full.state().pendingCaptures.length);
  strictEqual(await page.evaluate(() => window.full.flush()), true);
  await page.reload();
  await page.waitForFunction(() => !!window.full);
  const restored = await inspect();
  strictEqual(restored.items, baseline.items + 3);
  strictEqual(restored.pending, baseline.pending + 3);
  strictEqual(restored.receipts, baseline.pending + 3);
  strictEqual(restored.order, baseline.width + 3);
  strictEqual(restored.draft, draft);
  strictEqual(restored.holds, 0);
  deepStrictEqual(
    restored.entries.map((e) => e.markdown),
    inputs,
  );
  for (const entry of restored.entries) {
    strictEqual(entry.copies, 1);
    strictEqual(entry.parentId, 'abcdef10-1000-4000-a000-000000000000');
    strictEqual(entry.logged, true);
  }
  return {
    protected: failed.holds,
    saved: restored.entries.length,
    remaining: restored.holds,
    draft: restored.draft === draft,
    pending: restored.pending,
  };
}
