import { expect, test } from '@playwright/test';

test('warn before reloading an uncommitted capture and release the guard after local confirmation', async ({
  page,
  browserName,
}) => {
  await page.goto('/');
  const editor = page.getByRole('textbox', { name: 'New note Markdown' });
  const text = 'A note submitted just before reload 🌲';
  await editor.fill(text);
  const guarded = () =>
    page.evaluate(
      () =>
        !window.dispatchEvent(new Event('beforeunload', { cancelable: true })),
    );
  await expect(guarded()).resolves.toBe(false);

  // Queue a real writer ahead of the reservation. Repeated requests keep
  // the transaction alive until the test releases it, even across task turns.
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('scratchtree-synthetic-catalog-editor');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const tx = db.transaction('holds', 'readwrite');
    const store = tx.objectStore('holds');
    let released = false;
    const deadline = performance.now() + 15000;
    window.addEventListener(
      'release-test-hold',
      () => {
        released = true;
      },
      { once: true },
    );
    tx.oncomplete = () => db.close();
    const next = () => {
      if (!released && performance.now() < deadline)
        store.count().onsuccess = next;
    };
    next();
  });
  try {
    await page.getByRole('button', { name: 'Save note', exact: true }).click();
    await expect(page.locator('[data-pending-capture]')).toContainText(text);
    await expect(guarded()).resolves.toBe(true);
    if (browserName === 'chromium') {
      const warning = page.waitForEvent('dialog', { timeout: 5000 });
      await page.evaluate(() => {
        setTimeout(() => location.reload(), 0);
      });
      const prompt = await warning;
      const type = prompt.type();
      await prompt.dismiss();
      expect(type).toBe('beforeunload');
      await expect(page.locator('[data-pending-capture]')).toContainText(text);
    }
  } finally {
    await page.evaluate(() => {
      window.dispatchEvent(new Event('release-test-hold'));
    });
  }
  const saved = page.locator('[data-entry-id]').filter({ hasText: text });
  await expect(saved).toHaveCount(1);
  await expect(guarded()).resolves.toBe(false);
  await page.reload();
  await expect(saved).toHaveCount(1);
});
