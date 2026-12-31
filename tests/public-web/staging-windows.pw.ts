import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import type { BackupV8 } from '../../src/lib/sync/backup';
import { backupFixture } from '../fixtures/backup';
import { item } from '../fixtures/items';

test.skip(
  !process.env.SCRATCHTREE_TEST_STAGING_SYNC ||
    !!process.env.SCRATCHTREE_TEST_SYNC_PROFILE ||
    !!process.env.SCRATCHTREE_WEB_TEST_UPGRADE_BUILD,
  'Requires a standalone staging editor.',
);

async function restore(page: Page, backup: BackupV8) {
  const chooser = page.waitForEvent('filechooser');
  await page
    .getByRole('button', { name: 'Restore backup', exact: true })
    .click();
  await (
    await chooser
  ).setFiles({
    name: 'synthetic.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(backup)),
  });
  await page
    .getByRole('button', { name: 'Replace library', exact: true })
    .click();
  await expect(
    page.getByText('Library restored', { exact: true }),
  ).toBeAttached();
}

async function backup(page: Page): Promise<BackupV8> {
  await page.getByRole('button', { name: 'Export backup' }).click();
  const download = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Download backup' }).click();
  return JSON.parse(await readFile(await (await download).path(), 'utf8'));
}

test('signed-out staging keeps distant edits, captures, and Trash across reload and restore', async ({
  page,
  context,
  browserName,
  baseURL,
}) => {
  test.skip(browserName !== 'chromium', 'Chromium intercepts worker requests.');
  const outside: string[] = [];
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin === baseURL) return route.continue();
    outside.push(url.origin);
    return route.abort();
  });
  await context.routeWebSocket('**/*', (socket) => {
    outside.push(new URL(socket.url()).origin);
    return socket.close();
  });

  await page.goto('/');
  await expect(page.getByText('Ready to reopen offline')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Sign in/ })).toBeVisible();
  const items = Array.from({ length: 150 }, (_, position) =>
    item({
      id: crypto.randomUUID(),
      position,
      markdown: position === 72 ? 'Juniper' : 'Row ' + position,
    }),
  );
  await restore(page, backupFixture({ items, drafts: [], undoDeleteIds: [] }));
  const stream = page.getByRole('region', { name: 'Note stream' });
  const selected = stream.locator('article.primary');
  const tail = stream.getByText('Row 149', { exact: true });
  await expect(stream.getByText('Row 0', { exact: true })).toBeInViewport();
  await expect(tail).toHaveCount(0);
  await stream.evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect(tail).toBeInViewport();
  await tail.click();
  await page.keyboard.press('e');
  const editor = page.getByRole('textbox', { name: 'Edit Markdown' });
  await expect(editor).toBeFocused();
  await editor.fill('**Distant** edit 雪');
  await editor.press('Escape');
  await expect(selected.locator('strong')).toHaveText('Distant');
  await expect(stream).toBeFocused();

  await page.keyboard.press('Space');
  const composer = page.getByRole('textbox', { name: 'New note Markdown' });
  await expect(composer).toBeFocused();
  await composer.fill('Captured at the end');
  await composer.press('Enter');
  await expect(selected).toContainText('Captured at the end');
  await expect(composer).toBeFocused();

  const search = page.locator('#search');
  await expect(stream.getByText('Juniper')).toHaveCount(0);
  await search.fill('Juniper');
  await expect(stream.getByText('Juniper', { exact: true })).toBeVisible();
  await search.press('Tab');
  await expect(stream).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(search).toHaveValue('');
  await expect(selected).toHaveAttribute('data-entry-id', items[72].id);
  await expect(selected).toBeInViewport();
  await expect(stream).toBeFocused();
  await page.keyboard.press('Meta+Backspace');
  await expect(selected).toHaveAttribute('data-entry-id', items[73].id);
  await expect(selected).toBeInViewport();
  await expect(stream).toBeFocused();

  await page.reload();
  await page.getByRole('button', { name: 'Trash', exact: true }).click();
  await expect(stream.getByText('Juniper', { exact: true })).toBeVisible();
  const saved = await backup(page);
  expect(saved.library.items).toHaveLength(151);
  const rows = new Map(saved.library.items.map((row) => [row.id, row]));
  expect(rows.get(items[149].id)?.markdown).toBe('**Distant** edit 雪');
  expect(rows.get(items[72].id)?.deletedAt).toEqual(expect.any(Number));
  expect(
    saved.library.items.filter((row) => row.markdown === 'Captured at the end'),
  ).toHaveLength(1);
  expect(saved.device.undoDeleteIds).toEqual([items[72].id]);
  await page.getByRole('button', { name: 'Root', exact: true }).click();
  await composer.fill('After the export');
  await composer.press('Enter');
  await expect(selected).toContainText('After the export');
  await restore(page, saved);
  const restored = await backup(page);
  expect(restored.library).toEqual(saved.library);
  expect(restored.device.drafts).toEqual(saved.device.drafts);
  expect(restored.device.undoDeleteIds).toEqual(saved.device.undoDeleteIds);
  expect(restored.device.recovery).toMatchObject([
    {
      kind: 'library',
      reason: 'replaced',
      snapshot: {
        items: expect.arrayContaining([
          expect.objectContaining({ markdown: 'After the export' }),
        ]),
      },
    },
  ]);
  expect(
    await page.evaluate(async () =>
      (await indexedDB.databases()).map(({ name }) => name),
    ),
  ).toEqual(['scratchtree-local-v8']);
  expect(outside).toEqual([]);
});
