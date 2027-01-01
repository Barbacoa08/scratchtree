import { chromium, expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';

const limit = 10 * 1024 * 1024;
const count = 20000;
const button = (p: Page, name: string) =>
  p.getByRole('button', { name, exact: true });
const id = (i: number) =>
  'abca0000-0000-4000-8000-' + String(i).padStart(12, '0');

function fullBackup() {
  const items = Array.from({ length: count }, (_, i) => ({
    id: id(i),
    kind: 'note',
    parentId: null,
    position: i,
    markdown: 'Source ' + i + ' 雪🌲\n**Check the bytes**\r\n',
    done: i % 7 === 1,
    color: null,
    createdAt: 1,
    updatedAt: 2,
    deletedAt: null,
    restoreIndex: null,
    restoreParentId: null,
  }));
  const backup = {
    format: 'scratchtree',
    version: 8,
    exportedAt: '2026-10-01T00:00:00.000Z',
    library: {
      items,
      purgedIds: [id(count)],
      groups: [{ id: 'favorites', name: 'Favorites', itemIds: [id(2)] }],
    },
    device: {
      drafts: [
        {
          key: 'compose',
          revision: 7,
          updatedAt: 6,
          markdown: 'Unsubmitted draft',
        },
      ],
      undoDeleteIds: [],
      recovery: [],
    },
  };
  const space = limit - Buffer.byteLength(JSON.stringify(backup));
  for (const [i, item] of items.entries())
    item.markdown += 'x'.repeat(
      Math.floor(space / count) + Number(i < space % count),
    );
  const bytes = Buffer.from(JSON.stringify(backup));
  expect(bytes.length).toBe(limit);
  return { backup, bytes };
}
async function download(p: Page, previous = false) {
  if (previous) await button(p, 'Restore backup').click();
  await button(
    p,
    previous ? 'Prepare previous notes' : 'Export backup',
  ).click();
  const [file] = await Promise.all([
    p.waitForEvent('download', { timeout: 90000 }),
    p
      .getByRole('link', {
        name: previous ? 'Download previous notes' : 'Download backup',
        exact: true,
      })
      .click({ timeout: 90000 }),
  ]);
  return readFile(await file.path());
}
async function select(p: Page, bytes: Buffer) {
  const [picker] = await Promise.all([
    p.waitForEvent('filechooser'),
    button(p, 'Restore backup').click(),
  ]);
  await picker.setFiles({
    name: 'current.json',
    mimeType: 'application/json',
    buffer: bytes,
  });
}

test('an exact-capacity V8 file survives quota refusal, retry, and reopening', async ({
  baseURL,
  browserName,
}) => {
  test.skip(
    browserName !== 'chromium',
    'Uses a temporary Chromium origin quota.',
  );
  test.setTimeout(150000);
  const context = await chromium.launchPersistentContext('', {
    baseURL,
    acceptDownloads: true,
  });
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    const { backup, bytes } = fullBackup();
    await page.goto('/');
    const editor = page.getByRole('textbox', { name: 'New note Markdown' });
    await editor.fill('Preserve this destination');
    await button(page, 'Save note').click();
    await expect(page.locator('article[data-entry-id]')).toContainText(
      'Preserve this destination',
    );
    let prior = await download(page);
    const retrySource = 'Retry once after a full disk 雪';
    await select(page, Buffer.concat([bytes, Buffer.from(' ')]));
    await expect(page.getByRole('alert').first()).toBeVisible();
    await expect(button(page, 'Replace library')).toHaveCount(0);
    expect((await download(page)).equals(prior)).toBe(true);
    await select(page, bytes);
    const replace = button(page, 'Replace library');
    await expect(replace).toBeEnabled({ timeout: 30000 });
    const cdp = await page.context().newCDPSession(page);
    const origin = new URL(page.url()).origin;

    let attempted: string | null = null;
    await page.evaluate(
      () =>
        new Promise<void>((resolve, reject) => {
          const request = indexedDB.open('quota-canary', 1);
          request.onupgradeneeded = () =>
            request.result.createObjectStore('check');
          request.onsuccess = () => {
            request.result.close();
            resolve();
          };
          request.onerror = () => reject(request.error);
        }),
    );
    await cdp.send('Storage.overrideQuotaForOrigin', {
      origin,
      quotaSize: 1,
    });
    try {
      const usage = await cdp.send('Storage.getUsageAndQuota', { origin });
      expect(usage.overrideActive).toBe(true);
      expect(usage.quota).toBe(1);
      console.log('Quota active', usage.usage, usage.quota);
      // Chromium may cache the last successful quota estimate. Wait for
      // IndexedDB itself to reject a write before exercising the editor.
      const canary = await page.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open('quota-canary', 1);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        try {
          const end = performance.now() + 65000;
          while (performance.now() < end) {
            const failure = await new Promise<string | null>((resolve) => {
              const tx = db.transaction('check', 'readwrite');
              tx.onabort = () => resolve(tx.error?.name ?? 'unexpected abort');
              tx.oncomplete = () => resolve(null);
              tx.objectStore('check').put(new Uint8Array(1024), 'test');
            });
            if (failure) return failure;
            await new Promise((resolve) => setTimeout(resolve, 1000));
          }
          return 'no refusal';
        } finally {
          db.close();
        }
      });
      console.log('IndexedDB quota canary', canary);
      expect(canary).toBe('QuotaExceededError');
      await replace.click();
      await expect(page.getByRole('alert').first()).toBeVisible({
        timeout: 30000,
      });
      await expect(replace).toBeEnabled();
      await expect(page.getByRole('alert').first()).toContainText(
        'Local storage is full.',
      );
      await expect(page.locator('article[data-entry-id]')).toContainText(
        'Preserve this destination',
      );
      console.log(
        'Quota refusal',
        await page.getByRole('alert').first().innerText(),
      );
      await button(page, 'Cancel restore').click();
      expect((await download(page)).equals(prior)).toBe(true);
      await editor.fill(retrySource);
      await button(page, 'Save note').click();
      await expect(page.locator('.failed-capture')).toContainText(retrySource);
      attempted = await page
        .locator('.failed-capture')
        .getAttribute('data-pending-capture');
      expect(attempted).toBeTruthy();
      await expect(button(page, 'Retry save')).toBeEnabled();
      await expect(page.getByRole('alert').first()).toContainText(
        'Keep this window open',
      );
      await expect(page.locator('article[data-entry-id]')).toHaveCount(1);
      console.log(
        'Save refusal',
        await page.getByRole('alert').first().innerText(),
      );
    } finally {
      await cdp.send('Storage.overrideQuotaForOrigin', { origin });
    }
    await button(page, 'Retry save').click();
    const retried = page
      .locator('article[data-entry-id]')
      .filter({ hasText: retrySource });
    await expect(retried).toHaveCount(1);
    const captured = await retried.getAttribute('data-entry-id');
    expect(captured).toBe(attempted);
    prior = await download(page);
    await page.reload();
    await expect(retried).toHaveCount(1);
    await expect(retried).toHaveAttribute('data-entry-id', captured!);
    await expect(page.locator('article[data-entry-id]')).toHaveCount(2);
    expect((await download(page)).equals(prior)).toBe(true);
    await select(page, bytes);
    await replace.click({ timeout: 30000 });
    await expect(editor).toHaveText('Unsubmitted draft', { timeout: 90000 });
    await page.reload();
    await expect(editor).toHaveText('Unsubmitted draft');
    const restored = (await download(page))
      .toString()
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(restored[0][2].groups).toEqual(backup.library.groups);
    const saved = restored
      .filter(([kind]) => kind === 'item')
      .map(([, row]) => row);
    expect(saved).toHaveLength(count);
    expect(isDeepStrictEqual(saved, backup.library.items)).toBe(true);
    expect(restored.filter(([kind]) => kind === 'draft')).toEqual([
      ['draft', backup.device.drafts[0]],
    ]);
    expect(restored.filter(([kind]) => kind === 'purge')).toEqual([
      ['purge', id(count), 0],
    ]);
    expect((await download(page, true)).equals(prior)).toBe(true);
  } finally {
    await context.close();
  }
});
