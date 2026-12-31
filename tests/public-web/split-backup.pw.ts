import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { MAX_ENVELOPE, MAX_SOURCE } from '../../src/lib/domain/notes';
import {
  validateCloudBackup,
  type RecoveryRecord,
} from '../../src/lib/sync/backup';
import type { SharedItem } from '../../src/lib/sync/types';
import type { LocalInput } from '../../src/lib/sync/local-capture';

async function download(page: Page, kind: 'backup' | 'recovery') {
  const pending = page.waitForEvent('download');
  await page
    .getByRole('link', { name: 'Download ' + kind, exact: true })
    .click();
  const file = await pending;
  expect(file.suggestedFilename()).toBe('scratchtree-' + kind + '.json');
  expect(await file.failure()).toBeNull();
  return new TextDecoder('utf-8', { fatal: true }).decode(
    await readFile(await file.path()),
  );
}

function checkedBackup(text: string) {
  const backup = validateCloudBackup(text);
  if ('code' in backup) throw Error(backup.message);
  return backup;
}

test('only overflowing unfinished input needs a second download, and both files retain the exact text', async ({
  page,
}) => {
  test.setTimeout(60000);
  await page.goto('/');
  await expect(
    page.getByText('Ready to reopen offline', { exact: true }),
  ).toBeVisible({ timeout: 15000 });
  const ownerText = 'Synthetic parent';
  await page
    .getByRole('textbox', { name: 'New note Markdown' })
    .fill(ownerText);
  await page.getByRole('button', { name: 'Save note' }).click();
  await expect(
    page
      .getByRole('region', { name: 'Note stream' })
      .getByRole('article', { name: 'Saved note', exact: true })
      .getByText(ownerText, { exact: true }),
  ).toBeVisible();

  await expect(
    page.getByRole('region', { name: 'Editor status' }).getByRole('status'),
  ).toHaveText('Saved');

  // Populate only this disposable browser's database. Keep these large notes
  // off the page so the test measures backup behavior independently of rendering.
  const { epoch, owner, ids } = await page.evaluate(async (limit) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('scratchtree-local-v8');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      return await new Promise<{ epoch: string; owner: string; ids: string[] }>(
        (resolve, reject) => {
          const tx = db.transaction('notes', 'readwrite');
          const table = tx.objectStore('notes');
          const request = table.getAll();
          request.onsuccess = () => {
            const first = request.result[0] as SharedItem;
            if (!first) {
              reject(Error('Missing saved parent.'));
              return;
            }
            const ids = Array.from({ length: 9 }, () => crypto.randomUUID());
            for (const id of ids)
              table.add({ ...first, id, markdown: 'a'.repeat(limit) });
            tx.oncomplete = () =>
              resolve({ epoch: first.epoch, owner: first.id, ids });
          };
          tx.onabort = () => reject(tx.error);
        },
      );
    } finally {
      db.close();
    }
  }, MAX_SOURCE);

  const backupLink = page.getByRole('link', {
    name: 'Download backup',
    exact: true,
  });
  const recoveryLink = page.getByRole('link', {
    name: 'Download recovery',
    exact: true,
  });
  const notice = page.getByRole('status').filter({
    hasText:
      'Unfinished submissions are in a separate recovery file. Download both files.',
  });
  const prepare = async () => {
    const previous = (await backupLink.count())
      ? await backupLink.getAttribute('href')
      : null;
    await page.getByRole('button', { name: 'Export backup' }).click();
    await expect(backupLink).toBeVisible();
    if (previous)
      await expect(backupLink).not.toHaveAttribute('href', previous);
  };
  await prepare();
  const saved = checkedBackup(await download(page, 'backup'));
  expect(saved.library.items).toHaveLength(10);
  expect(saved.device.recovery).toEqual([]);
  await expect(recoveryLink).toHaveCount(0);

  // Reproduce an interrupted submission. Compute the exact compact envelope
  // boundary from the saved backup, including escaping and non-ASCII bytes.
  const captureId = 'aa000000-0000-4000-8000-000000000001';
  const recordedAt = Date.now();
  const prefix = 'Unfinished 🌲\r\n**雪** "\\';
  const record: RecoveryRecord = {
    id: captureId,
    kind: 'source',
    itemId: captureId,
    originEpoch: epoch,
    reason: 'unknown',
    recordedAt,
    markdown: prefix,
  };
  const partial = JSON.stringify({
    ...saved,
    device: { ...saved.device, recovery: [record] },
  });
  const fits = prefix + 'x'.repeat(MAX_ENVELOPE - Buffer.byteLength(partial));
  const over = fits + '!';
  expect(Buffer.byteLength(over)).toBeLessThanOrEqual(MAX_SOURCE);
  const reserve = async (markdown: string) => {
    const value: LocalInput = {
      epoch,
      recordedAt,
      request: {
        id: captureId,
        markdown,
        location: { scope: 'live', itemId: owner },
        draft: { key: 'compose:' + owner, revision: 7 },
      },
    };
    await page.evaluate(async (input) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open('scratchtree-local-v8');
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction('deviceState', 'readwrite');
          tx.objectStore('deviceState').put({
            key:
              'local-capture:' +
              JSON.stringify([input.epoch, input.request.id]),
            value: input,
          });
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error);
        });
      } finally {
        db.close();
      }
    }, value);
  };
  await reserve(over);
  await prepare();
  await expect(notice).toBeVisible();
  await expect(recoveryLink).toBeVisible();
  const backup = checkedBackup(await download(page, 'backup'));
  expect(backup.library.items).toHaveLength(10);
  expect(backup.library.items.find((x) => x.id === owner)?.markdown).toBe(
    ownerText,
  );
  for (const id of ids)
    expect(
      backup.library.items.find((x) => x.id === id)?.markdown ===
        'a'.repeat(MAX_SOURCE),
    ).toBe(true);
  expect(backup.device.recovery).toEqual([]);
  const recoveryText = await download(page, 'recovery');
  expect(validateCloudBackup(recoveryText)).toHaveProperty(
    'code',
    'invalid_backup',
  );
  expect(JSON.parse(recoveryText)).toEqual({
    format: 'scratchtree-recovery',
    version: 1,
    exportedAt: expect.any(String),
    recovery: [],
    archived: [],
    buffers: [
      {
        epoch,
        captureId,
        key: 'compose:' + owner,
        revision: 7,
        recordedAt,
        markdown: over,
      },
    ],
  });

  await reserve(fits);
  await prepare();
  await expect(recoveryLink).toHaveCount(0);
  await expect(notice).toHaveCount(0);
  const exact = await download(page, 'backup');
  expect(Buffer.byteLength(exact)).toBe(MAX_ENVELOPE);
  expect(checkedBackup(exact).device.recovery).toEqual([
    { ...record, markdown: fits },
  ]);

  // A broken checkpoint also exceeds the combined limit, but cannot be
  // represented safely as a separate recovered submission.
  await reserve('x'.repeat(MAX_SOURCE + 1));
  await page.getByRole('button', { name: 'Export backup' }).click();
  await expect(
    page.getByRole('alert').filter({ hasText: 'Invalid local submission.' }),
  ).toBeVisible();
  await expect(recoveryLink).toHaveCount(0);
  await expect(notice).toHaveCount(0);
});
