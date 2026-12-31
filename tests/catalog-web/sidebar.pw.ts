import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import type { BackupV8 } from '../../src/lib/sync/backup';
import { item } from '../fixtures/items';

const id = (n: number) =>
  'FA000000-0000-4000-8000-' + String(n).padStart(12, '0');
const button = (p: Page, name: string) =>
  p.getByRole('button', { name, exact: true });

async function select(page: Page, value: BackupV8, retained = false) {
  if (retained) await button(page, 'Restore backup').click();
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    button(page, retained ? 'Choose backup file' : 'Restore backup').click(),
  ]);
  await chooser.setFiles({
    name: 'trees.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(value)),
  });
}

test('V8 at 20,000 distinct trees and group members opens, edits, exports, and reopens', async ({
  page,
  browserName,
}) => {
  // This checks reachability, persisted content, and recovery. Scale records timings separately.
  test.setTimeout(180000);
  const count = 20000;
  // The last tree has more than two batches of grouped notes.
  const child = count - 1025;
  const middleTree = Math.floor(child / 2);
  const items = Array.from({ length: count }, (_, n) =>
    item({
      id: id(n),
      position: n * 3 + 7,
      markdown: 'Branch ' + n,
      kind: n >= child ? 'note' : 'tree',
      parentId: n >= child ? id(child - 1) : null,
    }),
  );
  const value: BackupV8 = {
    format: 'scratchtree',
    version: 8,
    exportedAt: '2026-10-01T00:00:00.000Z',
    library: {
      items,
      groups: [
        { id: 'favorites', name: 'Favorites', itemIds: [id(0), id(child)] },
        {
          id: id(count + 1),
          name: 'Other',
          itemIds: items.slice(child).map((note) => note.id),
        },
      ],
      purgedIds: [],
    },
    device: { drafts: [], undoDeleteIds: [], recovery: [] },
  };
  await page.goto('/');
  await select(page, value);
  const replace = button(page, 'Replace library');
  await expect(replace).toBeEnabled({ timeout: 10000 });
  await replace.click();
  await expect(button(page, 'Open tree Branch 0')).toBeVisible({
    timeout: 30000,
  });
  const sidebar = page.getByRole('complementary', {
    name: 'Editor navigation',
  });
  const links = sidebar.locator('.tree-link');
  await expect(links).toHaveCount(child);
  const tree = (n: number) => links.nth(n);
  const middle = tree(middleTree);
  await expect(middle).toHaveAccessibleName('Open tree Branch ' + middleTree);
  await middle.scrollIntoViewIfNeeded();
  await expect(middle).toBeInViewport();
  await middle.focus();
  await sidebar.evaluate((el) => (el.scrollTop = el.scrollHeight));
  const penultimate = tree(child - 2);
  await expect(penultimate).toBeInViewport();
  await expect(middle).toBeFocused();
  await page.keyboard.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab');
  const next = tree(middleTree + 1);
  await expect(next).toBeFocused();
  await expect(next).toBeInViewport();
  await page.keyboard.press(
    browserName === 'webkit' ? 'Alt+Shift+Tab' : 'Shift+Tab',
  );
  await expect(middle).toBeFocused();
  await sidebar.evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect(penultimate).toBeInViewport();
  await tree(child - 1).click();
  const card = page.locator('[data-entry-id="' + id(child) + '"]');
  await expect(card).toContainText('Branch ' + child, { timeout: 20000 });
  await card.dblclick();
  const edit = page.getByRole('textbox', { name: 'Edit Markdown' });
  await edit.fill('Edited child 🌱');
  await edit.press('Escape');
  await expect(edit).toHaveCount(0, { timeout: 20000 });
  await expect(card).toContainText('Edited child 🌱', { timeout: 20000 });
  items.push(item({ id: id(count), position: count * 3 + 7 }));
  await select(page, value, true);
  await expect(page.getByRole('alert').first()).toBeVisible({ timeout: 20000 });
  await expect(replace).toHaveCount(0);
  items.pop();
  await page.reload();
  await button(page, 'Show open tabs').click();
  await page
    .getByRole('region', { name: 'Favorites' })
    .getByRole('button', { name: 'Edited child 🌱', exact: true })
    .click();
  await expect(card).toContainText('Edited child 🌱', { timeout: 20000 });
  await page
    .getByRole('region', { name: 'Other' })
    .getByRole('button', { name: 'Branch 19999', exact: true })
    .click();
  await expect(
    page.locator('[data-entry-id="' + id(count - 1) + '"]'),
  ).toBeInViewport({ timeout: 20000 });
  await button(page, 'Export backup').click();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('link', { name: 'Download backup', exact: true }).click(),
  ]);
  const rows = (await readFile(await download.path(), 'utf8'))
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(rows[0][2].groups).toEqual(value.library.groups);
  const saved = rows
    .filter(([kind]) => kind === 'item')
    .map(([, note]) => note);
  expect(saved).toHaveLength(count);
  expect(saved[child].updatedAt).toBeGreaterThan(0);
  items[child].markdown = 'Edited child 🌱';
  items[child].updatedAt = saved[child].updatedAt;
  expect(isDeepStrictEqual(saved, items)).toBe(true);
});
