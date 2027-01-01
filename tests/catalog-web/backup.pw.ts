import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';

const button = (p: Page, name: string) =>
  p.getByRole('button', { name, exact: true });
const editor = (p: Page) =>
  p.getByRole('textbox', { name: 'New note Markdown' });
const cards = (p: Page) => p.getByRole('region', { name: 'Note stream' });
const restoreDialog = (p: Page) =>
  p.getByRole('dialog', { name: 'Restore backup', exact: true });
async function save(p: Page, text: string) {
  await editor(p).fill(text);
  await button(p, 'Save note').click();
  await expect(
    cards(p).locator('[data-entry-id]').filter({ hasText: text }),
  ).toHaveCount(1);
}
async function download(p: Page, name: string) {
  const [file] = await Promise.all([
    p.waitForEvent('download'),
    p.getByRole('link', { name, exact: true }).click(),
  ]);
  return readFile(await file.path());
}
async function backup(p: Page) {
  await button(p, 'Export backup').click();
  return download(p, 'Download backup');
}
async function load(p: Page, buffer: Buffer, name = 'fixture.jsonl') {
  const pending = p.waitForEvent('filechooser');
  await button(p, 'Restore backup').click();
  const choose = restoreDialog(p).getByRole('button', {
    name: 'Choose backup file',
  });
  if (await choose.isVisible()) await choose.click();
  await (
    await pending
  ).setFiles({
    name,
    mimeType: 'application/x-ndjson',
    buffer,
  });
}
test('a standalone catalog reopens only the disposable local database', async ({
  page,
}) => {
  await page.goto('/');
  await expect(editor(page)).toBeVisible();
  await save(page, 'Local snow 雪');
  await page.reload();
  await expect(cards(page)).toContainText('Local snow 雪');
  expect(
    await page.evaluate(async () =>
      (await indexedDB.databases()).map((d) => d.name),
    ),
  ).toEqual(['scratchtree-synthetic-catalog-editor']);
});
test('restore preview, cancellation, replacement, and export of previous notes survive reopening', async ({
  page,
  browserName,
}) => {
  await page.goto('/');
  await save(page, 'One 雪');
  const first = await backup(page);
  await save(page, 'Two 🌳');
  const prior = await backup(page);
  await load(page, first);
  await button(page, 'Cancel restore').click();
  await expect(cards(page)).toContainText('Two 🌳');
  await load(page, first, 'renamed-catalog.json');
  await button(page, 'Replace library').click();
  await expect(cards(page)).toContainText('One 雪');
  await expect(cards(page)).not.toContainText('Two 🌳');
  await page.reload();
  await expect(editor(page)).toBeVisible();
  await expect(cards(page)).not.toContainText('Two 🌳');
  const restore = button(page, 'Restore backup');
  await expect(restore).toHaveAttribute('aria-haspopup', 'dialog');
  const previous = button(page, 'Prepare previous notes');
  await expect(previous).toHaveCount(0);
  await expect(button(page, 'Export V8 backup')).toHaveCount(0);
  await restore.press('Enter');
  const dialog = restoreDialog(page);
  await expect(
    dialog.getByRole('heading', { name: 'Restore backup' }),
  ).toBeFocused();
  await page.keyboard.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab');
  await expect(
    dialog.getByRole('button', { name: 'Choose backup file' }),
  ).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(restore).toBeFocused();
  await restore.press('Enter');
  await expect(previous).toBeEnabled();
  const busy = await previous.evaluate(async (trigger) => {
    const controls = trigger.closest('dialog')!;
    (trigger as HTMLButtonElement).focus();
    (trigger as HTMLButtonElement).click();
    await Promise.resolve();
    return Array.from(controls.querySelectorAll('button'))
      .filter((button) =>
        /Choose backup file|Close|Prepare previous notes/.test(
          button.innerText,
        ),
      )
      .map((button) => button.disabled || button.ariaDisabled === 'true');
  });
  expect(busy).toEqual([true, true, true]);
  await expect(
    page.getByRole('link', { name: 'Download previous notes' }),
  ).toBeFocused();
  expect(await download(page, 'Download previous notes')).toEqual(prior);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  expect(await backup(page)).toEqual(first);
  await save(page, 'Three 🍃');
  await page.reload();
  await expect(cards(page)).toContainText('Three 🍃');
});
test('a second profile imports the exact download and refuses truncation', async ({
  page,
  browser,
  baseURL,
}) => {
  await page.goto('/');
  await save(page, 'One 雪');
  await editor(page).fill('Retain my draft');
  const original = await backup(page);
  const other = await browser.newPage({ baseURL });
  try {
    await other.goto('/');
    await load(other, original);
    await button(other, 'Replace library').click();
    await expect(cards(other)).toContainText('One 雪');
    await expect(editor(other)).toHaveText('Retain my draft');
    expect(await backup(other)).toEqual(original);
    await load(other, original.subarray(0, -15));
    await expect(other.getByRole('alert').first()).toBeVisible();
    await expect(button(other, 'Replace library')).toHaveCount(0);
    await other.reload();
    expect(await backup(other)).toEqual(original);
  } finally {
    await other.close();
  }
});

