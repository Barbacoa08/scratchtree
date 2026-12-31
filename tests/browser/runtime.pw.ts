import { test, expect } from '@playwright/test';
const composer = (page: import('@playwright/test').Page) =>
  page.getByRole('textbox', { name: 'New note Markdown' });

test('default entry opens a persistent local library with configured sign-in and no cloud request', async ({
  page,
}) => {
  const cloud: string[] = [];
  page.on('request', (request) => {
    if (/dexie\.cloud|scratchtree\.netlify\.app/.test(request.url()))
      cloud.push(request.url());
  });
  await page.goto('/');
  await expect(
    page.getByRole('button', { name: 'Sign in / sign up' }),
  ).toBeEnabled();
  await composer(page).fill('Synthetic local runtime **Markdown**');
  await composer(page).press('Enter');
  await expect(page.getByRole('article', { name: 'Saved note' })).toContainText(
    'Synthetic local runtime',
  );
  await page.reload();
  await expect(page.getByRole('article', { name: 'Saved note' })).toContainText(
    'Synthetic local runtime',
  );
  expect(cloud).toEqual([]);
});

for (const newerFocus of [false, true])
  test(`failed local opening announces pending retry, retains notes, and respects newer focus=${newerFocus}`, async ({
    page,
  }) => {
    await page.goto('/');
    await expect(
      page.getByRole('button', { name: 'Sign in / sign up' }),
    ).toBeEnabled();
    await composer(page).fill('Retained before synthetic open failure');
    await composer(page).press('Enter');
    await expect(
      page.getByRole('article', { name: 'Saved note' }),
    ).toBeVisible();
    await page.addInitScript(() => {
      const open = IDBFactory.prototype.open;
      (window as any).__runtimeOpenMode = 'fail';
      // Intercept the factory so every database opened by the runtime is covered.
      IDBFactory.prototype.open = function (
        ...args: Parameters<IDBFactory['open']>
      ) {
        if ((window as any).__runtimeOpenMode === 'allow')
          return open.apply(this, args);
        const error = new DOMException(
          'Synthetic open failure',
          'NotReadableError',
        );
        if ((window as any).__runtimeOpenMode === 'fail') throw error;
        const request = {
          error,
          onerror: null as ((event: unknown) => void) | null,
        };
        (window as any).__rejectRuntimeOpen = () =>
          request.onerror?.({
            target: request,
            preventDefault() {},
            stopPropagation() {},
          });
        return request as unknown as IDBOpenDBRequest;
      };
    });
    await page.reload();
    await expect(
      page.getByRole('heading', { name: 'Couldn’t open your notes' }),
    ).toBeVisible();
    const retry = page.getByRole('button', { name: 'Try again' });
    await page.evaluate(() => {
      (window as any).__runtimeOpenMode = 'pending';
    });
    await retry.focus();
    await retry.press('Enter');
    const pending = page.getByRole('status');
    await expect(pending).toHaveText('Opening your notes…');
    await expect(retry).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: 'Use separate local notes' }),
    ).toHaveCount(0);
    if (newerFocus) {
      await page.evaluate(() => {
        const button = document.createElement('button');
        button.textContent = 'Newer interaction';
        document.body.append(button);
        button.focus();
      });
    }
    await expect
      .poll(() =>
        page.evaluate(() => typeof (window as any).__rejectRuntimeOpen),
      )
      .toBe('function');
    await page.evaluate(() => (window as any).__rejectRuntimeOpen());
    await expect(retry).toBeEnabled();
    if (newerFocus)
      await expect(
        page.getByRole('button', { name: 'Newer interaction' }),
      ).toBeFocused();
    else await expect(retry).toBeFocused();
    await page.evaluate(() => {
      (window as any).__runtimeOpenMode = 'allow';
    });
    await retry.click();
    await expect(
      page.getByRole('article', { name: 'Saved note' }),
    ).toContainText('Retained before synthetic open failure');
  });

