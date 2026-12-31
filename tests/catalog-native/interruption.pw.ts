import { expect, test, type Page } from '@playwright/test';
import type {
  Manifest,
  Recovery,
  Reservation,
} from '../../src/lib/catalog/database';

type NativeFixture = {
  outcome: 'cancel' | 'fail' | 'save' | 'finish';
  rejectFinish?: () => void;
  chunks: number[];
  exported: string | null;
  claims: number;
};

declare global {
  interface Window {
    nativeRecoveryFixture: NativeFixture;
  }
}

async function mockNative(page: Page) {
  await page.addInitScript(() => {
    let temporary = '';
    const fixture: NativeFixture = {
      outcome: 'cancel',
      chunks: [],
      exported: null,
      claims: 0,
    };
    Object.assign(window, {
      isTauri: true,
      nativeRecoveryFixture: fixture,
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: 'main' } },
        transformCallback: () => 0,
        async invoke(
          command: string,
          args: { catalog?: boolean; chunk?: string },
        ) {
          switch (command) {
            case 'claim_profile':
              if (!args.catalog) throw Error('Expected the Catalog lock.');
              fixture.claims++;
              return true;
            case 'plugin:app|identifier':
              return 'tech.barbajoe.scratchtree.scale' + '0'.repeat(32);
            case 'recovery_begin':
              fixture.chunks = [];
              temporary = '';
              return fixture.outcome === 'cancel' ? null : 'synthetic';
            case 'recovery_append':
              fixture.chunks.push(new TextEncoder().encode(args.chunk).length);
              temporary += args.chunk;
              if (fixture.outcome === 'fail')
                throw Error('Synthetic write failure.');
              break;
            case 'recovery_finish':
              if (fixture.outcome === 'finish')
                return new Promise((_, reject) => {
                  fixture.rejectFinish = () =>
                    reject(Error('Synthetic publish failure.'));
                });

              fixture.exported = temporary;
              return 'scratchtree-recovery.json';
            case 'recovery_abort':
              temporary = '';
              break;
          }
        },
      },
    });
  });
}

async function recoveryRows(page: Page, source?: string) {
  return page.evaluate(async (source) => {
    function result<T>(request: IDBRequest<T>) {
      return new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    }
    const db = await result(
      indexedDB.open('scratchtree-synthetic-catalog-editor'),
    );
    try {
      const tx = db.transaction(
        ['manifest', 'holds', 'recovery'],
        source === undefined ? 'readonly' : 'readwrite',
      );
      const done = new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
      const manifest: Manifest = await result(
        tx.objectStore('manifest').get('active'),
      );
      const { profile, epoch, revision, sequence } = manifest;
      const bound = { epoch, profile, revision, sequence };
      const holds = tx.objectStore('holds');
      if (source !== undefined) {
        const id = crypto.randomUUID();
        const hold: Reservation = {
          id,
          epoch,
          command: {
            id,
            at: Date.now(),
            bound,
            change: {
              kind: 'capture',
              request: {
                id: crypto.randomUUID(),
                location: { scope: 'live', itemId: null },
                markdown: source,
                draft: { key: 'compose', revision: 1 },
              },
            },
          },
        };
        await result(holds.add(hold));
      }
      const rows: {
        bound: typeof bound;
        holds: Reservation[];
        recovery: Recovery[];
        conflicts: [];
      } = {
        bound,
        holds: await result(holds.getAll()),
        recovery: await result(tx.objectStore('recovery').getAll()),
        conflicts: [],
      };
      await done;
      return rows;
    } finally {
      db.close();
    }
  }, source);
}