test('a failed first read after publication retires the old editor and offers safe reopening', async ({
  page,
}) => {
  await page.goto('/');
  await save(page, 'Restored source');
  const original = await backup(page);
  await save(page, 'Prior source');
  const prior = await backup(page);
  await load(page, original);
  await expect(button(page, 'Replace library')).toBeVisible();
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, ...args) {
      if (this.name === 'manifest' && value.key === 'active') {
        this.transaction.addEventListener('complete', () => {
          const get = IDBObjectStore.prototype.get;
          IDBObjectStore.prototype.get = function (key) {
            if (this.name === 'manifest' && key === 'active') {
              IDBObjectStore.prototype.get = get;
              throw Error('Injected first read failure');
            }
            return get.call(this, key);
          };
        });
      }
      return put.call(this, value, ...args);
    };
  });
  await button(page, 'Replace library').click();
  await expect(
    page.getByRole('heading', { name: /restored.*reopen/i }),
  ).toBeVisible();
  await expect(editor(page)).toHaveCount(0);
  await button(page, 'Try again').click();
  await expect(cards(page)).toContainText('Restored source');
  await expect(cards(page)).not.toContainText('Prior source');
  await expect(button(page, 'Restore backup')).toHaveAttribute(
    'aria-haspopup',
    'dialog',
  );
  await button(page, 'Restore backup').click();
  await button(page, 'Prepare previous notes').click();
  expect(await download(page, 'Download previous notes')).toEqual(prior);
  await restoreDialog(page)
    .getByRole('button', { name: 'Close', exact: true })
    .click();
  expect(await backup(page)).toEqual(original);
});

test('missing activation does not hide existing notes with a fresh empty catalog', async ({
  page,
}) => {
  await page.goto('/');
  await save(page, 'Surviving source');
  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.open('scratchtree-synthetic-catalog-editor');
        request.onsuccess = () => {
          const db = request.result;
          const tx = db.transaction('manifest', 'readwrite');
          tx.objectStore('manifest').delete('active');
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onabort = () => reject(tx.error);
        };
        request.onerror = () => reject(request.error);
      }),
  );
  await page.reload();
  await expect(
    page.getByRole('heading', { name: /Unbound catalog (data|work)/ }),
  ).toBeVisible();
  await expect(editor(page)).toHaveCount(0);
});

test('file-only V8 import preserves device drafts, explicit Trash, groups, purge IDs, and recovery', async ({
  page,
}) => {
  await page.goto('/');
  await save(page, 'Destination');
  const prior = await backup(page);
  const id = (i: number) =>
    'aabb0000-0000-4000-8000-' + String(i).padStart(12, '0');
  const item = (i: number) => ({
    id: id(i),
    kind: 'note',
    parentId: null,
    position: i - 1,
    markdown: 'Original ' + i + ' 雪',
    done: false,
    color: null,
    createdAt: 1,
    updatedAt: 2,
    deletedAt: null,
    restoreIndex: null,
    restoreParentId: null,
  });
  const backupV8 = {
    format: 'scratchtree',
    version: 8,
    exportedAt: new Date().toISOString(),
    library: {
      items: [
        item(1),
        { ...item(2), deletedAt: 3, restoreIndex: 1, position: 0 },
      ],
      purgedIds: [id(3)],
      groups: [{ id: 'favorites', name: 'Favorites', itemIds: [id(1)] }],
    },
    device: {
      drafts: [
        { key: 'compose', revision: 2, updatedAt: 5, markdown: 'Draft 🪴' },
      ],
      undoDeleteIds: [id(2)],
      recovery: [
        {
          id: id(4),
          originEpoch: id(5),
          kind: 'source',
          itemId: id(1),
          markdown: 'Lost input',
          reason: 'unknown',
          recordedAt: 4,
        },
      ],
    },
  };
  const importFile = async (value: unknown) => {
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      button(page, 'Restore backup').click(),
    ]);
    await chooser.setFiles({
      name: 'test.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(value)),
    });
  };
  await importFile({ ...backupV8, version: 7 });
  await expect(page.getByRole('alert').first()).toBeVisible();
  await expect(button(page, 'Replace library')).toHaveCount(0);
  expect(await backup(page)).toEqual(prior);
  await load(page, Buffer.from(JSON.stringify(backupV8)), 'renamed-v8.jsonl');
  await expect(page.getByText(/Imported Trash older/)).toBeVisible();
  await button(page, 'Replace library').click();
  await expect(cards(page)).toContainText('Original 1 雪');
  await expect(editor(page)).toHaveText('Draft 🪴');
  const rows = (await backup(page))
    .toString()
    .trim()
    .split('\n')
    .map((s) => JSON.parse(s));
  expect(rows[0][2]).toEqual({
    groups: backupV8.library.groups,
    undoDeleteIds: backupV8.device.undoDeleteIds,
  });
  for (const x of backupV8.library.items)
    expect(rows).toContainEqual(['item', x]);
  expect(rows).toContainEqual(['purge', id(3), 0]);
  expect(rows).toContainEqual(['draft', backupV8.device.drafts[0]]);
  expect(rows).toContainEqual(['recovery', backupV8.device.recovery[0]]);
  await expect(button(page, 'Restore backup')).toHaveAttribute(
    'aria-haspopup',
    'dialog',
  );
  await button(page, 'Restore backup').click();
  await button(page, 'Prepare previous notes').click();
  expect(await download(page, 'Download previous notes')).toEqual(prior);
});