for (const malformed of [false, true])
  test(
    malformed
      ? 'cold malformed shared row stays exportable without deletion'
      : 'cold overflow exports all raw notes, removes the selected note, and reopens',
    async ({ page }) => {
      // Use the production route, Session, repository, and UI, with only the
      // authenticated transport and native file destination replaced on loopback.
      await page.route('**/src/lib/sync/session.ts*', async (route) => {
        const response = await route.fetch();
        const body = await response.text();
        await route.fulfill({
          response,
          body:
            body +
            `
      const originalOpen=PersistentSession.open.bind(PersistentSession);
      PersistentSession.open=opts=>originalOpen({...opts,
        fetch: async input => {
          if (window.__overflowStatus) return new Response('', {status:window.__overflowStatus});
          const [, , table, key] = new URL(String(input)).pathname.split('/');
          const db = new ScratchtreeDatabase({name:'scratchtree-cloud-v8'});
          try {
            if (!key) return new Response(JSON.stringify(await db.table(table).toArray()));
            const id = decodeURIComponent(key);
            const row = await db.table(table).get(id.startsWith('[') ? JSON.parse(id) : id);
            return row ? new Response(JSON.stringify(row)) : new Response('', {status:404});
          } finally { db.close(); }
        },
        createDatabase: ({name,databaseUrl})=>{
          const db=new ScratchtreeDatabase({name});
          if(databaseUrl){
            const idle={subscribe:()=>({unsubscribe(){}})};
            Object.defineProperty(db,'cloudEnabled',{value:true});
            Object.defineProperty(db,'cloud',{value:{
              currentUser:{getValue:()=>({isLoggedIn:true,userId:'synthetic-cold',
                accessToken:'synthetic',accessTokenExpiration:new Date(Date.now()+60000)})},
              events:{syncComplete:idle},syncState:idle,webSocketStatus:idle,
              sync:async()=>{},
            }});
          }
          return db;
        }
      });`,
        });
      });
      await page.goto('/');
      await expect(composer(page)).toBeVisible();
      await page.evaluate(async (invalid) => {
        const dbPath = '/src/lib/sync/database.ts',
          digestPath = '/src/lib/sync/intents.ts';
        const { ScratchtreeDatabase } = await import(/* @vite-ignore */ dbPath);
        const { digest } = await import(/* @vite-ignore */ digestPath);
        const account = await digest(['scratchtree-library', 'synthetic-cold']);
        const plain = new ScratchtreeDatabase({ name: 'scratchtree-local-v8' });
        const cloud = new ScratchtreeDatabase({ name: 'scratchtree-cloud-v8' });
        const epoch = crypto.randomUUID();
        const row = {
          epoch,
          kind: 'note',
          done: false,
          color: null,
          createdAt: 1,
          updatedAt: 1,
          placement: {
            parentId: null,
            deletedAt: null,
            restoreParentId: null,
            restoreIndex: null,
          },
        };
        await cloud.libraries.put({ id: account, epoch });
        await cloud.notes.bulkAdd([
          { ...row, id: crypto.randomUUID(), markdown: 'keep this note' },
          {
            ...row,
            id: crypto.randomUUID(),
            markdown: invalid
              ? 'malformed row exact source'
              : 'remove this row'.padEnd(1024 * 1024 + 1, 'x'),
            color: invalid ? 'invalid-color' : null,
          },
        ]);
        await plain.device.put({
          key: 'session-activation',
          value: {
            version: 1,
            mode: 'attached',
            account,
            baseline: null,
            cleanupNeeded: false,
          },
        });
        cloud.close();
        plain.close();
      }, malformed);
      await page.reload();
      const loading = page.getByRole('region', { name: 'Library loading' });
      await expect(
        loading.getByText('Sync needs attention', { exact: true }),
      ).toBeVisible();
      await page.evaluate(() => {
        let content = '';
        (window as any).__TAURI_INTERNALS__ = {
          invoke: async (cmd: string, args: { chunk: string }) => {
            if (cmd === 'recovery_begin') return 'synthetic';
            if (cmd === 'recovery_append') content += args.chunk;
            if (cmd === 'recovery_finish')
              (window as any).__rawRows = JSON.parse(content).notes;
          },
        };
      });
      await loading
        .getByRole('button', { name: 'Export full raw library' })
        .click();
      await expect
        .poll(() => page.evaluate(() => (window as any).__rawRows?.length))
        .toBe(2);
      if (malformed) {
        await expect(
          loading.getByRole('button', { name: 'Review raw notes' }),
        ).toHaveCount(0);
        const preserved = await page.evaluate(async () => {
          const path = '/src/lib/sync/database.ts',
            repoPath = '/src/lib/sync/repository.ts',
            enginePath = '/src/lib/sync/engine.ts';
          const { ScratchtreeDatabase } = await import(/* @vite-ignore */ path);
          const { DexieRepository } = await import(/* @vite-ignore */ repoPath);
          const { SyncEngine } = await import(/* @vite-ignore */ enginePath);
          const db = new ScratchtreeDatabase({ name: 'scratchtree-cloud-v8' });
          const pointer = (await db.libraries.toArray())[0];
          const repo = new DexieRepository(db, {}, pointer.id);
          const engine = new SyncEngine({
            db,
            repository: repo,
            serialize: (work: () => Promise<unknown>) => work(),
          });
          try {
            const raw = (window as any).__rawRows.find(
              (row: { color: string }) => row.color === 'invalid-color',
            );
            let rejected = false;
            try {
              await engine.purgeOverflow({
                libraryId: pointer.id,
                epoch: pointer.epoch,
                rows: [raw],
              });
            } catch {
              rejected = true;
            }
            const stored = await db.notes.get([pointer.epoch, raw.id]);
            return (
              rejected &&
              raw.markdown === 'malformed row exact source' &&
              stored?.markdown === raw.markdown &&
              stored.color === raw.color &&
              (await db.purges.count()) === 0 &&
              (await db.pending.count()) === 0
            );
          } finally {
            engine.close();
            repo.close();
          }
        });
        expect(preserved).toBe(true);
        return;
      }
      await loading.getByRole('button', { name: 'Review raw notes' }).click();
      const dialog = page.getByRole('dialog', { name: 'Recover merged notes' });
      const target = dialog.getByRole('checkbox', { name: /^remove this row/ });
      const remove = dialog.getByRole('button', {
        name: 'Permanently remove selected',
      });
      await target.check();
      await page.evaluate(async () => {
        const dbPath = '/src/lib/sync/database.ts';
        const { ScratchtreeDatabase } = await import(/* @vite-ignore */ dbPath);
        const db = new ScratchtreeDatabase({ name: 'scratchtree-cloud-v8' });
        try {
          const row = (window as any).__rawRows.find(
            (row: { markdown: string }) =>
              row.markdown.startsWith('remove this row'),
          );
          await db.notes.update([row.epoch, row.id], {
            markdown: row.markdown + ' peer edit',
          });
        } finally {
          db.close();
        }
      });
      const close = dialog.getByRole('button', { name: 'Close' });
      const review = loading.getByRole('button', { name: 'Review raw notes' });
      const alert = dialog.getByRole('alert');
      await remove.press('Enter');
      await expect(alert).toContainText(
        'Close this dialog, then choose Review raw notes',
      );
      await expect(target).toBeChecked();
      await expect(target).toBeDisabled();
      await expect(remove).toBeDisabled();
      await expect(close).toBeFocused();
      await close.press('Escape');
      await review.click();
      await expect(target).not.toBeChecked();
      await target.check();
      await page.evaluate(() => ((window as any).__overflowStatus = 503));
      await remove.click();
      await expect(alert).toContainText('Check your connection');
      await expect(remove).toBeEnabled();
      await expect(target).toBeChecked();
      await page.evaluate(() => ((window as any).__overflowStatus = 401));
      await remove.click();
      await expect(alert).toContainText('check your sign-in');
      await expect(remove).toBeDisabled();
      await expect(close).toBeFocused();
      await close.press('Enter');
      await page.evaluate(() => ((window as any).__overflowStatus = 0));
      await review.click();
      await expect(target).not.toBeChecked();
      await target.check();
      await remove.click();
      await expect(dialog.getByText(/within its limits/)).toHaveText(
        'The shared library is within its limits. Close this dialog. If your notes are still loading, choose Retry loading library. Your drafts and recovery may still exceed this Mac’s capacity.',
      );
      await dialog.getByRole('button', { name: 'Close' }).click();
      const retryLoad = loading.getByRole('button', {
        name: 'Retry loading library',
      });
      await expect(retryLoad).toBeFocused();
      await retryLoad.click();
      await expect(composer(page)).toBeVisible();
      await page.reload();
      await expect(
        page.getByRole('article', { name: 'Saved note' }),
      ).toHaveCount(1);
      await expect(
        page.getByText('keep this note', { exact: true }).first(),
      ).toBeVisible();
    },
  );

