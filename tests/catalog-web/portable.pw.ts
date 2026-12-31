import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { backupFixture } from '../fixtures/backup';
import { item } from '../fixtures/items';

const id = (i: number) =>
  'ACBF0000-0000-4000-8000-' + String(i).padStart(12, '0');

test('a V8 import can be edited and carried to a fresh profile using the current backup', async ({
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
  await expect(button('Export backup')).toBeVisible();
  await expect(button('Export V8 backup')).toHaveCount(0);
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
  await button('Export backup').click();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('link', { name: 'Download backup', exact: true }).click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/\.jsonl$/);
  const bytes = await readFile(await download.path());
  const rows = bytes
    .toString()
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(rows[0][2]).toEqual({
    groups: original.library.groups,
    undoDeleteIds: original.device.undoDeleteIds,
  });
  expect(rows).toContainEqual([
    'item',
    {
      ...original.library.items[0],
      markdown: 'Changed **tree** 🌱',
      updatedAt: expect.any(Number),
    },
  ]);
  for (const note of original.library.items.slice(1))
    expect(rows).toContainEqual(['item', note]);
  expect(rows).toContainEqual([
    'draft',
    {
      key: 'compose',
      markdown: 'New draft 雪',
      updatedAt: expect.any(Number),
      revision: expect.any(Number),
    },
  ]);
  expect(rows).toContainEqual(['draft', original.device.drafts[1]]);
  expect(rows).toContainEqual(['purge', id(6), 0]);
  for (const entry of original.device.recovery)
    expect(rows).toContainEqual(['recovery', entry]);
  const draft = rows.find(
    ([kind, value]) => kind === 'draft' && value.key === 'compose',
  );
  expect(draft?.[1].revision).toBeGreaterThan(1);
  const other = await browser.newPage({ baseURL });
  try {
    await other.clock.setFixedTime(now);
    await other.goto('/');
    const [restore] = await Promise.all([
      other.waitForEvent('filechooser'),
      other
        .getByRole('button', { name: 'Restore backup', exact: true })
        .click(),
    ]);
    await restore.setFiles({
      name: download.suggestedFilename(),
      mimeType: 'application/x-ndjson',
      buffer: bytes,
    });
    await other
      .getByRole('button', { name: 'Replace library', exact: true })
      .click();
    await expect(
      other.locator('article[data-entry-id="' + id(1) + '"]'),
    ).toContainText('Changed tree 🌱');
    await expect(
      other.getByRole('textbox', { name: 'New note Markdown' }),
    ).toHaveText('New draft 雪');
    await other
      .getByRole('button', { name: 'Export backup', exact: true })
      .click();
    const [roundTrip] = await Promise.all([
      other.waitForEvent('download'),
      other.getByRole('link', { name: 'Download backup', exact: true }).click(),
    ]);
    expect(await readFile(await roundTrip.path())).toEqual(bytes);
  } finally {
    await other.close();
  }
});

test('a failed export checkpoint preserves the current download and newer draft', async ({
  page,
}) => {
  await page.goto('/');
  const action = page.getByRole('button', {
    name: 'Export backup',
    exact: true,
  });
  const editor = page.getByRole('textbox', { name: 'New note Markdown' });
  await editor.fill('Initial');
  await action.click();
  const link = page.getByRole('link', { name: 'Download backup', exact: true });
  await expect(link).toBeVisible();
  const url = await link.getAttribute('href');
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, ...args) {
      if (this.name === 'drafts') throw Error('Injected checkpoint failure');
      return put.call(this, value, ...args);
    };
  });
  await editor.fill('Newer draft');
  await action.click();
  await expect(page.getByRole('alert').first()).toBeVisible();
  await expect(editor).toHaveText('Newer draft');
  await expect(link).toHaveAttribute('href', url!);
});
