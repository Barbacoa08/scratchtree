import { readFile, stat } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { installCatalogProbe } from '../fixtures/catalog-probe';

async function saveAndReopen(page: Page) {
  await page.getByRole('textbox', { name: 'New note Markdown' }).fill('雪🌲');
  await page.getByRole('button', { name: 'Save note', exact: true }).click();
  // A pending card is immediate feedback. Only a saved card proves local commit.
  const saved = page
    .getByRole('region', { name: 'Note stream' })
    .locator('[data-entry-id]')
    .filter({ hasText: '雪🌲' });
  await expect(saved).toHaveCount(1, { timeout: 30000 });
  const id = await saved.getAttribute('data-entry-id');
  expect(id).toBeTruthy();
  await page.reload();
  await expect(saved).toHaveAttribute('data-entry-id', id!, { timeout: 30000 });
  await expect(saved.locator('.note-body')).toHaveText('雪🌲');
}

test('local writes pass the sync allowance, survive reopening, and remain exportable', async ({
  page,
}) => {
  test.setTimeout(90000);
  await installCatalogProbe(page, './catalog-local.ts');
  await page.evaluate(
    (flat) =>
      (
        window as unknown as {
          probe: typeof import('../fixtures/catalog-local');
        }
      ).probe.seedStorageLimit(flat),
    process.env.SCRATCHTREE_CATALOG_FLAT_LIMIT === '1',
  );
  await page.unrouteAll();
  await page.goto('/');
  const button = (name: string) =>
    page.getByRole('button', { name, exact: true });
  const dialog = page.getByRole('dialog', { name: 'View Storage' });
  await button('Show Help & support').click();
  await button('View Storage').click();
  await expect(dialog).toContainText('36 MB including 1 MB in Trash');
  await expect(dialog).not.toContainText('Free up');
  await button('Close').click();
  await saveAndReopen(page);
  await button('View Storage').click();
  await expect(dialog).toContainText('Free up at least 7 bytes');
  await expect(dialog).not.toContainText('Sign in');
  await button('Close').click();
  await button('Export backup').click();
  const [file] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('link', { name: 'Download backup', exact: true }).click(),
  ]);
  expect((await stat(await file.path())).size).toBeGreaterThan(36_000_000);
});

test('reloading after durable input protection and before local commit retains the exact capture for recovery', async ({
  page,
}) => {
  // Close the synthetic connection as soon as the reservation commits.
  // Never allow the next transaction to turn this into a saved card.
  await page.addInitScript(() => {
    if (sessionStorage.getItem('interrupted-at-hold')) return;
    const add = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.add = function (value, ...args) {
      if (this.name === 'holds' && value.command?.change.kind === 'capture') {
        IDBObjectStore.prototype.add = add;
        const db = this.transaction.db;
        this.transaction.addEventListener(
          'complete',
          (event) => {
            // Simulate interruption before Dexie can deliver its completion
            // callback or automatically reopen the connection.
            event.stopImmediatePropagation();
            sessionStorage.setItem('interrupted-at-hold', 'yes');
            db.close();
            // Even if a beforeunload prompt delays navigation, keep the
            // first page from reopening storage and finishing the save.
            IDBDatabase.prototype.transaction = () => {
              throw new DOMException(
                'Simulated page exit',
                'InvalidStateError',
              );
            };
            location.reload();
          },
          { capture: true, once: true },
        );
      }
      return add.call(this, value, ...args);
    };
  });
  await page.goto('/');
  const text = 'Interrupted 🌲 **exact Markdown**';
  const button = (name: string) =>
    page.getByRole('button', { name, exact: true });
  const editor = page.getByRole('textbox', { name: 'New note Markdown' });
  await editor.fill(text);
  // Exercise choosing Leave if this browser offers a pending-work warning.
  page.once('dialog', async (dialog) => {
    expect(dialog.type()).toBe('beforeunload');
    await dialog.accept();
  });
  await button('Save note').click();
  await button('Prepare recovery file').click({ timeout: 10000 });
  expect(
    await page.evaluate(() => sessionStorage.getItem('interrupted-at-hold')),
  ).toBe('yes');
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('link', { name: 'Download recovery file' }).click(),
  ]);
  const reviewed = JSON.parse(await readFile(await download.path(), 'utf8'));
  expect(reviewed.holds).toHaveLength(1);
  expect(reviewed.holds[0].command.change.request.markdown).toBe(text);
  expect(reviewed.conflicts).toEqual([]);
  await page
    .getByRole('checkbox', { name: 'I saved and checked the recovery file.' })
    .check();
  await button('Archive and open notes').click();
  await expect(editor).toBeVisible();
  await page.reload();
  await expect(editor).toBeVisible();
  await expect(
    page
      .getByRole('region', { name: 'Note stream' })
      .locator('[data-entry-id]'),
  ).toHaveCount(0);
  await button('Show Help & support').click();
  await button('View Storage').click();
  await expect(
    page.getByRole('dialog', { name: 'View Storage' }),
  ).toContainText('0 bytes including 0 bytes in Trash');
  await button('Close').click();
  await button('Export backup').click();
  const [backup] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('link', { name: 'Download backup', exact: true }).click(),
  ]);
  const records = (await readFile(await backup.path(), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(records.filter((row) => row[0] === 'recovery')).toEqual([
    [
      'recovery',
      expect.objectContaining({
        id: reviewed.holds[0].id,
        itemId: reviewed.holds[0].command.change.request.id,
        markdown: text,
      }),
    ],
  ]);
});