test('slow native startup names the Keychain item before opening and continues without taking newer focus', async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { value: 'MacIntel' });
    (window as any).isTauri = true;
    (window as any).__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: 'main' } },
      invoke: async (command: string) => {
        if (command === 'claim_profile') return true;
        if (command === 'startup_show') {
          (window as any).__releaseReveal = await new Promise((resolve) => {
            (window as any).__ackReveal = () => resolve(true);
          });
        }
      },
      transformCallback: () => 0,
    };
  });
  await page.route('**/src/lib/sync/session.ts*', async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      body:
        (await response.text()) +
        `
      const originalOpen = PersistentSession.open.bind(PersistentSession);
      PersistentSession.open = async options => {
        await options.beforeOpenCloudCache?.();
        window.__noticeBeforeOpen = window.__releaseReveal && Array.from(document.querySelectorAll('p')).some(node => node.textContent.includes('Scratchtree WebCrypto Master Key'));
        await new Promise(resolve => { window.__releaseStartup = resolve; });
        return originalOpen(options);
      };
    `,
    });
  });
  await page.goto('/');
  const opening = page.getByRole('main', { name: 'Opening your notes…' });
  await expect(opening.getByRole('status')).toContainText(
    'Opening your notes…',
  );
  await expect(opening.getByText(/If macOS asks for access/)).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => typeof (window as any).__ackReveal))
    .toBe('function');
  expect(
    await page.evaluate(() => (window as any).__noticeBeforeOpen),
  ).toBeUndefined();
  await page.evaluate(() => (window as any).__ackReveal());
  await expect
    .poll(() => page.evaluate(() => (window as any).__noticeBeforeOpen))
    .toBe(true);
  await page.evaluate(() => {
    const button = document.createElement('button');
    button.textContent = 'Newer startup focus';
    document.body.append(button);
    button.focus();
    (window as any).__releaseStartup();
  });
  await expect(composer(page)).toBeVisible();
  await expect(opening).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Newer startup focus' }),
  ).toBeFocused();
});