test('native startup archives only the saved, checked, current interruption export', async ({
  page,
}) => {
  await mockNative(page);
  await page.goto('/');
  const composer = page.getByRole('textbox', { name: 'New note Markdown' });
  await expect(composer).toBeEditable();
  const saved = 'A previously saved note';
  await composer.fill(saved);
  await page.getByRole('button', { name: 'Save note', exact: true }).click();
  const cards = page.locator('article[data-entry-id]');
  await expect(cards).toHaveCount(1);
  await expect(cards.first()).toContainText(saved);
  // The serialized prefix varies with the profile and command. Keep
  // multibyte text on both sides of the recovery writer's split.
  const source = '雪'.repeat(90_000) + '🐦`雪`  \r\n';
  const original = await recoveryRows(page, source);
  await page.reload();
  await expect(
    page.getByRole('heading', { name: /interrupted work/i }),
  ).toBeVisible();
  await expect(composer).toHaveCount(0);
  // The failed opener must release its Web Lock while native process ownership stays held.
  await expect
    .poll(() =>
      page.evaluate(async () =>
        (await navigator.locks.query()).held?.some(
          (lock) => lock.name === 'scratchtree-local-editor',
        ),
      ),
    )
    .toBe(false);
  expect(await page.evaluate(() => window.nativeRecoveryFixture.claims)).toBe(
    1,
  );

  const save = page.getByRole('button', { name: 'Save recovery file…' });
  const checked = page.getByRole('checkbox', { name: /saved and checked/ });
  const archive = page.getByRole('button', { name: 'Archive and open notes' });
  await expect(checked).toBeDisabled();
  await expect(archive).toBeDisabled();

  await save.click(); // Cancel the native dialog.
  await expect(save).toBeEnabled();
  await expect(save).toBeFocused();
  await expect(checked).toBeDisabled();
  expect(await recoveryRows(page)).toEqual(original);

  await page.evaluate(() => (window.nativeRecoveryFixture.outcome = 'fail'));
  await save.click();
  await expect(
    page.getByRole('alert').filter({ hasText: 'Could not save' }),
  ).toBeVisible();
  await expect(archive).toBeDisabled();
  expect(await recoveryRows(page)).toEqual(original);

  await page.evaluate(() => (window.nativeRecoveryFixture.outcome = 'finish'));
  await save.click();
  await page.waitForFunction(() => !!window.nativeRecoveryFixture.rejectFinish);
  await expect(checked).toBeDisabled();
  await expect(archive).toBeDisabled();
  await expect(save).toBeDisabled();
  await page.evaluate(() => window.nativeRecoveryFixture.rejectFinish!());
  await expect(
    page.getByRole('alert').filter({ hasText: 'quit Scratchtree' }),
  ).toBeVisible();
  await expect(save).toBeEnabled();
  await expect(checked).toBeDisabled();
  await expect(archive).toBeDisabled();
  expect(await recoveryRows(page)).toEqual(original);
  await page.evaluate(() => (window.nativeRecoveryFixture.outcome = 'save'));
  await save.press('Enter');
  await expect(checked).toBeFocused();
  const copy = await page.evaluate(() => window.nativeRecoveryFixture.exported);
  expect(copy).toBe(JSON.stringify(original));
  const chunks = await page.evaluate(() => window.nativeRecoveryFixture.chunks);
  expect(chunks).toHaveLength(2);
  expect(chunks[0]).toBeLessThanOrEqual(256 * 1024);
  expect(chunks[0]).toBeGreaterThanOrEqual(256 * 1024 - 2);
  expect(chunks[0] + chunks[1]).toBe(Buffer.byteLength(copy!));
  await expect(archive).toBeDisabled();

  const current = await recoveryRows(page, 'A newer held note 雪');
  await checked.check();
  await archive.click();
  await expect(
    page.getByRole('alert').filter({ hasText: 'fresh copy' }),
  ).toBeVisible();
  await expect(save).toBeFocused();
  await expect(checked).toBeDisabled();
  expect(await recoveryRows(page)).toEqual(current);

  await save.click();
  await expect(checked).toBeEnabled();
  const fresh = await page.evaluate(
    () => window.nativeRecoveryFixture.exported,
  );
  expect(fresh).toBe(JSON.stringify(current));
  await checked.check();
  await archive.click();
  await expect(composer).toBeEditable();
  const archived = await recoveryRows(page);
  expect(archived.holds).toHaveLength(0);
  expect(
    archived.recovery
      .map(({ record }) => record.kind === 'source' && record.markdown)
      .sort(),
  ).toEqual([source, 'A newer held note 雪'].sort());
  await expect(cards).toHaveCount(1);
  await expect(cards.first()).toContainText(saved);
  expect(await page.evaluate(() => window.nativeRecoveryFixture.claims)).toBe(
    2,
  );
  await expect
    .poll(() =>
      page.evaluate(async () =>
        (await navigator.locks.query()).held?.some(
          (lock) => lock.name === 'scratchtree-local-editor',
        ),
      ),
    )
    .toBe(true);
});
