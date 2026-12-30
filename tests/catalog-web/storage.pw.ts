import { expect, test } from '@playwright/test';
import { installCatalogProbe } from '../fixtures/catalog-probe';

test('local writes pass the sync allowance, survive reopening, and remain exportable', async ({
  page,
}) => {
  test.setTimeout(90000);
  await installCatalogProbe(page, './catalog-local.ts');
  await page.evaluate(() =>
    (
      window as unknown as { probe: typeof import('../fixtures/catalog-local') }
    ).probe.seedStorageLimit(),
  );
  await page.unrouteAll();
  await page.goto('/');
  const button = (name: string) =>
    page.getByRole('button', { name, exact: true });
  const dialog = page.getByRole('dialog', { name: 'View Storage' });
  await button('View Storage').click();
  await expect(dialog).toContainText('36 MB including 1 MB in Trash');
  await expect(dialog).not.toContainText('Free up');
  await button('Close').click();
  await page.getByRole('textbox', { name: 'New note Markdown' }).fill('雪🌲');
  await button('Save note').click();
  await expect(page.getByRole('region', { name: 'Note stream' })).toContainText(
    '雪🌲',
  );
  await page.reload();
  await button('View Storage').click();
  await expect(dialog).toContainText('Free up at least 7 bytes');
  await expect(dialog).not.toContainText('Sign in');
  await button('Close').click();
  await button('Export backup').click();
  const [file] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('link', { name: 'Download backup', exact: true }).click(),
  ]);
  const { stat } = await import('node:fs/promises');
  expect((await stat(await file.path())).size).toBeGreaterThan(36_000_000);
});