for (const persistent of [false, true]) {
  test(`native profile contention blocks session opening and recovers, persistent=${persistent}`, async ({
    page,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', { value: 'MacIntel' });
      Object.assign(window, {
        isTauri: true,
        __claimAllowed: false,
        __claims: 0,
        __TAURI_INTERNALS__: {
          metadata: { currentWindow: { label: 'main' } },
          invoke: async (command: string) => {
            if (command === 'claim_profile') {
              (window as any).__claims++;
              return (window as any).__claimAllowed;
            }
          },
          transformCallback: () => 0,
        },
      });
    });
    await page.route('**/src/lib/sync/session.ts*', async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        body:
          (await response.text()) +
          `
          const originalOpen = PersistentSession.open.bind(PersistentSession);
          window.__profileSessionOpens = 0;
          PersistentSession.open = async options => {
            window.__profileSessionOpens++;
            return originalOpen(options);
          };
        `,
      });
    });
    await page.goto('/');
    await expect
      .poll(() => page.evaluate(() => (window as any).__claims))
      .toBeGreaterThan(0);
    expect(
      await page.evaluate(() => (window as any).__profileSessionOpens),
    ).toBe(0);
    await expect(composer(page)).toHaveCount(0);

    if (persistent) {
      const alert = page.getByRole('alert');
      await expect(
        alert.getByRole('heading', { name: 'Scratchtree is already open' }),
      ).toBeVisible();
      await expect(alert).toContainText(
        'Quit the other copy of Scratchtree, then try again.',
      );
      await expect(
        page.getByRole('main', { name: 'Scratchtree is already open' }),
      ).toBeVisible();
      await expect(
        page.getByRole('button', { name: 'Use separate local notes' }),
      ).toHaveCount(0);
      expect(
        await page.evaluate(() => (window as any).__profileSessionOpens),
      ).toBe(0);
      const retry = page.getByRole('button', { name: 'Try again' });
      await retry.focus();
      await expect(retry).toBeFocused();
      await page.evaluate(() => {
        (window as any).__claimAllowed = true;
      });
      await page.keyboard.press('Enter');
    } else {
      await page.evaluate(() => {
        (window as any).__claimAllowed = true;
      });
    }
    await expect(composer(page)).toBeVisible();
    expect(
      await page.evaluate(() => (window as any).__profileSessionOpens),
    ).toBe(1);
    expect(await page.evaluate(() => (window as any).__claims)).toBeGreaterThan(
      1,
    );
    await expect(page.getByRole('alert')).toHaveCount(0);
  });
}

