import { test, expect } from '@playwright/test';
import { catalogShell } from '../fixtures/catalog-shell';
import { uuid } from '../performance/catalog/workload';
const visit = catalogShell('./window-sidebar-check');

test('sidebar and Favorites read labels independently of nine MiB of distant source', async ({
  page,
}) => {
  await visit(page, '/workspace.html?pins-' + crypto.randomUUID());
  await page.evaluate(() => window.sidebarProbe.seed());
  await page.evaluate(() => window.full.open());
  const state = () =>
    page.evaluate(() => {
      const { items, window: view } = window.full.state().snapshot;
      return {
        ids: items.map(({ id }) => id),
        pins: view?.navigation,
        read: window.sidebarProbe.read,
      };
    });
  const first = await state();
  expect(first.pins?.length).toBe(15);
  expect(first.ids).toEqual([uuid(0), uuid(1)]);
  for (const row of first.pins!) expect(row).not.toHaveProperty('markdown');
  expect(first.pins?.find((row) => row.id === uuid(230))?.label).toBe(
    'Pinned 230',
  );
  const composer = page.getByRole('textbox', { name: 'New note Markdown' });
  await composer.focus();
  await page.keyboard.insertText('new Root entry');
  await page.keyboard.press('Enter');
  await page.waitForFunction(
    () => window.full.state().snapshot.window?.order.length === 3,
  );
  const next = await state();
  for (let n = 230; n < 242; n++) {
    expect(next.ids).not.toContain(uuid(n));
    expect(next.read).not.toContain(uuid(n));
  }
  expect(next.read).toContain(uuid(0));
  await page
    .getByRole('button', { name: 'Open tree Folder 0', exact: true })
    .click();
  await expect(composer).toHaveText('First draft');
  await expect(
    page.getByRole('button', { name: 'Open tree Folder 0', exact: true }),
  ).toBeVisible();
  expect((await state()).read).not.toContain(uuid(230));
});

test('retrying a failed page restores the requested rows without submitting the composer', async ({
  page,
}) => {
  await visit(page, '/workspace.html?failed-page-' + crypto.randomUUID());
  await page.evaluate(() => window.full.fixture());
  await page.evaluate(() => window.full.open());
  await page
    .getByRole('button', { name: 'Open tree Folder 0', exact: true })
    .click();
  const composer = page.getByRole('textbox', { name: 'New note Markdown' });
  const stream = page.getByRole('region', { name: 'Note stream' });
  await expect(composer).toHaveText('First draft');
  await expect(stream).toBeFocused();
  await expect(
    stream.locator('[data-entry-id="' + uuid(2) + '"]'),
  ).toBeInViewport();
  await page.evaluate(() => window.sidebarProbe.failPage());
  await stream.evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect(page.getByText('Could not load these notes.')).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Retry save', exact: true }),
  ).toHaveCount(0);
  const retry = page.getByRole('button', { name: 'Retry loading notes' });
  await retry.focus();
  await page.evaluate(() => {
    window.sidebarProbe.rememberFailure();
  });
  await retry.press('Enter');
  await page.waitForFunction(() => window.sidebarProbe.failedAgain());
  await expect(retry).toBeFocused();
  await page.evaluate(() => window.sidebarProbe.allowReads());
  await retry.press('Enter');
  await expect(
    stream.locator('[data-entry-id="' + uuid(598) + '"]'),
  ).toBeInViewport();
  await expect(page.getByText('Could not load these notes.')).toHaveCount(0);
  await expect(composer).toHaveText('First draft');
  expect(
    await page.evaluate(
      () => window.full.state().snapshot.window?.order.length,
    ),
  ).toBe(300);
});

test('a failed page does not block loading a different range', async ({
  page,
}) => {
  await visit(page, '/workspace.html?range-' + crypto.randomUUID());
  await page.evaluate(() => window.full.fixture());
  await page.evaluate(() => window.full.open());
  await page
    .getByRole('button', { name: 'Open tree Folder 0', exact: true })
    .click();
  const stream = page.getByRole('region', { name: 'Note stream' });
  await expect(stream).toBeFocused();
  await page.evaluate(() => window.sidebarProbe.failPage());
  await stream.evaluate((el) => (el.scrollTop = el.scrollHeight / 2));
  await expect(
    page.getByRole('button', { name: 'Retry loading notes' }),
  ).toBeVisible();
  await page.evaluate(() => window.sidebarProbe.allowReads());
  await stream.evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect(
    stream.locator('[data-entry-id="' + uuid(598) + '"]'),
  ).toBeInViewport();
  await expect(
    page.getByRole('button', { name: 'Retry loading notes' }),
  ).toHaveCount(0);
});
