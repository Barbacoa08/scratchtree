import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { installCatalogProbe } from '../fixtures/catalog-probe';
import { backupFixture, validateBackup } from '../fixtures/backup';
import { item } from '../fixtures/items';

declare const probe: typeof import('../fixtures/restore-v8');
const id = (i: number) =>
  'ACBF0000-0000-4000-8000-' + String(i).padStart(12, '0');

test('V8 returns from the edited catalog to an ordinary local repository after reopen', async ({
  page,
  browser,
  baseURL,
}) => {
  const now = new Date('2026-12-30T12:00:00.000Z');
  await page.clock.setFixedTime(now);
  const original = backupFixture({
    items: [
      item({
        id: id(1),
        kind: 'tree',
        position: 13,
        markdown: 'Original tree',
        color: 'pink',
      }),
      item({
        id: id(2),
        parentId: id(1),
        markdown: '  Hidden **body** 🌳\r\n',
        done: true,
      }),
      item({
        id: id(3),
        position: 5,
        markdown: 'Trash A',
        deletedAt: now.getTime() - 2,
        restoreParentId: id(1),
        restoreIndex: 9,
      }),
      item({
        id: id(4),
        position: 4,
        markdown: 'Trash B',
        deletedAt: now.getTime() - 1,
        restoreIndex: 4,
      }),
    ],
    groups: [
      { id: 'favorites', name: 'Favorites', itemIds: [id(3), id(1)] },
      { id: id(5), name: 'Tree notes', itemIds: [id(2), id(1)] },
    ],
    drafts: [
      { key: 'compose', markdown: 'Draft', revision: 1, updatedAt: 1 },
      {
        key: 'compose:' + id(2),
        markdown: 'Hidden draft',
        revision: 4,
        updatedAt: 10,
      },
    ],
    undoDeleteIds: [id(4), id(3)],
  });
  original.library.purgedIds = [id(6)];
  original.device.recovery = [
    {
      id: id(7),
      kind: 'source',
      itemId: id(2),
      reason: 'unknown',
      originEpoch: id(8),
      recordedAt: 8,
      markdown: 'Retained 雪\r\n',
    },
    {
      id: id(9),
      kind: 'draft',
      draftKey: 'compose',
      reason: 'replaced',
      originEpoch: id(8),
      recordedAt: 9,
      markdown: 'Earlier draft',
    },
    {
      id: id(10),
      kind: 'library',
      reason: 'replaced',
      originEpoch: id(8),
      recordedAt: 10,
      snapshot: {
        items: [item({ id: id(11), markdown: 'Archived' })],
        drafts: [],
        undoDeleteIds: [],
      },
    },
  ];
  const button = (name: string) =>
    page.getByRole('button', { name, exact: true });
  await page.goto('/');
  await expect(button('Export V8 backup')).toBeVisible();
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    button('Restore backup').click(),
  ]);
  await chooser.setFiles({
    name: 'fixture.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(original)),
  });
  await button('Replace library').click();
  const card = page.locator('article[data-entry-id="' + id(1) + '"]');
  await card.dblclick();
  const edit = page.getByRole('textbox', { name: 'Edit Markdown' });
  await edit.fill('Changed **tree** 🌱');
  await edit.press('Escape');
  await expect(card.locator('strong')).toHaveText('tree');
  await page
    .getByRole('textbox', { name: 'New note Markdown' })
    .fill('New draft 雪');
  await button('Export V8 backup').click();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('link', { name: 'Download V8 backup', exact: true }).click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/\.json$/);
  const text = await readFile(await download.path(), 'utf8');
  const backup = validateBackup(text);
  if ('code' in backup) throw Error(backup.message);
  expect(backup.library).toEqual({
    ...original.library,
    items: [
      {
        ...original.library.items[0],
        markdown: 'Changed **tree** 🌱',
        updatedAt: expect.any(Number),
      },
      ...original.library.items.slice(1),
    ],
  });
  expect(backup.device).toEqual({
    ...original.device,
    drafts: [
      {
        key: 'compose',
        markdown: 'New draft 雪',
        updatedAt: expect.any(Number),
        revision: expect.any(Number),
      },
      original.device.drafts[1],
    ],
  });
  expect(backup.device.drafts[0].revision).toBeGreaterThan(1);
  const ordinary = await browser.newPage({ baseURL });
  try {
    await ordinary.clock.setFixedTime(now);
    await installCatalogProbe(ordinary, './restore-v8.ts');
    // WebKit also routes blob: requests. Let it read the real V8 download.
    await ordinary.route(/^blob:/, (route) => route.continue());
    const restored = await ordinary.evaluate(
      (file) => probe.restoreV8(file),
      text,
    );
    // The file preserves sparse positions. The ordinary repository stores
    // sibling order and assigns contiguous ranks when it reads that order.
    expect(restored.library).toEqual({
      ...backup.library,
      items: backup.library.items.map((note, i) => ({
        ...note,
        position: [0, 0, 1, 0][i],
      })),
    });
    expect(restored.device).toEqual(backup.device);
  } finally {
    await ordinary.close();
  }
});

for (const first of ['V8 backup', 'backup']) {
  test(`a failed V8 checkpoint only invalidates the previous V8 download after preparing ${first}`, async ({
    page,
  }) => {
    await page.goto('/');
    const action = (name: string) =>
      page.getByRole('button', { name, exact: true });
    const editor = page.getByRole('textbox', { name: 'New note Markdown' });
    await editor.fill('Initial');
    await action('Export ' + first).click();
    const link = page.getByRole('link', {
      name: 'Download ' + first,
      exact: true,
    });
    await expect(link).toBeVisible();
    const url = await link.getAttribute('href');
    const revoked = await page.evaluateHandle(() => {
      const urls: string[] = [];
      const revoke = URL.revokeObjectURL;
      URL.revokeObjectURL = (address) => {
        urls.push(address);
        revoke(address);
      };
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, ...args) {
        if (this.name === 'drafts') throw Error('Injected checkpoint failure');
        return put.call(this, value, ...args);
      };
      return urls;
    });
    await editor.fill('Newer draft');
    await action('Export V8 backup').click();
    await expect(page.getByRole('alert').first()).toBeVisible();
    await expect(editor).toHaveText('Newer draft');
    await expect(
      page.getByRole('link', { name: 'Download V8 backup' }),
    ).toHaveCount(0);
    if (first === 'backup') await expect(link).toHaveAttribute('href', url!);
    expect((await revoked.jsonValue()).includes(url!)).toBe(
      first === 'V8 backup',
    );
  });
}