test('a long pending startup stays in progress and opens notes automatically', async ({
  page,
}) => {
  await page.clock.install();
  await page.route('**/src/lib/sync/session.ts*', async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      body:
        (await response.text()) +
        `
      const originalOpen = PersistentSession.open.bind(PersistentSession);
      window.__startupAttempts = 0;
      PersistentSession.open = async options => {
        window.__startupAttempts++;
        await new Promise(resolve => { window.__releaseStartup = resolve; });
        return originalOpen(options);
      };
    `,
    });
  });
  await page.goto('/');
  await expect
    .poll(() => page.evaluate(() => typeof (window as any).__releaseStartup))
    .toBe('function');
  await page.clock.fastForward(22000);
  await expect(page.getByRole('button')).toHaveCount(0);
  await expect(
    page.getByRole('heading', { name: 'Opening your notes…' }),
  ).toBeVisible();
  await expect(page.getByText('Scratchtree WebCrypto Master Key')).toHaveCount(
    0,
  );
  const retry = page.getByRole('button', { name: 'Try again' });
  expect(await page.evaluate(() => (window as any).__startupAttempts)).toBe(1);
  await page.evaluate(() => (window as any).__releaseStartup());
  await expect(composer(page)).toBeVisible();
  expect(await page.evaluate(() => (window as any).__startupAttempts)).toBe(1);
  await expect(retry).toHaveCount(0);
});

test('failed window reveal stops protected cache access until startup retries', async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { value: 'MacIntel' });
    let revealAttempts = 0;
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: 'main' } },
        invoke: async (command: string) => {
          if (command === 'claim_profile') return true;
          if (command === 'startup_show' && ++revealAttempts === 1)
            throw new Error('Synthetic window reveal failure');
        },
        transformCallback: () => 0,
      },
    });
  });
  await page.route('**/src/lib/sync/session.ts*', async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      body:
        (await response.text()) +
        `
          const originalOpen = PersistentSession.open.bind(PersistentSession);
          window.__protectedOpens = 0;
          PersistentSession.open = async options => {
            await options.beforeOpenCloudCache();
            window.__protectedOpens++;
            return originalOpen(options);
          };
        `,
    });
  });
  await page.goto('/');
  const retry = page.getByRole('button', { name: 'Try again' });
  await expect(retry).toBeVisible();
  expect(await page.evaluate(() => (window as any).__protectedOpens)).toBe(0);
  await retry.click();
  await expect(composer(page)).toBeVisible();
  expect(await page.evaluate(() => (window as any).__protectedOpens)).toBe(1);
});