test('the catalog build refuses a shared origin before creating a database or installing its worker', async ({
  page,
  request,
}) => {
  const release = await (await request.get('/app-release.json')).json();
  expect(release.storage).toBe('synthetic-catalog-v1');
  await page.route('**/__setup', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!DOCTYPE html>' }),
  );
  await page.goto('/__setup');
  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const db = indexedDB.open('scratchtree-local-v8');
        db.onerror = () => reject(db.error);
        db.onsuccess = () => {
          db.result.close();
          resolve();
        };
      }),
  );
  await page.goto('/');
  await expect(
    page.getByRole('heading', { name: /separate browser origin/ }),
  ).toBeVisible();
  expect(
    await page.evaluate(async () =>
      (await indexedDB.databases()).map((d) => d.name),
    ),
  ).toEqual(['scratchtree-local-v8']);
  expect(
    await page.evaluate(
      async () => !!(await navigator.serviceWorker?.getRegistration()),
    ),
  ).toBe(false);
});

test('the catalog cannot replace the ordinary offline worker', async ({
  request,
  page,
}) => {
  expect(
    (await request.get('/offline-worker.js?first=ordinary')).status(),
  ).toBe(404);
  await page.goto('/');
  await expect(
    page.getByText('Ready to reopen offline', { exact: true }),
  ).toBeVisible();
  const worker = await page.evaluate(
    async () => (await navigator.serviceWorker.ready).active?.scriptURL,
  );
  expect(new URL(worker!).pathname).toBe('/catalog-worker.js');
  await page.context().setOffline(true);
  await page.reload();
  await expect(editor(page)).toBeVisible();
});

test('only the independently saved oldest copy can be removed, with the latest rollback preserved', async ({
  page,
}) => {
  await page.goto('/');
  await save(page, 'First');
  const first = await backup(page);
  await save(page, 'Oldest copy');
  const old = await backup(page);
  await load(page, first);
  await button(page, 'Replace library').click();
  const restore = button(page, 'Restore backup');
  const dialog = restoreDialog(page);
  await expect(restore).toHaveAttribute('aria-haspopup', 'dialog');
  await restore.click();
  await expect(button(page, 'Prepare previous notes')).toBeEnabled();
  await expect(button(page, 'Prepare oldest copy')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await save(page, 'Newest copy');
  const latest = await backup(page);
  await load(page, first);
  await button(page, 'Replace library').click();
  const prepare = button(page, 'Prepare oldest copy');
  await expect(cards(page)).not.toContainText('Newest copy');
  await page.reload();
  await expect(restore).toHaveAttribute('aria-haspopup', 'dialog');
  await restore.click();
  await prepare.click();
  const retrieved = await download(page, 'Download oldest copy');
  expect(retrieved).toEqual(old);
  const pick = button(page, 'Choose saved copy');
  async function select(buffer: Buffer) {
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      pick.click(),
    ]);
    await chooser.setFiles({
      name: 'saved.jsonl',
      mimeType: 'application/x-ndjson',
      buffer,
    });
  }
  await select(latest);
  const remove = button(page, 'Verify and remove oldest copy');
  await remove.click();
  await expect(dialog.getByRole('alert')).toHaveText(
    'The saved backup does not match the oldest copy.',
  );
  await select(retrieved);
  await button(page, 'Keep oldest copy').click();
  await expect(remove).toHaveCount(0);
  await select(retrieved);
  await remove.focus();
  await page.keyboard.press('Enter');
  await expect(pick).toHaveCount(0);
  await expect(button(page, 'Prepare previous notes')).toBeFocused();
  await page.reload();
  await expect(restore).toHaveAttribute('aria-haspopup', 'dialog');
  await restore.click();
  await expect(button(page, 'Prepare previous notes')).toBeEnabled();
  await expect(prepare).toHaveCount(0);
  await button(page, 'Prepare previous notes').click();
  expect(await download(page, 'Download previous notes')).toEqual(latest);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  expect(await backup(page)).toEqual(first);
});