// Opt in explicitly. These create full libraries in a disposable browser profile.
for (const mib of [100, 1024]) {
  test(
    'storage totals and local saves at ' + mib + ' MiB',
    async ({ page }) => {
      test.skip(
        process.env.SCRATCHTREE_CATALOG_MIB !== String(mib),
        'manual scale trial',
      );
      test.setTimeout(8 * 60 * 1000);
      await installCatalogProbe(page, './catalog-local.ts');
      await page.evaluate(
        (size) =>
          (
            window as unknown as {
              probe: typeof import('../fixtures/catalog-local');
            }
          ).probe.seedLocal(size),
        mib,
      );
      await page.unrouteAll();
      await page.goto('/');
      await expect(
        page.getByRole('region', { name: 'Note stream' }),
      ).toContainText('Notebook 00', { timeout: 90000 });
      await page.getByRole('button', { name: 'Show Help & support' }).click();
      const trigger = page.getByRole('button', { name: 'View Storage' });
      await trigger.click();
      const dialog = page.getByRole('dialog', { name: 'View Storage' });
      // Fixed workloads contain exactly 100 MiB and 1 GiB of saved UTF-8 text.
      const [total, trash, excess] =
        mib === 100
          ? ['104.85', '1.07', '68.86']
          : ['1073.74', '1.16', '1037.75'];
      await expect(dialog).toContainText(
        total + ' MB including ' + trash + ' MB in Trash',
      );
      await expect(dialog).toContainText('Free up at least ' + excess + ' MB');
      await page.keyboard.press('Escape');
      await expect(trigger).toBeFocused();
      await saveAndReopen(page);
    },
  );
}

test('separate interrupted work remains downloadable after opening and reloading local notes', async ({
  page,
}) => {
  test.setTimeout(90000);
  await installCatalogProbe(page, './catalog-local.ts');
  const { id, result } = await page.evaluate(() =>
    (
      window as unknown as { probe: typeof import('../fixtures/catalog-local') }
    ).probe.seedSeparateRecovery(),
  );
  expect(result).toMatch(/separate interrupted work archive/);
  await page.unrouteAll();
  await page.goto('/');
  const exportWork = page.getByRole('button', {
    name: 'Export interrupted work',
  });
  const restore = page.getByRole('button', {
    name: 'Restore backup',
    exact: true,
  });
  await restore.click();
  await expect(exportWork).toHaveAccessibleDescription(
    /stored separately on this device/,
  );
  await page.reload();
  await page
    .getByRole('button', { name: 'Export backup', exact: true })
    .click();
  const backup = page.getByRole('link', {
    name: 'Download backup',
    exact: true,
  });
  await expect(backup).toBeVisible({ timeout: 20000 });
  const url = await backup.getAttribute('href');
  await restore.click();
  await exportWork.press('Enter');
  await expect(
    page
      .getByRole('status')
      .filter({ hasText: 'Interrupted work ready to download.' }),
  ).toBeVisible();
  const link = page.getByRole('link', { name: 'Download recovery' });
  const [file] = await Promise.all([
    page.waitForEvent('download'),
    link.click(),
  ]);
  await page.keyboard.press('Escape');
  await expect(backup).toHaveAttribute('href', url!);
  const [ordinary] = await Promise.all([
    page.waitForEvent('download'),
    backup.click(),
  ]);
  expect((await stat(await ordinary.path())).size).toBeGreaterThan(
    31 * 1024 * 1024,
  );
  expect(file.suggestedFilename()).toBe('scratchtree-interrupted-archive.json');
  const data = JSON.parse(await readFile(await file.path(), 'utf8'));
  expect(data.format).toBe('scratchtree-interrupted-archive');
  expect(data.entries).toHaveLength(1);
  expect(data.entries[0].hold.id).toBe(id);
  expect(data.entries[0].hold.command.change.request.markdown).toBe(
    'b'.repeat(1024 * 1024 - 5) + '雪\r\n',
  );
  await expect(page.locator('article[data-entry-id]')).toHaveCount(0);
  await expect(
    page.getByRole('textbox', { name: 'New note Markdown' }),
  ).toBeEditable();
});