test('a startup failure offers separate persistent local notes as a secondary action', async ({
  browserName,
  page,
}) => {
  await page.clock.install();
  const requests: string[] = [];
  page.on('request', (request) => {
    if (/dexie\.cloud|scratchtree\.netlify\.app/.test(request.url()))
      requests.push(request.url());
  });
  await page.route('**/src/lib/sync/session.ts*', async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      body:
        (await response.text()) +
        `
      const originalOpen = PersistentSession.open.bind(PersistentSession);
      let firstRecoveryAttempt = true;
      PersistentSession.open = async options => {
        if (options.useLocalRecovery && firstRecoveryAttempt) {
          firstRecoveryAttempt = false;
          return new Promise((_, reject) => {
            window.__failLocalRecovery = () => reject(new Error('Synthetic local recovery failure'));
          });
        }
        if (options.useLocalRecovery || sessionStorage.getItem('synthetic-recovery-started')) {
          sessionStorage.setItem('synthetic-recovery-started', '1');
          return originalOpen(options);
        }
        return new Promise((_, reject) => {
          window.__failStartup = () => reject(new Error('Synthetic startup failure'));
        });
      };
    `,
    });
  });
  await page.goto('/');
  await expect
    .poll(() => page.evaluate(() => typeof (window as any).__failStartup))
    .toBe('function');
  await page.clock.fastForward(11000);
  const local = page.getByRole('button', { name: 'Use separate local notes' });
  await expect(local).toHaveCount(0);
  await page.evaluate(() => (window as any).__failStartup());
  await expect(
    page.getByRole('heading', { name: 'Couldn’t open your notes' }),
  ).toBeVisible();
  await expect(
    page.getByText('Scratchtree kept your existing library in place.'),
  ).toBeVisible();
  await expect(page.getByRole('separator')).toBeVisible();
  await expect(
    page.getByText('Scratchtree will remember this choice for future launches'),
  ).toBeVisible();
  await page.setViewportSize({ width: 320, height: 280 });
  await page.locator('html').evaluate((html) => {
    html.style.fontSize = '24px';
  });
  const retry = page.getByRole('button', { name: 'Try again' });
  await retry.focus();
  // WebKit uses Option-Tab to include buttons in sequential keyboard navigation.
  await page.keyboard.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab');
  await expect(local).toBeFocused();
  await expect(local).toBeInViewport();
  await local.press('Enter');
  await expect(local).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => typeof (window as any).__failLocalRecovery))
    .toBe('function');
  await page.evaluate(() => (window as any).__failLocalRecovery());
  await expect(local).toBeFocused();
  await local.press('Enter');
  await page.setViewportSize({ width: 800, height: 600 });
  await page.locator('html').evaluate((html) => {
    html.style.removeProperty('font-size');
  });
  await expect(composer(page)).toBeVisible();
  await composer(page).fill('Recovery library stays local');
  await composer(page).press('Enter');
  await expect(page.getByRole('article', { name: 'Saved note' })).toContainText(
    'Recovery library stays local',
  );
  await page.reload();
  await expect(page.getByRole('article', { name: 'Saved note' })).toContainText(
    'Recovery library stays local',
  );
  expect(requests).toEqual([]);
});

test('unavailable browser preferences do not block a healthy local notes library', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const getItem = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key: string) {
      if (key === 'scratchtree.startup-local-recovery')
        throw new DOMException('Synthetic denied preference', 'SecurityError');
      return getItem.call(this, key);
    };
  });
  await page.goto('/');
  await expect(composer(page)).toBeVisible();
  await composer(page).fill('IndexedDB works without browser preferences');
  await composer(page).press('Enter');
  await expect(page.getByRole('article', { name: 'Saved note' })).toContainText(
    'IndexedDB works without browser preferences',
  );
  await page.reload();
  await expect(page.getByRole('article', { name: 'Saved note' })).toContainText(
    'IndexedDB works without browser preferences',
  );
});

test('an initial workspace load keeps the opening view until notes are ready', async ({
  page,
}) => {
  await page.clock.install();
  await page.goto('/?fixture&desktopUpdate=mac-loading');
  await page.waitForFunction(() => !!(window as any).__desktopUpdateTest);
  await page.clock.fastForward(501);
  const opening = page.getByRole('heading', { name: 'Opening your notes…' });
  await expect(opening).toBeVisible();
  await expect(page.getByText('Loading…', { exact: true })).toBeHidden();
  await expect(composer(page)).toHaveCount(0);
  await page.evaluate(() => (window as any).__desktopUpdateTest.finishLoad());
  await expect(composer(page)).toBeVisible();
  await expect(opening).toHaveCount(0);
});

for (const slow of [false, true]) {
  test(`an attached Mac workspace opens while startup sync is pending, slow=${slow}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.clock.install();
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', { value: 'MacIntel' });
      Object.assign(window, {
        isTauri: true,
        __TAURI_INTERNALS__: {
          metadata: { currentWindow: { label: 'main' } },
          invoke: async () => {},
          transformCallback: () => 0,
        },
      });
    });
    await page.route('**/tests/fixtures/auth-ui.ts*', async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        body:
          (await response.text()) +
          `
          setAuth({ authenticated: true, phase: 'signed-in' });
          setSync({ state: 'syncing' });
        `,
      });
    });
    await page.goto('/?fixture&authFixture');
    await expect(composer(page)).toBeEditable();
    await expect(page.getByText('Local only', { exact: true })).toHaveCount(0);
    await expect(page.getByText('Syncing', { exact: true })).toHaveCount(0);
    const checking = page.getByText('Checking sync…', { exact: true });
    await expect(checking).toHaveCount(0);
    if (slow) {
      await page.clock.fastForward(800);
      await expect(checking).toBeVisible();
      await page.getByRole('button', { name: 'Hide Details' }).click();
      await expect(checking).toHaveCount(0);
      await page.getByRole('button', { name: 'Show Details' }).click();
      await expect(checking).toBeVisible();
    }
    await page.evaluate(() =>
      (window as any).authUiFixture.setSync({
        state: 'up-to-date',
        lastConfirmed: Date.now(),
      }),
    );
    await page.clock.fastForward(800);
    await expect(page.getByText('Up to date', { exact: true })).toBeVisible();
    await expect(checking).toHaveCount(0);
    await page.evaluate(() =>
      (window as any).authUiFixture.setSync({ state: 'syncing' }),
    );
    await expect(page.getByText('Syncing', { exact: true })).toBeVisible();
  });
}

test('a native menu update check waits until startup guidance is no longer needed', async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { value: 'MacIntel' });
    const callbacks: Array<() => void> = [];
    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: 'main' } },
        transformCallback: (callback: () => void) =>
          callbacks.push(callback) - 1,
        invoke: async (
          command: string,
          args: { event?: string; handler?: number },
        ) => {
          if (command === 'claim_profile') return true;
          if (
            command === 'plugin:event|listen' &&
            args.event === 'scratchtree-check-for-updates'
          ) {
            (window as any).__requestUpdate = callbacks[args.handler!];
          }
          return null;
        },
      },
    });
  });
  await page.route('**/src/lib/sync/session.ts*', async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      body:
        (await response.text()) +
        `
          const originalOpen = PersistentSession.open.bind(PersistentSession);
          PersistentSession.open = async options => {
            await new Promise(resolve => { window.__showKeychainGuidance = resolve; });
            await options.beforeOpenCloudCache();
            await new Promise(resolve => { window.__finishCacheOpen = resolve; });
            return originalOpen(options);
          };
        `,
    });
  });
  await page.goto('/');
  await page.waitForFunction(
    () =>
      (window as any).__requestUpdate && (window as any).__showKeychainGuidance,
  );
  await page.evaluate(() => {
    (window as any).__requestUpdate();
    (window as any).__showKeychainGuidance();
  });
  const opening = page.getByRole('main', { name: 'Opening your notes…' });
  await expect(opening.getByText(/If macOS asks for access/)).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.waitForFunction(() => (window as any).__finishCacheOpen);
  await page.evaluate(() => (window as any).__finishCacheOpen());
  await expect(
    page.getByRole('dialog', { name: 'Scratchtree updates' }),
  ).toBeVisible();
  await expect(page.getByText('Scratchtree is up to date.')).toBeVisible();
});
